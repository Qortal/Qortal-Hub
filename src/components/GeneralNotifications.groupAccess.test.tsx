/**
 * A join request or a member waiting for the group key, in the bell list: a
 * click opens the group (with its join requests) and clears the entry.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from '@testing-library/react';
import { Provider, createStore } from 'jotai';
import { ThemeProvider } from '@mui/material/styles';
import { lightTheme } from '../styles/theme-light';

const { executeEvent, atoms } = vi.hoisted(() => ({
  executeEvent: vi.fn(),
  atoms: {} as Record<string, any>,
}));

vi.mock('../App', () => ({ getBaseApiReact: () => 'http://node' }));
vi.mock('../utils/events', () => ({
  executeEvent,
  subscribeToEvent: vi.fn(),
  unsubscribeFromEvent: vi.fn(),
}));
vi.mock('../utils/openQChatTab', () => ({ openQChatTab: vi.fn() }));
vi.mock('../utils/qortalLink/openQortalLink', () => ({
  openQortalLink: vi.fn(),
}));
vi.mock('../qortal/qortal-requests', () => ({
  getAppsWithNotificationPermission: vi.fn(async () => []),
  getNotificationOsPushDisabledMap: vi.fn(async () => ({})),
  getNotificationPermissionKey: (name: string) => name,
  setNotificationOsPushDisabled: vi.fn(),
  setPermission: vi.fn(),
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: 'en' },
  }),
}));
vi.mock('../atoms/global', async () => {
  const { atom } = await import('jotai');
  atoms.notifications = atom<any[]>([]);
  return {
    customWebsocketSubscriptionsAtom: atom<any[]>([]),
    isNotificationSeenInAppFromKeyTimes: () => false,
    lastPaymentSeenTimestampAtom: atom<number | null>(null),
    notificationSeenInAppKeyTimesAtom: atom({}),
    notificationSeenInAppKeysAtom: atom([]),
    paymentNotificationsAtom: atoms.notifications,
    // Join requests come from Core, so they show with Reticulum off too.
    reticulumEnabledAtom: atom(false),
  };
});

import { GeneralNotifications } from './GeneralNotifications';

const entry = (kind: 'join' | 'key', groupId: number) => ({
  appName: 'Q-Chat',
  appService: 'INTERNAL',
  event: kind === 'join' ? 'GROUP_JOIN_REQUEST' : 'GROUP_KEY_REQUEST',
  notificationId: `group-${kind}-requests-${groupId}`,
  message: { en: `${kind} request in group ${groupId}` },
  timestamp: Date.now(),
  data: {
    created: Date.now(),
    groupId,
    groupName: `Group ${groupId}`,
    ...(kind === 'join'
      ? { qChatJoinRequest: true }
      : { qChatKeyRequest: true }),
  },
});

let store: ReturnType<typeof createStore>;

beforeEach(() => {
  executeEvent.mockReset();
  store = createStore();
});

afterEach(() => {
  cleanup();
});

async function openBell() {
  render(
    <Provider store={store}>
      <ThemeProvider theme={lightTheme}>
        <GeneralNotifications />
      </ThemeProvider>
    </Provider>
  );
  await act(async () => {
    fireEvent.click(screen.getAllByRole('button')[0]);
  });
}

describe('join and group key requests in the bell list', () => {
  it('opens the group on its join requests and clears the entry', async () => {
    store.set(atoms.notifications, [entry('join', 7), entry('key', 8)]);
    await openBell();
    expect(screen.getByText('Group 7')).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByText('join request in group 7'));
    });
    expect(executeEvent).toHaveBeenCalledWith('openGroupMessage', {
      from: 7,
      openJoinRequests: true,
    });
    expect(
      (store.get(atoms.notifications) as any[]).map(
        (item: any) => item.data.groupId
      )
    ).toEqual([8]);
  });

  it('opens the group of a member waiting for the key', async () => {
    store.set(atoms.notifications, [entry('key', 8)]);
    await openBell();
    await act(async () => {
      fireEvent.click(screen.getByText('key request in group 8'));
    });
    expect(executeEvent).toHaveBeenCalledWith('openGroupMessage', { from: 8 });
  });
});

describe('group invites in the bell list, for the account invited', () => {
  const inviteEntry = (flag: 'qChatGroupInvite' | 'qChatJoinAccepted') => ({
    appName: 'Q-Chat',
    appService: 'INTERNAL',
    event: flag === 'qChatGroupInvite' ? 'GROUP_INVITE' : 'GROUP_JOIN_ACCEPTED',
    notificationId: 'group-invite-9',
    message: { en: `${flag} for group 9` },
    timestamp: Date.now(),
    data: {
      created: Date.now(),
      groupId: 9,
      groupName: 'Group 9',
      [flag]: true,
    },
  });

  it("opens Hub's invites for an invite and clears the entry", async () => {
    store.set(atoms.notifications, [inviteEntry('qChatGroupInvite')]);
    await openBell();
    expect(screen.getByText('Group 9')).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByText('qChatGroupInvite for group 9'));
    });
    expect(executeEvent).toHaveBeenCalledWith('openGroupMessage', {
      openInvites: true,
    });
    expect(store.get(atoms.notifications)).toEqual([]);
  });

  it('opens the group for an accepted request to join', async () => {
    store.set(atoms.notifications, [inviteEntry('qChatJoinAccepted')]);
    await openBell();
    await act(async () => {
      fireEvent.click(screen.getByText('qChatJoinAccepted for group 9'));
    });
    expect(executeEvent).toHaveBeenCalledWith('openGroupMessage', { from: 9 });
  });
});

describe('members waiting for the group key in the bell list', () => {
  it("shows the waiting members' pictures in place of the logo", async () => {
    store.set(atoms.notifications, [
      {
        ...entry('key', 8),
        notificationId: 'group-key-waiting-8',
        data: {
          ...entry('key', 8).data,
          keyWaitingMembers: [
            {
              address: 'QWaitingOnePlaceholder00000000000',
              name: 'Member One',
            },
            { address: 'QWaitingTwoPlaceholder00000000000', name: '' },
          ],
        },
      },
    ]);
    await openBell();
    expect(screen.getByRole('img', { name: 'Member One' })).toHaveAttribute(
      'src',
      'http://node/arbitrary/THUMBNAIL/Member%20One/qortal_avatar?async=true'
    );
    expect(screen.getByText('Q')).toBeInTheDocument();
    expect(screen.queryByAltText('app-icon')).toBeNull();
  });

  it('keeps the logo for an entry without them', async () => {
    store.set(atoms.notifications, [entry('key', 8)]);
    await openBell();
    expect(screen.getByAltText('app-icon')).toBeInTheDocument();
  });
});
