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
};

export type GroupKeyUnionEntry = {
  keyNumber: number;
  /** 16 hex characters: `keyFingerprint` of the key bytes. */
  fingerprint: string;
  /** The entry as published, extra fields included. */
  entry: GroupKeyEntry;
  /** The newest file it was found in. */
  publisher: string;
  publishedAt: number;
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

/**
 * One key list from every file given. For one key found in several files,
 * the newest file's entry is kept, with any field it lacks filled in from an
 * older copy (a newer file made by an older Hub may have left out a `nonce`).
 * Invalid entries are left out (`validGroupKeyEntries` logs them).
 */
export function mergeGroupKeyFiles(
  files: OpenedGroupKeyFile[]
): MergedGroupKeys {
  const byId = new Map<string, GroupKeyUnionEntry>();
  for (const file of [...files].sort(newestFirst)) {
    const { valid, out } = fileEntries(file);
    for (const { id, keyNumber, fingerprint } of out) {
      const entry = valid[String(keyNumber)];
      const known = byId.get(id);
      if (!known) {
        byId.set(id, {
          keyNumber,
          fingerprint,
          entry: { ...entry },
          publisher: file.publisher,
          publishedAt: file.publishedAt,
        });
        continue;
      }
      for (const field of Object.keys(entry)) {
        if (!(field in known.entry)) known.entry[field] = entry[field];
      }
    }
  }

  const entries = [...byId.values()].sort(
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
        Object.keys(valid[String(keyNumber)]).some(
          (field) => !fields.has(field)
        )
      );
    });
    if (adds.length === 0) continue;
    for (const { id, keyNumber } of out) {
      const fields = held.get(id) ?? new Set<string>();
      for (const field of Object.keys(valid[String(keyNumber)]))
        fields.add(field);
      held.set(id, fields);
    }
    kept.push(file);
    if (kept.length >= limit) break;
  }
  return kept;
}

/**
 * The newest entry's `recipients` (the addresses its key was sealed for), when
 * it lists them: an entry published by an updated Hub.
 */
export function newestEntryRecipients(
  entries: GroupKeyUnionEntry[]
): string[] | undefined {
  const recipients = entries[0]?.entry?.recipients;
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
