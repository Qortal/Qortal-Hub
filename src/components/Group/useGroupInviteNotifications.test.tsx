/**
 * An account is told about the group invites sent to it, and about a request
 * to join that an admin's invite accepted. Read from Core, so the admin's Hub
 * (any version) plays no part.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { getDefaultStore } from 'jotai';

const {
  fireOsNotificationPayment,
  getGlobalNotificationSettings,
  notificationsAtomHolder,
} = vi.hoisted(() => ({
  fireOsNotificationPayment: vi.fn(),
  getGlobalNotificationSettings: vi.fn(async () => ({
    pushLevel: 'mentions',
  })),
  notificationsAtomHolder: { atom: null as any },
}));

vi.mock('../../App', () => ({ getBaseApiReact: () => 'http://node' }));
vi.mock('../../background/background', () => ({ fireOsNotificationPayment }));
vi.mock('../../i18n/i18n', () => ({
  default: {
    language: 'en',
    t: (key: string, options: Record<string, unknown> = {}) =>
      [key, options.name ?? '', options.group ?? ''].join('|'),
  },
  supportedLanguages: { en: { name: 'English' } },
}));
vi.mock('../../utils/qChatNotificationSettings', () => ({
  getGlobalNotificationSettings,
  getNotificationDeliveryMethod: async () => 'native',
}));
vi.mock('../../utils/reticulumDmNotifications', () => ({
  isHubBeingViewed: () => false,
}));
vi.mock('../../atoms/global', async () => {
  const { atom } = await import('jotai');
  notificationsAtomHolder.atom = atom<any[]>([]);
  return { paymentNotificationsAtom: notificationsAtomHolder.atom };
});

import {
  GROUP_INVITE_FOCUS_MIN_GAP_MS,
  GROUP_INVITE_POLL_INTERVAL_MS,
  useGroupInviteNotifications,
} from './useGroupInviteNotifications';

const ME = 'QMeAccountPlaceholder000000000000';
const OTHER = 'QOtherAccountPlaceholder000000000';
const ADMIN = 'QAdminAccountPlaceholder000000000';
const SECOND_ADMIN = 'QSecondAdminPlaceholder0000000000';
const SEEN_KEY = (address: string) => `qortal-group-invites-seen-v1-${address}`;
const NAMES: Record<string, string> = {
  [ADMIN]: 'Group-Admin',
  [SECOND_ADMIN]: 'Second-Admin',
};

type OpenInvite = { groupId: number; inviter: string; expiry?: number };
type InviteTx = {
  groupId: number;
  invitee: string;
  creator: string;
  timestamp: number;
};
let openInvites: OpenInvite[];
let memberGroups: number[];
let joinedAt: Record<number, number>;
let inviteTxs: InviteTx[];
let failInvites: boolean;
let failMembers: boolean;
let failSearch: boolean;
let holdInvites: boolean;
let releaseInvites: (() => void) | null;

function respond(body: unknown, ok = true) {
  return { ok, status: ok ? 200 : 500, json: async () => body };
}

async function flush() {
  await act(async () => {
    for (let i = 0; i < 60; i += 1) await Promise.resolve();
  });
}

const inApp = () =>
  getDefaultStore().get(notificationsAtomHolder.atom) as any[];
const bellTexts = () => inApp().map((item: any) => String(item?.message?.en));
const osCalls = () => fireOsNotificationPayment.mock.calls;
const reads = (part: string) =>
  (fetch as any).mock.calls.filter((call: unknown[]) =>
    String(call[0]).includes(part)
  ).length;
const seenNow = () =>
  JSON.parse(window.localStorage.getItem(SEEN_KEY(ME)) ?? 'null');

const poll = async () => {
  await act(async () => {
    vi.advanceTimersByTime(GROUP_INVITE_POLL_INTERVAL_MS);
  });
  await flush();
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
  vi.setSystemTime(1_000_000);
  window.localStorage.clear();
  getDefaultStore().set(notificationsAtomHolder.atom, []);
  fireOsNotificationPayment.mockReset();
  getGlobalNotificationSettings.mockReset();
  getGlobalNotificationSettings.mockImplementation(async () => ({
    pushLevel: 'mentions',
  }));
  openInvites = [];
  memberGroups = [];
  joinedAt = {};
  inviteTxs = [];
  failInvites = false;
  failMembers = false;
  failSearch = false;
  holdInvites = false;
  releaseInvites = null;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      const path = String(url).replace('http://node', '');
      if (path.startsWith('/groups/invites/')) {
        if (holdInvites) {
          await new Promise<void>((resolve) => {
            releaseInvites = resolve;
          });
        }
        if (failInvites) return respond({}, false);
        return respond(
          openInvites.map((invite) => ({
            ...invite,
            invitee: ME,
            expiry: invite.expiry ?? 10_000_000_000,
          }))
        );
      }
      if (path.startsWith('/groups/member/')) {
        return respond(memberGroups.map((groupId) => ({ groupId })));
      }
      if (path.startsWith('/transactions/search')) {
        if (failSearch) return respond({}, false);
        // Newest first, the account's own invites to others among them, and
        // Core's limit and offset applied.
        const query = new URLSearchParams(path.split('?')[1]);
        const limit = Number(query.get('limit'));
        const offset = Number(query.get('offset') ?? 0);
        return respond(
          [...inviteTxs]
            .sort((a, b) => b.timestamp - a.timestamp)
            .slice(offset, offset + limit)
            .map((tx) => ({
              type: 'GROUP_INVITE',
              groupId: tx.groupId,
              invitee: tx.invitee,
              creatorAddress: tx.creator,
              timestamp: tx.timestamp,
            }))
        );
      }
      const members = path.match(/^\/groups\/members\/(\d+)/);
      if (members) {
        if (failMembers) return respond({}, false);
        const groupId = Number(members[1]);
        return respond({
          members: [
            { member: ADMIN, joined: 1 },
            ...(groupId in joinedAt
              ? [{ member: ME, joined: joinedAt[groupId] }]
              : []),
          ],
        });
      }
      const group = path.match(/^\/groups\/(\d+)$/);
      if (group) return respond({ groupName: `Group ${group[1]}` });
      const name = path.match(/^\/names\/primary\/(.+)$/);
      if (name) return respond({ name: NAMES[decodeURIComponent(name[1])] });
      return respond({ error: 'not found' }, false);
    })
  );
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** Signed in once before, in these groups, with nothing new since. */
const seenBefore = (groups: number[] = []) =>
  window.localStorage.setItem(
    SEEN_KEY(ME),
    JSON.stringify({ invites: [], groups })
  );

/** An admin's invite answered the account's request to join `groupId`. */
const acceptedInto = (groupId: number, at: number) => {
  memberGroups.push(groupId);
  joinedAt[groupId] = at;
  inviteTxs.push({ groupId, invitee: ME, creator: ADMIN, timestamp: at });
};

describe('an open invite, for the account invited', () => {
  it('shows open invites in the bell on the first read on a device, without a pop-up, then tells about a new invite once', async () => {
    // As when the account first signs in on this Hub after it was invited.
    openInvites = [{ groupId: 5, inviter: ADMIN }];
    renderHook(() => useGroupInviteNotifications(ME));
    await flush();
    expect(bellTexts()).toEqual([
      'group:access_requests.invited_you|Group-Admin|Group 5',
    ]);
    expect(osCalls()).toHaveLength(0);
    expect(seenNow().invites).toHaveLength(1);
    getDefaultStore().set(notificationsAtomHolder.atom, []);

    openInvites.push({ groupId: 7, inviter: ADMIN });
    await poll();
    expect(bellTexts()).toEqual([
      'group:access_requests.invited_you|Group-Admin|Group 7',
    ]);
    expect(inApp()[0].data).toMatchObject({
      groupId: 7,
      qChatGroupInvite: true,
    });
    expect(osCalls()).toHaveLength(1);
    expect(osCalls()[0][1]).toBe('group:access_requests.invite_title||');
    // A click opens Hub's invites.
    expect(osCalls()[0][5]).toEqual({
      openInvites: true,
      qChatGroupInvite: true,
    });

    await poll();
    expect(inApp()).toHaveLength(1);
    expect(osCalls()).toHaveLength(1);
  });

  it('shows an invite that came while the account was away at its next sign-in', async () => {
    seenBefore();
    openInvites = [{ groupId: 7, inviter: ADMIN }];
    renderHook(() => useGroupInviteNotifications(ME));
    await flush();
    expect(bellTexts()).toEqual([
      'group:access_requests.invited_you|Group-Admin|Group 7',
    ]);
  });

  it("shows an invite that needed the group's approval once Core lists it open", async () => {
    seenBefore();
    // Signed, but waiting for the group's approval: not open yet.
    inviteTxs = [{ groupId: 7, invitee: ME, creator: ADMIN, timestamp: 900 }];
    renderHook(() => useGroupInviteNotifications(ME));
    await flush();
    expect(inApp()).toEqual([]);

    openInvites = [{ groupId: 7, inviter: ADMIN }];
    await poll();
    expect(bellTexts()).toEqual([
      'group:access_requests.invited_you|Group-Admin|Group 7',
    ]);
  });

  it('says nothing about an invite Core still lists after it ran out', async () => {
    seenBefore();
    openInvites = [
      { groupId: 7, inviter: ADMIN, expiry: Date.now() - 1 },
      { groupId: 8, inviter: ADMIN, expiry: Date.now() + 60_000 },
    ];
    renderHook(() => useGroupInviteNotifications(ME));
    await flush();
    expect(bellTexts()).toEqual([
      'group:access_requests.invited_you|Group-Admin|Group 8',
    ]);
  });

  it('keeps one entry per group', async () => {
    seenBefore();
    openInvites = [
      { groupId: 7, inviter: ADMIN, expiry: Date.now() + 1_000 },
      { groupId: 7, inviter: SECOND_ADMIN, expiry: Date.now() + 2_000 },
    ];
    renderHook(() => useGroupInviteNotifications(ME));
    await flush();
    expect(bellTexts()).toEqual([
      'group:access_requests.invited_you|Second-Admin|Group 7',
    ]);
    expect(seenNow().invites).toHaveLength(2);
  });

  it('tells about a new invite after one was cancelled', async () => {
    seenBefore();
    openInvites = [{ groupId: 7, inviter: ADMIN, expiry: 2_000_000 }];
    renderHook(() => useGroupInviteNotifications(ME));
    await flush();
    openInvites = [];
    await poll();
    openInvites = [{ groupId: 7, inviter: ADMIN, expiry: 3_000_000 }];
    await poll();
    expect(osCalls()).toHaveLength(2);
  });

  it("records no invite while Core's list can't be read, and tells about it once it can", async () => {
    seenBefore();
    openInvites = [{ groupId: 7, inviter: ADMIN }];
    failInvites = true;
    renderHook(() => useGroupInviteNotifications(ME));
    await flush();
    expect(inApp()).toEqual([]);
    expect(seenNow().invites).toEqual([]);

    failInvites = false;
    await poll();
    expect(bellTexts()).toEqual([
      'group:access_requests.invited_you|Group-Admin|Group 7',
    ]);
  });

  it('adds the bell entry but no pop-up with Q-Chat pop-ups set to none', async () => {
    getGlobalNotificationSettings.mockImplementation(async () => ({
      pushLevel: 'none',
    }));
    seenBefore();
    openInvites = [{ groupId: 7, inviter: ADMIN }];
    renderHook(() => useGroupInviteNotifications(ME));
    await flush();
    expect(inApp()).toHaveLength(1);
    expect(osCalls()).toHaveLength(0);
  });
});

describe('a request to join an invite accepted, for the account that asked', () => {
  it('says an admin accepted it when the invite made the account a member', async () => {
    seenBefore([5]);
    memberGroups = [5];
    renderHook(() => useGroupInviteNotifications(ME));
    await flush();
    expect(inApp()).toEqual([]);

    acceptedInto(7, 900);
    await poll();
    expect(bellTexts()).toEqual([
      'group:access_requests.accepted_your_request|Group-Admin|Group 7',
    ]);
    expect(inApp()[0].data).toMatchObject({ qChatJoinAccepted: true });
    expect(osCalls()[0][1]).toBe(
      'group:access_requests.request_accepted_title||'
    );
    // A click opens the group.
    expect(osCalls()[0][5]).toEqual({ from: 7, qChatJoinAccepted: true });
    expect(seenNow().groups.sort()).toEqual([5, 7]);

    await poll();
    expect(osCalls()).toHaveLength(1);
  });

  it('finds the invite past many the account sent since', async () => {
    seenBefore();
    acceptedInto(7, 900);
    for (let i = 0; i < 120; i += 1) {
      inviteTxs.push({
        groupId: 50,
        invitee: OTHER,
        creator: ME,
        timestamp: 1_000 + i,
      });
    }
    renderHook(() => useGroupInviteNotifications(ME));
    await flush();
    expect(bellTexts()).toEqual([
      'group:access_requests.accepted_your_request|Group-Admin|Group 7',
    ]);
  });

  it('says nothing about a group the account joined on an invite itself', async () => {
    seenBefore();
    memberGroups = [7];
    joinedAt = { 7: 1_200 };
    inviteTxs = [{ groupId: 7, invitee: ME, creator: ADMIN, timestamp: 900 }];
    renderHook(() => useGroupInviteNotifications(ME));
    await flush();
    expect(inApp()).toEqual([]);
    expect(seenNow().groups).toEqual([7]);
  });

  it('says nothing about a group the account made or joined without an invite', async () => {
    seenBefore();
    memberGroups = [7];
    joinedAt = { 7: 1_200 };
    renderHook(() => useGroupInviteNotifications(ME));
    await flush();
    expect(inApp()).toEqual([]);
    // One page told it the invites stop before the join.
    expect(reads('/transactions/search')).toBe(1);
  });

  it('records the groups without looking at them on the first read on a device', async () => {
    acceptedInto(7, 900);
    renderHook(() => useGroupInviteNotifications(ME));
    await flush();
    expect(inApp()).toEqual([]);
    expect(seenNow().groups).toEqual([7]);
    expect(reads('/groups/members/')).toBe(0);
  });

  it("reads a new group again when its member list couldn't be read", async () => {
    seenBefore();
    acceptedInto(7, 900);
    failMembers = true;
    renderHook(() => useGroupInviteNotifications(ME));
    await flush();
    expect(inApp()).toEqual([]);
    expect(seenNow().groups).toEqual([]);

    failMembers = false;
    await poll();
    expect(bellTexts()).toEqual([
      'group:access_requests.accepted_your_request|Group-Admin|Group 7',
    ]);
  });

  it("reads a new group again when Core's invites couldn't be searched", async () => {
    seenBefore();
    acceptedInto(7, 900);
    failSearch = true;
    renderHook(() => useGroupInviteNotifications(ME));
    await flush();
    expect(inApp()).toEqual([]);
    expect(seenNow().groups).toEqual([]);

    failSearch = false;
    await poll();
    expect(bellTexts()).toEqual([
      'group:access_requests.accepted_your_request|Group-Admin|Group 7',
    ]);
  });

  it('is news again after the account left the group and was accepted again', async () => {
    seenBefore([7]);
    memberGroups = [7];
    renderHook(() => useGroupInviteNotifications(ME));
    await flush();
    memberGroups = [];
    await poll();
    expect(seenNow().groups).toEqual([]);
    acceptedInto(7, 1_500);
    await poll();
    expect(osCalls()).toHaveLength(1);
  });
});

describe('the account changing', () => {
  it('shows and records nothing a read for the old account found', async () => {
    seenBefore();
    window.localStorage.setItem(
      SEEN_KEY(OTHER),
      JSON.stringify({ invites: [], groups: [] })
    );
    openInvites = [{ groupId: 7, inviter: ADMIN }];
    holdInvites = true;
    const { rerender } = renderHook(
      ({ address }) => useGroupInviteNotifications(address),
      { initialProps: { address: ME } }
    );
    await flush();
    const finish = releaseInvites;
    holdInvites = false;
    rerender({ address: OTHER });
    await act(async () => finish?.());
    await flush();
    expect(inApp()).toEqual([]);
    expect(osCalls()).toHaveLength(0);
    expect(seenNow()).toEqual({ invites: [], groups: [] });
  });

  it('shows nothing when the switch comes while the pop-up is being set up', async () => {
    seenBefore();
    openInvites = [{ groupId: 7, inviter: ADMIN }];
    let finish: () => void = () => undefined;
    getGlobalNotificationSettings.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = () => resolve({ pushLevel: 'mentions' });
        })
    );
    const { rerender } = renderHook(
      ({ address }) => useGroupInviteNotifications(address),
      { initialProps: { address: ME } }
    );
    await flush();
    rerender({ address: OTHER });
    await act(async () => finish());
    await flush();
    expect(inApp()).toEqual([]);
    expect(osCalls()).toHaveLength(0);
    expect(seenNow().invites).toEqual([]);
  });
});

describe('a first read cut short', () => {
  it('keeps the groups unread, so old groups never come up as accepted later', async () => {
    // First sign-in on this Hub: two open invites, and the account is
    // already in group 3 (an invite accepted its request long ago).
    openInvites = [
      { groupId: 5, inviter: ADMIN },
      { groupId: 6, inviter: SECOND_ADMIN },
    ];
    acceptedInto(3, 900);
    let calls = 0;
    getGlobalNotificationSettings.mockImplementation(() => {
      calls += 1;
      // The second invite's entry waits: the account signs out meanwhile.
      return calls === 1
        ? Promise.resolve({ pushLevel: 'mentions' })
        : new Promise(() => undefined);
    });
    const { rerender } = renderHook(
      ({ address }) => useGroupInviteNotifications(address),
      { initialProps: { address: ME } }
    );
    await flush();
    rerender({ address: OTHER });
    await flush();
    expect(seenNow()).toEqual({
      invites: [expect.any(String)],
      groups: null,
      told: { [`5:${ADMIN}:10000000000`]: 1_000_000 },
    });

    // Signed in again: group 3 is recorded, not told about.
    getGlobalNotificationSettings.mockImplementation(async () => ({
      pushLevel: 'mentions',
    }));
    getDefaultStore().set(notificationsAtomHolder.atom, []);
    rerender({ address: ME });
    await flush();
    expect(bellTexts()).not.toContain(
      'group:access_requests.accepted_your_request|Group-Admin|Group 3'
    );
    expect(seenNow().groups).toEqual([3]);
  });
});

describe('after Hub starts again', () => {
  /** Shown before Hub restarted: the bell, kept only while Hub runs, is empty. */
  const toldBefore = (told?: Record<string, number>) =>
    window.localStorage.setItem(
      SEEN_KEY(ME),
      JSON.stringify({
        invites: [`7:${ADMIN}:10000000000`],
        groups: [],
        ...(told ? { told } : {}),
      })
    );

  it('puts an open invite told about before back in the bell once, without a pop-up, dated when it was told', async () => {
    toldBefore({ [`7:${ADMIN}:10000000000`]: 400_000 });
    openInvites = [{ groupId: 7, inviter: ADMIN }];
    renderHook(() => useGroupInviteNotifications(ME));
    await flush();
    expect(bellTexts()).toEqual([
      'group:access_requests.invited_you|Group-Admin|Group 7',
    ]);
    expect(inApp()[0]).toMatchObject({
      timestamp: 400_000,
      data: { created: 400_000, groupId: 7, qChatGroupInvite: true },
    });
    expect(osCalls()).toHaveLength(0);

    // Clicked away: the next reads leave it out.
    getDefaultStore().set(notificationsAtomHolder.atom, []);
    await poll();
    await poll();
    expect(inApp()).toEqual([]);
    expect(osCalls()).toHaveLength(0);
  });

  it('dates an invite an older Hub recorded without its time now, and keeps that time', async () => {
    toldBefore();
    openInvites = [{ groupId: 7, inviter: ADMIN }];
    renderHook(() => useGroupInviteNotifications(ME));
    await flush();
    expect(inApp()[0].data.created).toBe(1_000_000);
    expect(osCalls()).toHaveLength(0);
    expect(seenNow().told).toEqual({ [`7:${ADMIN}:10000000000`]: 1_000_000 });
  });

  it('leaves out an invite first told more than 3 days ago, as the bell keeps nothing older', async () => {
    const day = 24 * 60 * 60 * 1000;
    vi.setSystemTime(10 * day);
    toldBefore({ [`7:${ADMIN}:10000000000`]: 6 * day });
    openInvites = [{ groupId: 7, inviter: ADMIN }];
    renderHook(() => useGroupInviteNotifications(ME));
    await flush();
    expect(inApp()).toEqual([]);
    expect(osCalls()).toHaveLength(0);
  });

  it('puts a new invite above the ones brought back', async () => {
    toldBefore({ [`7:${ADMIN}:10000000000`]: 400_000 });
    openInvites = [
      { groupId: 7, inviter: ADMIN },
      { groupId: 8, inviter: SECOND_ADMIN },
    ];
    renderHook(() => useGroupInviteNotifications(ME));
    await flush();
    expect(bellTexts()).toEqual([
      'group:access_requests.invited_you|Second-Admin|Group 8',
      'group:access_requests.invited_you|Group-Admin|Group 7',
    ]);
    expect(osCalls()).toHaveLength(1);
  });

  it('brings back only invites still open, and a new one beside them as news', async () => {
    toldBefore({ [`7:${ADMIN}:10000000000`]: 400_000 });
    openInvites = [{ groupId: 8, inviter: SECOND_ADMIN }];
    renderHook(() => useGroupInviteNotifications(ME));
    await flush();
    expect(bellTexts()).toEqual([
      'group:access_requests.invited_you|Second-Admin|Group 8',
    ]);
    expect(osCalls()).toHaveLength(1);
    expect(seenNow().told).toEqual({
      [`8:${SECOND_ADMIN}:10000000000`]: 1_000_000,
    });
  });
});

describe('when Core is read', () => {
  it('reads again when Hub comes to the front, at most every 30 seconds', async () => {
    renderHook(() => useGroupInviteNotifications(ME));
    await flush();
    expect(reads('/groups/invites/')).toBe(1);
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
    });
    await flush();
    expect(reads('/groups/invites/')).toBe(1);
    await act(async () => {
      vi.setSystemTime(Date.now() + GROUP_INVITE_FOCUS_MIN_GAP_MS);
      window.dispatchEvent(new Event('focus'));
    });
    await flush();
    expect(reads('/groups/invites/')).toBe(2);
  });
});
