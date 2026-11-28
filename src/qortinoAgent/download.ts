import { createEndpoint } from '../background/background';
import QortinoLlm, { isQortinoLlmNativeAvailable } from './qortinoLlm';
import {
  createNativeNodeRequest,
  redactUrlQueries,
  stripUrlQuery,
} from './nodeRequest';
import {
  modelPartPath,
  modelPartRelativePath,
  QORTINO_MODEL,
  QORTINO_MODEL_LAYOUTS,
  QORTINO_MODEL_PUBLIC_NODE,
  QORTINO_QDN_NAME,
  type QortinoModelPart,
  type QortinoModelSpec,
} from './manifest';
import {
  discoverQortinoQshareFiles,
  knownPublishedEntry,
  listQortinoResources,
  matchQshareEntry,
  matchResourceBySize,
  resourcePublishState,
} from './qshareDiscovery';
import {
  clearLegacyInstall,
  saveInstallState,
  type QortinoInstallState,
} from './store';

export type DownloadPhase =
  | 'locate'
  | 'fetch'
  | 'save'
  | 'verify'
  | 'finalizing'
  | 'done';

export type DownloadProgress = {
  phase: DownloadPhase;
  /** 1-based part being worked on. */
  partIndex: number;
  partCount: number;
  bytesDone: number;
  bytesTotal: number;
};

export type QortinoInstallErrorCode =
  | 'not_published'
  | 'qdn_failed'
  | 'stalled'
  | 'download'
  | 'checksum'
  | 'cancelled';

/** Install failure the gate can explain in the user's language; `detail` is technical. */
export class QortinoInstallError extends Error {
  readonly code: QortinoInstallErrorCode;
  readonly detail?: string;

  constructor(code: QortinoInstallErrorCode, detail?: string) {
    super(detail ? `${code}: ${detail}` : code);
    this.name = 'QortinoInstallError';
    this.code = code;
    this.detail = detail;
  }
}

type ResolvedPart = QortinoModelPart & { identifier: string; service: string };

function capacitorErrorMessage(err: unknown): string {
  if (err instanceof Error && err.message) return err.message;
  if (err && typeof err === 'object') {
    const o = err as { message?: string; errorMessage?: string; code?: string };
    if (o.errorMessage) return o.errorMessage;
    if (o.message) return o.message;
    if (o.code) return String(o.code);
  }
  return 'download failed';
}

/**
 * Find the identifier each part was published under: the Q-Share filename
 * map first, then the identifiers baked into this build, then an exact size
 * match against the resource listing (works on a node that has not fetched
 * the metadata document yet).
 */
export async function resolveModelParts(
  model: QortinoModelSpec = QORTINO_MODEL
): Promise<ResolvedPart[]> {
  const want = model.parts.map((part) => part.filename);
  const [shared, fileRows] = await Promise.all([
    discoverQortinoQshareFiles({ want }).catch(
      () => new Map<string, never>() as never
    ),
    listQortinoResources('FILE').catch(() => []),
  ]);

  const claimed = new Set<string>();
  const resolved: ResolvedPart[] = [];
  for (const part of model.parts) {
    const byName = matchQshareEntry(shared, part.filename);
    if (byName && !claimed.has(byName.identifier)) {
      claimed.add(byName.identifier);
      resolved.push({
        ...part,
        identifier: byName.identifier,
        service: byName.service || 'FILE',
      });
      continue;
    }

    const known = knownPublishedEntry(part.filename);
    if (
      known &&
      !claimed.has(known.identifier) &&
      (await resourcePublishState(
        known.service || 'FILE',
        known.identifier
      )) !== 'missing'
    ) {
      claimed.add(known.identifier);
      resolved.push({
        ...part,
        identifier: known.identifier,
        service: known.service || 'FILE',
      });
      continue;
    }

    const bySize = matchResourceBySize(fileRows, part.sizeBytes, {
      exclude: claimed,
    });
    if (bySize) {
      claimed.add(bySize.identifier);
      resolved.push({
        ...part,
        identifier: bySize.identifier,
        service: bySize.service || 'FILE',
      });
      continue;
    }

    throw new QortinoInstallError('not_published', part.filename);
  }
  return resolved;
}

type ResourceStatusPayload = {
  status?: string;
  localChunkCount?: number;
  totalChunkCount?: number;
};

const TERMINAL_STATUS_FAILURES = new Set([
  'BLOCKED',
  'BUILD_FAILED',
  'FAILED_TO_DOWNLOAD',
  'NOT_PUBLISHED',
  'UNSUPPORTED',
]);

/** Give up only when the node stops making progress, not on a fixed clock. */
const CHUNK_STALL_TIMEOUT_MS = 6 * 60_000;
/**
 * Ask the node for the part again after this long without a new chunk. A node
 * that could not find the rest ("Unable to locate all files. Please try again
 * later") looks for peers again when asked.
 */
const REFETCH_AFTER_MS = 2 * 60_000;

function resourcePath(part: ResolvedPart): string {
  return (
    `/arbitrary/${encodeURIComponent(part.service)}/` +
    `${encodeURIComponent(QORTINO_QDN_NAME)}/${encodeURIComponent(part.identifier)}`
  );
}

function statusPath(part: ResolvedPart): string {
  return (
    `/arbitrary/resource/status/${encodeURIComponent(part.service)}/` +
    `${encodeURIComponent(QORTINO_QDN_NAME)}/${encodeURIComponent(part.identifier)}`
  );
}

async function fetchResourceStatus(
  part: ResolvedPart,
  signal?: AbortSignal,
  checkNode?: () => void
): Promise<ResourceStatusPayload | null> {
  let url: string;
  try {
    url = await createEndpoint(statusPath(part));
  } catch {
    return null;
  }
  checkNode?.();
  try {
    const res = await fetch(url, { signal });
    if (!res.ok) return null;
    return (await res.json()) as ResourceStatusPayload;
  } catch {
    return null;
  }
}

/**
 * Ask the node to start pulling a part's chunks from peers. Fired for every
 * part up front, so the node fetches part 2 while part 1 is being saved.
 */
async function kickPartFetch(
  part: ResolvedPart,
  signal?: AbortSignal,
  checkNode?: () => void
): Promise<void> {
  const url = await createEndpoint(`${resourcePath(part)}?async=true`);
  checkNode?.();
  // A node that already holds the part answers with the whole file: only
  // the asking matters, so the answer is let go of unread.
  void fetch(url, { signal })
    .then((res) => res.body?.cancel())
    .catch(() => undefined);
}

/** Wait `ms`, or until `signal` aborts. */
function pause(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
  });
}

/**
 * `work`, or a "cancelled" failure as soon as `signal` aborts (the work
 * itself is left to end on its own).
 */
function untilCancelled<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work;
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new QortinoInstallError('cancelled'));
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
    void work
      .then(resolve, reject)
      .finally(() => signal.removeEventListener('abort', onAbort));
  });
}

/**
 * Wait until the node holds the assembled part.
 *
 * `GET /arbitrary/{service}/{name}/{identifier}` 404s while the data is not
 * assembled locally, which is always the case the first time a device asks for
 * a multi-GB file. Kicking an async build and polling the status endpoint is
 * what turns that 404 into a served file.
 */
async function waitForPartReady(
  part: ResolvedPart,
  onPercent: (percent: number) => void,
  signal?: AbortSignal,
  checkNode?: () => void
): Promise<void> {
  let delay = 500;
  let bestChunks = -1;
  let lastProgressAt = Date.now();
  let lastAskedAt = Date.now();

  for (;;) {
    if (signal?.aborted) throw new QortinoInstallError('cancelled');

    const status = await fetchResourceStatus(part, signal, checkNode);
    const state = String(status?.status || '');
    const local = Number(status?.localChunkCount || 0);
    const total = Number(status?.totalChunkCount || 0);
    // After the first one, a status request the node did not answer says
    // nothing new about the part.
    if (status || bestChunks < 0) {
      onPercent(
        state === 'READY'
          ? 100
          : total > 0
            ? Math.min(99, Math.round((local / total) * 100))
            : 0
      );
    }

    if (state === 'READY') return;
    if (TERMINAL_STATUS_FAILURES.has(state)) {
      throw new QortinoInstallError('qdn_failed', `${part.filename}: ${state}`);
    }

    if (local > bestChunks) {
      bestChunks = local;
      lastProgressAt = Date.now();
    } else if (Date.now() - lastProgressAt > CHUNK_STALL_TIMEOUT_MS) {
      throw new QortinoInstallError(
        'stalled',
        `${part.filename}: ${local}/${total || '?'} chunks (${state || 'unknown'})`
      );
    } else if (
      Date.now() - lastProgressAt > REFETCH_AFTER_MS &&
      Date.now() - lastAskedAt > REFETCH_AFTER_MS
    ) {
      lastAskedAt = Date.now();
      await kickPartFetch(part, signal, checkNode);
    }

    // All chunks present but not assembled yet — ask the node to build.
    if (state === 'DOWNLOADED') {
      const buildUrl = await createEndpoint(`${statusPath(part)}?build=true`);
      checkNode?.();
      void fetch(buildUrl, { signal }).catch(() => undefined);
    }

    await pause(delay, signal);
    delay = Math.min(3_000, Math.round(delay * 1.2));
  }
}

/** Stream a part from the connected node straight into Qortino's folder. */
async function savePart(
  part: ResolvedPart,
  relativePath: string,
  onBytes: (received: number) => void,
  signal?: AbortSignal,
  checkNode?: () => void
): Promise<void> {
  const progressHandle = await QortinoLlm.addListener(
    'downloadProgress',
    (event) => {
      // Another model may be downloading at the same time.
      if (event.relativePath && event.relativePath !== relativePath) return;
      // A failed transfer reports no bytes; what it saved is still there.
      if (event.error) return;
      if (typeof event.bytesReceived === 'number') onBytes(event.bytesReceived);
    }
  );
  const onAbort = () => {
    void QortinoLlm.cancelDownload({ relativePath }).catch(() => undefined);
  };
  signal?.addEventListener('abort', onAbort);
  try {
    // The main process sends the API key as an X-API-KEY header, so the
    // URL it logs and reports never contains it.
    const { apiKey, url } = await createNativeNodeRequest(resourcePath(part));
    // Cancelled before the transfer was asked for: there is nothing to stop.
    if (signal?.aborted) throw new QortinoInstallError('cancelled');
    checkNode?.();
    try {
      await QortinoLlm.downloadUrl({
        ...(apiKey ? { apiKey } : {}),
        url,
        relativePath,
      });
    } catch (e) {
      if (signal?.aborted) throw new QortinoInstallError('cancelled');
      throw new QortinoInstallError(
        'download',
        `${redactUrlQueries(capacitorErrorMessage(e))} (${stripUrlQuery(url)})`
      );
    }
  } finally {
    signal?.removeEventListener('abort', onAbort);
    await progressHandle.remove().catch(() => undefined);
  }
}

async function partMatches(
  part: QortinoModelPart,
  rel: string,
  onBytes?: (read: number) => void
): Promise<boolean> {
  const hit = await QortinoLlm.fileExists({ relativePath: rel });
  if (!hit.exists || (part.sizeBytes > 0 && hit.size !== part.sizeBytes))
    return false;
  if (!part.sha256) return true;
  const handle = onBytes
    ? await QortinoLlm.addListener('verifyProgress', (event) => {
        if (event.relativePath && event.relativePath !== rel) return;
        onBytes(event.bytesRead);
      })
    : null;
  try {
    const { sha256 } = await QortinoLlm.sha256File({ relativePath: rel });
    return sha256.toLowerCase() === part.sha256.toLowerCase();
  } finally {
    await handle?.remove().catch(() => undefined);
  }
}

/** Bytes of the model already on this computer at the right size (a retry after a failed part). */
export async function savedModelBytes(
  model?: QortinoModelSpec
): Promise<number> {
  if (!isQortinoLlmNativeAvailable()) return 0;
  // Without a layout: whichever one this computer has most of.
  if (!model) {
    const saved = await Promise.all(
      QORTINO_MODEL_LAYOUTS.map((layout) => savedModelBytes(layout))
    );
    return Math.max(0, ...saved);
  }
  let total = 0;
  for (const part of model.parts) {
    const hit = await QortinoLlm.fileExists({
      relativePath: modelPartPath(model, part),
    }).catch(() => null);
    if (hit?.exists && hit.size === part.sizeBytes) {
      total += part.sizeBytes;
      continue;
    }
    // A download that broke off already holds its share of the space.
    const partial = await QortinoLlm.fileExists({
      relativePath: `${modelPartPath(model, part)}.part`,
    }).catch(() => null);
    if (partial?.exists) total += Math.min(partial.size, part.sizeBytes);
  }
  return total;
}

/**
 * Delete everything in the Qortino folder that is not part of the current
 * model: the old Lite/Standard zips, their unpacked models and the old
 * knowledge file. Parts of either layout stay, also ones that broke off half
 * way (`.part`), so a download carries on from there even after Hub
 * switched nodes.
 */
export async function reclaimOldQortinoFiles(
  layouts: QortinoModelSpec[] = QORTINO_MODEL_LAYOUTS
): Promise<number> {
  if (!isQortinoLlmNativeAvailable()) return 0;
  const { freedBytes } = await QortinoLlm.cleanupStorage({
    keep: layouts.flatMap((layout) =>
      layout.parts.flatMap((part) => [
        modelPartRelativePath(part),
        `${modelPartRelativePath(part)}.part`,
      ])
    ),
  });
  return freedBytes;
}

/**
 * Which layout to download: the one already (partly) on this computer, so no
 * progress is thrown away; otherwise three parts under 1 GiB on the public
 * node and two on a private node.
 */
export async function chooseQortinoModelLayout(
  publicNode: boolean
): Promise<QortinoModelSpec> {
  let best: QortinoModelSpec | null = null;
  let bestBytes = 0;
  for (const layout of QORTINO_MODEL_LAYOUTS) {
    const bytes = await savedModelBytes(layout);
    if (bytes > bestBytes) {
      best = layout;
      bestBytes = bytes;
    }
  }
  if (best) return best;
  return publicNode ? QORTINO_MODEL_PUBLIC_NODE : QORTINO_MODEL;
}

type PartsDownload = {
  onProgress?: (progress: DownloadProgress) => void;
  signal?: AbortSignal;
  /** Deletes a part whose checksum is wrong, so the next try fetches it again. */
  dropDamagedPart: (part: QortinoModelPart) => Promise<unknown>;
  /**
   * How many parts after the one being saved the node is asked to fetch.
   * Unset: every part is asked for up front.
   */
  fetchAhead?: number;
  /**
   * Parts already checked against their sha256 by an earlier try of the
   * same download: at the right size, they are not read and hashed again.
   * Each part that passes is added.
   */
  verified?: Set<string>;
  /**
   * Runs right before each request to the node about a part, once its
   * address is known; throwing stops the download there.
   */
  checkNode?: () => void;
};

function progressReporter(
  model: QortinoModelSpec,
  onProgress?: (progress: DownloadProgress) => void
) {
  const partCount = model.parts.length;
  return (
    phase: DownloadPhase,
    partIndex: number,
    bytesDone: number,
    bytesTotal: number
  ) => onProgress?.({ phase, partIndex, partCount, bytesDone, bytesTotal });
}

/**
 * Fetch every part of `model` through the node into its folder and check
 * each one's sha256. Parts already there with the right checksum (a retry
 * after a failed part) are kept.
 */
async function downloadModelParts(
  model: QortinoModelSpec,
  options: PartsDownload
): Promise<void> {
  const { signal, fetchAhead, verified, checkNode } = options;
  const report = progressReporter(model, options.onProgress);

  report('locate', 1, 0, 0);
  // A cold node can take minutes over this; a cancel does not wait for it.
  const resolved = await untilCancelled(resolveModelParts(model), signal);
  if (signal?.aborted) throw new QortinoInstallError('cancelled');
  const onDisk = await Promise.all(
    resolved.map(async (part) => {
      const hit = await QortinoLlm.fileExists({
        relativePath: modelPartPath(model, part),
      });
      return hit.exists && hit.size === part.sizeBytes;
    })
  );
  const asked = new Set<number>();
  const askFor = async (i: number) => {
    if (i >= resolved.length || onDisk[i] || asked.has(i)) return;
    asked.add(i);
    await kickPartFetch(resolved[i], signal, checkNode);
  };
  if (fetchAhead === undefined) {
    await Promise.all(resolved.map((_, i) => askFor(i)));
  }

  for (let i = 0; i < resolved.length; i += 1) {
    const part = resolved[i];
    const index = i + 1;
    const rel = modelPartPath(model, part);
    if (signal?.aborted) throw new QortinoInstallError('cancelled');
    if (fetchAhead !== undefined) {
      await Promise.all(
        Array.from({ length: fetchAhead + 1 }, (_, k) => askFor(i + k))
      );
    }

    if (onDisk[i]) {
      if (verified?.has(rel)) continue;
      report('verify', index, 0, part.sizeBytes);
      if (
        await partMatches(part, rel, (read) =>
          report('verify', index, read, part.sizeBytes)
        )
      ) {
        verified?.add(rel);
        continue;
      }
      verified?.delete(rel);
      await kickPartFetch(part, signal, checkNode);
    }

    await waitForPartReady(
      part,
      (percent) =>
        report(
          'fetch',
          index,
          Math.round((percent / 100) * part.sizeBytes),
          part.sizeBytes
        ),
      signal,
      checkNode
    );
    await savePart(
      part,
      rel,
      (received) => report('save', index, received, part.sizeBytes),
      signal,
      checkNode
    );

    report('verify', index, 0, part.sizeBytes);
    if (
      !(await partMatches(part, rel, (read) =>
        report('verify', index, read, part.sizeBytes)
      ))
    ) {
      await options.dropDamagedPart(part).catch(() => undefined);
      throw new QortinoInstallError('checksum', part.filename);
    }
    verified?.add(rel);
  }
  // Cancelled while the last part was being checked.
  if (signal?.aborted) throw new QortinoInstallError('cancelled');
}

/**
 * Download, verify and record the model. Parts already on this computer with
 * the right checksum (a retry after a failed second part) are kept.
 */
export async function installQortinoModel(options: {
  onProgress?: (progress: DownloadProgress) => void;
  signal?: AbortSignal;
  model?: QortinoModelSpec;
}): Promise<QortinoInstallState> {
  const { onProgress, signal } = options;
  const model = options.model ?? QORTINO_MODEL;
  if (!isQortinoLlmNativeAvailable()) {
    throw new QortinoInstallError('download', 'desktop app required');
  }
  const partCount = model.parts.length;
  const report = progressReporter(model, onProgress);

  await downloadModelParts(model, {
    onProgress,
    signal,
    // Drop the bad copy so the next attempt downloads it again.
    dropDamagedPart: (part) =>
      QortinoLlm.cleanupStorage({
        keep: model.parts
          .filter((other) => other.filename !== part.filename)
          .map(modelPartRelativePath),
      }),
  });

  report('finalizing', partCount, 0, 0);
  // The model is whole: the other layout's leftovers can go.
  await reclaimOldQortinoFiles([model]).catch(() => 0);
  const { rootDir } = await QortinoLlm.getStoragePaths();
  const state: QortinoInstallState = {
    installed: true,
    modelId: model.id,
    llmPath: `${rootDir.replace(/\/$/, '')}/${modelPartRelativePath(model.parts[0])}`,
    installedAt: Date.now(),
  };
  await saveInstallState(state);
  await clearLegacyInstall();
  report('done', partCount, 1, 1);
  return state;
}

/**
 * Download one of the QDN_OTHER_MODELS into its own folder, part by part,
 * with the same checks as Qortino's own model. A damaged part is deleted on
 * its own: nothing else in Qortino's folder is touched. The node is asked
 * for one part ahead rather than all of them, so a download stopped half way
 * leaves it little to fetch for nothing. Resolves with the first part's
 * path, which the model is loaded from.
 */
export async function downloadQdnModel(
  model: QortinoModelSpec,
  options: {
    onProgress?: (progress: DownloadProgress) => void;
    signal?: AbortSignal;
    /** Parts an earlier try of this download already checked. */
    verified?: Set<string>;
    /** Runs right before each request to the node; throwing stops it. */
    checkNode?: () => void;
  }
): Promise<{ path: string }> {
  if (!isQortinoLlmNativeAvailable()) {
    throw new QortinoInstallError('download', 'desktop app required');
  }
  await downloadModelParts(model, {
    ...options,
    fetchAhead: 1,
    dropDamagedPart: (part) =>
      QortinoLlm.removeOtherModel({ relativePath: modelPartPath(model, part) }),
  });
  const { rootDir } = await QortinoLlm.getStoragePaths();
  const partCount = model.parts.length;
  progressReporter(model, options.onProgress)('done', partCount, 1, 1);
  return {
    path: `${rootDir.replace(/[\\/]$/, '')}/${modelPartPath(model, model.parts[0])}`,
  };
}
