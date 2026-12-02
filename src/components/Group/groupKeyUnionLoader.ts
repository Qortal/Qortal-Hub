import { getBaseApiReact } from '../../App';
import { isNoAdminNames, type NoAdminNames } from './adminKeyFiles';
import { groupKeyFileIdentifier, searchGroupKeyFiles } from './groupApi';
import { decryptResource } from './groupDataPublishes';
import {
  KEPT_KEY_FILE_MAX_CHARS,
  keepStoredGroupKeyFiles,
  readStoredGroupKeyFiles,
  type StoredGroupKeyFile,
} from './groupKeyFileStore';
import {
  filesToKeep,
  mergeGroupKeyFiles,
  newestEntryRecipients,
  type GroupKeyCollision,
  type GroupKeyScope,
  type GroupKeyUnionEntry,
  type OpenedGroupKeyFile,
} from './groupKeyUnion';
import { isNotInKeyFileError } from '../../qdn/encryption/groupKeyFileErrors';

// ---------------------------------------------------------------------------
// The merged key list (every current admin's key file, plus the ones this
// account opened before)
// ---------------------------------------------------------------------------

export type GroupKeyUnionStatus =
  /** The newest current admin's file opened (or, with none, a kept file). */
  | 'ok'
  /** Every current admin's search succeeded and found no file. */
  | 'no_file'
  /** The newest current admin's file holds no copy for this account. */
  | 'not_in_file'
  /** No admin has a registered name, so no search could be made. */
  | 'no_admin_names'
  /** Couldn't check: Core or QDN didn't answer, or a file didn't read. */
  | 'network';

export type GroupKeyUnionResult = {
  status: GroupKeyUnionStatus;
  groupId: number;
  scope: GroupKeyScope;
  /**
   * Every key this account can open, whatever the status: a member not in
   * the newest file can still read with the keys it had.
   */
  entries: GroupKeyUnionEntry[];
  collisions: GroupKeyCollision[];
  /** The newest file's publish time (ms), its publisher and recipient count. */
  newestPublishedAt?: number;
  publisher?: string;
  memberCount?: number;
  /** The newest entry's `recipients`, when it lists them. */
  recipients?: string[];
  /** The load was given up because its account or lock state changed. */
  aborted?: boolean;
};

type OpenedKeyFileOutcome =
  | { kind: 'opened'; file: OpenedGroupKeyFile; data: string }
  | { kind: 'not_in_file' };

/**
 * Files already opened, by account and file version, so a reload downloads
 * only what changed (nor again a version too large to be a key file). It
 * holds opened keys: its owner clears it on lock, sign-out and account switch.
 */
export type GroupKeyFileCache = Map<
  string,
  OpenedKeyFileOutcome | { kind: 'too_large' }
>;

export type LoadGroupKeyUnionOptions = {
  account: string;
  cache?: GroupKeyFileCache;
  /** False once the load's account is gone or Hub locked: give up. */
  isCurrent?: () => boolean;
};

const KEY_FILE_SEARCH_TIMEOUT_MS = 20_000;
const KEY_FILE_FETCH_TIMEOUT_MS = 60_000;
/**
 * The largest key file taken (base64 characters). A 1,000-member file is about
 * 65,000; anything far larger isn't read, so a huge upload can't stall Hub.
 */
export const KEY_FILE_MAX_CHARS = 16 * 1024 * 1024;

/** A file larger than KEY_FILE_MAX_CHARS: not read. */
const TOO_LARGE = Symbol('too large');

/**
 * Reads a key file's text, and stops downloading it as soon as it passes
 * KEY_FILE_MAX_CHARS. Core sends base64 with no length (compressed when it
 * can), so the bytes are counted as they come, after decompression: for
 * base64 as many as its characters, and never fewer than the characters of
 * any text, so the limit holds for whatever a node sends.
 */
const readKeyFileText = async (
  response: Response
): Promise<string | typeof TOO_LARGE> => {
  const length = Number(response.headers?.get?.('content-length'));
  if (Number.isFinite(length) && length > KEY_FILE_MAX_CHARS) {
    await response.body?.cancel().catch(() => undefined);
    return TOO_LARGE;
  }
  if (!response.body) return '';
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const parts: string[] = [];
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    const part = done
      ? decoder.decode()
      : decoder.decode(value, { stream: true });
    parts.push(part);
    bytes += value?.byteLength ?? 0;
    if (bytes > KEY_FILE_MAX_CHARS) {
      await reader.cancel().catch(() => undefined);
      return TOO_LARGE;
    }
    if (done) return parts.join('');
  }
};

/**
 * Fetches and reads one answer, with one time limit for both: a node that
 * stalls while sending the body ends the request too.
 */
const fetchWithTimeout = async <T>(
  url: string,
  timeoutMs: number,
  read: (response: Response) => Promise<T>
): Promise<T> => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await Promise.race([
      fetch(url, { signal: controller.signal }).then(read),
      new Promise<never>((_, reject) =>
        controller.signal.addEventListener('abort', () =>
          reject(new Error('timeout'))
        )
      ),
    ]);
  } finally {
    clearTimeout(timer);
  }
};

/** Runs a request that takes an abort signal, with a time limit. */
const withTimeout = async <T>(
  timeoutMs: number,
  request: (signal: AbortSignal) => Promise<T>
): Promise<T> => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await Promise.race([
      request(controller.signal),
      new Promise<never>((_, reject) =>
        controller.signal.addEventListener('abort', () =>
          reject(new Error('timeout'))
        )
      ),
    ]);
  } finally {
    clearTimeout(timer);
  }
};

const publishTimeOf = (publish: Record<string, unknown>) => {
  const time = new Date(
    (publish.updated as string | number) || (publish.created as string | number)
  ).getTime();
  return Number.isFinite(time) ? time : 0;
};

/** The group's admins' registered names, or null when Core didn't answer. */
const fetchGroupAdminNames = async (
  groupId: number
): Promise<string[] | null> => {
  try {
    const data = await fetchWithTimeout(
      `${getBaseApiReact()}/groups/members/${groupId}?limit=0&onlyAdmins=true`,
      KEY_FILE_SEARCH_TIMEOUT_MS,
      async (response) => (response.ok ? response.json() : null)
    );
    if (!Array.isArray(data?.members)) return null;
    return data.members
      .map((member: { primaryName?: unknown }) => member?.primaryName)
      .filter(
        (name: unknown): name is string =>
          typeof name === 'string' && name.length > 0
      );
  } catch {
    return null;
  }
};

const decodeKeyList = (base64: string): unknown => {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return JSON.parse(new TextDecoder().decode(bytes));
};

/** Opens one key file's data with this account's key. */
const openKeyFileData = async (
  data: string,
  meta: { publisher: string; identifier: string; publishedAt: number }
): Promise<OpenedKeyFileOutcome> => {
  try {
    const opened = (await decryptResource(data, null)) as {
      data?: unknown;
      count?: unknown;
    };
    if (typeof opened?.data !== 'string') throw new Error('unreadable');
    const keys = decodeKeyList(opened.data);
    if (!keys || typeof keys !== 'object' || Array.isArray(keys))
      throw new Error('unreadable');
    return {
      kind: 'opened',
      data,
      file: {
        ...meta,
        keys,
        ...(typeof opened.count === 'number' && Number.isFinite(opened.count)
          ? { memberCount: opened.count }
          : {}),
      },
    };
  } catch (error) {
    if (isNotInKeyFileError(error)) return { kind: 'not_in_file' };
    throw error;
  }
};

/**
 * A group's keys of one scope (`g` the group key, `a` the admin key), merged
 * from every current admin's key file and the files this account opened
 * before (kept sealed, per account), so a file published from an older copy,
 * or the departure of a key's only publisher, can't lose a key.
 *
 * The search always names the admins (`no_admin_names` without a search when
 * none has a registered name) and keeps only their files. Each entry is
 * checked and kept whole. A failure is never reported as "no file".
 */
export async function loadGroupKeyUnion(
  groupIdInput: number | string,
  scope: GroupKeyScope,
  options: LoadGroupKeyUnionOptions
): Promise<GroupKeyUnionResult> {
  const groupId = Number(groupIdInput);
  if (!Number.isSafeInteger(groupId) || groupId <= 0)
    throw new TypeError('invalid group');
  const { account, cache } = options;
  const isCurrent = options.isCurrent ?? (() => true);
  const identifier = groupKeyFileIdentifier(groupId, scope);
  const base = {
    groupId,
    scope,
    entries: [] as GroupKeyUnionEntry[],
    collisions: [] as GroupKeyCollision[],
  };
  const gaveUp = (): GroupKeyUnionResult => ({
    ...base,
    status: 'network',
    aborted: true,
  });

  // The files this account opened before.
  const stored = await readStoredGroupKeyFiles(account, groupId, scope);
  if (!isCurrent()) return gaveUp();

  const openWithCache = async (
    meta: { publisher: string; identifier: string; publishedAt: number },
    getData: () => Promise<string | typeof TOO_LARGE | null>
  ): Promise<OpenedKeyFileOutcome | null> => {
    const cacheKey = `${account}|${meta.publisher}|${meta.identifier}|${meta.publishedAt}`;
    const cached = cache?.get(cacheKey);
    // A version too large to be a key file isn't downloaded again; it stays
    // a failed read, never "not in the file".
    if (cached) return cached.kind === 'too_large' ? null : cached;
    const data = await getData();
    if (data === TOO_LARGE) {
      if (isCurrent()) cache?.set(cacheKey, { kind: 'too_large' });
      return null;
    }
    if (!data) return null;
    const outcome = await openKeyFileData(data, meta);
    if (isCurrent()) cache?.set(cacheKey, outcome);
    return outcome;
  };

  const opened: { file: OpenedGroupKeyFile; data: string }[] = [];
  // Kept files that failed to open this time for another reason than not
  // being sealed for this account: kept as they are, so a passing failure
  // can't lose a key.
  const unopenedStored: StoredGroupKeyFile[] = [];
  const openStored = async () => {
    for (const file of stored) {
      const sameVersion = opened.some(
        (item) =>
          item.file.publisher === file.publisher &&
          item.file.identifier === file.identifier &&
          item.file.publishedAt === file.publishedAt
      );
      if (sameVersion || file.identifier !== identifier) continue;
      try {
        const meta = {
          publisher: file.publisher,
          identifier: file.identifier,
          publishedAt: file.publishedAt,
        };
        const outcome = await openWithCache(meta, async () => file.data);
        if (outcome?.kind === 'opened')
          opened.push({ file: outcome.file, data: outcome.data });
      } catch {
        unopenedStored.push(file);
      }
      if (!isCurrent()) return;
    }
  };

  const finish = async (
    status: GroupKeyUnionStatus,
    newest?: { publisher: string; publishedAt: number; memberCount?: number }
  ): Promise<GroupKeyUnionResult> => {
    await openStored();
    if (!isCurrent()) return gaveUp();
    const merged = mergeGroupKeyFiles(opened.map(({ file }) => file));
    const statusWithKept =
      status === 'no_file' && merged.entries.length > 0 ? 'ok' : status;
    const newestKept = [...opened].sort(
      (a, b) => b.file.publishedAt - a.file.publishedAt
    )[0]?.file;
    // A load that couldn't check names only the newest current admin's file
    // it saw (none when the admin list or the search failed), never a kept
    // file: the loads before saw the kept files too, so none is a newer key
    // file than they saw.
    const described = newest ?? (status === 'network' ? undefined : newestKept);
    // Keep, sealed, the files no newer file covers. A file too large to keep
    // covers nothing: the older files holding its keys stay kept.
    const keep = filesToKeep(
      opened
        .filter(({ data }) => data.length <= KEPT_KEY_FILE_MAX_CHARS)
        .map(({ file }) => file)
    );
    const keepFiles: StoredGroupKeyFile[] = keep.map((file) => ({
      publisher: file.publisher,
      identifier: file.identifier,
      publishedAt: file.publishedAt,
      data: opened.find((item) => item.file === file)?.data ?? '',
    }));
    keepFiles.push(...unopenedStored);
    if (keepFiles.length > 0)
      await keepStoredGroupKeyFiles(account, groupId, scope, keepFiles).catch(
        () => undefined
      );
    if (!isCurrent()) return gaveUp();
    return {
      ...base,
      status: statusWithKept,
      entries: merged.entries,
      collisions: merged.collisions,
      ...(described
        ? {
            newestPublishedAt: described.publishedAt,
            publisher: described.publisher,
            ...(typeof described.memberCount === 'number'
              ? { memberCount: described.memberCount }
              : {}),
          }
        : {}),
      ...(newestEntryRecipients(merged.entries)
        ? { recipients: newestEntryRecipients(merged.entries) }
        : {}),
    };
  };

  const names = await fetchGroupAdminNames(groupId);
  if (!isCurrent()) return gaveUp();
  if (names === null) return finish('network');

  let publishes: Record<string, unknown>[] | NoAdminNames;
  try {
    publishes = await withTimeout(KEY_FILE_SEARCH_TIMEOUT_MS, (signal) =>
      searchGroupKeyFiles(names, String(groupId), scope, signal)
    );
  } catch {
    return isCurrent() ? finish('network') : gaveUp();
  }
  if (!isCurrent()) return gaveUp();
  if (isNoAdminNames(publishes)) return finish('no_admin_names');
  if (publishes.length === 0) return finish('no_file');

  // Every current admin's file, newest first; the newest decides coverage.
  let newestStatus: GroupKeyUnionStatus | null = null;
  let newest:
    | { publisher: string; publishedAt: number; memberCount?: number }
    | undefined;
  for (const publish of publishes) {
    const meta = {
      publisher: String(publish.name),
      identifier,
      publishedAt: publishTimeOf(publish),
    };
    // A version kept here already isn't downloaded again.
    const keptCopy = stored.find(
      (file) =>
        file.publisher === meta.publisher &&
        file.identifier === identifier &&
        file.publishedAt === meta.publishedAt
    );
    let outcome: OpenedKeyFileOutcome | null = null;
    try {
      outcome = await openWithCache(meta, async () => {
        if (keptCopy) return keptCopy.data;
        // Too large to be a key file: not read past the limit (a failed
        // read, never "not in the file").
        return fetchWithTimeout(
          `${getBaseApiReact()}/arbitrary/DOCUMENT_PRIVATE/${encodeURIComponent(meta.publisher)}/${encodeURIComponent(identifier)}?encoding=base64&rebuild=true`,
          KEY_FILE_FETCH_TIMEOUT_MS,
          async (response) => (response.ok ? readKeyFileText(response) : null)
        );
      });
    } catch {
      outcome = null;
    }
    if (!isCurrent()) return gaveUp();
    if (outcome?.kind === 'opened')
      opened.push({ file: outcome.file, data: outcome.data });
    if (newestStatus === null) {
      newestStatus =
        outcome === null
          ? 'network'
          : outcome.kind === 'opened'
            ? 'ok'
            : 'not_in_file';
      newest =
        outcome?.kind === 'opened'
          ? {
              publisher: meta.publisher,
              publishedAt: meta.publishedAt,
              ...(typeof outcome.file.memberCount === 'number'
                ? { memberCount: outcome.file.memberCount }
                : {}),
            }
          : { publisher: meta.publisher, publishedAt: meta.publishedAt };
    }
  }
  return finish(newestStatus ?? 'network', newest);
}
