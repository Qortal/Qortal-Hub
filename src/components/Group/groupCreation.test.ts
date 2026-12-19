import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  findCreatedGroup,
  GROUP_CREATION_DROPPED_LIMIT_MS,
  GROUP_CREATION_FAILED_RECHECK_MS,
  GROUP_CREATION_UNSEEN_LIMIT_MS,
  groupCreationStorageKey,
  isFailedCreationStillAsked,
  loadGroupCreations,
  memberGroupForCreation,
  nextPendingCreation,
  readCreateGroupTx,
  removeGroupCreation,
  saveGroupCreations,
  upsertGroupCreation,
  visibleGroupCreations,
  withCreatedGroup,
  type GroupCreation,
} from './groupCreation';

const ME = 'QMyAddress1111111111111111111111111';
const OTHER = 'QOtherAddress111111111111111111111';

const creation = (overrides: Partial<GroupCreation> = {}): GroupCreation => ({
  createdAt: 1_000_000,
  creatorAddress: ME,
  groupName: 'Night Owls',
  isOpen: true,
  signature: 'sig-1',
  status: 'pending',
  ...overrides,
});

afterEach(() => {
  window.localStorage.clear();
  vi.restoreAllMocks();
});

describe('readCreateGroupTx', () => {
  it('reads a confirmed CREATE_GROUP with its group id', () => {
    expect(
      readCreateGroupTx(200, {
        blockHeight: 2_100_000,
        groupId: 1234,
        signature: 'sig-1',
        type: 'CREATE_GROUP',
      })
    ).toEqual({ kind: 'confirmed', groupId: 1234 });
  });

  it('reads a confirmed transaction without a group id as confirmed, id unknown', () => {
    expect(
      readCreateGroupTx(200, { blockHeight: 5, signature: 'sig-1' })
    ).toEqual({ kind: 'confirmed', groupId: null });
  });

  it('reads a transaction without a block height as unconfirmed', () => {
    expect(
      readCreateGroupTx(200, { signature: 'sig-1', groupId: null })
    ).toEqual({ kind: 'unconfirmed' });
    expect(
      readCreateGroupTx(200, { signature: 'sig-1', blockHeight: null })
    ).toEqual({ kind: 'unconfirmed' });
  });

  it("reads Core's TRANSACTION_UNKNOWN as unknown", () => {
    expect(
      readCreateGroupTx(404, { error: 311, message: 'transaction unknown' })
    ).toEqual({ kind: 'unknown' });
    expect(readCreateGroupTx(200, { error: 311 })).toEqual({
      kind: 'unknown',
    });
  });

  it('treats other errors and odd bodies as an unreachable node, not a drop', () => {
    expect(readCreateGroupTx(500, { error: 1000 })).toEqual({
      kind: 'unreachable',
    });
    expect(readCreateGroupTx(502, null)).toEqual({ kind: 'unreachable' });
    expect(readCreateGroupTx(200, 'oops')).toEqual({ kind: 'unreachable' });
    expect(readCreateGroupTx(200, { error: 102 })).toEqual({
      kind: 'unreachable',
    });
  });
});

describe('nextPendingCreation', () => {
  it('confirms with the group id', () => {
    const next = nextPendingCreation(
      creation(),
      { kind: 'confirmed', groupId: 77 },
      2_000_000
    );
    expect(next).toMatchObject({ groupId: 77, status: 'confirmed' });
  });

  it('stays pending when confirmed without an id (looked up by name later)', () => {
    const next = nextPendingCreation(
      creation(),
      { kind: 'confirmed', groupId: null },
      2_000_000
    );
    expect(next.status).toBe('pending');
    expect(next.groupId).toBeUndefined();
  });

  it('records when Core still knows an unconfirmed transaction', () => {
    expect(
      nextPendingCreation(creation(), { kind: 'unconfirmed' }, 1_005_000)
    ).toMatchObject({ seenAt: 1_005_000, status: 'pending' });
  });

  it('waits while a never-seen transaction is within its grace time', () => {
    const entry = creation();
    const at = entry.createdAt + GROUP_CREATION_UNSEEN_LIMIT_MS - 1;
    expect(nextPendingCreation(entry, { kind: 'unknown' }, at)).toBe(entry);
  });

  it('fails a transaction Core never knew after its grace time', () => {
    const entry = creation();
    const at = entry.createdAt + GROUP_CREATION_UNSEEN_LIMIT_MS;
    expect(nextPendingCreation(entry, { kind: 'unknown' }, at).status).toBe(
      'failed'
    );
  });

  it('fails a transaction Core knew and then dropped', () => {
    const entry = creation({ seenAt: 1_500_000 });
    expect(
      nextPendingCreation(
        entry,
        { kind: 'unknown' },
        1_500_000 + GROUP_CREATION_DROPPED_LIMIT_MS - 1
      ).status
    ).toBe('pending');
    expect(
      nextPendingCreation(
        entry,
        { kind: 'unknown' },
        1_500_000 + GROUP_CREATION_DROPPED_LIMIT_MS
      ).status
    ).toBe('failed');
  });

  it('never fails because the node is unreachable', () => {
    const entry = creation();
    expect(
      nextPendingCreation(entry, { kind: 'unreachable' }, 99_000_000)
    ).toBe(entry);
  });

  it('leaves confirmed entries alone', () => {
    const confirmed = creation({ groupId: 5, status: 'confirmed' });
    expect(
      nextPendingCreation(confirmed, { kind: 'unknown' }, 99_000_000)
    ).toBe(confirmed);
  });

  it('takes a failed entry back once the node knows its transaction again', () => {
    const failed = creation({ seenAt: 1_100_000, status: 'failed' });
    expect(
      nextPendingCreation(failed, { kind: 'confirmed', groupId: 9 }, 3_000_000)
    ).toMatchObject({ groupId: 9, seenAt: 3_000_000, status: 'confirmed' });
    expect(
      nextPendingCreation(failed, { kind: 'unconfirmed' }, 3_000_000)
    ).toMatchObject({ seenAt: 3_000_000, status: 'pending' });
    expect(nextPendingCreation(failed, { kind: 'unknown' }, 3_000_000)).toBe(
      failed
    );
    expect(
      nextPendingCreation(failed, { kind: 'unreachable' }, 3_000_000)
    ).toBe(failed);
  });

  it('asks about a failed entry for a day after Create', () => {
    const failed = creation({ status: 'failed' });
    const dayLater = failed.createdAt + GROUP_CREATION_FAILED_RECHECK_MS;
    expect(GROUP_CREATION_FAILED_RECHECK_MS).toBe(24 * 60 * 60_000);
    expect(isFailedCreationStillAsked(failed, dayLater - 1)).toBe(true);
    expect(isFailedCreationStillAsked(failed, dayLater)).toBe(false);
    expect(isFailedCreationStillAsked(creation(), failed.createdAt)).toBe(
      false
    );
  });
});

describe('findCreatedGroup', () => {
  const groups = [
    { groupId: 10, groupName: 'night owls', owner: OTHER },
    { groupId: 11, groupName: 'Night Owls ', owner: ME },
    { groupId: 12, groupName: 'Day Birds', owner: ME },
  ];

  it('finds by id when the id is known', () => {
    expect(findCreatedGroup(groups, { ...creation(), groupId: 12 })).toBe(
      groups[2]
    );
    expect(findCreatedGroup(groups, { ...creation(), groupId: 99 })).toBe(null);
  });

  it("finds by name and owner when the id isn't known", () => {
    expect(findCreatedGroup(groups, creation())).toBe(groups[1]);
  });

  it('reads the { groups } shape and ignores junk', () => {
    expect(
      findCreatedGroup(
        { groups: [null, 5, groups[2]] },
        {
          ...creation(),
          groupId: 12,
        }
      )
    ).toBe(groups[2]);
    expect(findCreatedGroup(null, creation())).toBe(null);
  });
});

describe('memberGroupForCreation and withCreatedGroup', () => {
  it('builds the member-list row from the entry when the node has none', () => {
    expect(
      memberGroupForCreation(
        creation({ groupId: 42, isOpen: false, status: 'confirmed' })
      )
    ).toEqual({
      groupId: 42,
      groupName: 'Night Owls',
      isOpen: false,
      owner: ME,
    });
  });

  it("keeps the node's fields when it lists the group", () => {
    const row = memberGroupForCreation(
      creation({ groupId: 42, status: 'confirmed' }),
      {
        groupId: 42,
        groupName: 'Night Owls',
        isOpen: true,
        memberCount: 1,
        owner: ME,
        ownerPrimaryName: 'publisher',
      }
    );
    expect(row).toMatchObject({
      memberCount: 1,
      ownerPrimaryName: 'publisher',
    });
  });

  it('adds the group at the top, once', () => {
    const list = [{ groupId: 1 }, { groupId: '0' }];
    const added = withCreatedGroup(list, { groupId: 42 });
    expect(added.map((group) => group.groupId)).toEqual([42, 1, '0']);
    expect(withCreatedGroup(added, { groupId: 42 })).toBe(added);
    expect(withCreatedGroup(null as any, { groupId: 3 })).toEqual([
      { groupId: 3 },
    ]);
  });
});

describe('list helpers', () => {
  it('upserts by signature and removes', () => {
    const first = creation();
    const list = upsertGroupCreation([], first);
    const updated = upsertGroupCreation(list, { ...first, seenAt: 5 });
    expect(updated).toHaveLength(1);
    expect(updated[0].seenAt).toBe(5);
    const two = upsertGroupCreation(updated, creation({ signature: 'sig-2' }));
    expect(two.map((entry) => entry.signature)).toEqual(['sig-2', 'sig-1']);
    expect(removeGroupCreation(two, 'sig-2')).toEqual(updated);
  });

  it("shows only this account's pending and failed entries", () => {
    const list = [
      creation({ signature: 'a' }),
      creation({ signature: 'b', status: 'failed' }),
      creation({ groupId: 3, signature: 'c', status: 'confirmed' }),
      creation({ creatorAddress: OTHER, signature: 'd' }),
    ];
    expect(
      visibleGroupCreations(list, ME).map((entry) => entry.signature)
    ).toEqual(['a', 'b']);
    expect(visibleGroupCreations(list, '')).toEqual([]);
  });

  it('leaves out an entry whose group the member list already has', () => {
    const list = [
      creation({ groupName: 'Night Owls', signature: 'a' }),
      creation({ groupName: 'Day Birds', signature: 'b', status: 'failed' }),
      creation({ groupName: 'Still Waiting', signature: 'c' }),
    ];
    expect(
      visibleGroupCreations(list, ME, [
        { groupId: 5, groupName: 'night owls ' },
        { groupId: 6, groupName: 'Day Birds' },
        null,
      ]).map((entry) => entry.signature)
    ).toEqual(['c']);
  });
});

describe('storage', () => {
  it("saves and loads only the account's own entries", () => {
    saveGroupCreations(ME, [
      creation(),
      creation({ creatorAddress: OTHER, signature: 'theirs' }),
    ]);
    expect(loadGroupCreations(ME).map((entry) => entry.signature)).toEqual([
      'sig-1',
    ]);
    expect(loadGroupCreations(OTHER)).toEqual([]);
  });

  it('turns a publish cut short by a restart back into waiting', () => {
    saveGroupCreations(ME, [
      creation({
        avatar: { base64: 'AAA', mimeType: 'image/webp', status: 'publishing' },
        groupId: 4,
        status: 'confirmed',
      }),
    ]);
    expect(loadGroupCreations(ME)[0].avatar).toMatchObject({
      interrupted: true,
      status: 'waiting',
    });
  });

  it('removes the key when nothing is left', () => {
    saveGroupCreations(ME, [creation()]);
    saveGroupCreations(ME, []);
    expect(window.localStorage.getItem(groupCreationStorageKey(ME))).toBe(null);
  });

  it('drops the pictures when storage is full, keeping the entries', () => {
    const realSetItem = Storage.prototype.setItem;
    const setItem = vi
      .spyOn(Storage.prototype, 'setItem')
      .mockImplementationOnce(() => {
        throw new Error('QuotaExceededError');
      })
      .mockImplementation(function (this: Storage, key, value) {
        return realSetItem.call(this, key, value);
      });
    saveGroupCreations(ME, [
      creation({
        avatar: { base64: 'BIG', mimeType: 'image/webp', status: 'waiting' },
      }),
    ]);
    expect(setItem).toHaveBeenCalledTimes(2);
    const loaded = loadGroupCreations(ME);
    expect(loaded).toHaveLength(1);
    expect(loaded[0].avatar).toBeUndefined();
  });

  it('ignores broken or foreign stored data', () => {
    window.localStorage.setItem(groupCreationStorageKey(ME), '{not json');
    expect(loadGroupCreations(ME)).toEqual([]);
    window.localStorage.setItem(
      groupCreationStorageKey(ME),
      JSON.stringify([{ signature: 'x' }, creation({ creatorAddress: OTHER })])
    );
    expect(loadGroupCreations(ME)).toEqual([]);
  });
});
