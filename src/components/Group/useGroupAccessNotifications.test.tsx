/**
 * Admins are told about join requests (read from Core) and about members
 * waiting for the group key ("Notify the admins" notes from main).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { getDefaultStore } from 'jotai';

const {
  adminGroupsAtomHolder,
  fireOsNotificationPayment,
  getNotifyOnAccessRequests,
  notificationsAtomHolder,
} = vi.hoisted(() => ({
  adminGroupsAtomHolder: { atom: null as any },
  fireOsNotificationPayment: vi.fn<(...args: unknown[]) => void>(),
  getNotifyOnAccessRequests: vi.fn(async (_groupId: unknown) => true),
  notificationsAtomHolder: { atom: null as any },
}));

vi.mock('../../App', () => ({ getBaseApiReact: () => 'http://node' }));
vi.mock('../../background/background', () => ({ fireOsNotificationPayment }));
vi.mock('../../i18n/i18n', () => ({
  default: {
    language: 'en',
    t: (key: string, options: Record<string, unknown> = {}) =>
      [key, options.name ?? '', options.group ?? '', options.count ?? ''].join(
        '|'
      ),
  },
  supportedLanguages: { en: { name: 'English' } },
}));
vi.mock('../../utils/qChatNotificationSettings', () => ({
  getNotifyOnAccessRequests,
  getNotificationDeliveryMethod: async () => 'native',
}));
vi.mock('../../utils/reticulumDmNotifications', () => ({
  isHubBeingViewed: () => false,
}));
vi.mock('../../atoms/global', async () => {
  const { atom } = await import('jotai');
  notificationsAtomHolder.atom = atom<any[]>([]);
  adminGroupsAtomHolder.atom = atom<any[]>([]);
  return {
    myGroupsWhereIAmAdminAtom: adminGroupsAtomHolder.atom,
    paymentNotificationsAtom: notificationsAtomHolder.atom,
  };
});

import {
  JOIN_REQUEST_FOCUS_MIN_GAP_MS,
  JOIN_REQUEST_IDLE_POLL_INTERVAL_MS,
  JOIN_REQUEST_POLL_INTERVAL_MS,
  useGroupAccessNotifications,
} from './useGroupAccessNotifications';

const ADMIN = 'QAdminAccountPlaceholder000000000';
const OTHER_ADMIN = 'QOtherAdminPlaceholder00000000000';
const JOINER_A = 'QJoinerAPlaceholder00000000000000';
const JOINER_B = 'QJoinerBPlaceholder00000000000000';
const JOINER_C = 'QJoinerCPlaceholder00000000000000';
const SEEN_KEY = (address: string) =>
  `qortal-group-join-requests-seen-v1-${address}`;

type Route = (url: string) => unknown | Promise<unknown>;
let routes: Record<string, Route>;
let accessListener: ((payload: unknown) => void) | null;

function adminAnswer(groups: Array<[number, string, string[]]>) {
  return groups.map(([groupId, groupName, joiners]) => ({
    group: { groupId, groupName },
    joinRequests: joiners.map((joiner) => ({ groupId, joiner })),
  }));
}

function respond(body: unknown, ok = true) {
  return { ok, status: ok ? 200 : 500, json: async () => body };
}

async function flush() {
  await act(async () => {
    for (let i = 0; i < 30; i += 1) await Promise.resolve();
  });
}

const inApp = (): any[] => getDefaultStore().get(notificationsAtomHolder.atom);
const bellTexts = () => inApp().map((item: any) => String(item?.message?.en));
const adminReads = () =>
  (fetch as any).mock.calls.filter((call: unknown[]) =>
    String(call[0]).includes('/groups/joinrequests/admin/')
  ).length;
const osTitles = () =>
  fireOsNotificationPayment.mock.calls.map((call) => String(call[2]));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
  window.localStorage.clear();
  getDefaultStore().set(notificationsAtomHolder.atom, []);
  getDefaultStore().set(adminGroupsAtomHolder.atom, []);
  fireOsNotificationPayment.mockReset();
  getNotifyOnAccessRequests.mockReset();
  getNotifyOnAccessRequests.mockImplementation(async () => true);
  accessListener = null;
  routes = {};
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      const path = String(url).replace('http://node', '');
      const route = Object.keys(routes).find((prefix) =>
        path.startsWith(prefix)
      );
      if (!route) return respond({ error: 'not found' }, false);
      return respond(await routes[route](path));
    })
  );
  (window as any).reticulumChat = {
    onGroupAccessRequest: (cb: (payload: unknown) => void) => {
      accessListener = cb;
      return () => {
        accessListener = null;
      };
    },
  };
  (window as any).sendMessage = vi.fn(async () => []);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  delete (window as any).reticulumChat;
});

describe('join request notifications for admins', () => {
  it('stays silent on the first read on a device, then tells about a new joiner once', async () => {
    let joiners = [JOINER_A];
    routes['/groups/joinrequests/admin/'] = () =>
      adminAnswer([[7, 'Group Seven', joiners]]);
    routes['/names/primary/'] = (path) =>
      path.includes(JOINER_B) ? { name: 'Bee' } : {};
    renderHook(() => useGroupAccessNotifications(ADMIN));
    await flush();
    expect(fireOsNotificationPayment).not.toHaveBeenCalled();
    expect(inApp()).toEqual([]);
    expect(JSON.parse(localStorage.getItem(SEEN_KEY(ADMIN))!)).toEqual({
      '7': [JOINER_A],
    });

    joiners = [JOINER_A, JOINER_B];
    act(() => {
      vi.advanceTimersByTime(JOIN_REQUEST_POLL_INTERVAL_MS);
    });
    await flush();
    expect(osTitles()).toEqual([
      'group:access_requests.asks_to_join|Bee|Group Seven|1',
    ]);
    expect(inApp()).toHaveLength(1);
    expect(inApp()[0].data).toMatchObject({
      groupId: 7,
      qChatJoinRequest: true,
    });
    expect(fireOsNotificationPayment.mock.calls[0][5]).toEqual({
      from: 7,
      qChatJoinRequest: true,
    });

    act(() => {
      vi.advanceTimersByTime(JOIN_REQUEST_POLL_INTERVAL_MS);
    });
    await flush();
    expect(fireOsNotificationPayment).toHaveBeenCalledTimes(1);
  });

  it('adds a bell entry for a second joiner in the same group, keeping the first', async () => {
    localStorage.setItem(SEEN_KEY(ADMIN), JSON.stringify({}));
    let joiners = [JOINER_A];
    routes['/groups/joinrequests/admin/'] = () =>
      adminAnswer([[7, 'Group Seven', joiners]]);
    routes['/names/primary/'] = (path) =>
      path.includes(JOINER_A) ? { name: 'Ann' } : { name: 'Bee' };
    renderHook(() => useGroupAccessNotifications(ADMIN));
    await flush();
    expect(bellTexts()).toEqual([
      'group:access_requests.asked_while_away|Ann|Group Seven|1',
    ]);

    joiners = [JOINER_A, JOINER_B];
    act(() => {
      vi.advanceTimersByTime(JOIN_REQUEST_POLL_INTERVAL_MS);
    });
    await flush();
    expect(fireOsNotificationPayment).toHaveBeenCalledTimes(2);
    expect(bellTexts()).toEqual([
      'group:access_requests.asks_to_join|Bee|Group Seven|1',
      'group:access_requests.asked_while_away|Ann|Group Seven|1',
    ]);
  });

  it('tells once per group at sign-in about requests made while signed out', async () => {
    localStorage.setItem(SEEN_KEY(ADMIN), JSON.stringify({ '7': [JOINER_A] }));
    routes['/groups/joinrequests/admin/'] = () =>
      adminAnswer([
        [7, 'Group Seven', [JOINER_A, JOINER_B, JOINER_C]],
        [8, 'Group Eight', []],
      ]);
    renderHook(() => useGroupAccessNotifications(ADMIN));
    await flush();
    expect(osTitles()).toEqual([
      'group:access_requests.many_asked_while_away||Group Seven|2',
    ]);
    expect(inApp()).toHaveLength(1);
  });

  it('shows nothing it found for an account that was switched away meanwhile', async () => {
    let release: (value: unknown) => void = () => undefined;
    localStorage.setItem(SEEN_KEY(ADMIN), JSON.stringify({}));
    routes['/groups/joinrequests/admin/'] = (path) =>
      path.includes(ADMIN)
        ? new Promise((resolve) => {
            release = resolve;
          })
        : [];
    const { rerender } = renderHook(
      ({ address }) => useGroupAccessNotifications(address),
      { initialProps: { address: ADMIN } }
    );
    await flush();
    rerender({ address: OTHER_ADMIN });
    await flush();
    release(adminAnswer([[7, 'Group Seven', [JOINER_A]]]));
    await flush();
    expect(fireOsNotificationPayment).not.toHaveBeenCalled();
    expect(inApp()).toEqual([]);
    // Nothing was recorded for the account either: it still sees it later.
    expect(JSON.parse(localStorage.getItem(SEEN_KEY(ADMIN))!)).toEqual({});
  });

  it('records but does not tell when the group has join requests switched off', async () => {
    localStorage.setItem(SEEN_KEY(ADMIN), JSON.stringify({}));
    getNotifyOnAccessRequests.mockImplementation(async () => false);
    routes['/groups/joinrequests/admin/'] = () =>
      adminAnswer([[7, 'Group Seven', [JOINER_A]]]);
    renderHook(() => useGroupAccessNotifications(ADMIN));
    await flush();
    expect(getNotifyOnAccessRequests).toHaveBeenCalledWith(7);
    expect(fireOsNotificationPayment).not.toHaveBeenCalled();
    expect(inApp()).toEqual([]);
    expect(JSON.parse(localStorage.getItem(SEEN_KEY(ADMIN))!)).toEqual({
      '7': [JOINER_A],
    });
  });

  it('records nothing when Core fails or answers oddly, and tells once Core answers', async () => {
    localStorage.setItem(SEEN_KEY(ADMIN), JSON.stringify({ '7': [JOINER_A] }));
    let answer: 'down' | 'odd' | 'ok' = 'down';
    routes['/groups/joinrequests/admin/'] = () =>
      answer === 'down'
        ? Promise.reject(new Error('down'))
        : answer === 'odd'
          ? { error: 'busy' }
          : adminAnswer([[7, 'G', [JOINER_A, JOINER_B]]]);
    renderHook(() => useGroupAccessNotifications(ADMIN));
    await flush();
    answer = 'odd';
    act(() => {
      vi.advanceTimersByTime(JOIN_REQUEST_POLL_INTERVAL_MS);
    });
    await flush();
    // Not taken for "no requests": the seen set is as it was.
    expect(JSON.parse(localStorage.getItem(SEEN_KEY(ADMIN))!)).toEqual({
      '7': [JOINER_A],
    });
    answer = 'ok';
    act(() => {
      vi.advanceTimersByTime(JOIN_REQUEST_POLL_INTERVAL_MS);
    });
    await flush();
    expect(fireOsNotificationPayment).toHaveBeenCalledTimes(1);
    expect(osTitles()[0]).toContain('asked_while_away');
  });

  it('reads again when Hub comes to the front, but not over and over', async () => {
    routes['/groups/joinrequests/admin/'] = () =>
      adminAnswer([[7, 'Group Seven', []]]);
    renderHook(() => useGroupAccessNotifications(ADMIN));
    await flush();
    expect(adminReads()).toBe(1);
    window.dispatchEvent(new Event('focus'));
    await flush();
    expect(adminReads()).toBe(1);
    vi.setSystemTime(Date.now() + JOIN_REQUEST_FOCUS_MIN_GAP_MS + 1);
    window.dispatchEvent(new Event('focus'));
    await flush();
    expect(adminReads()).toBe(2);
  });

  it('reads less often for an account that administers no group', async () => {
    routes['/groups/joinrequests/admin/'] = () => [];
    renderHook(() => useGroupAccessNotifications(ADMIN));
    await flush();
    expect(adminReads()).toBe(1);
    vi.setSystemTime(Date.now() + JOIN_REQUEST_FOCUS_MIN_GAP_MS + 1);
    window.dispatchEvent(new Event('focus'));
    await flush();
    expect(adminReads()).toBe(1);
    act(() => {
      vi.advanceTimersByTime(
        JOIN_REQUEST_POLL_INTERVAL_MS - JOIN_REQUEST_FOCUS_MIN_GAP_MS - 2
      );
    });
    await flush();
    expect(adminReads()).toBe(1);
    act(() => {
      vi.advanceTimersByTime(JOIN_REQUEST_IDLE_POLL_INTERVAL_MS);
    });
    await flush();
    expect(adminReads()).toBe(2);
  });

  it('still reads when Hub comes to the front a few minutes later', async () => {
    routes['/groups/joinrequests/admin/'] = () => [];
    renderHook(() => useGroupAccessNotifications(ADMIN));
    await flush();
    expect(adminReads()).toBe(1);
    vi.setSystemTime(Date.now() + JOIN_REQUEST_POLL_INTERVAL_MS + 1);
    window.dispatchEvent(new Event('focus'));
    await flush();
    expect(adminReads()).toBe(2);
  });

  it('reads at once when the account becomes an admin', async () => {
    routes['/groups/joinrequests/admin/'] = () => [];
    renderHook(() => useGroupAccessNotifications(ADMIN));
    await flush();
    expect(adminReads()).toBe(1);
    act(() => {
      getDefaultStore().set(adminGroupsAtomHolder.atom, [{ groupId: 9 }]);
    });
    await flush();
    expect(adminReads()).toBe(2);
  });

  it('keeps the requests it had no time to tell about for the next sign-in', async () => {
    localStorage.setItem(SEEN_KEY(ADMIN), JSON.stringify({}));
    let releaseName: (value: unknown) => void = () => undefined;
    routes['/groups/joinrequests/admin/'] = (path) =>
      path.includes(ADMIN)
        ? adminAnswer([
            [7, 'Group Seven', [JOINER_A]],
            [8, 'Group Eight', [JOINER_B]],
          ])
        : [];
    let holdName = true;
    routes['/names/primary/'] = (path) =>
      !path.includes(JOINER_A)
        ? {}
        : holdName
          ? new Promise((resolve) => {
              releaseName = resolve;
            })
          : { name: 'Ann' };
    const { rerender } = renderHook(
      ({ address }) => useGroupAccessNotifications(address),
      { initialProps: { address: ADMIN } }
    );
    await flush();
    // The first group's name is still being read when the account switches.
    rerender({ address: OTHER_ADMIN });
    await flush();
    holdName = false;
    releaseName({ name: 'Ann' });
    await flush();
    expect(fireOsNotificationPayment).not.toHaveBeenCalled();
    expect(JSON.parse(localStorage.getItem(SEEN_KEY(ADMIN))!)).toEqual({});

    rerender({ address: ADMIN });
    await flush();
    expect(osTitles().sort()).toEqual([
      'group:access_requests.asked_while_away|Ann|Group Seven|1',
      'group:access_requests.asked_while_away|QJoiner…00000|Group Eight|1',
    ]);
    expect(JSON.parse(localStorage.getItem(SEEN_KEY(ADMIN))!)).toEqual({
      '7': [JOINER_A],
      '8': [JOINER_B],
    });
  });
});

describe('"Notify the admins" notes for admins', () => {
  it('tells about a joiner whose request Core lists', async () => {
    localStorage.setItem(SEEN_KEY(ADMIN), JSON.stringify({}));
    routes['/groups/joinrequests/admin/'] = () => [];
    routes['/groups/joinrequests/7'] = () => [{ groupId: 7, joiner: JOINER_A }];
    routes['/groups/7'] = () => ({ groupName: 'Group Seven' });
    routes['/names/primary/'] = () => ({ name: 'Ann' });
    renderHook(() => useGroupAccessNotifications(ADMIN));
    await flush();
    act(() => {
      accessListener?.({
        groupId: 7,
        adminAddress: ADMIN,
        requesterAddress: JOINER_A,
        reason: 'join',
      });
    });
    await flush();
    expect(osTitles()).toEqual([
      'group:access_requests.asks_to_join|Ann|Group Seven|1',
    ]);
    // Recorded, so the next read doesn't tell about the same request again.
    expect(JSON.parse(localStorage.getItem(SEEN_KEY(ADMIN))!)).toEqual({
      '7': [JOINER_A],
    });
  });

  it('drops a join note Core does not back, or one meant for another account', async () => {
    routes['/groups/joinrequests/admin/'] = () => [];
    routes['/groups/joinrequests/7'] = () => [{ groupId: 7, joiner: JOINER_B }];
    renderHook(() => useGroupAccessNotifications(ADMIN));
    await flush();
    act(() => {
      accessListener?.({
        groupId: 7,
        adminAddress: ADMIN,
        requesterAddress: JOINER_A,
        reason: 'join',
      });
      accessListener?.({
        groupId: 7,
        adminAddress: OTHER_ADMIN,
        requesterAddress: JOINER_B,
        reason: 'join',
      });
    });
    await flush();
    expect(fireOsNotificationPayment).not.toHaveBeenCalled();
    expect(inApp()).toEqual([]);
  });

  it('tells about a member waiting for the key, after Core confirms membership', async () => {
    routes['/groups/joinrequests/admin/'] = () => [];
    routes['/groups/7'] = () => ({ groupName: 'Group Seven' });
    routes['/names/primary/'] = () => ({ name: 'Ann' });
    (window as any).sendMessage = vi.fn(
      async (_action: string, payload: { addresses: string[] }) =>
        payload.addresses.map((address) => ({
          address,
          isMember: address === JOINER_A,
        }))
    );
    renderHook(() => useGroupAccessNotifications(ADMIN));
    await flush();
    act(() => {
      accessListener?.({
        groupId: 7,
        adminAddress: ADMIN,
        requesterAddress: JOINER_B,
        reason: 'key',
      });
    });
    await flush();
    expect(fireOsNotificationPayment).not.toHaveBeenCalled();
    act(() => {
      accessListener?.({
        groupId: 7,
        adminAddress: ADMIN,
        requesterAddress: JOINER_A,
        reason: 'key',
      });
    });
    await flush();
    expect(osTitles()).toEqual([
      'group:access_requests.waiting_for_key|Ann|Group Seven|1',
    ]);
    expect(inApp()[0].data).toMatchObject({ qChatKeyRequest: true });
    expect((window as any).sendMessage).toHaveBeenCalledWith(
      'validateGroupMembers',
      { groupId: 7, addresses: [JOINER_A] },
      10_000
    );
  });

  it('adds a bell entry for each member waiting for the key in the same group', async () => {
    routes['/groups/joinrequests/admin/'] = () => [];
    routes['/groups/7'] = () => ({ groupName: 'Group Seven' });
    routes['/names/primary/'] = (path) =>
      path.includes(JOINER_A) ? { name: 'Ann' } : { name: 'Bee' };
    (window as any).sendMessage = vi.fn(
      async (_action: string, payload: { addresses: string[] }) =>
        payload.addresses.map((address) => ({ address, isMember: true }))
    );
    renderHook(() => useGroupAccessNotifications(ADMIN));
    await flush();
    // Ann's note comes again later: it replaces her own entry.
    for (const requester of [JOINER_A, JOINER_B, JOINER_A]) {
      act(() => {
        accessListener?.({
          groupId: 7,
          adminAddress: ADMIN,
          requesterAddress: requester,
          reason: 'key',
        });
      });
      await flush();
    }
    expect(fireOsNotificationPayment).toHaveBeenCalledTimes(3);
    // One OS queue key per requester: Bee's doesn't replace Ann's while it waits.
    const queueKeys = fireOsNotificationPayment.mock.calls.map(
      (call) => call[9]
    );
    expect(new Set(queueKeys).size).toBe(2);
    expect(bellTexts()).toEqual([
      'group:access_requests.waiting_for_key|Ann|Group Seven|1',
      'group:access_requests.waiting_for_key|Bee|Group Seven|1',
    ]);
  });
});
