/**
 * The bell's entry for a group's mentions shows main's count of the unread
 * messages that mention you, whatever the welcome-post setting says.
 *
 * A welcome post is sent by the member who joined and mentions only them, so
 * it is never one of the reader's mentions. Hub used to take a group's unread
 * welcome posts off that count when welcome posts were set not to notify,
 * which hid a real mention from the bell (and showed too few).
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render } from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import { executeEvent } from '../../utils/events';
import { invalidateNotificationSession } from '../../utils/notificationSession';
import { DEFAULT_NOTIFICATION_SETTINGS } from '../../utils/qChatNotificationSettings';

const { getGroupNotificationStore, getEffectiveNotificationSettings } =
  vi.hoisted(() => ({
    getGroupNotificationStore: vi.fn(),
    getEffectiveNotificationSettings: vi.fn(),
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
    t: (key: string) => key,
  },
  supportedLanguages: { en: { name: 'English', flag: '' } },
}));

vi.mock('../../utils/qChatNotificationSettings', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    getGroupNotificationStore,
    getEffectiveNotificationSettings,
    getNotificationDeliveryMethod: vi.fn(async () => 'native'),
  };
});

vi.mock('../../atoms/global', async () => {
  const { atom } = await import('jotai');
  const { atomWithReset } = await import('jotai/utils');
  return {
    customWebsocketSubscriptionsAtom: atomWithReset([]),
    dmFriendsByAddressAtom: atom({}),
    extStateAtom: atomWithReset('not-authenticated'),
    filterSeenInAppKeysByRules: (keys: string[]) => keys,
    globalNotificationFormAtom: atomWithReset({
      notifyOnWelcomePosts: false,
      pushLevel: 'mentions',
      suppressEveryoneHere: false,
    }),
    // The groups this account administers: none here.
    myGroupsWhereIAmAdminAtom: atomWithReset([]),
    notificationSeenInAppKeysAtom: atomWithReset([]),
    paymentNotificationsAtom: atomWithReset([]),
    reticulumChatEnabledAtom: atomWithReset(true),
    // The unread welcome posts Hub used to record per group, here two in
    // group 7, which it took off that group's mentions. Hub records none
    // now; they stay here so a bell that still takes them off fails.
    unreadWelcomeEventIdsAtom: atom({
      '7': new Set(['welcome-one', 'welcome-two']),
    }),
  };
});

// Imported after the mocks so the component binds to them.
import { paymentNotificationsAtom } from '../../atoms/global';
import { WebSocketNotifications } from './WebsocketNotifications';

/** Let every pending microtask (the handler's awaits) settle. */
async function flush(times = 12) {
  for (let i = 0; i < times; i += 1) await Promise.resolve();
}

function renderBell() {
  const store = createStore();
  render(
    <Provider store={store}>
      <WebSocketNotifications myAddress="QAddressOfReader" userName="reader" />
    </Provider>
  );
  return store;
}

/** What Group sends after each refresh of main's summaries. */
async function syncMentions(mentionCount: number) {
  await act(async () => {
    executeEvent('q-chat-mention-notification', {
      channelId: 'general',
      groupId: 7,
      groupName: 'Devs',
      mentionCount,
      syncUnreadCount: true,
      timestamp: Date.now(),
    });
    await flush();
  });
}

function mentionEntries(store: ReturnType<typeof createStore>) {
  return (store.get(paymentNotificationsAtom) as any[]).filter(
    (entry) => entry?.notificationId === 'q-chat-mention-7'
  );
}

describe('the bell entry for a group’s mentions, with welcome posts set not to notify', () => {
  afterEach(() => {
    cleanup();
    delete (window as any).reticulumChat;
    invalidateNotificationSession();
    vi.clearAllMocks();
  });

  function setUp() {
    invalidateNotificationSession();
    (window as any).reticulumChat = {
      getChannels: vi.fn(async () => []),
      getDirectCallHistory: vi.fn(async () => []),
      setViewContext: vi.fn(async () => undefined),
    };
    getGroupNotificationStore.mockResolvedValue({
      channels: {},
      notifyOnWelcomePosts: false,
    });
    getEffectiveNotificationSettings.mockResolvedValue(
      DEFAULT_NOTIFICATION_SETTINGS
    );
    return renderBell();
  }

  it('lists a mention of you while members’ welcome posts are unread', async () => {
    const store = setUp();
    await syncMentions(1);
    const entries = mentionEntries(store);
    expect(entries).toHaveLength(1);
    expect(entries[0].data.mentionCount).toBe(1);
    expect(entries[0].message.en).toBe('1 mention');
  });

  it('counts every mention of you', async () => {
    const store = setUp();
    await syncMentions(3);
    const entries = mentionEntries(store);
    expect(entries).toHaveLength(1);
    expect(entries[0].data.mentionCount).toBe(3);
    expect(entries[0].message.en).toBe('3 mentions');
  });

  it('takes the entry away once no mention is left', async () => {
    const store = setUp();
    await syncMentions(1);
    expect(mentionEntries(store)).toHaveLength(1);
    await syncMentions(0);
    expect(mentionEntries(store)).toHaveLength(0);
  });
});
