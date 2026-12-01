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
