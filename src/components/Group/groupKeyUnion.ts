import {
  groupKeyFromEntry,
  keyFingerprint,
  validGroupKeyEntries,
  type GroupKeyEntry,
} from '../../../electron/src/reticulum-e2e';

/**
 * Merging a group's key files into one key list.
 *
 * A group's key (`symmetric-qchat-group-<id>`, scope `g`) and its admin key
 * (`admins-symmetric-qchat-group-<id>`, scope `a`) are published by its
 * admins as key files. Several admins may each have published one, and an
 * older Hub may publish a file from an older copy, so no single file is
 * complete. Every file that opens for this account is merged: each valid
 * entry is kept whole (a 2024 entry's `nonce`, a newer entry's `recipients`),
 * and entries are told apart by their number and their key's fingerprint, so
 * two different keys published under one number are both kept (and reported).
 */

export type GroupKeyScope = 'g' | 'a';

/** A key file this account opened: its keys and where it came from. */
export type OpenedGroupKeyFile = {
  /** The registered name it was published under. */
  publisher: string;
  identifier: string;
  /** Its publish time (updated, else created), in ms. */
  publishedAt: number;
  /** How many accounts it was sealed for. */
  memberCount?: number;
  /** The opened key list: `{ "<number>": { messageKey, ... } }`. */
  keys: unknown;
  /**
   * Published by a current admin (found by this load's search), not only
   * kept from an earlier load.
   */
  current?: boolean;
};

/** One key file a key was found in. */
export type GroupKeyHolder = {
  publisher: string;
  /** The file's publish time (ms). */
  publishedAt: number;
  /** A current admin's file (found by this load's search), not a kept one. */
  current: boolean;
};

export type GroupKeyUnionEntry = {
  keyNumber: number;
  /** 16 hex characters: `keyFingerprint` of the key bytes. */
  fingerprint: string;
  /**
   * The entry for reading, extra fields included: a current admin's newest
   * copy, with fields it lacks filled in from that key's other current copies
   * (or, for a key no current admin's file holds, from its kept copies).
   */
  entry: GroupKeyEntry;
  /**
   * The entry exactly as the newest current admin's file holds it (for a key
   * no current file holds, as the newest kept file does): what a new key file
   * carries over, so the file every older Hub reads keeps each key as it
   * already reads it.
   */
  published?: GroupKeyEntry;
  /** The newest file it was found in (a current admin's, when one holds it). */
  publisher: string;
  publishedAt: number;
  /**
   * A current admin's file holds it. Only such a key seals new data: one
   * known only from kept files (a former admin's) opens data and is carried
   * into the next key file, never used to seal.
   */
  current: boolean;
  /**
   * Every file this key was found in, newest first (set by
   * `mergeGroupKeyFiles`). Without it, the key counts as found only in the
   * file `publisher`, `publishedAt` and `current` name.
   */
  heldIn?: GroupKeyHolder[];
  /**
   * When this Hub first saw this key (by fingerprint) for this account and
   * list: the number of the load that first brought it (a count, not a
   * time; groupKeySeenStore.ts). Keys first seen in one load share it.
   * Unknown (absent) when the load couldn't record it: such a key never
   * ends a wait (`chatSendingKey`).
   */
  firstSeen?: number;
  /**
   * The publish time (ms) of the file that first brought this key to this
   * Hub: of the files holding it in that load, the earliest
   * (groupKeySeenStore.ts). Set once, never changed by later files.
   * Unknown (absent) when not recorded: such a key never ends a wait.
   */
  firstPublishedAt?: number;
};

export type GroupKeyCollision = {
  keyNumber: number;
  fingerprints: string[];
};

export type MergedGroupKeys = {
  /** Highest number first; one number's keys newest file first. */
  entries: GroupKeyUnionEntry[];
  collisions: GroupKeyCollision[];
};

const newestFirst = (a: OpenedGroupKeyFile, b: OpenedGroupKeyFile) =>
  (Number.isFinite(b.publishedAt) ? b.publishedAt : 0) -
  (Number.isFinite(a.publishedAt) ? a.publishedAt : 0);

/** The (number, fingerprint) pairs a file holds, valid entries only. */
const fileEntries = (file: OpenedGroupKeyFile, onInvalid?: () => void) => {
  const valid = validGroupKeyEntries(file.keys, onInvalid);
  const out: { id: string; keyNumber: number; fingerprint: string }[] = [];
  for (const number of Object.keys(valid)) {
    const key = groupKeyFromEntry(valid[number]);
    if (!key) continue;
    const fingerprint = keyFingerprint(key);
    key.fill(0);
    out.push({
      id: `${number}:${fingerprint}`,
      keyNumber: Number(number),
      fingerprint,
    });
  }
  return { valid, out };
};

type EntryCopy = {
  entry: GroupKeyEntry;
  publisher: string;
  publishedAt: number;
  current: boolean;
};

/**
 * One key list from every file given. For one key found in several files,
 * the newest current admin's copy is kept, with any field it lacks filled in
 * from that key's older current copies (a newer file made by an older Hub may
 * have left out a `nonce`). A copy known only from a kept file (a former
 * admin's) never adds to or changes a key a current admin's file holds; it is
 * used only for a key no current file holds. Invalid entries are left out
 * (`validGroupKeyEntries` logs them).
 */
export function mergeGroupKeyFiles(
  files: OpenedGroupKeyFile[]
): MergedGroupKeys {
  const byId = new Map<
    string,
    { keyNumber: number; fingerprint: string; copies: EntryCopy[] }
  >();
  for (const file of [...files].sort(newestFirst)) {
    const { valid, out } = fileEntries(file);
    for (const { id, keyNumber, fingerprint } of out) {
      const known = byId.get(id) ?? { keyNumber, fingerprint, copies: [] };
      known.copies.push({
        entry: valid[String(keyNumber)],
        publisher: file.publisher,
        publishedAt: file.publishedAt,
        current: file.current === true,
      });
      byId.set(id, known);
    }
  }

  const merged: GroupKeyUnionEntry[] = [];
  for (const { keyNumber, fingerprint, copies } of byId.values()) {
    const currentCopies = copies.filter((copy) => copy.current);
    // Newest first already: the copies this key is read from.
    const from = currentCopies.length > 0 ? currentCopies : copies;
    const entry: GroupKeyEntry = { ...from[0].entry };
    for (const copy of from.slice(1)) {
      for (const field of Object.keys(copy.entry)) {
        if (!(field in entry)) entry[field] = copy.entry[field];
      }
    }
    merged.push({
      keyNumber,
      fingerprint,
      entry,
      published: { ...from[0].entry },
      publisher: from[0].publisher,
      publishedAt: from[0].publishedAt,
      current: currentCopies.length > 0,
      heldIn: copies.map((copy) => ({
        publisher: copy.publisher,
        publishedAt: copy.publishedAt,
        current: copy.current,
      })),
    });
  }

  const entries = merged.sort(
    (a, b) => b.keyNumber - a.keyNumber || b.publishedAt - a.publishedAt
  );
  const fingerprintsByNumber = new Map<number, string[]>();
  for (const entry of entries) {
    const list = fingerprintsByNumber.get(entry.keyNumber) ?? [];
    list.push(entry.fingerprint);
    fingerprintsByNumber.set(entry.keyNumber, list);
  }
  const collisions = [...fingerprintsByNumber.entries()]
    .filter(([, fingerprints]) => fingerprints.length > 1)
    .map(([keyNumber, fingerprints]) => ({ keyNumber, fingerprints }));
  return { entries, collisions };
}

/**
 * Fields that matter for opening data. `recipients` doesn't: only the newest
 * key's list is ever compared, and a new key file carries earlier keys
 * without theirs.
 */
const keptFields = (entry: GroupKeyEntry) =>
  Object.keys(entry).filter((field) => field !== 'recipients');

/**
 * The files worth keeping so that no key is lost: newest first, a file is
 * kept when it holds a key no newer kept file holds, or a field of an entry
 * (a 2024 `nonce`) that the newer copies of that key lack. At most `limit`
 * files.
 */
export function filesToKeep<T extends OpenedGroupKeyFile>(
  files: T[],
  limit = 8
): T[] {
  const held = new Map<string, Set<string>>();
  const kept: T[] = [];
  for (const file of [...files].sort(newestFirst)) {
    const { valid, out } = fileEntries(file, () => undefined);
    const adds = out.filter(({ id, keyNumber }) => {
      const fields = held.get(id);
      return (
        !fields ||
        keptFields(valid[String(keyNumber)]).some((field) => !fields.has(field))
      );
    });
    if (adds.length === 0) continue;
    for (const { id, keyNumber } of out) {
      const fields = held.get(id) ?? new Set<string>();
      for (const field of keptFields(valid[String(keyNumber)]))
        fields.add(field);
      held.set(id, fields);
    }
    kept.push(file);
    if (kept.length >= limit) break;
  }
  return kept;
}

/**
 * The highest-numbered entry a current admin's file holds (for one number,
 * the newest file's): the key Q-Apps' `ENCRYPT_QORTAL_GROUP_DATA` seals with,
 * and chat's unless a former admin's kept key withholds it
 * (`chatSendingKey`). Undefined when no current admin's file was opened.
 */
export function sendingEntry(
  entries: GroupKeyUnionEntry[]
): GroupKeyUnionEntry | undefined {
  return entries.find((item) => item.current === true);
}

const holdersOf = (item: GroupKeyUnionEntry): GroupKeyHolder[] =>
  Array.isArray(item.heldIn) && item.heldIn.length > 0
    ? item.heldIn
    : [
        {
          publisher: item.publisher,
          publishedAt: item.publishedAt,
          current: item.current === true,
        },
      ];

const timeOf = (value: number) => (Number.isFinite(value) ? value : 0);

/** When this Hub first saw a key, or undefined when that isn't known. */
const seenAt = (item: GroupKeyUnionEntry | undefined) =>
  typeof item?.firstSeen === 'number' && Number.isFinite(item.firstSeen)
    ? item.firstSeen
    : undefined;

/**
 * The publish time of the file that first brought a key here, or undefined
 * when that isn't known.
 */
const firstFileAt = (item: GroupKeyUnionEntry) =>
  typeof item.firstPublishedAt === 'number' &&
  Number.isFinite(item.firstPublishedAt)
    ? item.firstPublishedAt
    : undefined;

export type ChatSendingKey = {
  /** The entry that seals new chat data (none while `withheld`). */
  entry?: GroupKeyUnionEntry;
  /**
   * A key only a former admin's kept file holds is above every current
   * admin's key (or, first seen here after it, has the highest current
   * key's number), and no current admin's newer key has ended the wait.
   */
  withheld: boolean;
};

/**
 * The key that seals new chat data.
 *
 * - Withholding keys: keys only kept files hold (no current admin's file)
 *   that are numbered above every key a current admin's file holds, or that
 *   have the number of the highest current key (`sendingEntry`'s) and were
 *   first seen on this Hub after it; every kept key when no current admin's
 *   file holds any key. Withholding files: the kept files that hold one.
 * - None: the highest key a current admin's file holds (`sendingEntry`).
 * - Otherwise a current admin's key ends the wait when no withholding file
 *   holds that key (by fingerprint, whatever its number), a current admin's
 *   file published after every withholding file holds it (the same time
 *   doesn't), this Hub first saw it after it first saw every withholding
 *   key (`firstSeen`; the same load doesn't), and the file that first
 *   brought it here was published after every withholding file
 *   (`firstPublishedAt`; the same time doesn't). The highest-numbered such
 *   key seals. With no such key, nothing seals (`withheld`). So a key this
 *   Hub already knew when the kept key came, sent again, never ends it,
 *   whether or not the kept file holds it; nor does a key that first reached
 *   this Hub after the kept key but in an older file (an admin who is an
 *   admin again bringing a file made before the kept one), when a newer
 *   file sends it again. Only the files a load read count: an older file
 *   this Hub didn't read in the load that first brought the key (a failed
 *   download, a file not sealed for this account, a version replaced by a
 *   newer one under the same name) gives that key no earlier time.
 * - Where a first sighting or its file's time isn't known (the record
 *   couldn't take the key, or it was recorded before the time was kept),
 *   the rule is taken the safe way: such a key ends nothing, a kept key
 *   under the highest current key's number withholds, and while a
 *   withholding key's sighting or a withholding file's time isn't known,
 *   nothing ends the wait.
 * - A current admin's file holding a withholding file's top key itself makes
 *   that key current (no file withholds then), so it seals.
 *
 * Q-Apps' `ENCRYPT_QORTAL_GROUP_DATA` keeps `sendingEntry`.
 */
export function chatSendingKey(entries: GroupKeyUnionEntry[]): ChatSendingKey {
  let highestCurrent: number | undefined;
  for (const item of entries) {
    if (item.current === true)
      highestCurrent = Math.max(highestCurrent ?? 0, item.keyNumber);
  }
  // The highest current key: the one `sendingEntry` gives for that number.
  const top = entries.find(
    (item) => item.current === true && item.keyNumber === highestCurrent
  );
  const topSeen = seenAt(top);
  const withholds = (item: GroupKeyUnionEntry) => {
    if (item.current === true) return false;
    if (highestCurrent === undefined || item.keyNumber > highestCurrent)
      return true;
    if (item.keyNumber !== highestCurrent) return false;
    const seen = seenAt(item);
    return seen === undefined || topSeen === undefined || seen > topSeen;
  };
  const withholdingKeys = entries.filter(withholds);
  if (withholdingKeys.length === 0)
    return { entry: sendingEntry(entries), withheld: false };
  // The withholding files: their times and the keys they hold.
  const filesOf = (item: GroupKeyUnionEntry) =>
    holdersOf(item)
      .filter((holder) => holder.current !== true)
      .map((holder) => `${holder.publisher}\u0000${holder.publishedAt}`);
  const withholdingFiles = new Set(withholdingKeys.flatMap(filesOf));
  const times = new Map<string, number>();
  const fingerprints = new Set<string>();
  for (const item of entries) {
    for (const holder of holdersOf(item)) {
      if (holder.current === true) continue;
      const id = `${holder.publisher}\u0000${holder.publishedAt}`;
      if (!withholdingFiles.has(id)) continue;
      times.set(id, timeOf(holder.publishedAt));
      fingerprints.add(item.fingerprint);
    }
  }
  // A withholding file whose time isn't known (kept as 0) can't be shown to
  // be older than any current admin's file: nothing ends the wait then.
  if ([...times.values()].some((time) => !(time > 0)))
    return { withheld: true };
  const latest = Math.max(...times.values());
  // When this Hub first saw the last of the withholding keys (unknown if
  // any of them isn't known: then nothing ends the wait).
  const sightings = withholdingKeys.map(seenAt);
  const since = sightings.some((seen) => seen === undefined)
    ? undefined
    : Math.max(...(sightings as number[]));
  let ending: GroupKeyUnionEntry | undefined;
  for (const item of entries) {
    if (item.current !== true) continue;
    if (fingerprints.has(item.fingerprint)) continue;
    if (
      !holdersOf(item).some(
        (holder) =>
          holder.current === true && timeOf(holder.publishedAt) > latest
      )
    )
      continue;
    const seen = seenAt(item);
    if (since === undefined || seen === undefined || seen <= since) continue;
    // The file that first brought it here, after every withholding file.
    const firstFile = firstFileAt(item);
    if (firstFile === undefined || firstFile <= latest) continue;
    if (!ending || item.keyNumber > ending.keyNumber) ending = item;
  }
  return ending ? { entry: ending, withheld: false } : { withheld: true };
}

/**
 * The newest entry's `recipients` (the addresses its key was sealed for), when
 * it lists them: an entry published by an updated Hub. The newest entry is the
 * sending key (`sendingEntry`), or the highest entry when no current admin's
 * file was opened.
 */
export function newestEntryRecipients(
  entries: GroupKeyUnionEntry[]
): string[] | undefined {
  const recipients = (sendingEntry(entries) ?? entries[0])?.entry?.recipients;
  if (!Array.isArray(recipients) || recipients.length === 0) return undefined;
  if (!recipients.every((item) => typeof item === 'string' && item.length > 0))
    return undefined;
  return [...recipients];
}

/** Whether any entry lists the addresses it was sealed for. */
export function hasEntryWithRecipients(entries: GroupKeyUnionEntry[]): boolean {
  return entries.some(
    ({ entry }) =>
      Array.isArray(entry?.recipients) &&
      entry.recipients.length > 0 &&
      entry.recipients.every(
        (item: unknown) => typeof item === 'string' && item.length > 0
      )
  );
}
