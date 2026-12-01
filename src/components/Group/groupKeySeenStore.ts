import { getData, storeData } from '../../utils/chromeStorage';
import {
  readMemberGroupsFromCore,
  type ReadMemberGroups,
} from './groupKeyFileStore';
import type { GroupKeyScope } from './groupKeyUnion';

/**
 * The group keys this Hub has seen, per account, group and list (`g`, `a`):
 * each key's fingerprint, the load that first brought it here, and the
 * publish time of the file that brought it (the earliest of that load's
 * files holding it). Never a key, only its fingerprint. Kept on this PC
 * only, in the same storage as the kept key files (`groupKeyFileStore.ts`),
 * and like them not cleared on sign-out: what this Hub knew stays known.
 *
 * "When" is a count of the loads that brought a new key, per list, not a
 * clock: a clock that jumps (a wrong time set, then corrected) can't make an
 * old key look new. Every key a load brings first gets that load's number,
 * so keys first seen together (a Hub's first load, or the first load after
 * this record was added, where kept and current files are read at once) are
 * never "after" one another.
 *
 * The sending-key rule (`chatSendingKey` in groupKeyUnion.ts) uses it: a
 * current admin's key ends the wait that a former admin's kept file causes
 * only when this Hub first saw it after the kept key, in a file published
 * after the kept file, so a key this Hub already knew, sent again, never
 * ends it, nor an older file that reaches this Hub late. A key that has a
 * number keeps it, and its first file's time, for as long as its list is
 * kept: forgotten, it would count as new when sent again. A load whose new
 * keys can't all be kept records none of them and gives them no number, so
 * they end no wait (the rule's safe way).
 *
 * A key's first file's time is set once, with its number, and never
 * changed or filled in later. A key without one (recorded before this time
 * was kept, or its first files' times weren't known) ends no wait.
 */

type SeenList = {
  /** The number the next load that brings a new key gives its keys. */
  next: number;
  /** Fingerprint → the number of the load that first brought it. */
  seen: Record<string, number>;
  /**
   * Fingerprint → the publish time (ms) of the file that first brought it
   * here: of the files holding it in that load, the earliest. Absent for a
   * key whose time isn't known (recorded before it was kept, or not given).
   */
  published?: Record<string, number>;
  /**
   * When the list last took a new key (ms, this PC's clock): only the order
   * in which a full record drops the lists of groups the account isn't in.
   */
  at?: number;
};

type SeenByList = Record<string, SeenList>;

/**
 * At most this many keys are remembered per list: more than every kept key
 * file of an account together can hold (1 MiB of sealed files, about 11,000
 * keys), with room for the current admins' files. A load whose new keys
 * would take a list above it records none of them.
 */
export const SEEN_GROUP_KEYS_PER_LIST = 16_384;
/**
 * One account's whole record (characters of JSON). It shares the browser
 * storage that holds the account itself. A write above it first drops the
 * records of groups a successful read of Core's list says the account isn't
 * in, oldest first, never the list being written; if that isn't enough, or
 * Core can't say, the write is skipped and the load's new keys get no
 * number.
 */
export const SEEN_GROUP_KEYS_MAX_CHARS = 1024 * 1024;
/**
 * After a full record couldn't make room (every list belongs to a group the
 * account is in), a write with the same lists skips Core's list this long
 * instead of asking it again on every load.
 */
export const SEEN_GROUP_KEYS_NO_ROOM_MS = 10 * 60_000;
const noRoomAt = new Map<string, number>();

const FINGERPRINT = /^[0-9a-f]{16}$/;

const storageKey = (account: string) => `group-key-seen-${account}`;
const listSlot = (groupId: number, scope: GroupKeyScope) =>
  `${groupId}:${scope}`;
const groupOfSlot = (slot: string) => Number(slot.split(':')[0]);

const isCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
/** A publish time in ms (0 is what an unknown time reads as). */
const isTime = isCount;

/** A stored list, its malformed parts left out. */
const readList = (value: unknown): SeenList => {
  const list = value as Partial<SeenList> | null;
  const seen: Record<string, number> = {};
  if (
    list &&
    typeof list === 'object' &&
    list.seen &&
    typeof list.seen === 'object' &&
    !Array.isArray(list.seen)
  )
    for (const [fingerprint, count] of Object.entries(list.seen))
      if (FINGERPRINT.test(fingerprint) && isCount(count))
        seen[fingerprint] = count;
  const published: Record<string, number> = {};
  if (
    list &&
    typeof list === 'object' &&
    list.published &&
    typeof list.published === 'object' &&
    !Array.isArray(list.published)
  )
    for (const [fingerprint, time] of Object.entries(list.published))
      if (FINGERPRINT.test(fingerprint) && fingerprint in seen && isTime(time))
        published[fingerprint] = time;
  const highest = Math.max(0, ...Object.values(seen));
  // The next number is always above every number given out.
  const next =
    list && isCount(list.next) && list.next > highest ? list.next : highest + 1;
  const at =
    list && typeof list.at === 'number' && Number.isFinite(list.at)
      ? list.at
      : undefined;
  return {
    next,
    seen,
    ...(Object.keys(published).length > 0 ? { published } : {}),
    ...(at !== undefined ? { at } : {}),
  };
};

const readAll = async (account: string): Promise<SeenByList> => {
  const stored = await getData<SeenByList>(storageKey(account)).catch(
    () => null
  );
  return stored && typeof stored === 'object' && !Array.isArray(stored)
    ? stored
    : {};
};

/** Characters one list takes in the record's JSON, its comma included. */
const sizeOf = (all: SeenByList, slot: string) =>
  JSON.stringify(slot).length +
  1 +
  JSON.stringify(all[slot] ?? null).length +
  1;

/**
 * Drops, oldest first, the lists of groups `memberOf` doesn't list (never
 * `keepSlot`), until the record fits. Answers whether it fits; `all` is
 * changed only then.
 */
const makeRoom = (
  all: SeenByList,
  keepSlot: string,
  memberOf: Set<number>
): boolean => {
  const at = (slot: string) => {
    const value = (all[slot] as Partial<SeenList> | null)?.at;
    return typeof value === 'number' && Number.isFinite(value) ? value : 0;
  };
  const candidates = Object.keys(all)
    .filter((slot) => {
      const groupId = groupOfSlot(slot);
      return (
        slot !== keepSlot &&
        Number.isSafeInteger(groupId) &&
        !memberOf.has(groupId)
      );
    })
    .sort((a, b) => at(a) - at(b));
  let size = JSON.stringify(all).length;
  const drop: string[] = [];
  for (const slot of candidates) {
    if (size <= SEEN_GROUP_KEYS_MAX_CHARS) break;
    size -= sizeOf(all, slot);
    drop.push(slot);
  }
  const trial = { ...all };
  for (const slot of drop) delete trial[slot];
  if (JSON.stringify(trial).length > SEEN_GROUP_KEYS_MAX_CHARS) return false;
  for (const slot of drop) delete all[slot];
  return true;
};

// Records for one account go one after another, so lists loading at the same
// time (chat, a Q-App, a publish) never overwrite each other's keys.
const chains = new Map<string, Promise<unknown>>();

/** When this Hub first saw a key. */
export type SeenGroupKey = {
  /** The number of the load that first brought it (a count, not a time). */
  load: number;
  /**
   * The publish time (ms) of the file that first brought it: of the files
   * holding it in that load, the earliest. Absent when not known.
   */
  publishedAt?: number;
};

/**
 * Records the keys one load of a list holds, and answers when this Hub first
 * saw each. The keys the load brings first all get one new number, or, when
 * they can't all be kept (the list or the account's record is full, or the
 * write failed), none: such a key is left out of the answer.
 *
 * `publishedAt`: for each key of the load, the publish time of the earliest
 * file of this load holding it. Kept only for the keys this load brings
 * first; a key already known keeps what it had (a time, or none).
 */
export function noteSeenGroupKeys(
  account: string,
  groupId: number,
  scope: GroupKeyScope,
  fingerprints: string[],
  options: {
    readMemberGroups?: ReadMemberGroups;
    publishedAt?: ReadonlyMap<string, number>;
  } = {}
): Promise<Map<string, SeenGroupKey>> {
  if (!account) return Promise.resolve(new Map());
  const previous = chains.get(account) ?? Promise.resolve();
  const next = previous
    .catch(() => undefined)
    .then(async () => {
      const all = await readAll(account);
      const slot = listSlot(groupId, scope);
      const list = readList(all[slot]);
      const inLoad = [
        ...new Set(fingerprints.filter((item) => FINGERPRINT.test(item))),
      ];
      const answerWith = (
        numbered: Record<string, number>,
        times: Record<string, number> = {}
      ) => {
        const answer = new Map<string, SeenGroupKey>();
        for (const item of inLoad)
          if (item in numbered)
            answer.set(item, {
              load: numbered[item],
              ...(item in times ? { publishedAt: times[item] } : {}),
            });
        return answer;
      };
      const known = { ...list.seen };
      const knownTimes = { ...list.published };
      const brought = inLoad.filter((item) => !(item in list.seen));
      if (brought.length === 0) return answerWith(known, knownTimes);
      if (
        Object.keys(list.seen).length + brought.length >
        SEEN_GROUP_KEYS_PER_LIST
      ) {
        console.warn(`Group ${groupId}: too many keys seen to remember`);
        return answerWith(known, knownTimes);
      }
      const published = { ...list.published };
      for (const item of brought) {
        list.seen[item] = list.next;
        const time = options.publishedAt?.get(item);
        if (isTime(time)) published[item] = time;
      }
      if (Object.keys(published).length > 0) list.published = published;
      list.next += 1;
      list.at = Date.now();
      all[slot] = list;
      if (JSON.stringify(all).length > SEEN_GROUP_KEYS_MAX_CHARS) {
        const full = () => {
          console.warn(`Group ${groupId}: the record of keys seen is full`);
          return answerWith(known, knownTimes);
        };
        const attempt = `${account}|${Object.keys(all).sort().join(',')}`;
        const lastNoRoom = noRoomAt.get(attempt);
        if (
          lastNoRoom !== undefined &&
          Date.now() - lastNoRoom < SEEN_GROUP_KEYS_NO_ROOM_MS
        )
          return full();
        const read = options.readMemberGroups ?? readMemberGroupsFromCore;
        const memberOf = await read(account).catch(() => null);
        // Core didn't answer: asked again next time.
        if (!memberOf) return full();
        if (!makeRoom(all, slot, memberOf)) {
          if (noRoomAt.size >= 256) noRoomAt.clear();
          noRoomAt.set(attempt, Date.now());
          return full();
        }
      }
      try {
        await storeData(storageKey(account), all);
      } catch {
        return answerWith(known, knownTimes);
      }
      return answerWith(list.seen, list.published);
    });
  chains.set(account, next);
  const forget = () => {
    if (chains.get(account) === next) chains.delete(account);
  };
  next.then(forget, forget);
  return next;
}
