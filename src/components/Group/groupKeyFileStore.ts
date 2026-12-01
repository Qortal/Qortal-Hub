import { getBaseApiReact } from '../../App';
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
 * above the first limit isn't kept (its keys still come from the download).
 * A write that would take one account's store above the second first makes
 * room by dropping the kept files of groups Core says the account isn't in,
 * oldest first; if that isn't enough, or Core can't say, it is skipped.
 */
export const KEPT_KEY_FILE_MAX_CHARS = 256 * 1024;
export const KEPT_KEY_FILES_MAX_CHARS = 1024 * 1024;

const MEMBER_GROUPS_TIMEOUT_MS = 20_000;

/**
 * The groups Core lists the account as a member of, or null when Core didn't
 * answer, or answered with anything but a list of groups: then nothing is
 * dropped.
 */
export type ReadMemberGroups = (account: string) => Promise<Set<number> | null>;

export const readMemberGroupsFromCore: ReadMemberGroups = async (account) => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), MEMBER_GROUPS_TIMEOUT_MS);
  try {
    const response = await fetch(
      `${getBaseApiReact()}/groups/member/${encodeURIComponent(account)}`,
      { signal: controller.signal }
    );
    if (!response?.ok) return null;
    const groups = await response.json();
    if (!Array.isArray(groups)) return null;
    const ids = new Set<number>();
    for (const group of groups) {
      const groupId = Number(group?.groupId);
      if (!Number.isSafeInteger(groupId) || groupId < 0) return null;
      ids.add(groupId);
    }
    return ids;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
};

/**
 * After a full store couldn't make room (every kept file belongs to a group
 * the account is in), the same write (the same lists kept, the same list
 * added) skips Core's list this long instead of asking it again on every
 * load.
 */
export const KEPT_KEY_FILES_NO_ROOM_MS = 10 * 60_000;
const noRoomAt = new Map<string, number>();

const storageKey = (account: string) => `group-key-files-${account}`;
const groupOfSlot = (slot: string) => Number(slot.split(':')[0]);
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

/**
 * Drops, oldest first, the kept files of groups `memberOf` doesn't list,
 * until the store fits. Answers whether it fits; `all` is changed only then.
 */
const makeRoom = (
  all: StoredByGroup,
  keepSlot: string,
  memberOf: Set<number>
): boolean => {
  const newestOf = (files: unknown) =>
    Array.isArray(files)
      ? Math.max(
          0,
          ...files.map((file) =>
            Number.isFinite(file?.publishedAt) ? file.publishedAt : 0
          )
        )
      : 0;
  const candidates = Object.keys(all)
    .filter((slot) => {
      const groupId = groupOfSlot(slot);
      return (
        slot !== keepSlot &&
        Number.isSafeInteger(groupId) &&
        !memberOf.has(groupId)
      );
    })
    .sort((a, b) => newestOf(all[a]) - newestOf(all[b]));
  const trial = { ...all };
  for (const slot of candidates) {
    if (JSON.stringify(trial).length <= KEPT_KEY_FILES_MAX_CHARS) break;
    delete trial[slot];
  }
  if (JSON.stringify(trial).length > KEPT_KEY_FILES_MAX_CHARS) return false;
  for (const slot of Object.keys(all)) if (!(slot in trial)) delete all[slot];
  return true;
};

/**
 * Replaces the files kept for this group and scope. Nothing is ever dropped
 * because an account left a group (it may come back, or a short list may be
 * a passing error); only a full store drops the files of groups a successful
 * read of Core's list says the account isn't in.
 */
export function keepStoredGroupKeyFiles(
  account: string,
  groupId: number,
  scope: GroupKeyScope,
  files: StoredGroupKeyFile[],
  options: { readMemberGroups?: ReadMemberGroups } = {}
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
      if (JSON.stringify(all).length > KEPT_KEY_FILES_MAX_CHARS) {
        const attempt = `${account}|${Object.keys(all).sort().join(',')}`;
        const lastNoRoom = noRoomAt.get(attempt);
        if (
          lastNoRoom !== undefined &&
          Date.now() - lastNoRoom < KEPT_KEY_FILES_NO_ROOM_MS
        )
          return;
        const read = options.readMemberGroups ?? readMemberGroupsFromCore;
        const memberOf = await read(account).catch(() => null);
        // Core didn't answer: asked again next time.
        if (!memberOf) return;
        if (!makeRoom(all, slot, memberOf)) {
          if (noRoomAt.size >= 256) noRoomAt.clear();
          noRoomAt.set(attempt, Date.now());
          return;
        }
      }
      await storeData(storageKey(account), all);
    });
  writeChains.set(account, next);
  const forget = () => {
    if (writeChains.get(account) === next) writeChains.delete(account);
  };
  next.then(forget, forget);
  return next.then(() => undefined);
}
