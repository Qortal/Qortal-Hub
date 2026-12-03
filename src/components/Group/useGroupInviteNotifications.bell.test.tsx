/**
 * Invites in the bell (GeneralNotifications) with the real invite hook in the
 * same store: what counts as unread, and the order, across a Hub restart.
 * Real epoch times: the bell reads a time below 1e12 as seconds.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
} from '@testing-library/react';
import { getDefaultStore } from 'jotai';
import { ThemeProvider } from '@mui/material/styles';
import { lightTheme } from '../../styles/theme-light';

const { atomsHolder } = vi.hoisted(() => ({
  atomsHolder: { notifications: null as any, lastSeen: null as any },
}));

vi.mock('../../App', () => ({ getBaseApiReact: () => 'http://node' }));
vi.mock('../../background/background', () => ({
  fireOsNotificationPayment: vi.fn(),
}));
vi.mock('../../i18n/i18n', () => ({
  default: {
    language: 'en',
    t: (key: string, options: Record<string, unknown> = {}) =>
      [key, options.name ?? '', options.group ?? ''].join('|'),
  },
  supportedLanguages: { en: { name: 'English' } },
}));
vi.mock('../../utils/qChatNotificationSettings', () => ({
  getGlobalNotificationSettings: async () => ({ pushLevel: 'mentions' }),
  getNotificationDeliveryMethod: async () => 'native',
}));
vi.mock('../../utils/reticulumDmNotifications', () => ({
  isHubBeingViewed: () => false,
}));
vi.mock('../../utils/events', () => ({
  executeEvent: vi.fn(),
  subscribeToEvent: vi.fn(),
  unsubscribeFromEvent: vi.fn(),
}));
vi.mock('../../utils/openQChatTab', () => ({ openQChatTab: vi.fn() }));
vi.mock('../../utils/qortalLink/openQortalLink', () => ({
  openQortalLink: vi.fn(),
}));
vi.mock('../../qortal/qortal-requests', () => ({
  getAppsWithNotificationPermission: vi.fn(async () => []),
  getNotificationOsPushDisabledMap: vi.fn(async () => ({})),
  getNotificationPermissionKey: (name: string) => name,
  setNotificationOsPushDisabled: vi.fn(),
  setPermission: vi.fn(),
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));
vi.mock('../../atoms/global', async () => {
  const { atom } = await import('jotai');
  atomsHolder.notifications = atom<any[]>([]);
  // Persisted in the app (appStorage): it survives the restart below.
  atomsHolder.lastSeen = atom<number | null>(null);
  return {
    customWebsocketSubscriptionsAtom: atom<any[]>([]),
    isNotificationSeenInAppFromKeyTimes: () => false,
    lastPaymentSeenTimestampAtom: atomsHolder.lastSeen,
    notificationSeenInAppKeyTimesAtom: atom({}),
    notificationSeenInAppKeysAtom: atom([]),
    paymentNotificationsAtom: atomsHolder.notifications,
    reticulumEnabledAtom: atom(false),
  };
});

import { GeneralNotifications } from '../GeneralNotifications';
import { useGroupInviteNotifications } from './useGroupInviteNotifications';

const ME = 'QMeAccountPlaceholder000000000000';
const ADMIN = 'QAdminAccountPlaceholder000000000';
const T0 = 1_780_000_000_000;
const EXPIRY = T0 + 30 * 24 * 60 * 60 * 1000;
const KEY7 = `7:${ADMIN}:${EXPIRY}`;
const SEEN_KEY = `qortal-group-invites-seen-v1-${ME}`;

let holdGroupName: Promise<void> | null = null;
let coreInvites: number[] = [7];

function respond(body: unknown, ok = true) {
  return { ok, status: ok ? 200 : 500, json: async () => body };
}

async function flush() {
  await act(async () => {
    for (let i = 0; i < 60; i += 1) await Promise.resolve();
  });
}

const bellLabel = () =>
  screen
    .getByRole('button', { name: /message\.generic\.notifications/ })
    .getAttribute('aria-label');

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
  vi.setSystemTime(T0);
  window.localStorage.clear();
  getDefaultStore().set(atomsHolder.notifications, []);
  getDefaultStore().set(atomsHolder.lastSeen, null);
  holdGroupName = null;
  coreInvites = [7];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      const path = String(url).replace('http://node', '');
      if (path.startsWith('/groups/invites/')) {
        return respond(
          coreInvites.map((groupId) => ({
            groupId,
            inviter: ADMIN,
            invitee: ME,
            expiry: EXPIRY,
          }))
        );
      }
      if (path.startsWith('/groups/member/')) return respond([]);
      const group = path.match(/^\/groups\/(\d+)$/);
      if (group) {
        if (holdGroupName) await holdGroupName;
        return respond({ groupName: `Group ${group[1]}` });
      }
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

const renderBell = () =>
  render(
    <ThemeProvider theme={lightTheme}>
      <GeneralNotifications />
    </ThemeProvider>
  );

it('an invite opened from the bell is not unread again after a restart', async () => {
  // Signed in before; the invite comes while Hub runs.
  window.localStorage.setItem(
    SEEN_KEY,
    JSON.stringify({ invites: [], groups: [] })
  );
  const first = renderHook(() => useGroupInviteNotifications(ME));
  renderBell();
  await flush();
  expect(bellLabel()).toBe('message.generic.notifications, 1 unread');

  // A minute later the user opens the bell and clicks the invite.
  vi.setSystemTime(T0 + 60_000);
  await act(async () => {
    fireEvent.click(
      screen.getByRole('button', { name: /message\.generic\.notifications/ })
    );
  });
  await act(async () => {
    fireEvent.click(
      screen.getByText('group:access_requests.invited_you|Group-Admin|Group 7')
    );
  });
  expect(bellLabel()).toBe(
    'message.generic.notifications, no unread notifications'
  );

  // Hub restarts an hour later: the in-memory bell is empty, the rest stays.
  first.unmount();
  getDefaultStore().set(atomsHolder.notifications, []);
  vi.setSystemTime(T0 + 3_600_000);
  renderHook(() => useGroupInviteNotifications(ME));
  await flush();
  // The invite is back (as designed)...
  expect(
    (getDefaultStore().get(atomsHolder.notifications) as any[]).length
  ).toBe(1);
  // ...but it was opened from the bell, so it shouldn't count as unread.
  expect(bellLabel()).toBe(
    'message.generic.notifications, no unread notifications'
  );
});

it('a told time ahead of the clock does not keep the bell unread after it is opened', async () => {
  // Stored by a Hub whose clock was a day ahead (since corrected).
  window.localStorage.setItem(
    SEEN_KEY,
    JSON.stringify({
      invites: [KEY7],
      groups: [],
      told: { [KEY7]: T0 + 24 * 60 * 60 * 1000 },
    })
  );
  renderHook(() => useGroupInviteNotifications(ME));
  renderBell();
  await flush();
  expect(bellLabel()).toBe('message.generic.notifications, 1 unread');

  // The user opens the bell and closes it (Escape): everything is seen.
  await act(async () => {
    fireEvent.click(
      screen.getByRole('button', { name: /message\.generic\.notifications/ })
    );
  });
  await act(async () => {
    fireEvent.keyDown(screen.getByRole('presentation'), { key: 'Escape' });
  });
  expect(getDefaultStore().get(atomsHolder.lastSeen)).toBe(T0);
  expect(bellLabel()).toBe(
    'message.generic.notifications, no unread notifications'
  );
});

it('an invite still unread before a restart is still unread after it', async () => {
  window.localStorage.setItem(
    SEEN_KEY,
    JSON.stringify({ invites: [], groups: [] })
  );
  // Something else is unread in the bell (a join request, say).
  getDefaultStore().set(atomsHolder.notifications, [
    {
      appName: 'Q-Chat',
      appService: 'INTERNAL',
      event: 'GROUP_JOIN_REQUEST',
      notificationId: 'group-join-requests-3-x',
      message: { en: 'join request in group 3' },
      timestamp: T0 - 1_000,
      data: { created: T0 - 1_000, groupId: 3, qChatJoinRequest: true },
    },
  ]);
  // The new invite's group name takes a few seconds from the node.
  let release: () => void = () => undefined;
  holdGroupName = new Promise<void>((resolve) => {
    release = resolve;
  });
  const first = renderHook(() => useGroupInviteNotifications(ME));
  renderBell();
  await flush();

  // Meanwhile the user opens the bell and closes it: the join request is seen.
  vi.setSystemTime(T0 + 3_000);
  await act(async () => {
    fireEvent.click(
      screen.getByRole('button', { name: /message\.generic\.notifications/ })
    );
  });
  await act(async () => {
    fireEvent.keyDown(screen.getByRole('presentation'), { key: 'Escape' });
  });
  expect(getDefaultStore().get(atomsHolder.lastSeen)).toBe(T0 + 3_000);

  // The invite shows after that, so it is unread.
  vi.setSystemTime(T0 + 6_000);
  await act(async () => release());
  await flush();
  expect(bellLabel()).toBe('message.generic.notifications, 1 unread');

  // Hub restarts without the bell being opened again.
  first.unmount();
  getDefaultStore().set(atomsHolder.notifications, []);
  vi.setSystemTime(T0 + 3_600_000);
  holdGroupName = null;
  renderHook(() => useGroupInviteNotifications(ME));
  await flush();
  expect(
    (getDefaultStore().get(atomsHolder.notifications) as any[]).length
  ).toBe(1);
  expect(bellLabel()).toBe('message.generic.notifications, 1 unread');
});

it('lists the restored invites newest first, as the bell lists everything else', async () => {
  const day = 24 * 60 * 60 * 1000;
  const key = (groupId: number) => `${groupId}:${ADMIN}:${EXPIRY}`;
  // Core lists them by group; group 8's invite was told two days before 7's.
  coreInvites = [7, 8];
  window.localStorage.setItem(
    SEEN_KEY,
    JSON.stringify({
      invites: [key(7), key(8)],
      groups: [],
      told: { [key(7)]: T0 - day / 2, [key(8)]: T0 - 2.5 * day },
    })
  );
  renderHook(() => useGroupInviteNotifications(ME));
  renderBell();
  await flush();
  await act(async () => {
    fireEvent.click(
      screen.getByRole('button', { name: /message\.generic\.notifications/ })
    );
  });
  const shown = screen
    .getAllByText(/group:access_requests\.invited_you/)
    .map((node) => node.textContent);
  expect(shown).toEqual([
    'group:access_requests.invited_you|Group-Admin|Group 7',
    'group:access_requests.invited_you|Group-Admin|Group 8',
  ]);
});
