import { useEffect, useLayoutEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, renderHook } from '@testing-library/react';

vi.mock('../../App', () => ({
  getArbitrarySearchSimpleEndpointReact: () => '/arbitrary/resources/search',
  getBaseApiReact: () => 'http://node',
  getBaseApiReactForPrimaryName: () => 'http://node',
}));

import {
  GROUP_ROLES_CHANGED_EVENT,
  OPEN_GROUP_DETAILS_TIMEOUT_MS,
  OPEN_GROUP_ROLES_FOLLOW_UP_LIMIT_MS,
  OPEN_GROUP_ROLES_FOLLOW_UP_MS,
  OPEN_GROUP_ROLES_MIN_GAP_MS,
  OPEN_GROUP_ROLES_REFRESH_MS,
  openGroupAdmins,
  useOpenGroupRoles,
  type OpenGroupRoles,
} from './useOpenGroupRoles';
import { executeEvent } from '../../utils/events';

const OWNER = 'QownerAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const ADMIN = 'QadminBBBBBBBBBBBBBBBBBBBBBBBBBBBB';
const MEMBER = 'QmemberCCCCCCCCCCCCCCCCCCCCCCCCCCC';

/** What Core answers now. */
const core = {
  admins: new Set<string>(),
  owner: OWNER,
  failMembers: false,
  /** The member list's request itself fails (as on a timeout), at once. */
  membersUnreachable: false,
  failGroup: false,
  /** Hold the next member reads of a group (answered as Core was then). */
  holds: [] as { groupId: number; release: Promise<void> }[],
  /** Hold the next reads of a group's details (answered as Core was then). */
  groupHolds: [] as { groupId: number; release: Promise<void> }[],
};

/** Holds the next member read of the group not held yet; returns its release. */
const holdNextRead = (groupId: number) => {
  let release: () => void = () => undefined;
  core.holds.push({
    groupId,
    release: new Promise<void>((resolve) => {
      release = () => resolve();
    }),
  });
  return () => release();
};

/** Holds the next read of the group's details not held yet; returns its release. */
const holdNextGroupRead = (groupId: number) => {
  let release: () => void = () => undefined;
  core.groupHolds.push({
    groupId,
    release: new Promise<void>((resolve) => {
      release = () => resolve();
    }),
  });
  return () => release();
};

/** Rejects as fetch does once the request is aborted (its time limit). */
const abortedBy = (signal?: AbortSignal | null) =>
  new Promise<never>((_resolve, reject) => {
    if (!signal) return;
    const abort = () =>
      reject(new DOMException('The operation was aborted.', 'AbortError'));
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
  });

const groupReads = (groupId = 7) =>
  vi
    .mocked(fetch)
    .mock.calls.filter(([url]) => String(url).endsWith(`/groups/${groupId}`))
    .length;

const memberReads = (groupId = 7) =>
  vi
    .mocked(fetch)
    .mock.calls.filter(([url]) =>
      String(url).includes(`/groups/members/${groupId}?`)
    ).length;

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status });

const setVisibility = (state: 'visible' | 'hidden') => {
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    get: () => state,
  });
};

const settle = () =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });

const wait = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });

/** The group opens; its chat or members are on screen unless `shown` is false. */
const openGroup = (groupId = 7, shown = true) => {
  const onRead = vi.fn<(roles: OpenGroupRoles) => void>();
  const view = renderHook(
    ({ id, shown }: { id: number | null; shown: boolean }) =>
      useOpenGroupRoles(id, { onRead, shown }),
    { initialProps: { id: groupId as number | null, shown } }
  );
  return { ...view, onRead };
};

const focus = () =>
  act(async () => {
    window.dispatchEvent(new Event('focus'));
    await vi.advanceTimersByTimeAsync(0);
  });
const groupListMessage = (origin = window.location.origin) =>
  new MessageEvent('message', {
    data: { action: 'SET_GROUPS', payload: [] },
    origin,
  });
/** Hub's group list arrives (it comes with every update of the active chats). */
const groupListArrives = (origin?: string) =>
  act(async () => {
    window.dispatchEvent(groupListMessage(origin));
    await vi.advanceTimersByTimeAsync(0);
  });
const hubShownAgain = () =>
  act(async () => {
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(0);
  });

const adminsOf = (roles: OpenGroupRoles | null) =>
  roles ? openGroupAdmins(roles).addresses : null;

beforeEach(() => {
  vi.useFakeTimers();
  setVisibility('visible');
  core.admins = new Set([OWNER, ADMIN]);
  core.owner = OWNER;
  core.failMembers = false;
  core.membersUnreachable = false;
  core.failGroup = false;
  core.holds = [];
  core.groupHolds = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const text = String(url);
      const members = /\/groups\/members\/(\d+)\?/.exec(text);
      if (members) {
        if (core.membersUnreachable) throw new TypeError('Failed to fetch');
        const groupId = Number(members[1]);
        const answer = core.failMembers
          ? jsonResponse({ error: 1, message: 'unavailable' }, 500)
          : jsonResponse({
              memberCount: 3,
              members: [OWNER, ADMIN, MEMBER].map((member) => ({
                member,
                primaryName: `name-${member.slice(1, 6)}-${groupId}`,
                joined: 1,
                isAdmin: core.admins.has(member),
              })),
            });
        const hold = core.holds.find((entry) => entry.groupId === groupId);
        if (hold) {
          core.holds.splice(core.holds.indexOf(hold), 1);
          await hold.release;
        }
        return answer;
      }
      const group = /\/groups\/(\d+)$/.exec(text);
      if (group) {
        const groupId = Number(group[1]);
        const answer = core.failGroup
          ? jsonResponse({ error: 1 }, 500)
          : jsonResponse({
              groupId,
              groupName: `Group ${group[1]}`,
              owner: core.owner,
              ownerPrimaryName: 'name-owner',
            });
        const hold = core.groupHolds.find((entry) => entry.groupId === groupId);
        if (hold) {
          core.groupHolds.splice(core.groupHolds.indexOf(hold), 1);
          await Promise.race([hold.release, abortedBy(init?.signal)]);
        }
        return answer;
      }
      return jsonResponse([]);
    })
  );
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
  setVisibility('visible');
});

describe('useOpenGroupRoles', () => {
  it('reads the members, their admin flags and the owner when the group opens', async () => {
    const { result, onRead } = openGroup();
    await settle();

    expect(result.current.roles?.groupId).toBe(7);
    expect(result.current.roles?.group.owner).toBe(OWNER);
    expect(adminsOf(result.current.roles)).toEqual([OWNER, ADMIN]);
    expect(openGroupAdmins(result.current.roles!).both).toEqual([
      { name: 'name-owner-7', address: OWNER },
      { name: 'name-admin-7', address: ADMIN },
    ]);
    expect(onRead).toHaveBeenCalledTimes(1);
  });

  it('reads again every minute while Hub shows, and not while it is hidden', async () => {
    const { result } = openGroup();
    await settle();
    const reads = memberReads();

    core.admins = new Set([OWNER, ADMIN, MEMBER]);
    await wait(OPEN_GROUP_ROLES_REFRESH_MS);
    expect(memberReads()).toBe(reads + 1);
    expect(adminsOf(result.current.roles)).toEqual([OWNER, ADMIN, MEMBER]);

    setVisibility('hidden');
    core.admins = new Set([OWNER]);
    await wait(3 * OPEN_GROUP_ROLES_REFRESH_MS);
    expect(memberReads()).toBe(reads + 1);

    // Shown again: read at once.
    setVisibility('visible');
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await settle();
    expect(memberReads()).toBe(reads + 2);
    expect(adminsOf(result.current.roles)).toEqual([OWNER]);
  });

  it('reads again on focus and when the group list arrives, unless the last answer is under 15 s old', async () => {
    const { result } = openGroup();
    await settle();
    const reads = memberReads();
    core.admins = new Set([OWNER]);

    // Just read: neither reads again, however often they come.
    await focus();
    await groupListArrives();
    await groupListArrives();
    expect(memberReads()).toBe(reads);

    await wait(OPEN_GROUP_ROLES_MIN_GAP_MS);
    // Another origin's message is not Hub's group list.
    await groupListArrives('https://elsewhere.invalid');
    expect(memberReads()).toBe(reads);
    await focus();
    expect(memberReads()).toBe(reads + 1);
    expect(adminsOf(result.current.roles)).toEqual([OWNER]);
    await groupListArrives();
    expect(memberReads()).toBe(reads + 1);

    await wait(OPEN_GROUP_ROLES_MIN_GAP_MS);
    await groupListArrives();
    expect(memberReads()).toBe(reads + 2);

    // Hub shown again reads at once, also right after an answer.
    await hubShownAgain();
    expect(memberReads()).toBe(reads + 3);

    // All at once (Hub comes back): one read.
    await wait(OPEN_GROUP_ROLES_MIN_GAP_MS);
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
      document.dispatchEvent(new Event('visibilitychange'));
      window.dispatchEvent(groupListMessage());
    });
    await settle();
    expect(memberReads()).toBe(reads + 4);
    // (All before the minute's read.)
  });

  it('counts a failed read for the 15 s gap too, so a failing Core is not asked on every focus and group list', async () => {
    openGroup();
    await settle();
    core.failMembers = true;
    await wait(OPEN_GROUP_ROLES_MIN_GAP_MS);
    await focus();
    const reads = memberReads();

    // The read just failed: neither reads again, however often they come.
    await focus();
    await groupListArrives();
    await groupListArrives();
    expect(memberReads()).toBe(reads);

    await wait(OPEN_GROUP_ROLES_MIN_GAP_MS);
    await groupListArrives();
    expect(memberReads()).toBe(reads + 1);
  });

  it('reads in the background only while the group is on screen', async () => {
    const { result, rerender } = openGroup(7, false);
    await settle();
    // Opening the group reads it, on screen or not.
    expect(memberReads()).toBe(1);

    core.admins = new Set([OWNER]);
    await wait(3 * OPEN_GROUP_ROLES_REFRESH_MS);
    await focus();
    await groupListArrives();
    await hubShownAgain();
    expect(memberReads()).toBe(1);

    // On screen: read at once, the last answer being old.
    rerender({ id: 7, shown: true });
    await settle();
    expect(memberReads()).toBe(2);
    expect(adminsOf(result.current.roles)).toEqual([OWNER]);

    // Off and on again right away: that answer is still recent.
    rerender({ id: 7, shown: false });
    rerender({ id: 7, shown: true });
    await settle();
    expect(memberReads()).toBe(2);

    // Every minute while on screen.
    await wait(OPEN_GROUP_ROLES_REFRESH_MS);
    expect(memberReads()).toBe(3);

    rerender({ id: 7, shown: false });
    await wait(3 * OPEN_GROUP_ROLES_REFRESH_MS);
    expect(memberReads()).toBe(3);

    // A change sent from this Hub reads also off screen.
    await act(async () => {
      executeEvent(GROUP_ROLES_CHANGED_EVENT, { groupId: 7 });
    });
    await settle();
    expect(memberReads()).toBe(4);
  });

  it('after an admin change sent from this Hub, reads until Core shows it', async () => {
    const { result } = openGroup();
    await settle();
    const reads = memberReads();

    // The make admin transaction was sent; it isn't in a block yet.
    await act(async () => {
      executeEvent(GROUP_ROLES_CHANGED_EVENT, { groupId: 7 });
    });
    await settle();
    expect(memberReads()).toBe(reads + 1);
    await wait(OPEN_GROUP_ROLES_FOLLOW_UP_MS);
    expect(memberReads()).toBe(reads + 2);
    expect(adminsOf(result.current.roles)).toEqual([OWNER, ADMIN]);

    // It confirms: the next read shows it, and the reads after a change stop.
    core.admins = new Set([OWNER, ADMIN, MEMBER]);
    await wait(OPEN_GROUP_ROLES_FOLLOW_UP_MS);
    expect(memberReads()).toBe(reads + 3);
    expect(adminsOf(result.current.roles)).toEqual([OWNER, ADMIN, MEMBER]);
    // (Before the minute's read.)
    await wait(OPEN_GROUP_ROLES_FOLLOW_UP_MS + 5_000);
    expect(memberReads()).toBe(reads + 3);

    // A change for another group is not this one's.
    await act(async () => {
      executeEvent(GROUP_ROLES_CHANGED_EVENT, { groupId: 8 });
    });
    await settle();
    expect(memberReads()).toBe(reads + 3);
  });

  it('stops reading after a change that never shows', async () => {
    openGroup();
    await settle();
    const reads = memberReads();
    await act(async () => {
      executeEvent(GROUP_ROLES_CHANGED_EVENT, { groupId: '7' });
    });
    await wait(OPEN_GROUP_ROLES_FOLLOW_UP_LIMIT_MS);
    const afterLimit = memberReads();
    expect(afterLimit).toBeGreaterThan(reads + 2);
    // Only the minute's read is left.
    await wait(OPEN_GROUP_ROLES_REFRESH_MS);
    expect(memberReads()).toBe(afterLimit + 1);
  });

  it('keeps the last answer when a read fails, and is not "no admins"', async () => {
    const { result, onRead } = openGroup();
    await settle();
    const first = result.current.roles;
    expect(adminsOf(first)).toEqual([OWNER, ADMIN]);

    core.admins = new Set();
    core.failMembers = true;
    await wait(OPEN_GROUP_ROLES_REFRESH_MS);
    expect(result.current.roles).toBe(first);

    core.failMembers = false;
    core.failGroup = true;
    await wait(OPEN_GROUP_ROLES_REFRESH_MS);
    expect(result.current.roles).toBe(first);
    expect(onRead).toHaveBeenCalledTimes(1);

    // Nothing read yet and the read fails: no answer, not an empty one.
    const second = openGroup(9);
    await settle();
    expect(second.result.current.roles).toBeNull();
    expect(second.onRead).not.toHaveBeenCalled();
  });

  it('never takes an answer for a group that is no longer open', async () => {
    const release = holdNextRead(7);
    const { result, rerender, onRead } = openGroup(7);
    await settle();
    expect(result.current.roles).toBeNull();

    // Group 8 opens and its read fails: nothing is known for it yet.
    core.failMembers = true;
    rerender({ id: 8, shown: true });
    await settle();
    expect(result.current.roles).toBeNull();

    // Group 7's answer arrives late: not group 8's admins.
    release();
    await settle();
    expect(result.current.roles).toBeNull();
    expect(onRead).not.toHaveBeenCalled();

    // 15 s after group 8's failed read, focus reads it again.
    core.failMembers = false;
    await wait(OPEN_GROUP_ROLES_MIN_GAP_MS);
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
    });
    await settle();
    expect(result.current.roles?.groupId).toBe(8);
    expect(onRead.mock.calls.map(([roles]) => roles.groupId)).toEqual([8]);

    // No group open: no answer.
    rerender({ id: null, shown: true });
    await settle();
    expect(result.current.roles).toBeNull();
  });

  it('never lets an older read of the open group replace a newer one', async () => {
    const release = holdNextRead(7);
    // Group 7 opens; its first read is slow.
    const { result, rerender } = openGroup(7);
    await settle();
    rerender({ id: 8, shown: true });
    await settle();

    // Back on group 7 after a demotion: a new read answers first.
    core.admins = new Set([OWNER]);
    rerender({ id: 7, shown: true });
    await settle();
    expect(adminsOf(result.current.roles)).toEqual([OWNER]);

    // The first read's older answer arrives.
    release();
    await settle();
    expect(adminsOf(result.current.roles)).toEqual([OWNER]);
  });

  it('takes no answer from a read started before a fresh one, also when it answers first', async () => {
    const { result, onRead } = openGroup();
    await settle();

    // A read starts while ADMIN is still an admin, and is slow.
    core.admins = new Set([OWNER, ADMIN]);
    const releaseEarlier = holdNextRead(7);
    await hubShownAgain();
    // ADMIN is demoted; Hub learns of it and asks for a fresh read.
    core.admins = new Set([OWNER]);
    const releaseFresh = holdNextRead(7);
    onRead.mockClear();
    let fresh: Promise<void> = Promise.resolve();
    act(() => {
      fresh = result.current.refresh(7, { fresh: true });
    });

    releaseEarlier();
    await settle();
    expect(onRead).not.toHaveBeenCalled();

    releaseFresh();
    await act(async () => {
      await fresh;
    });
    expect(adminsOf(result.current.roles)).toEqual([OWNER]);
    expect(onRead.mock.calls.map(([roles]) => adminsOf(roles))).toEqual([
      [OWNER],
    ]);
  });

  it('is one read when the group opens and a fresh one is asked for with it', async () => {
    const { rerender } = renderHook(
      ({ id }: { id: number }) => {
        const view = useOpenGroupRoles(id, { shown: true });
        const { refresh } = view;
        // Group asks for the open group's admins when it opens.
        useEffect(() => {
          void refresh(id, { fresh: true });
        }, [id, refresh]);
        return view;
      },
      { initialProps: { id: 7 } }
    );
    await settle();
    expect(memberReads(7)).toBe(1);

    rerender({ id: 8 });
    await settle();
    expect(memberReads(8)).toBe(1);
  });

  it('keeps the same answer while nothing changed, and still reports each read', async () => {
    const { result, onRead } = openGroup();
    await settle();
    const first = result.current.roles;
    await wait(OPEN_GROUP_ROLES_REFRESH_MS);
    expect(result.current.roles).toBe(first);
    expect(onRead).toHaveBeenCalledTimes(2);
    expect(onRead.mock.calls[1][0]).toBe(first);
  });
});

// The group's details (its owner) are read with its members, and kept apart
// from them: Group takes the account's owner checks from them.
describe("useOpenGroupRoles: the group's details", () => {
  it('keeps the details from a read whose member list failed', async () => {
    // The member list fails from the start (the heavier read, as on a big
    // group): the owner is known all the same.
    core.failMembers = true;
    const { result, onRead } = openGroup();
    await settle();
    expect(result.current.roles).toBeNull();
    expect(result.current.groupDetails?.owner).toBe(OWNER);

    // The owner hands the group over; the member list still fails.
    core.owner = ADMIN;
    await wait(OPEN_GROUP_ROLES_REFRESH_MS);
    expect(result.current.roles).toBeNull();
    expect(result.current.groupDetails?.owner).toBe(ADMIN);
    expect(onRead).not.toHaveBeenCalled();
  });

  it("keeps the last details when they can't be read, and has none before the first", async () => {
    const { result } = openGroup();
    await settle();
    const first = result.current.groupDetails;
    expect(first?.owner).toBe(OWNER);
    expect(result.current.roles?.group).toEqual(first);

    core.failGroup = true;
    core.owner = ADMIN;
    await wait(OPEN_GROUP_ROLES_REFRESH_MS);
    expect(result.current.groupDetails).toBe(first);

    // Nothing read yet and the details fail: none, not another group's.
    const second = openGroup(9);
    await settle();
    expect(second.result.current.groupDetails).toBeNull();
  });

  it('keeps the same details while nothing changed', async () => {
    const { result } = openGroup();
    await settle();
    const first = result.current.groupDetails;
    expect(first?.owner).toBe(OWNER);
    await wait(OPEN_GROUP_ROLES_REFRESH_MS);
    expect(groupReads()).toBe(2);
    expect(result.current.groupDetails).toBe(first);
  });

  it('never takes the details of a group that is no longer open', async () => {
    const release = holdNextGroupRead(7);
    const { result, rerender } = openGroup(7);
    await settle();
    expect(result.current.groupDetails).toBeNull();

    // Group 8 opens, and Core can't give its details.
    core.failGroup = true;
    rerender({ id: 8, shown: true });
    await settle();

    // Group 7's details arrive late.
    release();
    await settle();
    expect(result.current.groupDetails).toBeNull();

    // Back on group 7, whose details can't be read now: the late answer
    // wasn't kept for it.
    rerender({ id: 7, shown: true });
    await settle();
    expect(result.current.groupDetails).toBeNull();
  });

  it("never lets an earlier visit's details replace this visit's", async () => {
    const release = holdNextGroupRead(7);
    // Group 7 opens; its first details are slow.
    const { result, rerender } = openGroup(7);
    await settle();
    rerender({ id: 8, shown: true });
    await settle();

    // Back on group 7 after a handover: a new read answers first.
    core.owner = ADMIN;
    rerender({ id: 7, shown: true });
    await settle();
    expect(result.current.groupDetails?.owner).toBe(ADMIN);

    // The first read's older details arrive.
    release();
    await settle();
    expect(result.current.groupDetails?.owner).toBe(ADMIN);
  });

  it('takes no details from a read started before a fresh one, also when it answers first', async () => {
    const { result } = openGroup();
    await settle();

    // A read starts after a handover, and its details are slow.
    core.owner = ADMIN;
    const releaseEarlier = holdNextGroupRead(7);
    await hubShownAgain();
    // The group is handed over again; Hub asks for a fresh read.
    core.owner = MEMBER;
    const releaseFresh = holdNextGroupRead(7);
    let fresh: Promise<void> = Promise.resolve();
    act(() => {
      fresh = result.current.refresh(7, { fresh: true });
    });

    releaseEarlier();
    await settle();
    expect(result.current.groupDetails?.owner).toBe(OWNER);

    releaseFresh();
    await act(async () => {
      await fresh;
    });
    expect(result.current.groupDetails?.owner).toBe(MEMBER);
  });

  it("waits for this visit's details when the group opens again, also when an earlier visit's come first", async () => {
    // Group 7 opens; its first details are slow.
    const releaseFirst = holdNextGroupRead(7);
    const { result, rerender } = openGroup(7);
    await settle();
    // Group 8 opens; its details are slow too.
    const releaseOther = holdNextGroupRead(8);
    rerender({ id: 8, shown: true });
    await settle();

    // Back on group 7 after a handover: its own read starts, slow too.
    core.owner = ADMIN;
    const releaseSecond = holdNextGroupRead(7);
    rerender({ id: 7, shown: true });
    await settle();
    expect(groupReads(7)).toBe(2);

    // The first visit's details, from before the handover, come first.
    releaseFirst();
    await settle();
    expect(result.current.groupDetails).toBeNull();

    releaseSecond();
    releaseOther();
    await settle();
    expect(result.current.groupDetails?.owner).toBe(ADMIN);
  });

  it("opens a group again without the last visit's details, until Core gives this visit's", async () => {
    // The group's owner on each render Hub shows.
    const owners: (string | null)[] = [];
    const { result, rerender } = renderHook(
      ({ id }: { id: number | null }) => {
        const view = useOpenGroupRoles(id, { shown: true });
        useLayoutEffect(() => {
          owners.push(view.groupDetails?.owner ?? null);
        });
        return view;
      },
      { initialProps: { id: 7 as number | null } }
    );
    await settle();
    expect(result.current.groupDetails?.owner).toBe(OWNER);

    // The group closes (Find group opens), it's handed over meanwhile, and
    // Core can't give its details when it opens again.
    const closed = owners.length;
    rerender({ id: null });
    await settle();
    core.owner = ADMIN;
    core.failGroup = true;
    rerender({ id: 7 });
    await settle();
    // None since the group closed, not even on the render that closed it.
    expect(owners.length).toBeGreaterThanOrEqual(closed + 2);
    expect(owners.slice(closed).filter(Boolean)).toEqual([]);
    expect(result.current.groupDetails).toBeNull();

    // Core gives them again.
    core.failGroup = false;
    await hubShownAgain();
    expect(result.current.groupDetails?.owner).toBe(ADMIN);
  });

  it("starts its own read when the group opens again while the last visit's read still runs", async () => {
    // Group 7 opens; its member list and its details are slow.
    const releaseMembers = holdNextRead(7);
    const releaseDetails = holdNextGroupRead(7);
    const { result, rerender } = openGroup(7);
    await settle();
    // The group closes, and its details come while it's closed.
    rerender({ id: null, shown: true });
    await settle();
    releaseDetails();
    await settle();

    // It opens again while that read waits for the member list.
    rerender({ id: 7, shown: true });
    await settle();
    expect(groupReads()).toBe(2);
    releaseMembers();
    await settle();
    expect(result.current.roles?.group.owner).toBe(OWNER);
    expect(result.current.groupDetails?.owner).toBe(OWNER);
  });

  it('keeps a read going until its details are in, also when the member list fails first', async () => {
    const { result } = openGroup();
    await settle();
    const reads = groupReads();

    core.membersUnreachable = true;
    core.owner = ADMIN;
    const release = holdNextGroupRead(7);
    await hubShownAgain();
    expect(groupReads()).toBe(reads + 1);
    // Hub is shown again while that read waits for the details: it answers
    // this call too.
    await hubShownAgain();
    expect(groupReads()).toBe(reads + 1);

    release();
    await settle();
    expect(result.current.groupDetails?.owner).toBe(ADMIN);
  });

  it("gives up on details Core doesn't give in time, so later reads ask Core again", async () => {
    const { result } = openGroup();
    await settle();
    const reads = groupReads();

    // The member list fails at once, and Core never answers for the details.
    core.membersUnreachable = true;
    holdNextGroupRead(7);
    await hubShownAgain();
    expect(groupReads()).toBe(reads + 1);
    // Within the time limit, a read asked for joins that one.
    await wait(OPEN_GROUP_DETAILS_TIMEOUT_MS - 1_000);
    await hubShownAgain();
    expect(groupReads()).toBe(reads + 1);

    // Past it, that read has failed: the next one asks Core again.
    await wait(1_000);
    core.membersUnreachable = false;
    core.owner = ADMIN;
    await hubShownAgain();
    expect(groupReads()).toBe(reads + 2);
    expect(result.current.groupDetails?.owner).toBe(ADMIN);
  });
});
