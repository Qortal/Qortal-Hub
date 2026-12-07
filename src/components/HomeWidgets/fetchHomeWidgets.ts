import {
  WIDGET_IDENTIFIER_PREFIX,
  homeWidgetKey,
  toWidgetListing,
  type HomeWidgetListing,
  type QdnAppResource,
} from './homeWidgets';

/**
 * The widgets published on QDN, for the picker: APP resources tagged
 * `go-widget`. Two searches, side by side:
 *
 * - by identifier prefix (`go-widget…`): Core filters it on the node, so the
 *   answer is small and quick (retired widgets in it, untagged, are left out);
 * - every APP resource with its metadata, for widgets under other
 *   identifiers (Core's search has no tag filter).
 *
 * Either one failing still shows what the other found. Blocked names are left
 * out by the node (excludeblocked). Kept for a few minutes per node, so the
 * picker opening again shows the list at once.
 */
const CACHE_MS = 10 * 60_000;

type Fetcher = (url: string, init?: RequestInit) => Promise<Response>;

const cache = new Map<string, { at: number; widgets: HomeWidgetListing[] }>();

/**
 * Widgets published from this Hub that the node may not list yet: until an
 * answer has them, the picker asks the node each time instead of using what
 * it kept (for a while at most, in case the publish never makes it). An
 * update counts as listed only in a version from when it was published on:
 * the version it replaced is listed already.
 */
const PUBLISHED_WAIT_MS = 15 * 60_000;
type Waiting = { key: string; since: number };
const published = new Map<string, { at: number; since: number }>();

const waitingFor = (now: number): Waiting[] => {
  for (const [key, { at }] of published) {
    if (now - at > PUBLISHED_WAIT_MS) published.delete(key);
  }
  return [...published].map(([key, { since }]) => ({ key, since }));
};

/** Whether `widgets` has a waiting widget in its new version (or newer). */
const listsVersion = (widgets: HomeWidgetListing[]) => {
  const updated = new Map(
    widgets.map((widget) => [homeWidgetKey(widget), widget.updated])
  );
  return ({ key, since }: Waiting) =>
    updated.has(key) && updated.get(key) >= since;
};

const listsAll = (widgets: HomeWidgetListing[], waiting: Waiting[]) =>
  waiting.every(listsVersion(widgets));

export const widgetSearchUrls = (baseUrl: string) => {
  const common =
    'service=APP&mode=ALL&limit=0&includemetadata=true&excludeblocked=true';
  return {
    byIdentifier: `${baseUrl}/arbitrary/resources/search?${common}&identifier=${encodeURIComponent(
      WIDGET_IDENTIFIER_PREFIX
    )}&prefix=true`,
    byTag: `${baseUrl}/arbitrary/resources/search?${common}`,
  };
};

const fetchList = async (
  fetcher: Fetcher,
  url: string,
  signal?: AbortSignal
): Promise<QdnAppResource[]> => {
  const response = await fetcher(url, { signal });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const data = await response.json();
  return Array.isArray(data) ? data : [];
};

/** Newest first; one entry per widget (the newest version). */
export const mergeWidgetResults = (
  ...lists: Array<readonly QdnAppResource[]>
): HomeWidgetListing[] => {
  const byKey = new Map<string, HomeWidgetListing>();
  for (const list of lists) {
    for (const resource of list) {
      const listing = toWidgetListing(resource);
      if (!listing) continue;
      const key = homeWidgetKey(listing);
      const known = byKey.get(key);
      if (!known || listing.updated > known.updated) byKey.set(key, listing);
    }
  }
  return [...byKey.values()].sort(
    (a, b) => b.updated - a.updated || a.title.localeCompare(b.title)
  );
};

export async function fetchHomeWidgets(
  baseUrl: string,
  {
    fetcher = (url, init) => fetch(url, init),
    signal,
    fresh = false,
    now = Date.now(),
  }: {
    fetcher?: Fetcher;
    signal?: AbortSignal;
    /** Ask the node again even if a recent answer is kept. */
    fresh?: boolean;
    now?: number;
  } = {}
): Promise<HomeWidgetListing[]> {
  const waiting = waitingFor(now);
  const cached = cache.get(baseUrl);
  if (
    !fresh &&
    cached &&
    now - cached.at < CACHE_MS &&
    listsAll(cached.widgets, waiting)
  ) {
    return cached.widgets;
  }

  const urls = widgetSearchUrls(baseUrl);
  const [byIdentifier, byTag] = await Promise.allSettled([
    fetchList(fetcher, urls.byIdentifier, signal),
    fetchList(fetcher, urls.byTag, signal),
  ]);
  if (byIdentifier.status === 'rejected' && byTag.status === 'rejected') {
    throw byTag.reason ?? byIdentifier.reason;
  }
  const widgets = mergeWidgetResults(
    byIdentifier.status === 'fulfilled' ? byIdentifier.value : [],
    byTag.status === 'fulfilled' ? byTag.value : []
  );
  const listed = listsVersion(widgets);
  waiting.forEach((entry) => {
    if (listed(entry)) published.delete(entry.key);
  });
  // Only a full answer with widgets in it is kept: a half one, or none yet
  // (a widget published a minute ago), is asked again next time.
  if (
    byIdentifier.status === 'fulfilled' &&
    byTag.status === 'fulfilled' &&
    widgets.length > 0
  ) {
    cache.set(baseUrl, { at: now, widgets });
  }
  return widgets;
}

/**
 * A widget was just published from this Hub: the picker asks the node again
 * each time until the node lists it in a version published `since` (when
 * the publish started) or later.
 */
export const rememberPublishedWidget = (
  widget: { name: string; identifier: string | null },
  now = Date.now(),
  since = now
) => {
  published.set(homeWidgetKey(widget), { at: now, since });
};

export const clearHomeWidgetCacheForTests = () => {
  cache.clear();
  published.clear();
};

/**
 * One widget, for a link to its page: the name's APP under exactly this
 * identifier, when it is tagged `go-widget`. null when the name has no such
 * resource or it isn't a widget (untagged, its publisher retired it). A read
 * that fails, or answers with no list, throws, so it is never taken for "not
 * a widget". Nothing is kept: the same link opened again asks again.
 */
export async function fetchWidgetListing(
  baseUrl: string,
  name: string,
  identifier: string,
  {
    fetcher = (url, init) => fetch(url, init),
    signal,
  }: { fetcher?: Fetcher; signal?: AbortSignal } = {}
): Promise<HomeWidgetListing | null> {
  const params = new URLSearchParams({
    service: 'APP',
    name,
    identifier,
    exactmatchnames: 'true',
    includemetadata: 'true',
    excludeblocked: 'true',
    mode: 'ALL',
    // Every row: Core matches part of an identifier, so longer ones that
    // contain it come back too, and the exact one may be anywhere.
    limit: '0',
  });
  const response = await fetcher(
    `${baseUrl}/arbitrary/resources/search?${params}`,
    { signal }
  );
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const rows = await response.json();
  // An answer that is no list is no answer, not "no such widget".
  if (!Array.isArray(rows)) throw new Error('Not a list');
  const match = rows.find(
    (row) =>
      typeof row?.name === 'string' &&
      row.name.trim().toLowerCase() === name.toLowerCase() &&
      row.identifier === identifier
  );
  return match ? toWidgetListing(match) : null;
}
