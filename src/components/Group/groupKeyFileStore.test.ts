import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { storage } = vi.hoisted(() => ({ storage: new Map<string, unknown>() }));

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

import {
  KEPT_KEY_FILE_MAX_CHARS,
  KEPT_KEY_FILES_MAX_CHARS,
  keepStoredGroupKeyFiles,
  readMemberGroupsFromCore,
  readStoredGroupKeyFiles,
} from './groupKeyFileStore';

const ACCOUNT = 'QaccountOne';
const file = (publishedAt: number, size = 100) => ({
  publisher: 'Admin One',
  identifier: 'symmetric-qchat-group-5',
  publishedAt,
  data: 'A'.repeat(size),
});

beforeEach(() => {
  storage.clear();
});

describe('the key files kept for an account', () => {
  it('keeps files and reads them back', async () => {
    await keepStoredGroupKeyFiles(ACCOUNT, 5, 'g', [file(1), file(2)]);
    expect(
      (await readStoredGroupKeyFiles(ACCOUNT, 5, 'g')).map(
        (kept) => kept.publishedAt
      )
    ).toEqual([1, 2]);
  });

  it("doesn't keep a file above the size limit", async () => {
    await keepStoredGroupKeyFiles(ACCOUNT, 5, 'g', [
      file(1),
      file(2, KEPT_KEY_FILE_MAX_CHARS + 1),
    ]);
    expect(
      (await readStoredGroupKeyFiles(ACCOUNT, 5, 'g')).map(
        (kept) => kept.publishedAt
      )
    ).toEqual([1]);
  });

  it("doesn't write past the account's limit, and keeps what was there", async () => {
    const big = KEPT_KEY_FILE_MAX_CHARS - 1_000;
    const lists = Math.ceil(KEPT_KEY_FILES_MAX_CHARS / big);
    for (let group = 1; group < lists; group++) {
      await keepStoredGroupKeyFiles(ACCOUNT, group, 'g', [file(group, big)]);
    }
    const before = JSON.stringify(storage.get(`group-key-files-${ACCOUNT}`));
    // Core lists the account in every one of these groups: nothing to drop.
    await keepStoredGroupKeyFiles(ACCOUNT, lists + 1, 'g', [file(9, big)], {
      readMemberGroups: async () =>
        new Set(Array.from({ length: lists + 2 }, (_, index) => index)),
    });
    expect(JSON.stringify(storage.get(`group-key-files-${ACCOUNT}`))).toBe(
      before
    );
    expect(await readStoredGroupKeyFiles(ACCOUNT, lists + 1, 'g')).toEqual([]);
    expect(await readStoredGroupKeyFiles(ACCOUNT, 1, 'g')).toHaveLength(1);
  });
});

describe('making room in a full store', () => {
  const big = KEPT_KEY_FILE_MAX_CHARS - 1_000;
  const lists = Math.ceil(KEPT_KEY_FILES_MAX_CHARS / big);
  const fill = async () => {
    // Groups 1..lists-1, group N's files published at time N.
    for (let group = 1; group < lists; group++) {
      await keepStoredGroupKeyFiles(ACCOUNT, group, 'g', [file(group, big)], {
        readMemberGroups: async () => null,
      });
    }
  };
  const slots = () =>
    Object.keys(
      storage.get(`group-key-files-${ACCOUNT}`) as Record<string, unknown>
    ).sort();

  it('drops the oldest kept files of groups Core says the account left, just enough to fit', async () => {
    await fill();
    expect(slots()).toEqual(['1:g', '2:g', '3:g', '4:g']);
    // The account left groups 2 and 3; it is still in 1 and 4.
    const readMemberGroups = vi.fn(async () => new Set([1, 4, 9]));
    await keepStoredGroupKeyFiles(ACCOUNT, 9, 'g', [file(9, big)], {
      readMemberGroups,
    });
    expect(readMemberGroups).toHaveBeenCalledWith(ACCOUNT);
    // Group 2's files are older than group 3's: only they go.
    expect(slots()).toEqual(['1:g', '3:g', '4:g', '9:g']);
  });

  it('never drops the files of a group Core lists the account in', async () => {
    await fill();
    const before = JSON.stringify(storage.get(`group-key-files-${ACCOUNT}`));
    // Only one group left, and dropping it isn't enough room for two files.
    await keepStoredGroupKeyFiles(
      ACCOUNT,
      9,
      'g',
      [file(9, big), file(10, big)],
      { readMemberGroups: async () => new Set([1, 2, 3, 9]) }
    );
    expect(JSON.stringify(storage.get(`group-key-files-${ACCOUNT}`))).toBe(
      before
    );
  });

  it.each([
    ['a failed read', async () => null],
    [
      'a read that throws',
      async () => {
        throw new Error('down');
      },
    ],
  ])('drops nothing after %s', async (_name, readMemberGroups) => {
    await fill();
    const before = JSON.stringify(storage.get(`group-key-files-${ACCOUNT}`));
    await keepStoredGroupKeyFiles(ACCOUNT, 9, 'g', [file(9, big)], {
      readMemberGroups: readMemberGroups as () => Promise<Set<number> | null>,
    });
    expect(JSON.stringify(storage.get(`group-key-files-${ACCOUNT}`))).toBe(
      before
    );
  });

  it('asks Core once for a write it had no room for, and again for another list', async () => {
    await fill();
    // Core lists the account in every group: nothing can go.
    const readMemberGroups = vi.fn(async () => new Set([1, 2, 3, 4, 11, 12]));
    await keepStoredGroupKeyFiles(ACCOUNT, 11, 'g', [file(11, big)], {
      readMemberGroups,
    });
    await keepStoredGroupKeyFiles(ACCOUNT, 11, 'g', [file(11, big)], {
      readMemberGroups,
    });
    expect(readMemberGroups).toHaveBeenCalledTimes(1);
    expect(slots()).toEqual(['1:g', '2:g', '3:g', '4:g']);
    await keepStoredGroupKeyFiles(ACCOUNT, 12, 'g', [file(12, big)], {
      readMemberGroups,
    });
    expect(readMemberGroups).toHaveBeenCalledTimes(2);
  });

  const fillFor = async (account: string) => {
    for (let group = 1; group < lists; group++) {
      await keepStoredGroupKeyFiles(account, group, 'g', [file(group, big)], {
        readMemberGroups: async () => null,
      });
    }
  };
  const slotsOf = (account: string) =>
    Object.keys(
      storage.get(`group-key-files-${account}`) as Record<string, unknown>
    ).sort();

  it('never drops the files of the group being written, even one Core no longer lists', async () => {
    // A kicked member whose load (a Q-App's, or one racing the kick) writes
    // that group's files into a full store.
    const account = 'QaccountKicked';
    await fillFor(account);
    await keepStoredGroupKeyFiles(
      account,
      2,
      'g',
      [file(2, big), file(20, 10_000)],
      { readMemberGroups: async () => new Set([1, 3, 4]) }
    );
    expect(slotsOf(account)).toContain('2:g');
    // The write was skipped: group 2 keeps the files it had.
    expect(
      (await readStoredGroupKeyFiles(account, 2, 'g')).map(
        (kept) => kept.publishedAt
      )
    ).toEqual([2]);
  });

  it("asks Core again for another account's write with the same lists", async () => {
    await fillFor('QaccountA');
    await fillFor('QaccountB');
    // A is in every group: no room.
    await keepStoredGroupKeyFiles('QaccountA', 9, 'g', [file(9, big)], {
      readMemberGroups: async () => new Set([1, 2, 3, 4, 9]),
    });
    expect(slotsOf('QaccountA')).toEqual(['1:g', '2:g', '3:g', '4:g']);
    // B left groups 2 and 3: its write makes room.
    const readMemberGroups = vi.fn(async () => new Set([1, 4, 9]));
    await keepStoredGroupKeyFiles('QaccountB', 9, 'g', [file(9, big)], {
      readMemberGroups,
    });
    expect(readMemberGroups).toHaveBeenCalledTimes(1);
    expect(slotsOf('QaccountB')).toEqual(['1:g', '3:g', '4:g', '9:g']);
  });

  it("doesn't ask Core while the store has room", async () => {
    const readMemberGroups = vi.fn(async () => new Set<number>());
    await keepStoredGroupKeyFiles(ACCOUNT, 5, 'g', [file(1)], {
      readMemberGroups,
    });
    expect(readMemberGroups).not.toHaveBeenCalled();
    expect(slots()).toEqual(['5:g']);
  });
});

describe("Core's list of the account's groups", () => {
  afterEach(() => vi.unstubAllGlobals());

  it('reads the groups from a well-formed answer', async () => {
    const fetchMock = vi.fn(
      async (_url: string) =>
        new Response(JSON.stringify([{ groupId: 4 }, { groupId: 0 }]))
    );
    vi.stubGlobal('fetch', fetchMock);
    await expect(readMemberGroupsFromCore('Qa+b')).resolves.toEqual(
      new Set([4, 0])
    );
    expect(fetchMock.mock.calls[0][0]).toBe('http://node/groups/member/Qa%2Bb');
  });

  it.each([
    [
      'a failed answer, whatever its body',
      new Response(JSON.stringify([{ groupId: 4 }]), { status: 500 }),
    ],
    ['not a list', new Response(JSON.stringify({ groups: [] }))],
    [
      'a group without an id',
      new Response(JSON.stringify([{ groupId: 4 }, {}])),
    ],
    ['not JSON', new Response('<html>')],
  ])('answers null for %s', async (_name, response) => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => response)
    );
    await expect(readMemberGroupsFromCore('Qa')).resolves.toBeNull();
  });
});
