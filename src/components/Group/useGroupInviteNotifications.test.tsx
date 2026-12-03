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
  hubViewed,
  notificationsAtomHolder,
} = vi.hoisted(() => ({
  fireOsNotificationPayment: vi.fn(),
  getGlobalNotificationSettings: vi.fn(async () => ({
    pushLevel: 'mentions',
  })),
  hubViewed: { value: false },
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
  isHubBeingViewed: () => hubViewed.value,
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
const SEEN_KEY = (address: string) => `qortal-group-invites-seen-v1-${address}`;

type Invite = {
  signature: string;
  groupId: number;
  timestamp: number;
  timeToLive?: number;
};
let invites: Invite[];
let openInvites: number[];
let memberGroups: number[];
let joinedAt: Record<number, number>;
let failInviteRead: boolean;
let failMembersRead: boolean;

const inviteTx = (invite: Invite, invitee = ME) => ({
  type: 'GROUP_INVITE',
  signature: invite.signature,
  groupId: invite.groupId,
  invitee,
  creatorAddress: ADMIN,
  timestamp: invite.timestamp,
  timeToLive: invite.timeToLive ?? 0,
});

function respond(body: unknown, ok = true) {
  return { ok, status: ok ? 200 : 500, json: async () => body };
}

async function flush() {
  await act(async () => {
    for (let i = 0; i < 40; i += 1) await Promise.resolve();
  });
}

const inApp = () => getDefaultStore().get(notificationsAtomHolder.atom);
const bellTexts = () => inApp().map((item: any) => String(item?.message?.en));
const osCalls = () => fireOsNotificationPayment.mock.calls;
const searches = () =>
  (fetch as any).mock.calls.filter((call: unknown[]) =>
    String(call[0]).includes('/transactions/search')
  ).length;

const poll = async () => {
  await act(async () => {
    vi.advanceTimersByTime(GROUP_INVITE_POLL_INTERVAL_MS);
  });
  await flush();
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
  window.localStorage.clear();
  getDefaultStore().set(notificationsAtomHolder.atom, []);
  fireOsNotificationPayment.mockReset();
  getGlobalNotificationSettings.mockReset();
  getGlobalNotificationSettings.mockImplementation(async () => ({
    pushLevel: 'mentions',
  }));
  hubViewed.value = false;
  invites = [];
  openInvites = [];
  memberGroups = [];
  joinedAt = {};
  failInviteRead = false;
  failMembersRead = false;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      const path = String(url).replace('http://node', '');
      if (path.startsWith('/transactions/search')) {
        // Core lists the account's invites newest first, sent ones too.
        return respond([
          ...[...invites]
            .sort((a, b) => b.timestamp - a.timestamp)
            .map((invite) => inviteTx(invite)),
          inviteTx({ signature: 'sent', groupId: 99, timestamp: 1 }, OTHER),
        ]);
      }
      if (path.startsWith('/groups/invites/')) {
        if (failInviteRead) return respond({}, false);
        return respond(
          openInvites.map((groupId) => ({ groupId, invitee: ME }))
        );
      }
      if (path.startsWith('/groups/member/')) {
        return respond(memberGroups.map((groupId) => ({ groupId })));
      }
      const members = path.match(/^\/groups\/members\/(\d+)/);
      if (members) {
        if (failMembersRead) return respond({}, false);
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
      if (path.startsWith('/names/primary/'))
        return respond({ name: 'Group-Admin' });
      return respond({ error: 'not found' }, false);
    })
  );
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** Signed in once before, with these invites already seen. */
const seenBefore = (signatures: string[]) =>
  window.localStorage.setItem(SEEN_KEY(ME), JSON.stringify(signatures));

describe('group invites, for the account invited', () => {
  it('stays silent on the first read on a device, then tells about a new invite once', async () => {
    invites = [{ signature: 'old', groupId: 5, timestamp: 100 }];
    openInvites = [5];
    renderHook(() => useGroupInviteNotifications(ME));
    await flush();
    expect(inApp()).toEqual([]);
    expect(JSON.parse(window.localStorage.getItem(SEEN_KEY(ME))!)).toEqual([
      'old',
    ]);

    invites.push({ signature: 'new', groupId: 7, timestamp: 200 });
    openInvites.push(7);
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
    seenBefore([]);
    invites = [{ signature: 'a', groupId: 7, timestamp: 200 }];
    openInvites = [7];
    renderHook(() => useGroupInviteNotifications(ME));
    await flush();
    expect(bellTexts()).toEqual([
      'group:access_requests.invited_you|Group-Admin|Group 7',
    ]);
  });

  it('says an admin accepted the request to join when the invite made the account a member', async () => {
    seenBefore([]);
    invites = [{ signature: 'a', groupId: 7, timestamp: 200 }];
    memberGroups = [7];
    // Core gives the member the invite's own time as its join time.
    joinedAt = { 7: 200 };
    renderHook(() => useGroupInviteNotifications(ME));
    await flush();
    expect(bellTexts()).toEqual([
      'group:access_requests.accepted_your_request|Group-Admin|Group 7',
    ]);
    expect(inApp()[0].data).toMatchObject({ qChatJoinAccepted: true });
    expect(osCalls()[0][1]).toBe(
      'group:access_requests.request_accepted_title||'
    );
    // A click opens the group.
    expect(osCalls()[0][5]).toEqual({ from: 7, qChatJoinAccepted: true });
  });

  it('says nothing about an invite the account took up itself', async () => {
    seenBefore([]);
    invites = [{ signature: 'a', groupId: 7, timestamp: 200 }];
    memberGroups = [7];
    joinedAt = { 7: 260 };
    renderHook(() => useGroupInviteNotifications(ME));
    await flush();
    expect(inApp()).toEqual([]);
    expect(osCalls()).toHaveLength(0);
    expect(JSON.parse(window.localStorage.getItem(SEEN_KEY(ME))!)).toEqual([
      'a',
    ]);
  });

  it('says nothing about an invite that was cancelled or ran out', async () => {
    seenBefore([]);
    invites = [
      { signature: 'cancelled', groupId: 7, timestamp: 200 },
      { signature: 'expired', groupId: 8, timestamp: 100 },
    ];
    renderHook(() => useGroupInviteNotifications(ME));
    await flush();
    expect(inApp()).toEqual([]);
  });

  it('says nothing about an invite Core still lists after it ran out', async () => {
    seenBefore([]);
    vi.setSystemTime(10_000_000);
    invites = [
      { signature: 'a', groupId: 7, timestamp: 1_000, timeToLive: 60 },
      { signature: 'b', groupId: 8, timestamp: 9_990_000, timeToLive: 60 },
    ];
    openInvites = [7, 8];
    renderHook(() => useGroupInviteNotifications(ME));
    await flush();
    expect(bellTexts()).toEqual([
      'group:access_requests.invited_you|Group-Admin|Group 8',
    ]);
  });

  it('keeps one entry per group, from its newest invite', async () => {
    seenBefore([]);
    invites = [
      { signature: 'first', groupId: 7, timestamp: 100 },
      { signature: 'second', groupId: 7, timestamp: 200 },
      { signature: 'other', groupId: 8, timestamp: 150 },
    ];
    openInvites = [7, 8];
    renderHook(() => useGroupInviteNotifications(ME));
    await flush();
    expect(bellTexts()).toEqual([
      'group:access_requests.invited_you|Group-Admin|Group 8',
      'group:access_requests.invited_you|Group-Admin|Group 7',
    ]);
    expect(osCalls()).toHaveLength(2);
    expect(
      JSON.parse(window.localStorage.getItem(SEEN_KEY(ME))!).sort()
    ).toEqual(['first', 'other', 'second']);
  });

  it("records nothing while Core can't say what an invite did, and tells about it once it can", async () => {
    seenBefore([]);
    invites = [{ signature: 'a', groupId: 7, timestamp: 200 }];
    openInvites = [7];
    failInviteRead = true;
    renderHook(() => useGroupInviteNotifications(ME));
    await flush();
    expect(inApp()).toEqual([]);
    expect(JSON.parse(window.localStorage.getItem(SEEN_KEY(ME))!)).toEqual([]);

    failInviteRead = false;
    await poll();
    expect(bellTexts()).toEqual([
      'group:access_requests.invited_you|Group-Admin|Group 7',
    ]);
  });

  it("reads a member's group again when its member list couldn't be read", async () => {
    seenBefore([]);
    invites = [{ signature: 'a', groupId: 7, timestamp: 200 }];
    memberGroups = [7];
    joinedAt = { 7: 200 };
    failMembersRead = true;
    renderHook(() => useGroupInviteNotifications(ME));
    await flush();
    expect(inApp()).toEqual([]);

    failMembersRead = false;
    await poll();
    expect(bellTexts()).toEqual([
      'group:access_requests.accepted_your_request|Group-Admin|Group 7',
    ]);
  });

  it('adds the bell entry but no pop-up with Q-Chat pop-ups set to none', async () => {
    getGlobalNotificationSettings.mockImplementation(async () => ({
      pushLevel: 'none',
    }));
    seenBefore([]);
    invites = [{ signature: 'a', groupId: 7, timestamp: 200 }];
    openInvites = [7];
    renderHook(() => useGroupInviteNotifications(ME));
    await flush();
    expect(inApp()).toHaveLength(1);
    expect(osCalls()).toHaveLength(0);
  });

  it('shows nothing and records nothing after the account changed', async () => {
    seenBefore([]);
    window.localStorage.setItem(SEEN_KEY(OTHER), JSON.stringify([]));
    invites = [{ signature: 'a', groupId: 7, timestamp: 200 }];
    openInvites = [7];
    let release: () => void = () => undefined;
    getGlobalNotificationSettings.mockImplementation(
      () =>
        new Promise((resolve) => {
          release = () => resolve({ pushLevel: 'mentions' });
        })
    );
    const { rerender } = renderHook(
      ({ address }) => useGroupInviteNotifications(address),
      { initialProps: { address: ME } }
    );
    await flush();
    rerender({ address: OTHER });
    await act(async () => release());
    await flush();
    expect(inApp()).toEqual([]);
    expect(osCalls()).toHaveLength(0);
    expect(JSON.parse(window.localStorage.getItem(SEEN_KEY(ME))!)).toEqual([]);
  });

  it('reads again when Hub comes to the front, at most every 30 seconds', async () => {
    renderHook(() => useGroupInviteNotifications(ME));
    await flush();
    expect(searches()).toBe(1);
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
    });
    await flush();
    expect(searches()).toBe(1);
    await act(async () => {
      vi.setSystemTime(Date.now() + GROUP_INVITE_FOCUS_MIN_GAP_MS);
      window.dispatchEvent(new Event('focus'));
    });
    await flush();
    expect(searches()).toBe(2);
  });
});
