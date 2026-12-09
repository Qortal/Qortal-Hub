import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
} from 'vitest';

// The signed-in account.
const signedIn = vi.hoisted(() => ({ account: 'Qme' }));
vi.mock('../../background/background.ts', () => ({
  getSaveWallet: vi.fn(async () => ({ address0: signedIn.account })),
}));
vi.mock('./groupKeyUnionLoader', () => ({ loadGroupKeyUnion: vi.fn() }));

import { getDefaultStore } from 'jotai';
import { keyFingerprint } from '../../../electron/src/reticulum-e2e';
import {
  groupE2eKeyStatesAtom,
  groupKeyAdminRemovalsAtom,
} from '../../atoms/groupE2eKeys';
import { subscribeToEvent, unsubscribeFromEvent } from '../../utils/events';
import { GROUP_KEY_PUBLISHED_EVENT } from './groupKeyEvents';
import {
  clearPendingGroupKeyPublishes,
  GROUP_KEY_PUBLISH_PENDING_MS,
  groupKeyPublishFailureKey,
  KeyCarryMismatchError,
  keyListForPublish,
  keyListForPublishAtLimit,
  KeyNumberExhaustedError,
  KeyNumberPastTopError,
  publishGroupKeyUpdate,
  type GroupKeyPublishDeps,
} from './groupKeyPublish';
import { mergeGroupKeyFiles, type GroupKeyUnionEntry } from './groupKeyUnion';
import { pendingGroupKeyUpdateNotices } from './groupKeyUpdateNotice';
import type { GroupKeyUnionResult } from './groupKeyUnionLoader';
import { loadGroupKeyUnion } from './groupKeyUnionLoader';

const keyOf = (fill: number) =>
  btoa(String.fromCharCode(...new Array(32).fill(fill)));
const fingerprintOf = (fill: number) =>
  keyFingerprint(new Uint8Array(32).fill(fill));

const entry = (
  keyNumber: number,
  fill: number,
  {
    publishedAt = 1_000,
    current = true,
    extra = {},
  }: {
    publishedAt?: number;
    current?: boolean;
    extra?: Record<string, unknown>;
  } = {}
): GroupKeyUnionEntry => ({
  keyNumber,
  fingerprint: fingerprintOf(fill),
  entry: { messageKey: keyOf(fill), ...extra },
  publisher: current ? 'Admin One' : 'Ex Admin',
  publishedAt,
  current,
});

const union = (
  status: GroupKeyUnionResult['status'],
  entries: GroupKeyUnionEntry[] = [],
  extra: Partial<GroupKeyUnionResult> = {}
): GroupKeyUnionResult => ({
  status,
  groupId: 5,
  scope: 'g',
  entries,
  collisions: [],
  ...extra,
});

const answer = (keyNumber = 4, first = false) => ({
  signature: 'TX',
  timestamp: 9,
  groupKey: {
    keyNumber,
    fingerprint: 'aabbccddeeff0011',
    memberCount: 3,
    first,
  },
});

type Deps = Required<GroupKeyPublishDeps>;
let deps: {
  load: Mock<Deps['load']>;
  publish: Mock<Deps['publish']>;
  sendNotice: Mock<Deps['sendNotice']>;
};

beforeEach(() => {
  signedIn.account = 'Qme';
  clearPendingGroupKeyPublishes();
  deps = {
    load: vi.fn<Deps['load']>(),
    publish: vi.fn<Deps['publish']>(async () => answer()),
    sendNotice: vi.fn<Deps['sendNotice']>(async () => ({
      ok: true,
      routed: true,
      direct: 2,
    })),
  };
});

afterEach(() => {
  vi.clearAllMocks();
});

describe('the key list a publish starts from', () => {
  it('keeps every key whole, and a former admin’s kept key with it', () => {
    const { keys, renumbered } = keyListForPublish([
      entry(5, 5, { current: false }),
      entry(4, 4, { extra: { recipients: ['Qa'] } }),
      entry(1, 1, { extra: { nonce: 'n2024' } }),
    ]);
    expect(keys).toEqual({
      '5': { messageKey: keyOf(5) },
      '4': { messageKey: keyOf(4), recipients: ['Qa'] },
      '1': { messageKey: keyOf(1), nonce: 'n2024' },
    });
    expect(renumbered).toEqual([]);
  });

  it('keeps both keys of one number: the older file’s goes above the highest', () => {
    const { keys, renumbered } = keyListForPublish([
      entry(3, 31, { publishedAt: 2_000 }),
      entry(3, 32, { publishedAt: 1_000 }),
      entry(2, 2),
    ]);
    expect(keys).toEqual({
      '3': { messageKey: keyOf(31) },
      '4': { messageKey: keyOf(32) },
      '2': { messageKey: keyOf(2) },
    });
    expect(renumbered).toEqual([
      { from: 3, to: 4, fingerprint: fingerprintOf(32) },
    ]);
  });

  it("carries each key exactly as the newest current admin's file holds it", () => {
    // The read view filled a nonce in from another copy; the file older Hubs
    // read gets the key as the current admin's file has it.
    const { keys } = keyListForPublish([
      {
        ...entry(6, 6, { extra: { nonce: 'from-a-kept-file' } }),
        published: { messageKey: keyOf(6) },
      },
      {
        ...entry(5, 5, { current: false, extra: { nonce: 'n2024' } }),
        published: { messageKey: keyOf(5), nonce: 'n2024' },
      },
    ]);
    expect(keys).toEqual({
      '6': { messageKey: keyOf(6) },
      '5': { messageKey: keyOf(5), nonce: 'n2024' },
    });
  });

  it("lets the key a current admin's file holds keep its number over a newer kept file's", () => {
    const { keys, renumbered } = keyListForPublish([
      entry(3, 31, { publishedAt: 9_000, current: false }),
      entry(3, 32, { publishedAt: 1_000 }),
    ]);
    expect(keys).toEqual({
      '3': { messageKey: keyOf(32) },
      '4': { messageKey: keyOf(31) },
    });
    expect(renumbered).toEqual([
      { from: 3, to: 4, fingerprint: fingerprintOf(31) },
    ]);
  });

  it("doesn't move a key again that an earlier publish already moved", () => {
    // A's file holds K1 at 2 and Y (moved there last time) at 3; B's older
    // file still holds Y at 2.
    const { keys, renumbered } = keyListForPublish([
      entry(3, 9, { publishedAt: 2_000 }),
      entry(2, 1, { publishedAt: 2_000 }),
      entry(2, 9, { publishedAt: 1_000 }),
      entry(1, 7, { publishedAt: 2_000 }),
    ]);
    expect(keys).toEqual({
      '3': { messageKey: keyOf(9) },
      '2': { messageKey: keyOf(1) },
      '1': { messageKey: keyOf(7) },
    });
    expect(renumbered).toEqual([]);
  });

  it('numbers several moved keys lowest number first, then oldest file first', () => {
    const { renumbered } = keyListForPublish([
      entry(7, 71, { publishedAt: 3_000 }),
      entry(7, 72, { publishedAt: 1_000 }),
      entry(2, 21, { publishedAt: 3_000 }),
      entry(2, 23, { publishedAt: 1_500 }),
      entry(2, 22, { publishedAt: 500 }),
    ]);
    expect(renumbered.map(({ from, to }) => [from, to])).toEqual([
      [2, 8],
      [2, 9],
      [7, 10],
    ]);
    expect(renumbered[0].fingerprint).toBe(fingerprintOf(22));
  });
});

describe('a new key when one above every number known would pass the highest allowed', () => {
  const MAX = 999_999_999;
  const kept = (keyNumber: number, fill: number, publishedAt = 2_000) =>
    entry(keyNumber, fill, { current: false, publishedAt });
  const upTo = (highest: number) =>
    Array.from({ length: highest }, (_, i) => entry(highest - i, highest - i));
  const keysUpTo = (highest: number) =>
    Object.fromEntries(
      Array.from({ length: highest }, (_, i) => [
        String(i + 1),
        { messageKey: keyOf(i + 1) },
      ])
    );

  it("goes one above the highest current key, below a former admin's kept key at the highest number, which the new file leaves out", () => {
    expect(keyListForPublishAtLimit([kept(MAX, 99), ...upTo(4)])).toEqual({
      keys: keysUpTo(4),
      renumbered: [],
      newKeyNumber: 5,
      leftOut: [{ keyNumber: MAX, fingerprint: fingerprintOf(99) }],
    });
  });

  it('carries the kept keys below the new key, and the moved key and then the new key take the next numbers no known key uses', () => {
    // Current up to 5; kept only: 6, 7, 9 and the top; a second key under 5.
    const { keys, renumbered, newKeyNumber, leftOut } =
      keyListForPublishAtLimit([
        kept(MAX, 99),
        kept(9, 9),
        kept(7, 7),
        kept(6, 6),
        entry(5, 5),
        kept(5, 50),
        ...upTo(4),
      ]);
    expect(keys).toEqual({
      ...keysUpTo(7),
      '8': { messageKey: keyOf(50) },
      '9': { messageKey: keyOf(9) },
    });
    expect(renumbered).toEqual([
      { from: 5, to: 8, fingerprint: fingerprintOf(50) },
    ]);
    expect(newKeyNumber).toBe(10);
    expect(leftOut).toEqual([
      { keyNumber: MAX, fingerprint: fingerprintOf(99) },
    ]);
  });

  it('carries a key an earlier update moved only once, under the number it went to', () => {
    // After the update above: a current admin's file holds 1-7, the moved
    // key at 8, 9 and the new key 10; the kept file still holds the moved
    // key under 5, and the top.
    const { keys, renumbered, newKeyNumber } = keyListForPublishAtLimit([
      kept(MAX, 99),
      entry(10, 10),
      entry(9, 9),
      entry(8, 50),
      ...upTo(7),
      kept(5, 50),
    ]);
    expect(renumbered).toEqual([]);
    expect(newKeyNumber).toBe(11);
    expect(keys).toEqual({
      ...keysUpTo(7),
      '8': { messageKey: keyOf(50) },
      '9': { messageKey: keyOf(9) },
      '10': { messageKey: keyOf(10) },
    });
  });

  it('moves the second key of a kept number the new key passes, and goes above it', () => {
    const { keys, renumbered, newKeyNumber } = keyListForPublishAtLimit([
      kept(MAX, 99),
      kept(4, 4),
      kept(3, 31, 3_000),
      kept(3, 32, 2_000),
      ...upTo(2),
    ]);
    expect(keys).toEqual({
      ...keysUpTo(2),
      '3': { messageKey: keyOf(31) },
      '4': { messageKey: keyOf(4) },
      '5': { messageKey: keyOf(32) },
    });
    expect(renumbered).toEqual([
      { from: 3, to: 5, fingerprint: fingerprintOf(32) },
    ]);
    expect(newKeyNumber).toBe(6);
  });

  it('leaves out every kept key above the new key, not only the top one', () => {
    const { newKeyNumber, leftOut } = keyListForPublishAtLimit([
      kept(MAX, 99),
      kept(MAX - 1, 98),
      kept(20, 20),
      ...upTo(3),
    ]);
    expect(newKeyNumber).toBe(4);
    expect(leftOut.map((item) => item.keyNumber)).toEqual([MAX, MAX - 1, 20]);
  });

  it("starts from the lowest free number when no current admin's file holds a key", () => {
    expect(
      keyListForPublishAtLimit([
        kept(MAX, 99),
        kept(3, 3),
        kept(2, 2),
        kept(1, 1),
      ])
    ).toMatchObject({ keys: keysUpTo(3), newKeyNumber: 4 });
  });

  it('refuses when no known key is numbered below the new key: nothing to carry', () => {
    expect(() => keyListForPublishAtLimit([kept(MAX, 99), kept(5, 5)])).toThrow(
      KeyCarryMismatchError
    );
  });

  it('tells a moved key past the top from no number left', () => {
    // A moved key past the top: the limit variant may still find room.
    expect(() =>
      keyListForPublish([
        entry(MAX - 1, 98, { publishedAt: 3_000 }),
        entry(MAX - 1, 97),
      ])
    ).toThrow(KeyNumberPastTopError);
    // A current admin's file holds the top number: nothing is left.
    expect(() => keyListForPublishAtLimit([entry(MAX, 99)])).toThrow(
      KeyNumberExhaustedError
    );
  });

  it('answers a list with nothing to carry as unexpected, not as the number limit', async () => {
    deps.load.mockResolvedValue(union('ok', [kept(MAX, 99), kept(5, 5)]));
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(
      publishGroupKeyUpdate({ groupId: 5, scope: 'g', account: 'Qme' }, deps)
    ).resolves.toEqual({ ok: false, code: 'unexpected' });
    expect(deps.publish).not.toHaveBeenCalled();
    expect(logged).toHaveBeenCalledWith(
      'Group key update failed unexpectedly',
      expect.objectContaining({
        groupId: 5,
        scope: 'g',
        error: expect.any(KeyCarryMismatchError),
      })
    );
    logged.mockRestore();
  });

  it.each([
    ["a former admin's kept key holds the highest number", [kept(MAX, 99)]],
    [
      'two kept keys share the highest number',
      [kept(MAX, 99), kept(MAX, 98, 3_000)],
    ],
    [
      'a moved key would need a number above the highest, under a kept top key',
      [kept(MAX - 1, 98), entry(2, 21, { publishedAt: 3_000 }), entry(2, 22)],
    ],
  ])('publishes below it when %s', async (_name, extra) => {
    deps.load.mockResolvedValue(
      union(
        'ok',
        [...extra, ...upTo(4)].sort((a, b) => b.keyNumber - a.keyNumber)
      )
    );
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const result = await publishGroupKeyUpdate(
      { groupId: 5, scope: 'g', account: 'Qme' },
      deps
    );
    expect(result).toMatchObject({ ok: true });
    const sent = deps.publish.mock.calls[0][0].previousData;
    expect(
      Object.keys(sent)
        .map(Number)
        .every((n) => n < 100)
    ).toBe(true);
  });

  it.each([
    ["a current admin's file holds the highest number", [entry(MAX, 99)]],
    [
      "a current admin's file and a kept file both hold it",
      [kept(MAX, 98, 3_000), entry(MAX, 99)],
    ],
    [
      "a current admin's key under the top number would need to move past it",
      [entry(MAX - 1, 98, { publishedAt: 3_000 }), entry(MAX - 1, 97)],
    ],
  ])('answers that no key can be added only where %s', async (_name, extra) => {
    deps.load.mockResolvedValue(union('ok', [...extra, ...upTo(4)]));
    await expect(
      publishGroupKeyUpdate({ groupId: 5, scope: 'g', account: 'Qme' }, deps)
    ).resolves.toEqual({ ok: false, code: 'key_number_limit' });
    expect(deps.publish).not.toHaveBeenCalled();
  });
});

describe('publishing again and again over the same files', () => {
  const file = (
    publisher: string,
    publishedAt: number,
    keys: Record<string, unknown>,
    current = true
  ) => ({
    publisher,
    identifier: 'symmetric-qchat-group-5',
    publishedAt,
    keys,
    current,
  });

  it('moves a colliding key once: later publishes keep it where it went, one new key each', () => {
    // B's older file still holds Y under 2, where A's file holds K1.
    const fileB = file('Admin B', 90, {
      '1': { messageKey: keyOf(1) },
      '2': { messageKey: keyOf(99) },
    });
    let fileA = file('Admin A', 100, {
      '1': { messageKey: keyOf(1) },
      '2': { messageKey: keyOf(2) },
    });
    const yNumbers: number[][] = [];
    for (let round = 0; round < 4; round++) {
      const { keys, highest } = keyListForPublish(
        mergeGroupKeyFiles([fileA, fileB]).entries
      );
      // The publish adds one key above the highest.
      const next: Record<string, { messageKey: string }> = {
        ...keys,
        [highest + 1]: { messageKey: keyOf(10 + round) },
      };
      yNumbers.push(
        Object.entries(next)
          .filter(([, value]) => value.messageKey === keyOf(99))
          .map(([number]) => Number(number))
      );
      fileA = file('Admin A', 200 + round * 100, next);
    }
    expect(yNumbers).toEqual([[3], [3], [3], [3]]);
    expect(Object.keys(fileA.keys)).toHaveLength(2 + 1 + 4);
  });

  it("writes a former admin's kept nonce and recipients into no new file", () => {
    const entries = mergeGroupKeyFiles([
      file('Admin A', 100, {
        '5': { messageKey: keyOf(5), nonce: 'nonce-x' },
        '6': { messageKey: keyOf(6) },
      }),
      file(
        'Former F',
        900,
        {
          '5': { messageKey: keyOf(5), nonce: 'nonce-y' },
          '6': { messageKey: keyOf(6), nonce: 'nonce-y', recipients: ['Qx'] },
        },
        false
      ),
    ]).entries;
    expect(keyListForPublish(entries).keys).toEqual({
      '5': { messageKey: keyOf(5), nonce: 'nonce-x' },
      '6': { messageKey: keyOf(6) },
    });
  });
});

describe('publishing a key', () => {
  it('starts from the merged list read now, whole, and sends the key notice', async () => {
    const newest = { '4': { messageKey: keyOf(4) } };
    deps.load.mockResolvedValue(
      union('ok', [entry(5, 5, { current: false }), entry(4, 4)], {
        newestFileKeys: newest,
      })
    );
    const result = await publishGroupKeyUpdate(
      { groupId: 5, scope: 'g', account: 'Qme' },
      deps
    );
    expect(deps.load).toHaveBeenCalledWith(
      5,
      'g',
      expect.objectContaining({ account: 'Qme' })
    );
    expect(deps.publish).toHaveBeenCalledWith({
      account: 'Qme',
      groupId: 5,
      scope: 'g',
      previousData: {
        '5': { messageKey: keyOf(5) },
        '4': { messageKey: keyOf(4) },
      },
      legacyNoticeKeys: newest,
    });
    expect(deps.sendNotice).toHaveBeenCalledWith({
      groupId: 5,
      scope: 'g',
      keyNumber: 4,
      fingerprint: 'aabbccddeeff0011',
      memberCount: 3,
      kind: 'n',
    });
    expect(result).toEqual({
      ok: true,
      account: 'Qme',
      groupId: 5,
      scope: 'g',
      keyNumber: 4,
      fingerprint: 'aabbccddeeff0011',
      memberCount: 3,
      first: false,
      response: { signature: 'TX', timestamp: 9 },
      notice: { ok: true },
    });
  });

  it('uses the signed-in account when none is given', async () => {
    signedIn.account = 'QwalletAccount';
    deps.load.mockResolvedValue(union('ok', [entry(1, 1)]));
    await publishGroupKeyUpdate({ groupId: 5, scope: 'g' }, deps);
    expect(deps.load).toHaveBeenCalledWith(
      5,
      'g',
      expect.objectContaining({ account: 'QwalletAccount' })
    );
  });

  it('publishes nothing when another account signs in while the list is read', async () => {
    deps.load.mockImplementation(async () => {
      signedIn.account = 'Qother';
      return union('ok', [entry(1, 1)]);
    });
    await expect(
      publishGroupKeyUpdate({ groupId: 5, scope: 'g', account: 'Qme' }, deps)
    ).resolves.toEqual({ ok: false, code: 'account_changed' });
    expect(deps.publish).not.toHaveBeenCalled();
    expect(deps.sendNotice).not.toHaveBeenCalled();
    expect(groupKeyPublishFailureKey('account_changed')).toBe(
      'question:message.error.account_changed'
    );
  });

  it.each([
    ['network', 'check_failed'],
    ['no_admin_names', 'no_admin_names'],
    ['not_in_file', 'not_covered'],
  ] as const)(
    'publishes nothing when the re-read answers %s',
    async (status, code) => {
      deps.load.mockResolvedValue(union(status, [entry(3, 3)]));
      await expect(
        publishGroupKeyUpdate({ groupId: 5, scope: 'g', account: 'Qme' }, deps)
      ).resolves.toEqual({ ok: false, code });
      expect(deps.publish).not.toHaveBeenCalled();
      expect(deps.sendNotice).not.toHaveBeenCalled();
    }
  );

  it('publishes nothing when the re-read throws, and never falls back to a first key', async () => {
    deps.load.mockRejectedValue(new Error('node down'));
    await expect(
      publishGroupKeyUpdate({ groupId: 5, scope: 'g', account: 'Qme' }, deps)
    ).resolves.toEqual({ ok: false, code: 'check_failed' });
    expect(deps.publish).not.toHaveBeenCalled();
  });

  it('never takes an opened file with no valid key for "no key yet"', async () => {
    deps.load.mockResolvedValue(union('ok', []));
    await expect(
      publishGroupKeyUpdate({ groupId: 5, scope: 'g', account: 'Qme' }, deps)
    ).resolves.toEqual({ ok: false, code: 'check_failed' });
    expect(deps.publish).not.toHaveBeenCalled();
  });

  it("makes a group's first key when no file exists and the group doesn't encrypt", async () => {
    deps.load.mockResolvedValue(union('no_file'));
    deps.publish.mockResolvedValue(answer(1, true));
    const result = await publishGroupKeyUpdate(
      { groupId: 5, scope: 'g', account: 'Qme' },
      deps
    );
    expect(deps.publish).toHaveBeenCalledWith({
      account: 'Qme',
      groupId: 5,
      scope: 'g',
      previousData: null,
      legacyNoticeKeys: null,
    });
    expect(deps.sendNotice).toHaveBeenCalledWith(
      expect.objectContaining({ keyNumber: 1, kind: 'f' })
    );
    expect(result).toMatchObject({ ok: true, first: true });
  });

  it('adds a key on the kept keys when no current admin has a file (their only publisher is gone), never a first key', async () => {
    deps.load.mockResolvedValue(
      union('no_file', [entry(2, 2, { current: false })])
    );
    deps.publish.mockResolvedValue(answer(3));
    await expect(
      publishGroupKeyUpdate({ groupId: 5, scope: 'a', account: 'Qme' }, deps)
    ).resolves.toMatchObject({ ok: true, first: false, keyNumber: 3 });
    expect(deps.publish).toHaveBeenCalledWith({
      account: 'Qme',
      groupId: 5,
      scope: 'a',
      previousData: { '2': { messageKey: keyOf(2) } },
      legacyNoticeKeys: null,
    });
    expect(deps.sendNotice).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'n', keyNumber: 3 })
    );
  });

  it("reads the list once more when a current admin's file didn't read, with the files that opened kept", async () => {
    deps.load
      .mockResolvedValueOnce(
        union('ok', [entry(4, 4)], {
          partial: true,
          unreadPublishers: ['Admin Two'],
        })
      )
      .mockResolvedValueOnce(union('ok', [entry(5, 5), entry(4, 4)]));
    const result = await publishGroupKeyUpdate(
      { groupId: 5, scope: 'g', account: 'Qme' },
      deps
    );
    expect(deps.load).toHaveBeenCalledTimes(2);
    // The second read gets the first one's opened files: only what didn't
    // read is downloaded again.
    const [[, , first], [, , second]] = deps.load.mock.calls;
    expect(first.cache).toBeInstanceOf(Map);
    expect(second.cache).toBe(first.cache);
    expect(deps.publish).toHaveBeenCalledWith(
      expect.objectContaining({
        previousData: {
          '5': { messageKey: keyOf(5) },
          '4': { messageKey: keyOf(4) },
        },
      })
    );
    expect(result).toMatchObject({ ok: true });
    expect(result).not.toHaveProperty('unreadPublishers');
  });

  it("goes on from what opened when an older current admin's file still doesn't read, and says whose", async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    deps.load.mockResolvedValue(
      union('ok', [entry(4, 4), entry(3, 3)], {
        newestFileKeys: { '4': { messageKey: keyOf(4) } },
        partial: true,
        unreadPublishers: ['Admin Two'],
      })
    );
    const result = await publishGroupKeyUpdate(
      { groupId: 5, scope: 'g', account: 'Qme' },
      deps
    );
    expect(deps.load).toHaveBeenCalledTimes(2);
    // Every key that opened is carried; the new key goes above the highest.
    expect(deps.publish).toHaveBeenCalledWith({
      account: 'Qme',
      groupId: 5,
      scope: 'g',
      previousData: {
        '4': { messageKey: keyOf(4) },
        '3': { messageKey: keyOf(3) },
      },
      legacyNoticeKeys: { '4': { messageKey: keyOf(4) } },
    });
    expect(result).toMatchObject({
      ok: true,
      unreadPublishers: ['Admin Two'],
    });
    expect(warn).toHaveBeenCalledWith(expect.any(String), ['Admin Two']);
  });

  it("publishes nothing while a file this account kept didn't open (its keys would be dropped)", async () => {
    deps.load.mockResolvedValue(
      union('ok', [entry(1, 1)], { keptUnread: true })
    );
    await expect(
      publishGroupKeyUpdate({ groupId: 5, scope: 'g', account: 'Qme' }, deps)
    ).resolves.toEqual({ ok: false, code: 'check_failed' });
    // With a current admin's file unread as well: still refused, not read twice.
    deps.load.mockResolvedValue(
      union('ok', [entry(1, 1)], {
        keptUnread: true,
        partial: true,
        unreadPublishers: ['Admin Two'],
      })
    );
    await expect(
      publishGroupKeyUpdate({ groupId: 5, scope: 'a', account: 'Qme' }, deps)
    ).resolves.toEqual({ ok: false, code: 'check_failed' });
    expect(deps.load).toHaveBeenCalledTimes(2);
    expect(deps.publish).not.toHaveBeenCalled();
    expect(deps.sendNotice).not.toHaveBeenCalled();
  });

  it("adds a key when the newest current admin's file doesn't hold this account but a newer kept file holds every key", async () => {
    deps.load.mockResolvedValue(
      union(
        'not_in_file',
        [
          entry(9, 9, { current: false, publishedAt: 2_000 }),
          entry(8, 8, { current: false, publishedAt: 2_000 }),
        ],
        { newerKeptFile: true, newestPublishedAt: 1_000 }
      )
    );
    const result = await publishGroupKeyUpdate(
      { groupId: 5, scope: 'g', account: 'Qme' },
      deps
    );
    expect(deps.publish).toHaveBeenCalledWith({
      account: 'Qme',
      groupId: 5,
      scope: 'g',
      previousData: {
        '9': { messageKey: keyOf(9) },
        '8': { messageKey: keyOf(8) },
      },
      legacyNoticeKeys: null,
    });
    expect(deps.sendNotice).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'n' })
    );
    expect(result).toMatchObject({ ok: true, first: false });
  });

  it('publishes one key at a time for one account, group and list', async () => {
    deps.load.mockResolvedValue(union('ok', [entry(4, 4)]));
    let release: () => void = () => undefined;
    deps.publish.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () => resolve(answer());
        })
    );
    const first = publishGroupKeyUpdate(
      { groupId: 5, scope: 'g', account: 'Qme' },
      deps
    );
    const second = publishGroupKeyUpdate(
      { groupId: 5, scope: 'g', account: 'Qme' },
      deps
    );
    await expect(second).resolves.toEqual({ ok: false, code: 'busy' });
    // Another list, group or account isn't held up.
    await expect(
      publishGroupKeyUpdate({ groupId: 5, scope: 'a', account: 'Qme' }, deps)
    ).resolves.toMatchObject({ ok: true });
    await expect(
      publishGroupKeyUpdate({ groupId: 6, scope: 'g', account: 'Qme' }, deps)
    ).resolves.toMatchObject({ ok: true });
    signedIn.account = 'Qother';
    await expect(
      publishGroupKeyUpdate({ groupId: 5, scope: 'g', account: 'Qother' }, deps)
    ).resolves.toMatchObject({ ok: true });
    signedIn.account = 'Qme';
    release();
    await expect(first).resolves.toMatchObject({ ok: true });
    expect(deps.publish).toHaveBeenCalledTimes(4);
    // Once it is done and the list holds its key, the next one goes.
    deps.load.mockResolvedValue(
      union('ok', [
        { ...entry(5, 5), fingerprint: 'aabbccddeeff0011' },
        entry(4, 4),
      ])
    );
    await expect(
      publishGroupKeyUpdate({ groupId: 5, scope: 'g', account: 'Qme' }, deps)
    ).resolves.toMatchObject({ ok: true });
  });

  it("waits for this account's last key in the list before publishing it again", async () => {
    deps.load.mockResolvedValue(union('ok', [entry(4, 4)]));
    await expect(
      publishGroupKeyUpdate({ groupId: 5, scope: 'g', account: 'Qme' }, deps)
    ).resolves.toMatchObject({ ok: true, keyNumber: 4 });
    // Its file isn't in the search yet: the list read still lacks it.
    await expect(
      publishGroupKeyUpdate({ groupId: 5, scope: 'g', account: 'Qme' }, deps)
    ).resolves.toEqual({ ok: false, code: 'busy' });
    expect(deps.publish).toHaveBeenCalledTimes(1);
    expect(deps.sendNotice).toHaveBeenCalledTimes(1);
    // Another list, group or account isn't held up.
    await expect(
      publishGroupKeyUpdate({ groupId: 5, scope: 'a', account: 'Qme' }, deps)
    ).resolves.toMatchObject({ ok: true });
    await expect(
      publishGroupKeyUpdate({ groupId: 6, scope: 'g', account: 'Qme' }, deps)
    ).resolves.toMatchObject({ ok: true });
    signedIn.account = 'Qother';
    await expect(
      publishGroupKeyUpdate({ groupId: 5, scope: 'g', account: 'Qother' }, deps)
    ).resolves.toMatchObject({ ok: true });
    signedIn.account = 'Qme';
    // The list holds it, under any number: the next key goes on top of it.
    deps.load.mockResolvedValue(
      union('ok', [
        { ...entry(7, 7), fingerprint: 'aabbccddeeff0011' },
        entry(4, 4),
      ])
    );
    await expect(
      publishGroupKeyUpdate({ groupId: 5, scope: 'g', account: 'Qme' }, deps)
    ).resolves.toMatchObject({ ok: true });
    expect(deps.publish).toHaveBeenLastCalledWith(
      expect.objectContaining({
        groupId: 5,
        scope: 'g',
        previousData: {
          '7': { messageKey: keyOf(7) },
          '4': { messageKey: keyOf(4) },
        },
      })
    );
  });

  it('publishes the list again once the wait for its last key runs out', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      deps.load.mockResolvedValue(union('ok', [entry(4, 4)]));
      await expect(
        publishGroupKeyUpdate({ groupId: 5, scope: 'g', account: 'Qme' }, deps)
      ).resolves.toMatchObject({ ok: true });
      vi.setSystemTime(Date.now() + GROUP_KEY_PUBLISH_PENDING_MS - 1_000);
      await expect(
        publishGroupKeyUpdate({ groupId: 5, scope: 'g', account: 'Qme' }, deps)
      ).resolves.toEqual({ ok: false, code: 'busy' });
      // A publish that never lands doesn't hold the list for good.
      vi.setSystemTime(Date.now() + 1_000);
      await expect(
        publishGroupKeyUpdate({ groupId: 5, scope: 'g', account: 'Qme' }, deps)
      ).resolves.toMatchObject({ ok: true });
      expect(deps.publish).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('frees the list for the next publish after one that failed or threw', async () => {
    deps.load.mockRejectedValueOnce(new Error('boom'));
    await expect(
      publishGroupKeyUpdate({ groupId: 5, scope: 'g', account: 'Qme' }, deps)
    ).resolves.toEqual({ ok: false, code: 'check_failed' });
    deps.load.mockResolvedValue(union('ok', [entry(4, 4)]));
    deps.publish.mockRejectedValueOnce(new Error('node down'));
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    // Logged with the group and list; its text never reaches the result.
    await expect(
      publishGroupKeyUpdate({ groupId: 5, scope: 'g', account: 'Qme' }, deps)
    ).resolves.toEqual({ ok: false, code: 'unexpected' });
    expect(logged).toHaveBeenCalledWith(
      'Group key update failed unexpectedly',
      expect.objectContaining({ groupId: 5, scope: 'g' })
    );
    logged.mockRestore();
    await expect(
      publishGroupKeyUpdate({ groupId: 5, scope: 'g', account: 'Qme' }, deps)
    ).resolves.toMatchObject({ ok: true });
  });

  it.each([
    ['the highest number is taken', [entry(999_999_999, 9)]],
    [
      'a moved key would need a number above the highest',
      [
        entry(999_999_998, 8, { publishedAt: 2_000 }),
        entry(999_999_998, 9, { publishedAt: 1_000 }),
      ],
    ],
  ])('says no key can be added when %s, in words', async (_name, entries) => {
    deps.load.mockResolvedValue(union('ok', entries));
    await expect(
      publishGroupKeyUpdate({ groupId: 5, scope: 'g', account: 'Qme' }, deps)
    ).resolves.toEqual({ ok: false, code: 'key_number_limit' });
    expect(deps.publish).not.toHaveBeenCalled();
  });

  describe('a group whose search found no key file', () => {
    const bridge = (window: Window) =>
      window as unknown as { reticulumChat?: Record<string, unknown> };
    afterEach(() => {
      delete bridge(window).reticulumChat;
    });

    it.each([
      ['records it as encrypting', { success: true, groupIds: [5] }, true],
      ["can't read its record", { success: false, error: 'read_failed' }, true],
      [
        'has Reticulum chat starting',
        { success: false, error: 'not_running' },
        true,
      ],
      [
        'has Reticulum chat switched off',
        { success: false, error: 'not_running' },
        false,
      ],
      ['records it as not encrypting', { success: true, groupIds: [] }, true],
    ])(
      "makes the group's first key when this PC %s",
      async (_name, record, enabled) => {
        const getE2eGroups = vi.fn(async () => record);
        const isEnabled = vi.fn(async () => enabled);
        bridge(window).reticulumChat = { getE2eGroups, isEnabled };
        deps.load.mockResolvedValue(union('no_file'));
        deps.publish.mockResolvedValue(answer(1, true));
        await expect(
          publishGroupKeyUpdate(
            { groupId: 5, scope: 'g', account: 'Qme' },
            deps
          )
        ).resolves.toMatchObject({ ok: true, first: true, keyNumber: 1 });
        expect(deps.publish).toHaveBeenCalledWith({
          account: 'Qme',
          groupId: 5,
          scope: 'g',
          previousData: null,
          legacyNoticeKeys: null,
        });
        expect(deps.sendNotice).toHaveBeenCalledWith(
          expect.objectContaining({ kind: 'f', keyNumber: 1 })
        );
        // The record isn't what decides it.
        expect(getE2eGroups).not.toHaveBeenCalled();
      }
    );

    it('makes it where this window has no Reticulum chat at all', async () => {
      deps.load.mockResolvedValue(union('no_file'));
      deps.publish.mockResolvedValue(answer(1, true));
      await expect(
        publishGroupKeyUpdate({ groupId: 5, scope: 'g', account: 'Qme' }, deps)
      ).resolves.toMatchObject({ ok: true, first: true });
    });

    it.each([
      ["the search couldn't be made", union('network')],
      [
        "the search couldn't be made, with kept keys",
        union('network', [entry(2, 2, { current: false })]),
      ],
      ['no admin has a registered name', union('no_admin_names')],
      [
        "a file this account kept didn't open",
        union('no_file', [], { keptUnread: true }),
      ],
      [
        "the newest current admin's file didn't read",
        union('network', [], {
          partial: true,
          unreadPublishers: ['Admin Two'],
        }),
      ],
    ])(
      'never makes a first key in a group it records when %s',
      async (_name, read) => {
        bridge(window).reticulumChat = {
          getE2eGroups: vi.fn(async () => ({ success: true, groupIds: [5] })),
          isEnabled: vi.fn(async () => true),
        };
        deps.load.mockResolvedValue(read);
        const result = await publishGroupKeyUpdate(
          { groupId: 5, scope: 'g', account: 'Qme' },
          deps
        );
        expect(result).toMatchObject({ ok: false });
        expect(deps.publish).not.toHaveBeenCalled();
        expect(deps.sendNotice).not.toHaveBeenCalled();
      }
    );

    it("goes on what opened when an older current admin's file didn't read twice, never as a first key", async () => {
      deps.load.mockResolvedValue(
        union('ok', [entry(4, 4)], {
          partial: true,
          unreadPublishers: ['Admin Two'],
        })
      );
      await expect(
        publishGroupKeyUpdate({ groupId: 5, scope: 'g', account: 'Qme' }, deps)
      ).resolves.toMatchObject({ ok: true, first: false });
      expect(deps.publish).toHaveBeenCalledWith(
        expect.objectContaining({ previousData: { '4': expect.any(Object) } })
      );
    });
  });

  it('makes a first admin key, and sends no legacy notice keys', async () => {
    deps.load.mockResolvedValue({ ...union('no_file'), scope: 'a' });
    deps.publish.mockResolvedValue(answer(1, true));
    const result = await publishGroupKeyUpdate(
      { groupId: 5, scope: 'a', account: 'Qme' },
      deps
    );
    expect(deps.publish).toHaveBeenCalledWith({
      account: 'Qme',
      groupId: 5,
      scope: 'a',
      previousData: null,
      legacyNoticeKeys: null,
    });
    expect(deps.sendNotice).toHaveBeenCalledWith(
      expect.objectContaining({ scope: 'a', kind: 'f' })
    );
    expect(result).toMatchObject({ ok: true, scope: 'a' });
  });

  it('sends the legacy notice keys only for the group key', async () => {
    deps.load.mockResolvedValue({
      ...union('ok', [entry(2, 2)], { newestFileKeys: { '2': {} } }),
      scope: 'a',
    });
    await publishGroupKeyUpdate(
      { groupId: 5, scope: 'a', account: 'Qme' },
      deps
    );
    expect(deps.publish).toHaveBeenCalledWith(
      expect.objectContaining({ legacyNoticeKeys: null })
    );
  });

  it.each([
    [{ error: 'Only an admin of this group can do this.' }],
    [undefined],
    [{ signature: 'TX' }],
  ])('sends no notice when the publish fails (%j)', async (response) => {
    deps.load.mockResolvedValue(union('ok', [entry(2, 2)]));
    deps.publish.mockResolvedValue(response);
    const result = await publishGroupKeyUpdate(
      { groupId: 5, scope: 'g', account: 'Qme' },
      deps
    );
    expect(result).toMatchObject({ ok: false, code: 'publish_failed' });
    expect(deps.sendNotice).not.toHaveBeenCalled();
  });

  it('answers published even when the notice could not go out', async () => {
    deps.load.mockResolvedValue(union('ok', [entry(2, 2)]));
    deps.sendNotice.mockResolvedValue({ ok: false, error: 'not_admin' });
    await expect(
      publishGroupKeyUpdate({ groupId: 5, scope: 'g', account: 'Qme' }, deps)
    ).resolves.toMatchObject({
      ok: true,
      notice: { ok: false, error: 'not_admin' },
    });
  });

  it('tells the key loader the new key number after a publish', async () => {
    deps.load.mockResolvedValue(union('ok', [entry(2, 2)]));
    const seen: unknown[] = [];
    const listener = (event: CustomEvent) => seen.push(event.detail);
    subscribeToEvent(GROUP_KEY_PUBLISHED_EVENT, listener);
    try {
      await publishGroupKeyUpdate(
        { groupId: 5, scope: 'g', account: 'Qme' },
        deps
      );
      deps.publish.mockResolvedValue({ error: 'failed' });
      await publishGroupKeyUpdate(
        { groupId: 5, scope: 'g', account: 'Qme' },
        deps
      );
    } finally {
      unsubscribeFromEvent(GROUP_KEY_PUBLISHED_EVENT, listener);
    }
    expect(seen).toEqual([
      { account: 'Qme', groupId: 5, scope: 'g', keyNumber: 4 },
    ]);
  });

  it('uses the loader itself when no stand-in is given', async () => {
    vi.mocked(loadGroupKeyUnion).mockResolvedValue(union('network'));
    await expect(
      publishGroupKeyUpdate(
        { groupId: 5, scope: 'g', account: 'Qme' },
        { publish: deps.publish }
      )
    ).resolves.toEqual({ ok: false, code: 'check_failed' });
    expect(loadGroupKeyUnion).toHaveBeenCalledWith(
      5,
      'g',
      expect.objectContaining({ account: 'Qme' })
    );
  });

  it('names a reason for every failure', () => {
    expect(groupKeyPublishFailureKey('check_failed')).toBe(
      'group:chat_keys.check_failed'
    );
    // No admin with a name: nothing to check against, shown as "couldn't
    // check" (design: the interface never says "key file").
    expect(groupKeyPublishFailureKey('no_admin_names')).toBe(
      'group:chat_keys.check_failed'
    );
    expect(groupKeyPublishFailureKey('key_number_limit')).toBe(
      'group:message.error.key_number_limit'
    );
    expect(groupKeyPublishFailureKey('not_covered')).toBe(
      'group:message.error.key_not_covered'
    );
    expect(groupKeyPublishFailureKey('busy')).toBe(
      'group:message.error.key_publish_busy'
    );
    expect(groupKeyPublishFailureKey('publish_failed')).toBe(
      'auth:message.error.reencrypt_secret_key'
    );
    expect(groupKeyPublishFailureKey('unexpected')).toBe(
      'auth:message.error.reencrypt_secret_key'
    );
  });
});

describe('an admin key update that leaves out an admin the key it replaces lists', () => {
  const store = getDefaultStore();
  // The group key's newest file time, as the key loader last loaded it.
  const groupKeyLoaded = (newestPublishedAt: number, account = 'Qme') =>
    store.set(groupE2eKeyStatesAtom, {
      account,
      states: {
        '5': { g: { state: 'covered', newestPublishedAt, marked: true } },
      },
    });
  // The admin key replaced: its newest file is from 500.
  const adminKeyRead = (extra: Partial<GroupKeyUnionResult>) =>
    deps.load.mockResolvedValue({
      ...union('ok', [entry(2, 2, { publishedAt: 500 })], {
        newestPublishedAt: 500,
        ...extra,
      }),
      scope: 'a',
    });
  const sealedFor = (recipients: string[]) =>
    deps.publish.mockResolvedValue({
      ...answer(3),
      groupKey: { ...answer(3).groupKey, recipients },
    });
  const updateAdminKey = () =>
    publishGroupKeyUpdate({ groupId: 5, scope: 'a', account: 'Qme' }, deps);

  beforeEach(() => {
    store.set(groupKeyAdminRemovalsAtom, { account: '', groups: {} });
    store.set(groupE2eKeyStatesAtom, { account: '', states: {} });
  });

  it("records the group key's newest file time for the group, for this account", async () => {
    store.set(groupKeyAdminRemovalsAtom, {
      account: 'Qme',
      groups: { '6': 100 },
    });
    groupKeyLoaded(300);
    adminKeyRead({ recipients: ['Qowner', 'Qme', 'Qdemoted'] });
    sealedFor(['Qowner', 'Qme']);
    await expect(updateAdminKey()).resolves.toMatchObject({ ok: true });
    expect(store.get(groupKeyAdminRemovalsAtom)).toEqual({
      account: 'Qme',
      groups: { '5': 300, '6': 100 },
    });
  });

  it('compares the sealed-for count for an admin key from an older Hub', async () => {
    groupKeyLoaded(300);
    adminKeyRead({ memberCount: 3 });
    sealedFor(['Qowner', 'Qme']);
    await updateAdminKey();
    expect(store.get(groupKeyAdminRemovalsAtom)).toEqual({
      account: 'Qme',
      groups: { '5': 300 },
    });
  });

  it.each([
    [
      'no admin is left out',
      () => {
        groupKeyLoaded(300);
        adminKeyRead({ recipients: ['Qowner', 'Qme'] });
        sealedFor(['Qowner', 'Qme', 'Qpromoted']);
      },
    ],
    [
      'the group key file is newer than the admin key replaced',
      () => {
        groupKeyLoaded(600);
        adminKeyRead({ recipients: ['Qowner', 'Qme', 'Qdemoted'] });
        sealedFor(['Qowner', 'Qme']);
      },
    ],
    [
      "only another account's group key is loaded",
      () => {
        groupKeyLoaded(300, 'Qother');
        adminKeyRead({ recipients: ['Qowner', 'Qme', 'Qdemoted'] });
        sealedFor(['Qowner', 'Qme']);
      },
    ],
  ])('records nothing when %s', async (_case, setUp) => {
    setUp();
    await expect(updateAdminKey()).resolves.toMatchObject({ ok: true });
    expect(store.get(groupKeyAdminRemovalsAtom)).toEqual({
      account: '',
      groups: {},
    });
  });
});

describe('the note a published key leaves for the group chat', () => {
  beforeEach(() => window.localStorage.clear());

  it('names who the new key and the one it replaced were sealed for', async () => {
    deps.load.mockResolvedValue(
      union('ok', [entry(4, 4)], {
        recipients: ['Qme', 'Qold'],
        newestPublishedAt: 500,
      })
    );
    deps.publish.mockResolvedValue({
      ...answer(5),
      groupKey: { ...answer(5).groupKey, recipients: ['Qme', 'Qnew'] },
    });
    await publishGroupKeyUpdate(
      { groupId: 5, scope: 'g', account: 'Qme' },
      deps
    );
    expect(pendingGroupKeyUpdateNotices('Qme', 5)).toEqual([
      expect.objectContaining({
        account: 'Qme',
        groupId: 5,
        scope: 'g',
        keyNumber: 5,
        first: false,
        recipients: ['Qme', 'Qnew'],
        previousRecipients: ['Qme', 'Qold'],
        previousPublishedAt: 500,
        notCurrent: false,
      }),
    ]);
  });

  it("says when chat's newest key was in a file no current admin publishes", async () => {
    getDefaultStore().set(groupE2eKeyStatesAtom, {
      account: 'Qme',
      states: {
        '5': {
          g: {
            state: 'covered',
            marked: true,
            sendingKeyWithheld: 'newest_key_not_current',
          },
        },
      },
    });
    deps.load.mockResolvedValue(union('ok', [entry(4, 4)]));
    await publishGroupKeyUpdate(
      { groupId: 5, scope: 'g', account: 'Qme' },
      deps
    );
    expect(pendingGroupKeyUpdateNotices('Qme', 5)[0]).toMatchObject({
      notCurrent: true,
      previousRecipients: null,
    });
    getDefaultStore().set(groupE2eKeyStatesAtom, { account: '', states: {} });
  });

  it('marks a first key, and leaves no note when the publish fails', async () => {
    deps.load.mockResolvedValue(union('no_file'));
    deps.publish.mockResolvedValue(answer(1, true));
    await publishGroupKeyUpdate(
      { groupId: 5, scope: 'a', account: 'Qme' },
      deps
    );
    expect(pendingGroupKeyUpdateNotices('Qme', 5)).toEqual([
      expect.objectContaining({ scope: 'a', keyNumber: 1, first: true }),
    ]);
    window.localStorage.clear();
    clearPendingGroupKeyPublishes();
    deps.publish.mockResolvedValue({ error: 'nope' } as never);
    await publishGroupKeyUpdate(
      { groupId: 6, scope: 'g', account: 'Qme' },
      deps
    );
    expect(pendingGroupKeyUpdateNotices('Qme', 6)).toEqual([]);
  });
});
