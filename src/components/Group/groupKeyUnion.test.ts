import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  bytesToBase64,
  keyFingerprint,
} from '../../../electron/src/reticulum-e2e';
import {
  filesToKeep,
  hasEntryWithRecipients,
  mergeGroupKeyFiles,
  newestEntryRecipients,
  type OpenedGroupKeyFile,
} from './groupKeyUnion';

// A key of 32 bytes, all `fill` (never 0: an all-zero key is invalid).
const keyBytes = (fill: number) => new Uint8Array(32).fill(fill);
const messageKey = (fill: number) => bytesToBase64(keyBytes(fill));
const fp = (fill: number) => keyFingerprint(keyBytes(fill));

const file = (
  publisher: string,
  publishedAt: number,
  keys: Record<string, unknown>
): OpenedGroupKeyFile => ({
  publisher,
  identifier: 'symmetric-qchat-group-5',
  publishedAt,
  keys,
});

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => vi.restoreAllMocks());

describe('merging key files', () => {
  it("keeps the keys of two admins' files, highest number first", () => {
    const merged = mergeGroupKeyFiles([
      file('Admin-One', 100, { '1': { messageKey: messageKey(1) } }),
      file('Admin-Two', 200, {
        '1': { messageKey: messageKey(1) },
        '2': { messageKey: messageKey(2) },
      }),
    ]);
    expect(
      merged.entries.map((entry) => [entry.keyNumber, entry.fingerprint])
    ).toEqual([
      [2, fp(2)],
      [1, fp(1)],
    ]);
    // A key found in two files is credited to the newest one.
    expect(merged.entries[1].publisher).toBe('Admin-Two');
    expect(merged.collisions).toEqual([]);
  });

  it('keeps a key that only an older file holds: a newer file from an older copy drops nothing', () => {
    const merged = mergeGroupKeyFiles([
      file('Admin-One', 300, {
        '1': { messageKey: messageKey(1) },
        '2': { messageKey: messageKey(2) },
      }),
      file('Admin-Two', 100, {
        '1': { messageKey: messageKey(1) },
        '2': { messageKey: messageKey(2) },
        '3': { messageKey: messageKey(3) },
      }),
    ]);
    expect(merged.entries.map((entry) => entry.keyNumber)).toEqual([3, 2, 1]);
  });

  it('keeps a 2024 entry whole, its nonce included, even when a newer copy of the key lacks it', () => {
    const merged = mergeGroupKeyFiles([
      file('Admin-One', 100, {
        '1': { messageKey: messageKey(1), nonce: 'old-nonce' },
      }),
      file('Admin-Two', 200, { '1': { messageKey: messageKey(1) } }),
    ]);
    expect(merged.entries).toHaveLength(1);
    expect(merged.entries[0].entry).toEqual({
      messageKey: messageKey(1),
      nonce: 'old-nonce',
    });
    expect(merged.entries[0].publisher).toBe('Admin-Two');
  });

  it('keeps extra fields of an entry (recipients) as published', () => {
    const merged = mergeGroupKeyFiles([
      file('Admin-One', 100, {
        '4': {
          messageKey: messageKey(4),
          recipients: ['Qmember1', 'Qmember2'],
        },
      }),
    ]);
    expect(merged.entries[0].entry.recipients).toEqual([
      'Qmember1',
      'Qmember2',
    ]);
  });

  it('leaves out invalid entries: bad numbers, short, all-zero or missing keys', () => {
    const merged = mergeGroupKeyFiles([
      file('Admin-One', 100, {
        '0': { messageKey: messageKey(1) },
        '01': { messageKey: messageKey(2) },
        abc: { messageKey: messageKey(3) },
        '1000000000': { messageKey: messageKey(4) },
        '5': { messageKey: bytesToBase64(new Uint8Array(16).fill(5)) },
        '6': { messageKey: bytesToBase64(new Uint8Array(32)) },
        '7': {},
        '8': 'not an entry',
        '9': { messageKey: messageKey(9) },
      }),
    ]);
    expect(merged.entries.map((entry) => entry.keyNumber)).toEqual([9]);
  });

  it('keeps two different keys published under one number, and reports the collision', () => {
    const merged = mergeGroupKeyFiles([
      file('Admin-One', 100, { '3': { messageKey: messageKey(31) } }),
      file('Admin-Two', 200, { '3': { messageKey: messageKey(32) } }),
    ]);
    expect(
      merged.entries.map((entry) => [entry.keyNumber, entry.fingerprint])
    ).toEqual([
      [3, fp(32)],
      [3, fp(31)],
    ]);
    expect(merged.collisions).toEqual([
      { keyNumber: 3, fingerprints: [fp(32), fp(31)] },
    ]);
  });

  it('ignores a file whose key list is not an object', () => {
    const merged = mergeGroupKeyFiles([
      file('Admin-One', 100, null as unknown as Record<string, unknown>),
      file('Admin-Two', 50, { '1': { messageKey: messageKey(1) } }),
    ]);
    expect(merged.entries.map((entry) => entry.keyNumber)).toEqual([1]);
  });
});

describe('the files kept for later', () => {
  it('keeps the newest file and any older file that holds a key the newer ones lack', () => {
    const newest = file('Admin-One', 300, {
      '1': { messageKey: messageKey(1) },
      '2': { messageKey: messageKey(2) },
    });
    const covered = file('Admin-Two', 200, {
      '1': { messageKey: messageKey(1) },
    });
    const extra = file('Admin-Three', 100, {
      '3': { messageKey: messageKey(3) },
    });
    expect(filesToKeep([extra, covered, newest])).toEqual([newest, extra]);
  });

  it('keeps an older file whose entry has a field the newer copy lacks (a 2024 nonce)', () => {
    const newer = file('Admin-One', 300, {
      '1': { messageKey: messageKey(1) },
    });
    const older = file('Admin-Two', 100, {
      '1': { messageKey: messageKey(1), nonce: 'old-nonce' },
    });
    expect(filesToKeep([older, newer])).toEqual([newer, older]);
    // An older copy with nothing more is not kept.
    const plain = file('Admin-Three', 50, {
      '1': { messageKey: messageKey(1) },
    });
    expect(filesToKeep([plain, older, newer])).toEqual([newer, older]);
  });

  it('keeps at most the given number of files', () => {
    const files = [1, 2, 3, 4].map((n) =>
      file(`Admin-${n}`, n * 100, {
        [String(n)]: { messageKey: messageKey(n) },
      })
    );
    expect(filesToKeep(files, 2).map((kept) => kept.publisher)).toEqual([
      'Admin-4',
      'Admin-3',
    ]);
  });
});

describe('recipients', () => {
  const entries = (recipients: unknown) =>
    mergeGroupKeyFiles([
      file('Admin-One', 100, {
        '1': { messageKey: messageKey(1) },
        '2': { messageKey: messageKey(2), recipients },
      }),
    ]).entries;

  it("gives the newest entry's recipients when it lists addresses", () => {
    expect(newestEntryRecipients(entries(['Qmember1']))).toEqual(['Qmember1']);
    expect(hasEntryWithRecipients(entries(['Qmember1']))).toBe(true);
  });

  it('counts no recipients from an empty or malformed list', () => {
    for (const bad of [[], 'Qmember1', [1], [''], null]) {
      expect(newestEntryRecipients(entries(bad))).toBeUndefined();
      expect(hasEntryWithRecipients(entries(bad))).toBe(false);
    }
  });

  it('sees recipients on an older entry too', () => {
    const merged = mergeGroupKeyFiles([
      file('Admin-One', 100, {
        '1': { messageKey: messageKey(1), recipients: ['Qmember1'] },
        '2': { messageKey: messageKey(2) },
      }),
    ]).entries;
    expect(newestEntryRecipients(merged)).toBeUndefined();
    expect(hasEntryWithRecipients(merged)).toBe(true);
  });
});

describe('the sending key', () => {
  const key = (fill: number) =>
    btoa(String.fromCharCode(...new Array(32).fill(fill)));
  const file = (
    publisher: string,
    publishedAt: number,
    keys: Record<string, unknown>,
    current?: boolean
  ) => ({ publisher, identifier: 'x', publishedAt, keys, current });

  it('is the highest key a current admin’s file holds, never a kept-only one', async () => {
    const { mergeGroupKeyFiles, sendingEntry, newestEntryRecipients } =
      await import('./groupKeyUnion');
    const merged = mergeGroupKeyFiles([
      file('Ex Admin', 300, { '5': { messageKey: key(5) } }, false),
      file(
        'Admin One',
        200,
        { '4': { messageKey: key(4), recipients: ['Qa'] } },
        true
      ),
    ]);
    expect(merged.entries.map((item) => item.current)).toEqual([false, true]);
    expect(sendingEntry(merged.entries)?.keyNumber).toBe(4);
    expect(newestEntryRecipients(merged.entries)).toEqual(['Qa']);
  });

  it('counts a key as current when any current file holds it', async () => {
    const { mergeGroupKeyFiles, sendingEntry } =
      await import('./groupKeyUnion');
    const merged = mergeGroupKeyFiles([
      file('Ex Admin', 300, { '2': { messageKey: key(2) } }, false),
      file('Admin One', 100, { '2': { messageKey: key(2) } }, true),
    ]);
    expect(merged.entries).toHaveLength(1);
    expect(merged.entries[0]).toMatchObject({
      publisher: 'Admin One',
      current: true,
    });
    expect(sendingEntry(merged.entries)?.keyNumber).toBe(2);
  });

  it('takes the current one of two keys under the top number', async () => {
    const { mergeGroupKeyFiles, sendingEntry } =
      await import('./groupKeyUnion');
    const merged = mergeGroupKeyFiles([
      file('Ex Admin', 300, { '3': { messageKey: key(31) } }, false),
      file('Admin One', 100, { '3': { messageKey: key(32) } }, true),
    ]);
    expect(merged.entries.map((item) => item.publisher)).toEqual([
      'Ex Admin',
      'Admin One',
    ]);
    expect(sendingEntry(merged.entries)?.entry.messageKey).toBe(key(32));
  });

  it('is none when no current file was opened', async () => {
    const { mergeGroupKeyFiles, sendingEntry, newestEntryRecipients } =
      await import('./groupKeyUnion');
    const merged = mergeGroupKeyFiles([
      file(
        'Ex Admin',
        300,
        { '5': { messageKey: key(5), recipients: ['Qb'] } },
        false
      ),
    ]);
    expect(sendingEntry(merged.entries)).toBeUndefined();
    // The prompt still reads the newest entry's list then.
    expect(newestEntryRecipients(merged.entries)).toEqual(['Qb']);
  });
});

describe("a key a current admin's file holds", () => {
  const current = (
    publisher: string,
    publishedAt: number,
    keys: Record<string, unknown>
  ): OpenedGroupKeyFile => ({
    ...file(publisher, publishedAt, keys),
    current: true,
  });
  const kept = (
    publisher: string,
    publishedAt: number,
    keys: Record<string, unknown>
  ): OpenedGroupKeyFile => ({
    ...file(publisher, publishedAt, keys),
    current: false,
  });

  it("is read from current admins' copies only: a former admin's newer kept file adds and changes nothing", () => {
    const merged = mergeGroupKeyFiles([
      current('Admin-A', 100, {
        '5': { messageKey: messageKey(5), nonce: 'nonce-x' },
        '6': { messageKey: messageKey(6) },
      }),
      kept('Former-F', 900, {
        '5': { messageKey: messageKey(5), nonce: 'nonce-y' },
        '6': {
          messageKey: messageKey(6),
          nonce: 'nonce-y',
          recipients: ['Qx'],
        },
      }),
    ]);
    const byNumber = Object.fromEntries(
      merged.entries.map((item) => [item.keyNumber, item])
    );
    expect(byNumber[5].entry).toEqual({
      messageKey: messageKey(5),
      nonce: 'nonce-x',
    });
    expect(byNumber[6].entry).toEqual({ messageKey: messageKey(6) });
    expect(byNumber[5].published).toEqual(byNumber[5].entry);
    expect(byNumber[6].published).toEqual({ messageKey: messageKey(6) });
    expect(byNumber[6]).toMatchObject({ publisher: 'Admin-A', current: true });
    expect(newestEntryRecipients(merged.entries)).toBeUndefined();
    expect(hasEntryWithRecipients(merged.entries)).toBe(false);
  });

  it("is carried over exactly as the newest current admin's file holds it, though another current copy fills in a field for reading", () => {
    const merged = mergeGroupKeyFiles([
      current('Admin-A', 200, { '1': { messageKey: messageKey(1) } }),
      current('Admin-B', 100, {
        '1': { messageKey: messageKey(1), nonce: 'old-nonce' },
      }),
    ]);
    expect(merged.entries[0].entry).toEqual({
      messageKey: messageKey(1),
      nonce: 'old-nonce',
    });
    expect(merged.entries[0].published).toEqual({ messageKey: messageKey(1) });
  });

  it('a key only kept files hold is read and carried as the newest kept file has it', () => {
    const merged = mergeGroupKeyFiles([
      kept('Former-F', 300, { '4': { messageKey: messageKey(4) } }),
      kept('Former-G', 100, {
        '4': { messageKey: messageKey(4), nonce: 'old-nonce' },
      }),
    ]);
    expect(merged.entries[0]).toMatchObject({
      current: false,
      publisher: 'Former-F',
      entry: { messageKey: messageKey(4), nonce: 'old-nonce' },
      published: { messageKey: messageKey(4) },
    });
  });
});

describe('files kept for a field only', () => {
  it("doesn't keep an older file only for an earlier key's recipients", () => {
    const newer = file('Admin-One', 300, {
      '1': { messageKey: messageKey(1) },
      '2': { messageKey: messageKey(2), recipients: ['Qa', 'Qb'] },
    });
    const older = file('Admin-One', 100, {
      '1': { messageKey: messageKey(1), recipients: ['Qa'] },
    });
    expect(filesToKeep([older, newer])).toEqual([newer]);
  });
});

describe('a newest key only a former admin’s file holds', () => {
  const key = (fill: number) =>
    btoa(String.fromCharCode(...new Array(32).fill(fill)));
  const file = (
    publisher: string,
    publishedAt: number,
    keys: Record<string, unknown>,
    current: boolean
  ) => ({ publisher, identifier: 'x', publishedAt, keys, current });
  /** `seen`: the load that first brought each key (by fill), if known. */
  const withheld = async (
    files: ReturnType<typeof file>[],
    seen: Record<number, number> = {}
  ) => {
    const { chatSendingKey, mergeGroupKeyFiles } =
      await import('./groupKeyUnion');
    const { entries } = mergeGroupKeyFiles(files);
    for (const [fill, load] of Object.entries(seen)) {
      const item = entries.find((entry) => entry.fingerprint === fp(+fill));
      if (item) item.firstSeen = load;
    }
    return chatSendingKey(entries).withheld;
  };

  it('is so when a kept key is above every current admin’s key', async () => {
    expect(
      await withheld([
        file('Ex Admin', 300, { '5': { messageKey: key(5) } }, false),
        file('Admin One', 200, { '4': { messageKey: key(4) } }, true),
      ])
    ).toBe(true);
  });

  it('is so when only kept keys are known', async () => {
    expect(
      await withheld([
        file('Ex Admin', 300, { '2': { messageKey: key(2) } }, false),
      ])
    ).toBe(true);
  });

  it('is not when a current admin’s key is the highest', async () => {
    expect(
      await withheld([
        file('Ex Admin', 300, { '3': { messageKey: key(3) } }, false),
        file('Admin One', 100, { '4': { messageKey: key(4) } }, true),
      ])
    ).toBe(false);
  });

  const sameNumber = [
    file('Ex Admin', 300, { '3': { messageKey: key(31) } }, false),
    file('Admin One', 100, { '3': { messageKey: key(32) } }, true),
  ];

  it('is not when a current admin’s key has the same number as the kept one, and this Hub saw it after the kept one or with it', async () => {
    // Two keys under the top number: the current one seals (collision rule).
    expect(await withheld(sameNumber, { 31: 1, 32: 2 })).toBe(false);
    expect(await withheld(sameNumber, { 31: 1, 32: 1 })).toBe(false);
  });

  it('is so when the kept key under the top number was first seen here after the current one', async () => {
    expect(await withheld(sameNumber, { 31: 2, 32: 1 })).toBe(true);
  });

  it('is so when it isn’t known which of the two this Hub saw first', async () => {
    expect(await withheld(sameNumber, { 32: 1 })).toBe(true);
    expect(await withheld(sameNumber, { 31: 1 })).toBe(true);
  });

  it('is not without keys', async () => {
    const { chatSendingKey } = await import('./groupKeyUnion');
    expect(chatSendingKey([])).toEqual({ entry: undefined, withheld: false });
  });
});

describe("a current admin's newer key ends the wait, whatever its number", () => {
  const key = (fill: number) =>
    btoa(String.fromCharCode(...new Array(32).fill(fill)));
  const fingerprint = (fill: number) => fp(fill);
  const keyed = (pairs: [number, number][]) =>
    Object.fromEntries(
      pairs.map(([number, fill]) => [String(number), { messageKey: key(fill) }])
    );
  // `seenAt`: the load in which this Hub first read the file. Kept files
  // were read in its first load; current files in a later one unless said.
  // A key's first file: the earliest of the files of the load that first
  // brought it (what the record of keys seen keeps).
  const kept = (
    publisher: string,
    publishedAt: number,
    pairs: [number, number][],
    seenAt = 1
  ) => ({
    publisher,
    identifier: 'x',
    publishedAt,
    keys: keyed(pairs),
    current: false,
    seenAt,
    fills: pairs.map(([, fill]) => fill),
  });
  const current = (
    publisher: string,
    publishedAt: number,
    pairs: [number, number][],
    seenAt = 2
  ) => ({
    ...kept(publisher, publishedAt, pairs, seenAt),
    current: true,
  });
  const decide = async (files: ReturnType<typeof kept>[]) => {
    const { chatSendingKey, mergeGroupKeyFiles, sendingEntry } =
      await import('./groupKeyUnion');
    const { entries } = mergeGroupKeyFiles(files);
    for (const item of entries) {
      const holders = files.filter((one) =>
        one.fills.some((fill) => fp(fill) === item.fingerprint)
      );
      item.firstSeen = Math.min(...holders.map((one) => one.seenAt));
      item.firstPublishedAt = Math.min(
        ...holders
          .filter((one) => one.seenAt === item.firstSeen)
          .map((one) => one.publishedAt)
      );
    }
    const decision = chatSendingKey(entries);
    return {
      withheld: decision.withheld,
      sealsWith: decision.entry
        ? [decision.entry.keyNumber, decision.entry.fingerprint]
        : null,
      highestCurrent: sendingEntry(entries)?.keyNumber,
    };
  };
  // A former admin's file this account kept (time 200): keys 1-4 and their
  // own key 10, above every current admin's key (Oscar's 1-4, time 100).
  const exAdmin = kept('Ex Admin', 200, [
    [1, 1],
    [2, 2],
    [3, 3],
    [4, 4],
    [10, 10],
  ]);
  const oscar = current(
    'Oscar',
    100,
    [
      [1, 1],
      [2, 2],
      [3, 3],
      [4, 4],
    ],
    1
  );

  it('waits while only the kept key is above', async () => {
    expect(await decide([exAdmin, oscar])).toMatchObject({
      withheld: true,
      sealsWith: null,
    });
  });

  it('ends with a new key numbered below the kept one, in a newer file, and seals with it', async () => {
    const bob = current('Bob', 300, [
      [1, 1],
      [2, 2],
      [3, 3],
      [4, 4],
      [5, 55],
    ]);
    expect(await decide([exAdmin, oscar, bob])).toEqual({
      withheld: false,
      sealsWith: [5, fingerprint(55)],
      highestCurrent: 5,
    });
  });

  it('seals with a new key under the kept key’s own number (a different key), never the kept one', async () => {
    const bob = current('Bob', 300, [
      [1, 1],
      [2, 2],
      [3, 3],
      [4, 4],
      [10, 77],
    ]);
    expect(await decide([exAdmin, oscar, bob])).toMatchObject({
      withheld: false,
      sealsWith: [10, fingerprint(77)],
    });
  });

  it("doesn't end when a current admin sends one of the kept file's keys again in a newer file", async () => {
    // Key 7 is the former admin's too; it isn't new.
    const exAdminWith7 = kept('Ex Admin', 200, [
      [4, 4],
      [7, 7],
      [10, 10],
    ]);
    const dave = current('Dave', 300, [
      [4, 4],
      [7, 7],
    ]);
    expect(await decide([exAdminWith7, oscar, dave])).toMatchObject({
      withheld: true,
      sealsWith: null,
    });
  });

  it("doesn't end with the kept file's key under another number", async () => {
    // The former admin's key 10, sent again as key 8: the same key.
    const dave = current('Dave', 300, [
      [4, 4],
      [8, 10],
    ]);
    expect(await decide([exAdmin, oscar, dave])).toMatchObject({
      withheld: true,
      sealsWith: null,
    });
  });

  it("doesn't end with a key the kept file holds, though this Hub first saw that key after the kept key", async () => {
    const { chatSendingKey, mergeGroupKeyFiles } =
      await import('./groupKeyUnion');
    // The kept file (time 250) holds keys 1-4, Bob's key 5 and its own key
    // 10: key 10 first seen in load 1, key 5 in load 2, in a file after the
    // kept one (the kept file was read later). Dave sends key 5 again later.
    const { entries } = mergeGroupKeyFiles([
      oscar,
      kept('Ex Admin', 250, [
        [1, 1],
        [2, 2],
        [3, 3],
        [4, 4],
        [5, 55],
        [10, 10],
      ]),
      current('Dave', 400, [
        [1, 1],
        [2, 2],
        [3, 3],
        [4, 4],
        [5, 55],
      ]),
    ]);
    for (const item of entries) {
      item.firstSeen = item.fingerprint === fingerprint(55) ? 2 : 1;
      item.firstPublishedAt = item.fingerprint === fingerprint(55) ? 300 : 100;
    }
    expect(chatSendingKey(entries)).toEqual({ withheld: true });
  });

  it("doesn't end with a key that first came here in a newer file, now held only in a current admin's file older than the kept one", async () => {
    const { chatSendingKey, mergeGroupKeyFiles } =
      await import('./groupKeyUnion');
    // Key 5 first came here (load 2) in a file of time 300 that is gone
    // now; the only current file holding it is Bob's, of time 150.
    const { entries } = mergeGroupKeyFiles([
      exAdmin,
      oscar,
      current('Bob', 150, [
        [4, 4],
        [5, 55],
      ]),
    ]);
    for (const item of entries) {
      item.firstSeen = item.fingerprint === fingerprint(55) ? 2 : 1;
      item.firstPublishedAt = item.fingerprint === fingerprint(55) ? 300 : 100;
    }
    expect(chatSendingKey(entries)).toEqual({ withheld: true });
  });

  it("doesn't let a newer kept file that holds no withholding key keep the wait", async () => {
    // A second former admin's file, after the new key, below Oscar's top.
    const keptLow = kept('Ex Admin Two', 900, [
      [3, 3],
      [4, 4],
    ]);
    const bob = current('Bob', 300, [
      [1, 1],
      [2, 2],
      [3, 3],
      [4, 4],
      [5, 55],
    ]);
    expect(await decide([exAdmin, keptLow, oscar, bob])).toMatchObject({
      withheld: false,
      sealsWith: [5, fingerprint(55)],
    });
  });

  it("doesn't end with a new key in a current admin's file older than the kept one", async () => {
    const bob = current('Bob', 150, [
      [1, 1],
      [2, 2],
      [3, 3],
      [4, 4],
      [5, 55],
    ]);
    expect(await decide([exAdmin, oscar, bob])).toMatchObject({
      withheld: true,
      sealsWith: null,
    });
  });

  it("doesn't end with a new key in a file of the same time", async () => {
    const bob = current('Bob', 200, [
      [1, 1],
      [2, 2],
      [3, 3],
      [4, 4],
      [5, 55],
    ]);
    expect(await decide([exAdmin, oscar, bob])).toMatchObject({
      withheld: true,
      sealsWith: null,
    });
  });

  it('seals with the highest key that ends it, not a higher current key the kept file holds', async () => {
    const exAdminWith8 = kept('Ex Admin', 200, [
      [4, 4],
      [8, 8],
      [10, 10],
    ]);
    const dave = current('Dave', 300, [
      [4, 4],
      [8, 8],
    ]);
    const bob = current('Bob', 310, [
      [4, 4],
      [5, 55],
      [6, 66],
    ]);
    expect(await decide([exAdminWith8, oscar, dave, bob])).toEqual({
      withheld: false,
      sealsWith: [6, fingerprint(66)],
      // Q-Apps' key stays the highest a current admin's file holds.
      highestCurrent: 8,
    });
  });

  it('counts every file a new key is in: one after the kept file is enough, when the key first came here in such a file', async () => {
    const bobEarly = current('Bob', 150, [
      [4, 4],
      [5, 55],
    ]);
    expect(await decide([exAdmin, oscar, bobEarly])).toMatchObject({
      withheld: true,
    });
    // Carol's file (time 250) brought key 5 here; Bob's older one was read
    // in a later load.
    const carol = current('Carol', 250, [
      [4, 4],
      [5, 55],
    ]);
    const bobReadLater = current(
      'Bob',
      150,
      [
        [4, 4],
        [5, 55],
      ],
      3
    );
    expect(await decide([exAdmin, oscar, bobReadLater, carol])).toMatchObject({
      withheld: false,
      sealsWith: [5, fingerprint(55)],
    });
  });

  describe('the file that first brought a key here', () => {
    it("doesn't end the wait when it is older than the kept file, though a newer file sends the key again", async () => {
      // An admin who is an admin again brings her file of time 150 (key 5,
      // made before the former admin's key 10), first read in load 2.
      const carol = current('Carol', 150, [
        [4, 4],
        [5, 55],
      ]);
      expect(await decide([exAdmin, oscar, carol])).toMatchObject({
        withheld: true,
      });
      // A newer file sends it again (load 3): still the wait.
      const bob = current(
        'Bob',
        300,
        [
          [4, 4],
          [5, 55],
        ],
        3
      );
      expect(await decide([exAdmin, oscar, carol, bob])).toMatchObject({
        withheld: true,
        sealsWith: null,
      });
    });

    it('takes the earliest of the files of the load that first brought it', async () => {
      // Key 5 came in Bob's file (150) and Carol's (250) in one load.
      const bobEarly = current('Bob', 150, [
        [4, 4],
        [5, 55],
      ]);
      const carol = current('Carol', 250, [
        [4, 4],
        [5, 55],
      ]);
      expect(await decide([exAdmin, oscar, bobEarly, carol])).toMatchObject({
        withheld: true,
      });
    });

    it("doesn't end the wait when it has the kept file's time", async () => {
      const carol = current('Carol', 200, [
        [4, 4],
        [5, 55],
      ]);
      const bob = current(
        'Bob',
        300,
        [
          [4, 4],
          [5, 55],
        ],
        3
      );
      expect(await decide([exAdmin, oscar, carol, bob])).toMatchObject({
        withheld: true,
      });
    });

    it('needs to be after every withholding kept file', async () => {
      const later = kept('Ex Admin Two', 400, [
        [4, 4],
        [12, 12],
      ]);
      // First brought by Carol's file (time 350): after one kept file, not
      // the other; Bob's file of time 500 sends it again.
      const carol = current('Carol', 350, [
        [4, 4],
        [5, 55],
      ]);
      const bob = current(
        'Bob',
        500,
        [
          [4, 4],
          [5, 55],
        ],
        3
      );
      expect(await decide([exAdmin, later, oscar, carol, bob])).toMatchObject({
        withheld: true,
      });
    });

    it("ends nothing while a withholding kept file's time isn't known", async () => {
      // The former admin's file, kept with a known time or with none (0).
      const exAdminAt = (time: number) =>
        kept('Ex Admin', time, [
          [1, 1],
          [2, 2],
          [3, 3],
          [4, 4],
          [10, 10],
        ]);
      const carol = current('Carol', 150, [
        [4, 4],
        [5, 55],
      ]);
      expect(await decide([exAdminAt(120), oscar, carol])).toMatchObject({
        withheld: false,
        sealsWith: [5, fingerprint(55)],
      });
      expect(await decide([exAdminAt(0), oscar, carol])).toMatchObject({
        withheld: true,
        sealsWith: null,
      });
    });
  });

  it('needs a file after every withholding kept file', async () => {
    const later = kept('Ex Admin Two', 400, [
      [4, 4],
      [12, 12],
    ]);
    const bob = current('Bob', 300, [
      [4, 4],
      [5, 55],
    ]);
    expect(await decide([exAdmin, later, oscar, bob])).toMatchObject({
      withheld: true,
    });
    const bobLater = current('Bob', 500, [
      [4, 4],
      [5, 55],
    ]);
    expect(await decide([exAdmin, later, oscar, bobLater])).toMatchObject({
      withheld: false,
      sealsWith: [5, fingerprint(55)],
    });
  });

  it('ends a wait with only kept keys known once a current admin’s newer key comes', async () => {
    const bob = current('Bob', 300, [[1, 31]]);
    expect(await decide([exAdmin, bob])).toMatchObject({
      withheld: false,
      sealsWith: [1, fingerprint(31)],
    });
    const bobOlder = current('Bob', 100, [[1, 31]]);
    expect(await decide([exAdmin, bobOlder])).toMatchObject({
      withheld: true,
    });
  });

  it('takes the time from every withholding kept file, also a later one whose top key is lower', async () => {
    const top = kept('Ex Admin', 200, [
      [4, 4],
      [12, 12],
    ]);
    const laterLower = kept('Ex Admin Two', 400, [
      [4, 4],
      [10, 10],
    ]);
    const bob = current('Bob', 300, [
      [4, 4],
      [5, 55],
    ]);
    expect(await decide([top, laterLower, oscar, bob])).toMatchObject({
      withheld: true,
      sealsWith: null,
    });
  });

  it('counts two kept versions of one publisher each with its own time', async () => {
    // The newer version lacks the older one's top key.
    const older = kept('Ex Admin', 200, [
      [4, 4],
      [12, 12],
    ]);
    const newer = kept('Ex Admin', 400, [
      [4, 4],
      [10, 10],
    ]);
    const bob = current('Bob', 300, [
      [4, 4],
      [5, 55],
    ]);
    expect(await decide([older, newer, oscar, bob])).toMatchObject({
      withheld: true,
      sealsWith: null,
    });
  });

  it("leaves a kept file that isn't above every current key out of it: the highest current key seals, whatever the times", async () => {
    const exAdminLow = kept('Ex Admin', 900, [
      [3, 3],
      [4, 4],
    ]);
    expect(await decide([exAdminLow, oscar])).toEqual({
      withheld: false,
      sealsWith: [4, fingerprint(4)],
      highestCurrent: 4,
    });
  });

  describe('only a key this Hub first saw after the kept key ends the wait', () => {
    // Oscar's file holds keys 1-5 and was read first; the former admin's
    // file (time 200, read in load 2) holds 1-4 and its own key 10, not 5.
    const oscarToFive = current(
      'Oscar',
      100,
      [
        [1, 1],
        [2, 2],
        [3, 3],
        [4, 4],
        [5, 5],
      ],
      1
    );
    const exAdminLater = kept(
      'Ex Admin',
      200,
      [
        [1, 1],
        [2, 2],
        [3, 3],
        [4, 4],
        [10, 10],
      ],
      2
    );

    it('a key known here before the kept key, sent again in a newer file, ends nothing, though the kept file lacks it', async () => {
      const dave = current('Dave', 300, [
        [4, 4],
        [5, 5],
      ]);
      expect(await decide([exAdminLater, oscarToFive, dave])).toMatchObject({
        withheld: true,
        sealsWith: null,
      });
    });

    it('a key first seen in the same load as the kept key ends nothing', async () => {
      const bob = current(
        'Bob',
        300,
        [
          [4, 4],
          [6, 66],
        ],
        2
      );
      expect(await decide([exAdminLater, oscarToFive, bob])).toMatchObject({
        withheld: true,
      });
    });

    it('a key first seen after the kept key, in a newer file, ends it and seals', async () => {
      const bob = current(
        'Bob',
        300,
        [
          [4, 4],
          [6, 66],
        ],
        3
      );
      expect(await decide([exAdminLater, oscarToFive, bob])).toMatchObject({
        withheld: false,
        sealsWith: [6, fingerprint(66)],
      });
    });

    it('takes the last first sighting of every withholding key', async () => {
      // A second former admin's key 12, first read in load 4.
      const exAdminTwo = kept(
        'Ex Admin Two',
        250,
        [
          [4, 4],
          [12, 12],
        ],
        4
      );
      const bob = current(
        'Bob',
        300,
        [
          [4, 4],
          [6, 66],
        ],
        3
      );
      expect(
        await decide([exAdminLater, exAdminTwo, oscarToFive, bob])
      ).toMatchObject({ withheld: true });
      const carol = current(
        'Carol',
        310,
        [
          [4, 4],
          [7, 77],
        ],
        5
      );
      expect(
        await decide([exAdminLater, exAdminTwo, oscarToFive, bob, carol])
      ).toMatchObject({ withheld: false, sealsWith: [7, fingerprint(77)] });
    });

    it('ends nothing with a key whose first sighting isn’t known, or while a withholding key’s isn’t', async () => {
      const { chatSendingKey, mergeGroupKeyFiles } =
        await import('./groupKeyUnion');
      const bob = current('Bob', 300, [
        [4, 4],
        [6, 66],
      ]);
      const files = [exAdminLater, oscarToFive, bob];
      const seenAsGiven = () => {
        const { entries } = mergeGroupKeyFiles(files);
        for (const item of entries) {
          item.firstSeen = item.fingerprint === fingerprint(66) ? 3 : 1;
          item.firstPublishedAt = item.publishedAt;
        }
        return entries;
      };
      expect(chatSendingKey(seenAsGiven()).entry?.keyNumber).toBe(6);
      const newUnknown = seenAsGiven();
      delete newUnknown.find((item) => item.keyNumber === 6)!.firstSeen;
      expect(chatSendingKey(newUnknown).withheld).toBe(true);
      const keptUnknown = seenAsGiven();
      delete keptUnknown.find((item) => item.keyNumber === 10)!.firstSeen;
      expect(chatSendingKey(keptUnknown).withheld).toBe(true);
    });

    it("ends nothing with a key whose first file's time isn't known (recorded before it was kept)", async () => {
      const { chatSendingKey, mergeGroupKeyFiles } =
        await import('./groupKeyUnion');
      const bob = current('Bob', 300, [
        [4, 4],
        [6, 66],
      ]);
      const seenWithTime = (time: number | undefined) => {
        const { entries } = mergeGroupKeyFiles([
          exAdminLater,
          oscarToFive,
          bob,
        ]);
        for (const item of entries) {
          item.firstSeen = item.fingerprint === fingerprint(66) ? 3 : 1;
          if (item.fingerprint === fingerprint(66)) {
            if (time !== undefined) item.firstPublishedAt = time;
          } else item.firstPublishedAt = item.publishedAt;
        }
        return chatSendingKey(entries);
      };
      expect(seenWithTime(300).entry?.keyNumber).toBe(6);
      expect(seenWithTime(undefined)).toEqual({ withheld: true });
      // An unknown time read as 0.
      expect(seenWithTime(0)).toEqual({ withheld: true });
    });

    describe('a kept key under the highest current key’s number', () => {
      // Oscar's keys 1-2 were read first; the former admin's own keys 1-2
      // (other keys, time 200) later.
      const oscarToTwo = current(
        'Oscar',
        100,
        [
          [1, 1],
          [2, 2],
        ],
        1
      );
      const formerOwn = kept(
        'Ex Admin',
        200,
        [
          [1, 21],
          [2, 22],
        ],
        2
      );

      it('withholds when this Hub saw it after the current key', async () => {
        expect(await decide([formerOwn, oscarToTwo])).toMatchObject({
          withheld: true,
          sealsWith: null,
        });
      });

      it('keeps withholding when the current key is sent again in a newer file', async () => {
        const dave = current('Dave', 300, [
          [1, 1],
          [2, 2],
        ]);
        expect(await decide([formerOwn, oscarToTwo, dave])).toMatchObject({
          withheld: true,
        });
      });

      it('ends with a key first seen after it, whatever its number', async () => {
        // Below the top number: the kept key 2 still withholds, and Bob's
        // key under 1 ends the wait.
        const bobBelow = current('Bob', 300, [[1, 31]], 3);
        expect(await decide([formerOwn, oscarToTwo, bobBelow])).toEqual({
          withheld: false,
          sealsWith: [1, fingerprint(31)],
          highestCurrent: 2,
        });
        // Under the top number itself: Bob's key is then the highest
        // current key, first seen after the kept one.
        const bob = current('Bob', 300, [[2, 32]], 3);
        expect(await decide([formerOwn, oscarToTwo, bob])).toMatchObject({
          withheld: false,
          sealsWith: [2, fingerprint(32)],
        });
      });

      it('doesn’t withhold when this Hub saw it first: the current key seals', async () => {
        const formerFirst = kept(
          'Ex Admin',
          200,
          [
            [1, 21],
            [2, 22],
          ],
          1
        );
        const oscarLater = current(
          'Oscar',
          100,
          [
            [1, 1],
            [2, 2],
          ],
          2
        );
        expect(await decide([formerFirst, oscarLater])).toMatchObject({
          withheld: false,
          sealsWith: [2, fingerprint(2)],
        });
      });
    });
  });
});
