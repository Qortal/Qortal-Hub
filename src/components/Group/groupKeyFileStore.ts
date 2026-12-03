import { getData, storeData } from '../../utils/chromeStorage';
import type { GroupKeyScope } from './groupKeyUnion';

/**
 * The key files this account opened before, kept as they were downloaded:
 * sealed for their recipients, so nothing here can be read without the
 * account's own key. They let a key survive its publisher stopping being an
 * admin (whose file the search no longer finds).
 */
export type StoredGroupKeyFile = {
  publisher: string;
  identifier: string;
  publishedAt: number;
  /** The key file as QDN serves it (base64), still sealed. */
  data: string;
};

type StoredByGroup = Record<string, StoredGroupKeyFile[]>;

/**
 * Size limits (characters of JSON) for what is kept. The store shares the
 * browser storage that holds the account itself, so it stays small: a file
 * above the first limit isn't kept (its keys still come from the download),
 * and a write that would take one account's store above the second is
 * skipped.
 */
export const KEPT_KEY_FILE_MAX_CHARS = 256 * 1024;
export const KEPT_KEY_FILES_MAX_CHARS = 1024 * 1024;

const storageKey = (account: string) => `group-key-files-${account}`;
const groupSlot = (groupId: number, scope: GroupKeyScope) =>
  `${groupId}:${scope}`;

const isStoredFile = (value: unknown): value is StoredGroupKeyFile => {
  const file = value as StoredGroupKeyFile | null;
  return (
    !!file &&
    typeof file === 'object' &&
    typeof file.publisher === 'string' &&
    file.publisher.length > 0 &&
    typeof file.identifier === 'string' &&
    typeof file.data === 'string' &&
    file.data.length > 0 &&
    typeof file.publishedAt === 'number' &&
    Number.isFinite(file.publishedAt)
  );
};

const readAll = async (account: string): Promise<StoredByGroup> => {
  const stored = await getData<StoredByGroup>(storageKey(account)).catch(
    () => null
  );
  return stored && typeof stored === 'object' && !Array.isArray(stored)
    ? stored
    : {};
};

/** The files kept for this group and scope (none when nothing is stored). */
export async function readStoredGroupKeyFiles(
  account: string,
  groupId: number,
  scope: GroupKeyScope
): Promise<StoredGroupKeyFile[]> {
  if (!account) return [];
  const files = (await readAll(account))[groupSlot(groupId, scope)];
  return Array.isArray(files) ? files.filter(isStoredFile) : [];
}

// Writes for one account go one after another, so groups loading at the same
// time don't overwrite each other's files.
const writeChains = new Map<string, Promise<unknown>>();

/** Replaces the files kept for this group and scope. */
export function keepStoredGroupKeyFiles(
  account: string,
  groupId: number,
  scope: GroupKeyScope,
  files: StoredGroupKeyFile[]
): Promise<void> {
  if (!account) return Promise.resolve();
  const previous = writeChains.get(account) ?? Promise.resolve();
  const next = previous
    .catch(() => undefined)
    .then(async () => {
      const all = await readAll(account);
      const slot = groupSlot(groupId, scope);
      const kept = files
        .filter(
          (file) =>
            isStoredFile(file) && file.data.length <= KEPT_KEY_FILE_MAX_CHARS
        )
        .map((file) => ({
          publisher: file.publisher,
          identifier: file.identifier,
          publishedAt: file.publishedAt,
          data: file.data,
        }));
      const before = JSON.stringify(all[slot] ?? []);
      if (before === JSON.stringify(kept)) return;
      if (kept.length > 0) all[slot] = kept;
      else delete all[slot];
      if (JSON.stringify(all).length > KEPT_KEY_FILES_MAX_CHARS) return;
      await storeData(storageKey(account), all);
    });
  writeChains.set(account, next);
  const forget = () => {
    if (writeChains.get(account) === next) writeChains.delete(account);
  };
  next.then(forget, forget);
  return next.then(() => undefined);
}
