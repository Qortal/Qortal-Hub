import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { storage } = vi.hoisted(() => ({
  storage: new Map<string, unknown>(),
}));

vi.mock('../../App', () => ({ getBaseApiReact: () => 'http://node' }));
vi.mock('../../utils/chromeStorage', () => ({
  getData: vi.fn(async (key: string) =>
    storage.has(key) ? JSON.parse(JSON.stringify(storage.get(key))) : null
  ),
  storeData: vi.fn(async (key: string, value: unknown) => {
    storage.set(key, JSON.parse(JSON.stringify(value)));
    return 'ok';
  }),
}));

import { storeData } from '../../utils/chromeStorage';
import {
  SEEN_GROUP_KEYS_MAX_CHARS,
  SEEN_GROUP_KEYS_NO_ROOM_MS,
  SEEN_GROUP_KEYS_PER_LIST,
  noteSeenGroupKeys,
  type SeenGroupKey,
} from './groupKeySeenStore';

const ACCOUNT = 'QaccountOne';
/** A fingerprint: 16 hex characters. */
const fp = (n: number) => n.toString(16).padStart(16, '0');
const note = (fingerprints: string[], scope: 'g' | 'a' = 'g', group = 5) =>
  noteSeenGroupKeys(ACCOUNT, group, scope, fingerprints);
/** The answer's load numbers. */
const asObject = (seen: Map<string, SeenGroupKey>) =>
  Object.fromEntries([...seen].map(([key, value]) => [key, value.load]));
/** The stored record of one list. */
const storedList = (slot = '5:g', account = ACCOUNT) =>
  (
    storage.get(`group-key-seen-${account}`) as
      | Record<
          string,
          {
            next: number;
            seen: Record<string, number>;
            published?: Record<string, number>;
          }
        >
      | undefined
  )?.[slot];
/** A stored list of `count` keys (about 21 characters of JSON each). */
const filler = (count: number, from: number, at: number) => {
  const seen: Record<string, number> = {};
  for (let i = 0; i < count; i++) seen[fp(from + i)] = 1;
  return { next: 2, seen, at };
};

beforeEach(() => {
  storage.clear();
  vi.mocked(storeData).mockClear();
});
afterEach(() => vi.restoreAllMocks());

describe('the keys this Hub has seen', () => {
  it('gives every key of a first load one number, and keys a later load brings the next', async () => {
    expect(asObject(await note([fp(2), fp(1)]))).toEqual({
      [fp(2)]: 1,
      [fp(1)]: 1,
    });
    // Nothing new: no number used, nothing written.
    vi.mocked(storeData).mockClear();
    expect(asObject(await note([fp(2), fp(1)]))).toEqual({
      [fp(2)]: 1,
      [fp(1)]: 1,
    });
    expect(storeData).not.toHaveBeenCalled();
    expect(asObject(await note([fp(3), fp(2), fp(1)]))).toEqual({
      [fp(3)]: 2,
      [fp(2)]: 1,
      [fp(1)]: 1,
    });
    expect(asObject(await note([fp(4)]))).toEqual({ [fp(4)]: 3 });
  });

  it('keeps a key it saw once, though later loads no longer hold it, so sent again it is still old', async () => {
    await note([fp(1)]);
    await note([fp(2)]);
    await note([fp(3)]);
    expect(asObject(await note([fp(1), fp(4)]))).toEqual({
      [fp(1)]: 1,
      [fp(4)]: 4,
    });
  });

  it('keeps each account and list apart, and never a key', async () => {
    await note([fp(1)], 'g');
    await note([fp(9)], 'a');
    await note([fp(9)], 'g', 6);
    await noteSeenGroupKeys('QaccountTwo', 5, 'g', [fp(1), fp(2)]);
    expect(asObject(await note([fp(2)], 'g'))).toEqual({ [fp(2)]: 2 });
    // Fingerprints, load numbers and when the list last changed (the order
    // a full record drops other groups' lists in).
    const at = expect.any(Number);
    expect(storage.get(`group-key-seen-${ACCOUNT}`)).toEqual({
      '5:g': { next: 3, seen: { [fp(1)]: 1, [fp(2)]: 2 }, at },
      '5:a': { next: 2, seen: { [fp(9)]: 1 }, at },
      '6:g': { next: 2, seen: { [fp(9)]: 1 }, at },
    });
    expect(storage.get('group-key-seen-QaccountTwo')).toEqual({
      '5:g': { next: 2, seen: { [fp(1)]: 1, [fp(2)]: 1 }, at },
    });
  });

  it('records loads that run at the same time one after another, losing no key', async () => {
    const [one, two] = await Promise.all([note([fp(1)]), note([fp(2)])]);
    expect(asObject(one)).toEqual({ [fp(1)]: 1 });
    expect(asObject(two)).toEqual({ [fp(2)]: 2 });
    expect(asObject(await note([fp(1), fp(2)]))).toEqual({
      [fp(1)]: 1,
      [fp(2)]: 2,
    });
  });

  it('leaves out malformed stored parts and never gives a number twice', async () => {
    storage.set(`group-key-seen-${ACCOUNT}`, {
      '5:g': {
        next: 2,
        seen: { [fp(1)]: 1, [fp(2)]: 7, nothex: 3, [fp(3)]: -1 },
      },
    });
    // The next number is above every number given (7), whatever was stored.
    expect(asObject(await note([fp(1), fp(2), fp(4)]))).toEqual({
      [fp(1)]: 1,
      [fp(2)]: 7,
      [fp(4)]: 8,
    });
    // The malformed parts aren't written back.
    expect(storedList()).toMatchObject({
      next: 9,
      seen: { [fp(1)]: 1, [fp(2)]: 7, [fp(4)]: 8 },
    });
    expect(Object.keys(storedList()!.seen)).toHaveLength(3);
    storage.set(`group-key-seen-${ACCOUNT}`, { '5:g': 'garbage' });
    expect(asObject(await note([fp(1)]))).toEqual({ [fp(1)]: 1 });
  });

  it("doesn't record an empty load or a fingerprint that isn't one", async () => {
    expect(asObject(await note([]))).toEqual({});
    expect(asObject(await note(['xyz']))).toEqual({});
    expect(storage.size).toBe(0);
  });

  it('never forgets a key it gave a number, and records none of a load whose new keys would take the list over the limit', async () => {
    const old = Array.from({ length: SEEN_GROUP_KEYS_PER_LIST - 2 }, (_, i) =>
      fp(i + 1)
    );
    await note(old.slice(0, 10));
    await note(old.slice(10));
    // Three new keys don't fit (two would): none is recorded, nothing is
    // written, and the known key keeps its number.
    vi.mocked(storeData).mockClear();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const answer = await note([
      fp(100_001),
      fp(100_002),
      fp(100_003),
      old[20],
      old[0],
    ]);
    expect(asObject(answer)).toEqual({ [old[20]]: 2, [old[0]]: 1 });
    expect(storeData).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalled();
    // Two new keys fit: both get the next number, and every older key stays.
    expect(asObject(await note([fp(100_001), fp(100_002), old[5]]))).toEqual({
      [fp(100_001)]: 3,
      [fp(100_002)]: 3,
      [old[5]]: 1,
    });
    const { seen } = storedList()!;
    expect(Object.keys(seen)).toHaveLength(SEEN_GROUP_KEYS_PER_LIST);
    expect(
      old.every((item) => seen[item] === (old.indexOf(item) < 10 ? 1 : 2))
    ).toBe(true);
    // Full: a later new key gets no number, a known one keeps its own.
    expect(asObject(await note([fp(100_004), old[0]]))).toEqual({
      [old[0]]: 1,
    });
    expect(storedList()!.next).toBe(4);
  });

  it('records none of a load that alone holds more keys than fit, and numbers them once they fit', async () => {
    const many = Array.from({ length: SEEN_GROUP_KEYS_PER_LIST + 2 }, (_, i) =>
      fp(i + 1)
    );
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect((await note(many)).size).toBe(0);
    expect(storage.size).toBe(0);
    expect(asObject(await note([many[0]]))).toEqual({ [many[0]]: 1 });
  });

  it("gives a load's new keys no number when the write fails, and the next load numbers them", async () => {
    await note([fp(1)]);
    vi.mocked(storeData).mockRejectedValueOnce(new Error('storage'));
    expect(asObject(await note([fp(2), fp(1)]))).toEqual({ [fp(1)]: 1 });
    expect(asObject(await note([fp(2), fp(1)]))).toEqual({
      [fp(2)]: 2,
      [fp(1)]: 1,
    });
  });

  it("when the account's record is full, drops the lists of groups Core says the account isn't in, oldest first, never its own groups' or the one being written", async () => {
    storage.set(`group-key-seen-${ACCOUNT}`, {
      '5:g': filler(10, 1, 50),
      '9:g': filler(26_000, 1_000_000, 100),
      '10:a': filler(14_000, 2_000_000, 200),
      '11:g': filler(10_000, 3_000_000, 10),
    });
    expect(
      JSON.stringify(storage.get(`group-key-seen-${ACCOUNT}`)).length
    ).toBeGreaterThan(SEEN_GROUP_KEYS_MAX_CHARS);
    const readMemberGroups = vi.fn(async () => new Set([11]));
    expect(
      asObject(
        await noteSeenGroupKeys(ACCOUNT, 5, 'g', [fp(500), fp(1)], {
          readMemberGroups,
        })
      )
    ).toEqual({ [fp(500)]: 2, [fp(1)]: 1 });
    expect(readMemberGroups).toHaveBeenCalledWith(ACCOUNT);
    const stored = storage.get(`group-key-seen-${ACCOUNT}`) as Record<
      string,
      unknown
    >;
    // Group 9's list was the oldest of the groups the account isn't in, and
    // dropping it was enough. Group 5's own list stays, though Core didn't
    // list it either.
    expect(Object.keys(stored).sort()).toEqual(['10:a', '11:g', '5:g']);
    expect(JSON.stringify(stored).length).toBeLessThanOrEqual(
      SEEN_GROUP_KEYS_MAX_CHARS
    );
  });

  it('never drops the list being written to make room: with nothing else to drop, the write is skipped', async () => {
    const before = {
      '9:g': filler(1_000, 1_000_000, 10),
      '11:g': filler(35_000, 2_000_000, 20),
      '5:g': filler(15_000, 3_000_000, 30),
    };
    storage.set(`group-key-seen-${ACCOUNT}`, before);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.mocked(storeData).mockClear();
    // Only group 11 is the account's: group 9's list goes, and that isn't
    // enough; group 5's own list is never dropped for its new key.
    expect(
      asObject(
        await noteSeenGroupKeys(ACCOUNT, 5, 'g', [fp(3_000_000), fp(1)], {
          readMemberGroups: async () => new Set([11]),
        })
      )
    ).toEqual({ [fp(3_000_000)]: 1 });
    expect(storeData).not.toHaveBeenCalled();
    expect(storage.get(`group-key-seen-${ACCOUNT}`)).toEqual(before);
  });

  it("drops nothing and gives the new keys no number when Core can't say, or every list is a group the account is in; then asks Core again only after a while", async () => {
    const full = {
      '5:g': filler(10, 1, 50),
      '9:g': filler(26_000, 1_000_000, 100),
      '10:a': filler(24_000, 2_000_000, 200),
    };
    storage.set(`group-key-seen-${ACCOUNT}`, full);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.mocked(storeData).mockClear();
    const failed = vi.fn(async () => null);
    expect(
      asObject(
        await noteSeenGroupKeys(ACCOUNT, 5, 'g', [fp(500), fp(1)], {
          readMemberGroups: failed,
        })
      )
    ).toEqual({ [fp(1)]: 1 });
    expect(storeData).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalled();
    // A failed read is asked again on the next load; a read that lists every
    // group isn't, for a while.
    const member = vi.fn(async () => new Set([5, 9, 10]));
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    expect(
      asObject(
        await noteSeenGroupKeys(ACCOUNT, 5, 'g', [fp(500), fp(1)], {
          readMemberGroups: member,
        })
      )
    ).toEqual({ [fp(1)]: 1 });
    expect(member).toHaveBeenCalledTimes(1);
    await noteSeenGroupKeys(ACCOUNT, 5, 'g', [fp(500)], {
      readMemberGroups: member,
    });
    expect(member).toHaveBeenCalledTimes(1);
    now.mockReturnValue(1_000_000 + SEEN_GROUP_KEYS_NO_ROOM_MS);
    await noteSeenGroupKeys(ACCOUNT, 5, 'g', [fp(500)], {
      readMemberGroups: member,
    });
    expect(member).toHaveBeenCalledTimes(2);
    expect(storeData).not.toHaveBeenCalled();
    expect(storage.get(`group-key-seen-${ACCOUNT}`)).toEqual(full);
  });

  it('skips the write when the whole record would be too large, giving the new keys no number', async () => {
    // Another list already takes the whole room (about 21 characters a key).
    const filler = { next: 2, seen: {} as Record<string, number> };
    for (let i = 1; i <= SEEN_GROUP_KEYS_MAX_CHARS / 20; i++)
      filler.seen[fp(1_000_000 + i)] = 1;
    storage.set(`group-key-seen-${ACCOUNT}`, { '9:g': filler });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.mocked(storeData).mockClear();
    expect(
      asObject(
        await noteSeenGroupKeys(ACCOUNT, 5, 'g', [fp(1)], {
          readMemberGroups: async () => new Set([9]),
        })
      )
    ).toEqual({});
    expect(storeData).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalled();
  });
});

describe('the file that first brought each key', () => {
  /** The answer: each key's load number and first file's time, if any. */
  const answered = (seen: Map<string, SeenGroupKey>) =>
    Object.fromEntries(seen);
  const noteWith = (
    fingerprints: string[],
    times: Record<string, number>,
    options: { readMemberGroups?: () => Promise<Set<number> | null> } = {}
  ) =>
    noteSeenGroupKeys(ACCOUNT, 5, 'g', fingerprints, {
      ...options,
      publishedAt: new Map(Object.entries(times)),
    });

  it('keeps the time given for the keys a load brings first, and never changes or fills it in later', async () => {
    expect(
      answered(
        await noteWith([fp(1), fp(2), fp(3)], { [fp(1)]: 100, [fp(2)]: 200 })
      )
    ).toEqual({
      [fp(1)]: { load: 1, publishedAt: 100 },
      [fp(2)]: { load: 1, publishedAt: 200 },
      [fp(3)]: { load: 1 },
    });
    // Later loads give other times for known keys, and one for key 3.
    expect(
      answered(
        await noteWith([fp(1), fp(3), fp(4)], {
          [fp(1)]: 50,
          [fp(3)]: 300,
          [fp(4)]: 400,
        })
      )
    ).toEqual({
      [fp(1)]: { load: 1, publishedAt: 100 },
      [fp(3)]: { load: 1 },
      [fp(4)]: { load: 2, publishedAt: 400 },
    });
    expect(storedList()).toEqual({
      next: 3,
      seen: { [fp(1)]: 1, [fp(2)]: 1, [fp(3)]: 1, [fp(4)]: 2 },
      published: { [fp(1)]: 100, [fp(2)]: 200, [fp(4)]: 400 },
      at: expect.any(Number),
    });
  });

  it('a record from before these times were kept: its keys keep their numbers and get no time, now or later', async () => {
    storage.set(`group-key-seen-${ACCOUNT}`, {
      '5:g': { next: 2, seen: { [fp(1)]: 1 } },
    });
    expect(
      answered(await noteWith([fp(1), fp(2)], { [fp(1)]: 100, [fp(2)]: 200 }))
    ).toEqual({
      [fp(1)]: { load: 1 },
      [fp(2)]: { load: 2, publishedAt: 200 },
    });
    expect(storedList()).toEqual({
      next: 3,
      seen: { [fp(1)]: 1, [fp(2)]: 2 },
      published: { [fp(2)]: 200 },
      at: expect.any(Number),
    });
  });

  it('leaves out malformed stored times, and times of keys it has no number for', async () => {
    storage.set(`group-key-seen-${ACCOUNT}`, {
      '5:g': {
        next: 2,
        seen: { [fp(1)]: 1, [fp(2)]: 1, [fp(3)]: 1, [fp(4)]: 1, [fp(5)]: 1 },
        published: {
          [fp(1)]: 100,
          [fp(2)]: 0,
          [fp(3)]: 1.5,
          [fp(4)]: '400',
          [fp(9)]: 900,
          constructor: 700,
        },
      },
    });
    expect(
      answered(await noteWith([fp(1), fp(2), fp(3), fp(4), fp(6)], {}))
    ).toEqual({
      [fp(1)]: { load: 1, publishedAt: 100 },
      [fp(2)]: { load: 1 },
      [fp(3)]: { load: 1 },
      [fp(4)]: { load: 1 },
      [fp(6)]: { load: 2 },
    });
    expect(storedList()?.published).toEqual({ [fp(1)]: 100 });
    // Times given that aren't times are not kept either.
    expect(
      answered(await noteWith([fp(7), fp(8)], { [fp(7)]: -5, [fp(8)]: 0 }))
    ).toEqual({ [fp(7)]: { load: 3 }, [fp(8)]: { load: 3 } });
    // A list of times that isn't one is ignored.
    storage.set(`group-key-seen-${ACCOUNT}`, {
      '5:g': { next: 2, seen: { [fp(1)]: 1 }, published: [100] },
    });
    expect(answered(await noteWith([fp(1)], {}))).toEqual({
      [fp(1)]: { load: 1 },
    });
  });

  it('answers the stored times when the write fails or the record is full', async () => {
    await noteWith([fp(1)], { [fp(1)]: 100 });
    vi.mocked(storeData).mockRejectedValueOnce(new Error('storage'));
    expect(answered(await noteWith([fp(2), fp(1)], { [fp(2)]: 200 }))).toEqual({
      [fp(1)]: { load: 1, publishedAt: 100 },
    });
    // The record full of a group the account is in.
    const record = storage.get(`group-key-seen-${ACCOUNT}`) as Record<
      string,
      unknown
    >;
    record['9:g'] = filler(SEEN_GROUP_KEYS_MAX_CHARS / 20, 1_000_000, 1);
    storage.set(`group-key-seen-${ACCOUNT}`, record);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(
      answered(
        await noteWith(
          [fp(2), fp(1)],
          { [fp(2)]: 200 },
          { readMemberGroups: async () => new Set([5, 9]) }
        )
      )
    ).toEqual({ [fp(1)]: { load: 1, publishedAt: 100 } });
  });

  it('fits a list at the most keys allowed, each with a real publish time, in the account’s record', async () => {
    const many = Array.from({ length: SEEN_GROUP_KEYS_PER_LIST }, (_, i) =>
      fp(10_000_000 + i)
    );
    const times = Object.fromEntries(
      many.map((item, i) => [item, 1_764_600_000_000 + i])
    );
    const answer = await noteWith(many, times);
    expect(answer.size).toBe(SEEN_GROUP_KEYS_PER_LIST);
    expect(answer.get(many[0])).toEqual({
      load: 1,
      publishedAt: 1_764_600_000_000,
    });
    expect(
      JSON.stringify(storage.get(`group-key-seen-${ACCOUNT}`)).length
    ).toBeLessThan(SEEN_GROUP_KEYS_MAX_CHARS);
  });
});
