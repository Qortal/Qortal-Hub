/**
 * The group key loader passes on whether sealed events of a group were
 * stored on this PC (main's record `envelope_stored`), as
 * `GroupKeyStateInfo.envelopeStored`: with the group send switch off only
 * those groups encrypt (groupE2eSendPolicy.ts).
 */
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
} from 'vitest';
import {
  bytesToBase64,
  keyFingerprint,
} from '../../../electron/src/reticulum-e2e';
import {
  GROUP_KEY_MARKED_REFRESH_MS,
  GroupE2eKeyLoader,
  type GroupKeyLoaderDeps,
  type GroupKeyStates,
} from './groupE2eKeyLoader';
import type { GroupKeyUnionResult } from './groupKeyUnionLoader';
import type { E2eMarkedGroupsResult } from '../../lib/reticulum/e2eKeysBridge';
import { dropGroupSendingKeys } from '../../lib/reticulum/e2eGroupKeys';

const ACCOUNT = 'QaccountOne';

const covered = (groupId: number, scope: 'g' | 'a'): GroupKeyUnionResult => {
  const key = new Uint8Array(32).fill(groupId % 250 || 1);
  return {
    status: 'ok',
    groupId,
    scope,
    collisions: [],
    entries: [
      {
        keyNumber: 1,
        fingerprint: keyFingerprint(key),
        entry: { messageKey: bytesToBase64(key) },
        publisher: 'Admin One',
        publishedAt: 1,
        current: true,
      },
    ],
  };
};

let getMarked: Mock<GroupKeyLoaderDeps['getMarked']>;
let mark: Mock<GroupKeyLoaderDeps['mark']>;
let states: GroupKeyStates;
let loader: GroupE2eKeyLoader;
let now: number;

const settle = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

const makeLoader = (
  load: GroupKeyLoaderDeps['load'] = async (groupId, scope) =>
    covered(groupId, scope)
) => {
  loader = new GroupE2eKeyLoader({
    account: ACCOUNT,
    load,
    sendKeys: vi.fn(async () => ({ ok: true })),
    getMarked,
    mark,
    onStates: (next) => {
      states = next;
    },
    random: () => 0,
    now: () => now,
  });
  return loader;
};

const read = (
  groupIds: number[],
  envelopeStoredGroupIds?: number[]
): E2eMarkedGroupsResult =>
  envelopeStoredGroupIds
    ? { ok: true, groupIds, envelopeStoredGroupIds }
    : { ok: true, groupIds };

beforeEach(() => {
  vi.useFakeTimers();
  now = 5_000_000;
  states = {};
  getMarked = vi.fn<GroupKeyLoaderDeps['getMarked']>(async () => read([], []));
  mark = vi.fn<GroupKeyLoaderDeps['mark']>(async () => true);
});

afterEach(() => {
  loader?.dispose();
  dropGroupSendingKeys();
  vi.useRealTimers();
});

describe('whether sealed events were stored here', () => {
  it("comes from main's record: true, false for another reason or no record", async () => {
    getMarked.mockResolvedValue(read([5, 6], [6]));
    makeLoader().setGroups([
      { groupId: 5, isAdmin: true },
      { groupId: 6, isAdmin: false },
      { groupId: 7, isAdmin: false },
    ]);
    await settle();
    expect(states['5'].g).toMatchObject({
      marked: true,
      envelopeStored: false,
    });
    expect(states['5'].a).toMatchObject({
      marked: true,
      envelopeStored: false,
    });
    expect(states['6'].g).toMatchObject({ marked: true, envelopeStored: true });
    expect(states['7'].g).toMatchObject({
      marked: false,
      envelopeStored: false,
    });
  });

  it("is unknown for a recorded group when main doesn't say, or the read fails", async () => {
    getMarked.mockResolvedValue(read([5]));
    makeLoader().setGroups([
      { groupId: 5, isAdmin: false },
      { groupId: 7, isAdmin: false },
    ]);
    await settle();
    expect(states['5'].g).toMatchObject({ marked: true, envelopeStored: null });
    expect(states['7'].g).toMatchObject({
      marked: false,
      envelopeStored: false,
    });
    loader.dispose();

    getMarked.mockResolvedValue({ ok: false, error: 'not_running' });
    makeLoader().setGroups([{ groupId: 5, isAdmin: false }]);
    await settle();
    expect(states['5'].g).toMatchObject({ marked: null, envelopeStored: null });
  });

  it('a mark made here (a key with recipients) records the group, not sealed events', async () => {
    getMarked.mockResolvedValue(read([], []));
    const answer = covered(5, 'g');
    (answer.entries[0].entry as Record<string, unknown>).recipients = [ACCOUNT];
    makeLoader(async () => answer).setGroups([{ groupId: 5, isAdmin: false }]);
    await settle();
    expect(mark).toHaveBeenCalledWith(5, 'recipients');
    expect(states['5'].g).toMatchObject({
      marked: true,
      envelopeStored: false,
    });
  });

  it('a load reads the record again once it is a minute old, and every list follows', async () => {
    getMarked.mockResolvedValue(read([5, 6], []));
    makeLoader().setGroups([
      { groupId: 5, isAdmin: false },
      { groupId: 6, isAdmin: false },
    ]);
    await settle();
    expect(states['5'].g?.envelopeStored).toBe(false);
    const reads = getMarked.mock.calls.length;
    // Main stored sealed events of group 5 meanwhile.
    getMarked.mockResolvedValue(read([5, 6], [5]));
    now += GROUP_KEY_MARKED_REFRESH_MS - 1;
    loader.reload(6);
    await settle();
    expect(getMarked.mock.calls.length).toBe(reads);
    expect(states['5'].g?.envelopeStored).toBe(false);
    now += 1;
    loader.reload(6);
    await settle();
    expect(getMarked.mock.calls.length).toBe(reads + 1);
    // Group 6's load read it; group 5's state follows at once.
    expect(states['5'].g?.envelopeStored).toBe(true);
    expect(states['6'].g?.envelopeStored).toBe(false);
  });

  it('is never taken back by a later read', async () => {
    getMarked.mockResolvedValue(read([5], [5]));
    makeLoader().setGroups([{ groupId: 5, isAdmin: false }]);
    await settle();
    expect(states['5'].g?.envelopeStored).toBe(true);
    getMarked.mockResolvedValue(read([5], []));
    now += GROUP_KEY_MARKED_REFRESH_MS;
    loader.reload(5);
    await settle();
    expect(getMarked).toHaveBeenCalledTimes(2);
    expect(states['5'].g?.envelopeStored).toBe(true);
  });
});
