import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  diffJoinRequests,
  parseAdminJoinRequests,
  readSeenJoinRequests,
  withJoinRequestSeen,
  writeSeenJoinRequests,
} from './joinRequestNotifications';

const ADMIN = 'QAdminAccountPlaceholder000000000';
const JOINER_A = 'QJoinerAPlaceholder00000000000000';
const JOINER_B = 'QJoinerBPlaceholder00000000000000';

const coreAnswer = (groups: Array<[number, string, string[]]>) =>
  groups.map(([groupId, groupName, joiners]) => ({
    group: { groupId, groupName },
    joinRequests: joiners.map((joiner) => ({ groupId, joiner })),
  }));

afterEach(() => {
  window.localStorage.clear();
  vi.restoreAllMocks();
});

describe('parseAdminJoinRequests', () => {
  it("reads each group's joiners", () => {
    expect(
      parseAdminJoinRequests(coreAnswer([[7, 'Group Seven', [JOINER_A]]]))
    ).toEqual([{ groupId: 7, groupName: 'Group Seven', joiners: [JOINER_A] }]);
  });

  it('takes an odd answer for "unknown", never for "no requests"', () => {
    expect(parseAdminJoinRequests({ error: 'x' })).toBeNull();
    expect(parseAdminJoinRequests(null)).toBeNull();
    expect(parseAdminJoinRequests([])).toEqual([]);
  });

  it('skips malformed entries, other groups and repeats', () => {
    expect(
      parseAdminJoinRequests([
        null,
        { group: { groupId: 0 } },
        {
          group: { groupId: 7, groupName: 'Group Seven' },
          joinRequests: [
            { groupId: 7, joiner: JOINER_A },
            { groupId: 7, joiner: JOINER_A },
            { groupId: 8, joiner: JOINER_B },
            { groupId: 7 },
          ],
        },
      ])
    ).toEqual([{ groupId: 7, groupName: 'Group Seven', joiners: [JOINER_A] }]);
  });
});

describe('diffJoinRequests', () => {
  const groups = (joiners: string[]) => [
    { groupId: 7, groupName: 'Group Seven', joiners },
  ];

  it('records everything and shows nothing on the first read on a device', () => {
    expect(diffJoinRequests(null, groups([JOINER_A]))).toEqual({
      next: { '7': [JOINER_A] },
      fresh: [],
    });
  });

  it('shows only joiners not seen before', () => {
    expect(
      diffJoinRequests({ '7': [JOINER_A] }, groups([JOINER_A, JOINER_B]))
    ).toEqual({
      next: { '7': [JOINER_A, JOINER_B] },
      fresh: [{ groupId: 7, groupName: 'Group Seven', joiners: [JOINER_B] }],
    });
  });

  it('forgets a request that is gone, so asking again shows again', () => {
    const afterApproval = diffJoinRequests({ '7': [JOINER_A] }, groups([]));
    expect(afterApproval).toEqual({ next: {}, fresh: [] });
    expect(
      diffJoinRequests(afterApproval.next, groups([JOINER_A])).fresh
    ).toEqual([{ groupId: 7, groupName: 'Group Seven', joiners: [JOINER_A] }]);
  });

  it('adds one joiner to what was seen', () => {
    expect(withJoinRequestSeen({ '7': [JOINER_A] }, 7, JOINER_B)).toEqual({
      '7': [JOINER_A, JOINER_B],
    });
    expect(withJoinRequestSeen({ '7': [JOINER_A] }, 7, JOINER_A)).toEqual({
      '7': [JOINER_A],
    });
  });
});

describe('the seen set on this device', () => {
  it('is kept per account', () => {
    writeSeenJoinRequests(ADMIN, { '7': [JOINER_A] });
    expect(readSeenJoinRequests(ADMIN)).toEqual({ '7': [JOINER_A] });
    expect(readSeenJoinRequests(JOINER_B)).toBeNull();
  });

  it('reads as never stored, not as an error, when storage fails', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    expect(readSeenJoinRequests(ADMIN)).toBeNull();
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('full');
    });
    expect(() => writeSeenJoinRequests(ADMIN, {})).not.toThrow();
  });

  it('ignores a damaged entry', () => {
    window.localStorage.setItem(
      'qortal-group-join-requests-seen-v1-' + ADMIN,
      '{"7": "x", "8": [1, "' + JOINER_A + '"]}'
    );
    expect(readSeenJoinRequests(ADMIN)).toEqual({ '8': [JOINER_A] });
    window.localStorage.setItem(
      'qortal-group-join-requests-seen-v1-' + ADMIN,
      'not json'
    );
    expect(readSeenJoinRequests(ADMIN)).toBeNull();
  });
});
