/**
 * Loading a group's picture: the THUMBNAIL
 * `/arbitrary/THUMBNAIL/<name>/qortal_group_avatar_<groupId>?async=true`.
 *
 * Core answers 404 to a picture it is still fetching or building (`async`
 * starts that), and serves it a few seconds later. So a first 404 isn't
 * taken as final: one status read tells a picture on its way from one that
 * doesn't exist (NOT_PUBLISHED), and a picture on its way is tried again in
 * the background until it loads. Every view showing the same picture shares
 * one entry, so it is asked for once and shows everywhere when it loads.
 *
 * Views also show a picture this Hub has just published (before Core serves
 * it), and keep a picture that loaded while a newer address loads.
 */
import { useCallback, useEffect, useRef, useSyncExternalStore } from 'react';

/** Waits before each try again, after a 404 for a picture on its way. */
export const GROUP_PICTURE_RETRY_DELAYS_MS = [
  2_000, 4_000, 8_000, 15_000, 30_000, 60_000, 120_000,
];
/**
 * How long "no picture" holds before a view asks again; after tries given up
 * (a picture on its way, slower than every try), views still shown ask again
 * then too.
 */
export const GROUP_PICTURE_NONE_TTL_MS = 10 * 60_000;
const STATUS_TIMEOUT_MS = 15_000;

/** Statuses saying there is no picture to wait for. */
const NO_PICTURE_STATUSES = new Set([
  'NOT_PUBLISHED',
  'BLOCKED',
  'BUILD_FAILED',
  'UNSUPPORTED',
]);

type State = 'idle' | 'checking' | 'waiting' | 'probing' | 'loaded' | 'none';

type Entry = {
  url: string;
  state: State;
  /** Tries made after the first 404. */
  attempt: number;
  /** The address that loaded (a try's own address, as the browser has it). */
  loadedSrc: string | null;
  /** A picture this Hub published for this address, as a data URL. */
  preview: string | null;
  noneAt: number;
  /** "No picture" because the tries ran out, not because Core said so. */
  gaveUp: boolean;
  timer: ReturnType<typeof setTimeout> | null;
  key: string;
  /** Bumped on every change, so views read it again. */
  version: number;
  snapshot: string;
  /** Bumped when the entry restarts, so a late answer is dropped. */
  run: number;
};

const entries = new Map<string, Entry>();
/**
 * The views showing each picture, by its key: kept apart from the entries,
 * so views still shown when the pictures are forgotten load them again.
 */
const listeners = new Map<string, Set<() => void>>();
/** Bumped when the pictures are forgotten, so every view reads again. */
let generation = 0;

const isDataUrl = (url: string) => url.startsWith('data:');

/** The same picture whatever encoding a view used for the name. */
const keyOf = (url: string) => {
  try {
    const parsed = new URL(url);
    const parts = parsed.pathname.split('/').map((part) => {
      try {
        return decodeURIComponent(part);
      } catch {
        return part;
      }
    });
    return `${parsed.origin}|${JSON.stringify(parts)}`;
  } catch {
    return url;
  }
};

const entryFor = (url: string): Entry => {
  const key = keyOf(url);
  let entry = entries.get(key);
  if (!entry) {
    entry = {
      url,
      state: 'idle',
      attempt: 0,
      loadedSrc: null,
      preview: null,
      noneAt: 0,
      gaveUp: false,
      timer: null,
      key,
      version: 0,
      snapshot: `${generation}|0`,
      run: 0,
    };
    entries.set(key, entry);
  }
  return entry;
};

const notify = (entry: Entry) => {
  entry.version += 1;
  entry.snapshot = `${generation}|${entry.version}`;
  for (const listener of [...(listeners.get(entry.key) ?? [])]) listener();
};

// Each image completion can otherwise force a separate synchronous React commit
// while login updates are pending (React #185). Keep status reads immediate,
// but publish the latest picture state for all affected views in one task.
const pendingPictures = new Set<Entry>();
let pictureTimer: ReturnType<typeof setTimeout> | null = null;

const queueNotification = (entry: Entry) => {
  pendingPictures.add(entry);
  if (pictureTimer !== null) return;
  pictureTimer = setTimeout(() => {
    pictureTimer = null;
    const batch = [...pendingPictures];
    pendingPictures.clear();
    for (const picture of batch) notify(picture);
  }, 0);
};

const isShown = (entry: Entry) => Boolean(listeners.get(entry.key)?.size);

const clearTimer = (entry: Entry) => {
  if (entry.timer) clearTimeout(entry.timer);
  entry.timer = null;
};

const retrySrc = (url: string, attempt: number) =>
  `${url}${url.includes('?') ? '&' : '?'}_retry=${attempt}`;

/** Core's status read for the picture's resource, or null for another URL. */
const statusUrlOf = (url: string) => {
  try {
    const parsed = new URL(url);
    const marker = '/arbitrary/THUMBNAIL/';
    const at = parsed.pathname.indexOf(marker);
    if (at < 0) return null;
    parsed.pathname = `${parsed.pathname.slice(0, at)}/arbitrary/resource/status/THUMBNAIL/${parsed.pathname.slice(at + marker.length)}`;
    parsed.search = '?build=false';
    return parsed.toString();
  } catch {
    return null;
  }
};

const setNone = (entry: Entry, gaveUp: boolean) => {
  clearTimer(entry);
  entry.state = 'none';
  entry.noneAt = Date.now();
  entry.gaveUp = gaveUp;
  queueNotification(entry);
  if (!gaveUp) return;
  // On its way, but slower than every try: asked again while still shown.
  const run = entry.run;
  entry.timer = setTimeout(() => {
    entry.timer = null;
    if (entry.run !== run || entry.state !== 'none') return;
    if (isShown(entry)) startLoading(entry.url);
  }, GROUP_PICTURE_NONE_TTL_MS);
};

const setLoaded = (entry: Entry, src: string) => {
  clearTimer(entry);
  entry.state = 'loaded';
  entry.loadedSrc = src;
  queueNotification(entry);
};

const probe = (entry: Entry, src: string) => {
  const run = entry.run;
  entry.state = 'probing';
  const image = new Image();
  image.onload = () => {
    if (entry.run === run && entry.state === 'probing') setLoaded(entry, src);
  };
  image.onerror = () => {
    if (entry.run !== run || entry.state !== 'probing') return;
    if (src !== entry.url) {
      // A try again: wait for the next.
      scheduleRetry(entry);
    } else if (isShown(entry)) {
      // The first load: ask Core what it is.
      void check(entry);
    } else {
      // No view shows it any more: the next one starts again.
      entry.state = 'idle';
      notify(entry);
    }
  };
  image.src = src;
};

function scheduleRetry(entry: Entry) {
  clearTimer(entry);
  if (entry.attempt >= GROUP_PICTURE_RETRY_DELAYS_MS.length) {
    setNone(entry, true);
    return;
  }
  const run = entry.run;
  // Waiting and retrying both keep the same fallback.
  entry.state = 'waiting';
  entry.timer = setTimeout(() => {
    entry.timer = null;
    if (entry.run !== run || entry.state !== 'waiting') return;
    if (!isShown(entry)) {
      // No view shows it any more: the next one starts again.
      entry.state = 'idle';
      entry.attempt = 0;
      notify(entry);
      return;
    }
    entry.attempt += 1;
    probe(entry, retrySrc(entry.url, entry.attempt));
  }, GROUP_PICTURE_RETRY_DELAYS_MS[entry.attempt]);
}

async function check(entry: Entry) {
  const run = entry.run;
  entry.state = 'checking';
  queueNotification(entry);
  const statusUrl = statusUrlOf(entry.url);
  let status: string | null = null;
  if (statusUrl) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), STATUS_TIMEOUT_MS);
    try {
      const response = await fetch(statusUrl, { signal: controller.signal });
      if (response.ok) {
        const body = await response.json();
        if (typeof body?.status === 'string') status = body.status;
      }
    } catch {
      // Not known: tried again, as a picture on its way is.
    } finally {
      clearTimeout(timer);
    }
  }
  if (entry.run !== run || entry.state !== 'checking') return;
  if (status && NO_PICTURE_STATUSES.has(status) && !entry.preview) {
    setNone(entry, false);
  } else {
    scheduleRetry(entry);
  }
}

/**
 * A view shows the picture: load it unless it is loading, loaded or known to
 * be missing; "no picture" past its time is asked again.
 */
function startLoading(url: string) {
  const entry = entryFor(url);
  if (
    entry.state === 'none' &&
    Date.now() - entry.noneAt >= GROUP_PICTURE_NONE_TTL_MS
  ) {
    clearTimer(entry);
    entry.run += 1;
    entry.state = 'idle';
    entry.attempt = 0;
    entry.gaveUp = false;
    notify(entry);
  }
  if (entry.state === 'idle') probe(entry, entry.url);
}

/**
 * This Hub published `dataUrl` as the picture at `url`: views show it at once
 * and keep showing it. The node goes on serving the copy it had until the
 * publish is confirmed, at the same address, so a load can't tell the two
 * apart.
 */
export const noteGroupPicturePublished = (
  url: string | null,
  dataUrl: string
) => {
  if (!url || !dataUrl) return;
  const entry = entryFor(url);
  entry.run += 1;
  clearTimer(entry);
  pendingPictures.delete(entry);
  entry.preview = dataUrl;
  entry.loadedSrc = null;
  entry.state = 'loaded';
  entry.attempt = 0;
  notify(entry);
};

/** Forgets every picture (sign-out, tests). */
export const forgetGroupPictures = () => {
  if (pictureTimer !== null) clearTimeout(pictureTimer);
  pictureTimer = null;
  pendingPictures.clear();
  for (const entry of entries.values()) {
    entry.run += 1;
    clearTimer(entry);
  }
  entries.clear();
  generation += 1;
  for (const shown of [...listeners.values()]) {
    for (const listener of [...shown]) listener();
  }
};

const noop = () => {};

/** The group a picture address is for (its identifier), to keep its picture. */
const pictureIdOf = (url: string) => {
  try {
    const path = new URL(url).pathname;
    return `${new URL(url).origin}|${decodeURIComponent(
      path.slice(path.lastIndexOf('/') + 1)
    )}`;
  } catch {
    return null;
  }
};

/**
 * What a view shows for the group picture at `url` (undefined: the group's
 * letter). The picture is loaded here, once for every view showing it, and
 * tried again while Core builds it. A data URL is shown as it is. While a
 * newer address for the same group loads (another admin's copy found), the
 * picture this view showed stays.
 */
export const useGroupAvatarPicture = (
  url: string | null | undefined
): string | undefined => {
  const key = url && !isDataUrl(url) ? url : null;
  const subscribe = useCallback(
    (listener: () => void) => {
      if (!key) return noop;
      const pictureKey = keyOf(key);
      let shown = listeners.get(pictureKey);
      if (!shown) {
        shown = new Set();
        listeners.set(pictureKey, shown);
      }
      shown.add(listener);
      return () => {
        shown.delete(listener);
        if (!shown.size && listeners.get(pictureKey) === shown) {
          listeners.delete(pictureKey);
        }
      };
    },
    [key]
  );
  const snapshot = useSyncExternalStore(subscribe, () =>
    key ? entryFor(key).snapshot : ''
  );
  const entry = key ? entryFor(key) : null;
  const pictureId = key ? pictureIdOf(key) : null;
  const shownRef = useRef<{ pictureId: string; src: string } | null>(null);
  const kept =
    pictureId && shownRef.current?.pictureId === pictureId
      ? shownRef.current.src
      : null;

  let src: string | undefined;
  if (!url) src = undefined;
  else if (!entry) src = url;
  else if (entry.preview) src = entry.preview;
  else if (entry.loadedSrc) src = entry.loadedSrc;
  else if (entry.state === 'none' && !entry.gaveUp) src = undefined;
  else if (kept) src = kept;
  else if (
    entry.state === 'idle' ||
    (entry.state === 'probing' && entry.attempt === 0)
  ) {
    // Its first load: the view asks too (the browser shares the request).
    src = url;
  } else {
    // Failed once and tried again here, or the tries ran out: the letter
    // until it loads.
    src = undefined;
  }

  useEffect(() => {
    if (key) startLoading(key);
  }, [key, snapshot]);
  useEffect(() => {
    const shown = entry?.preview ?? entry?.loadedSrc;
    if (shown && pictureId) shownRef.current = { pictureId, src: shown };
  }, [entry, pictureId, snapshot]);

  return src;
};
