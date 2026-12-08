/**
 * The notifications history from Core replaces the bell's list. Hub's own
 * entries from Core's group data (invites, join requests) aren't in it and
 * stay: the real WebSocketNotifications with the real invite hook.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, render } from '@testing-library/react';
import { getDefaultStore } from 'jotai';

const { atomsHolder } = vi.hoisted(() => ({
  atomsHolder: { notifications: null as any },
}));

vi.mock('../../App', () => ({
  getBaseApiReact: () => 'http://node',
  getBaseApiReactSocket: () => 'ws://node',
}));
vi.mock('../../background/background', () => ({
  cancelQueuedNotification: vi.fn(),
  fireOsNotificationPayment: vi.fn(),
  handleNotificationClick: vi.fn(),
}));
vi.mock('../../qortal/qortal-requests', () => ({
  getNotificationPermissionKey: (name: string) => `NOTIFICATION_${name}`,
  getPermission: vi.fn(async () => true),
}));
vi.mock('../../i18n/i18n', () => ({
  default: {
    language: 'en',
    t: (key: string, options: Record<string, unknown> = {}) =>
      [key, options.name ?? '', options.group ?? ''].join('|'),
  },
  supportedLanguages: { en: { name: 'English', flag: '' } },
}));
vi.mock('../../utils/qChatNotificationSettings', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    getGlobalNotificationSettings: vi.fn(async () => ({
      pushLevel: 'mentions',
    })),
    getGroupNotificationStore: vi.fn(async () => ({ channels: {} })),
    getEffectiveNotificationSettings: vi.fn(),
    getNotificationDeliveryMethod: vi.fn(async () => 'native'),
  };
});
vi.mock('../../atoms/global', async () => {
  const { atom } = await import('jotai');
  const { atomWithReset } = await import('jotai/utils');
  atomsHolder.notifications = atomWithReset<any[]>([]);
  return {
    customWebsocketSubscriptionsAtom: atomWithReset([]),
    dmFriendsByAddressAtom: atom({}),
    extStateAtom: atomWithReset('authenticated'),
    filterSeenInAppKeysByRules: (keys: string[]) => keys,
    globalNotificationFormAtom: atomWithReset({
      notifyOnWelcomePosts: true,
      pushLevel: 'mentions',
      suppressEveryoneHere: false,
    }),
    notificationSeenInAppKeysAtom: atomWithReset([]),
    paymentNotificationsAtom: atomsHolder.notifications,
    reticulumChatEnabledAtom: atomWithReset(false),
    unreadWelcomeEventIdsAtom: atomWithReset({}),
  };
});
vi.mock('./useGroupAccessNotifications', () => ({
  useGroupAccessNotifications: vi.fn(),
}));
vi.mock('./useGroupKeyWaitingNotifications', () => ({
  useGroupKeyWaitingNotifications: vi.fn(),
}));

import { WebSocketNotifications } from './WebsocketNotifications';
import { GROUP_INVITE_POLL_INTERVAL_MS } from './useGroupInviteNotifications';

const ME = 'QMeAccountPlaceholder000000000000';
const ADMIN = 'QAdminAccountPlaceholder000000000';
const KEY7 = `7:${ADMIN}:10000000000`;

class FakeSocket {
  static OPEN = 1;
  static last: FakeSocket | null = null;
  readyState = 0;
  onopen: any = null;
  onmessage: any = null;
  onclose: any = null;
  onerror: any = null;
  sent: string[] = [];
  constructor(public url: string) {
    FakeSocket.last = this;
  }
  send(data: string) {
    this.sent.push(data);
  }
  close() {
    this.readyState = 3;
  }
}

function respond(body: unknown, ok = true) {
  return { ok, status: ok ? 200 : 500, json: async () => body };
}

async function flush() {
  await act(async () => {
    for (let i = 0; i < 80; i += 1) await Promise.resolve();
  });
}

const bell = () =>
  (getDefaultStore().get(atomsHolder.notifications) as any[]).map((item) =>
    String(item?.message?.en)
  );

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
  vi.setSystemTime(1_000_000);
  window.localStorage.clear();
  FakeSocket.last = null;
  vi.stubGlobal('WebSocket', FakeSocket);
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      const path = String(url).replace('http://node', '');
      if (path.startsWith('/names/address/')) return respond([]);
      if (path.startsWith('/groups/invites/')) {
        return respond([
          { groupId: 7, inviter: ADMIN, invitee: ME, expiry: 10_000_000_000 },
        ]);
      }
      if (path.startsWith('/groups/member/')) return respond([]);
      const group = path.match(/^\/groups\/(\d+)$/);
      if (group) return respond({ groupName: `Group ${group[1]}` });
      if (path.startsWith('/names/primary/')) {
        return respond({ name: 'Group-Admin' });
      }
      return respond({ error: 'not found' }, false);
    })
  );
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('keeps the invites and join requests in the bell when the notifications history arrives', async () => {
  // Told about before Hub restarted; still open in Core.
  window.localStorage.setItem(
    `qortal-group-invites-seen-v1-${ME}`,
    JSON.stringify({ invites: [KEY7], groups: [], told: { [KEY7]: 400_000 } })
  );
  render(<WebSocketNotifications myAddress={ME} userName="me" />);
  await flush();
  // The restore ran on the first read.
  expect(bell()).toEqual([
    'group:access_requests.invited_you|Group-Admin|Group 7',
  ]);

  // A join request in another group, from the join-request hook.
  getDefaultStore().set(atomsHolder.notifications, (previous: any[]) => [
    ...previous,
    {
      appName: 'Q-Chat',
      appService: 'INTERNAL',
      event: 'GROUP_JOIN_REQUEST',
      notificationId: 'group-join-requests-3',
      message: { en: 'join request in group 3' },
      timestamp: 900_000,
      data: { created: 900_000, groupId: 3, qChatJoinRequest: true },
    },
  ]);

  // The notifications socket opens; its history (asked 1 s after the open)
  // comes back.
  const socket = FakeSocket.last!;
  expect(socket).toBeTruthy();
  await act(async () => {
    socket.readyState = 1;
    socket.onopen?.();
    socket.onmessage?.({
      data: JSON.stringify({ type: 'history', results: [] }),
    });
  });
  await flush();
  expect(bell()).toEqual([
    'group:access_requests.invited_you|Group-Admin|Group 7',
    'join request in group 3',
  ]);

  // The next invite read, 3 minutes on: the invite is still open.
  await act(async () => {
    vi.advanceTimersByTime(GROUP_INVITE_POLL_INTERVAL_MS);
  });
  await flush();
  expect(bell()).toEqual([
    'group:access_requests.invited_you|Group-Admin|Group 7',
    'join request in group 3',
  ]);
});
