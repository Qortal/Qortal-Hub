/**
 * The OS notification for a Reticulum DM: its title goes through i18n, and a
 * DM sealed end to end shows a generic text until main has opened it, never
 * the envelope. The mocks follow WebsocketNotifications.accountSwitch.test.tsx.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render } from '@testing-library/react';
import { invalidateNotificationSession } from '../../utils/notificationSession';

const { fireOsNotificationPayment, getNotificationDeliveryMethod } = vi.hoisted(
  () => ({
    fireOsNotificationPayment: vi.fn(),
    getNotificationDeliveryMethod: vi.fn(async () => 'native'),
  })
);

vi.mock('../../App', () => ({
  getBaseApiReact: () => 'http://node',
  getBaseApiReactSocket: () => 'ws://node',
}));

vi.mock('../../background/background', () => ({
  cancelQueuedNotification: vi.fn(),
  fireOsNotificationPayment,
  handleNotificationClick: vi.fn(),
}));

vi.mock('../../qortal/qortal-requests', () => ({
  getNotificationPermissionKey: (name: string) => `NOTIFICATION_${name}`,
  getPermission: vi.fn(async () => true),
}));

vi.mock('../../i18n/i18n', () => ({
  default: {
    language: 'en',
    t: (key: string, options?: { senderName?: string }) =>
      options?.senderName ? `${key}<${options.senderName}>` : key,
  },
  supportedLanguages: { en: { name: 'English', flag: '' } },
}));

vi.mock('../../utils/qChatNotificationSettings', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    getGroupNotificationStore: vi.fn(async () => ({ channels: {} })),
    getEffectiveNotificationSettings: vi.fn(),
    getNotificationDeliveryMethod,
  };
});

const SENDER = 'QSenderOfTheDm';
const ME = 'QRecipientOfTheDm';

vi.mock('../../atoms/global', async () => {
  const { atom } = await import('jotai');
  const { atomWithReset } = await import('jotai/utils');
  return {
    customWebsocketSubscriptionsAtom: atomWithReset([]),
    dmFriendsByAddressAtom: atom({
      QSenderOfTheDm: { address: 'QSenderOfTheDm', name: '' },
    }),
    extStateAtom: atomWithReset('not-authenticated'),
    filterSeenInAppKeysByRules: (keys: string[]) => keys,
    globalNotificationFormAtom: atomWithReset({
      notifyOnWelcomePosts: true,
      pushLevel: 'mentions',
      suppressEveryoneHere: false,
    }),
    notificationSeenInAppKeysAtom: atomWithReset([]),
    paymentNotificationsAtom: atomWithReset([]),
    reticulumChatEnabledAtom: atomWithReset(true),
    unreadWelcomeEventIdsAtom: atomWithReset({}),
  };
});

// Join-request polling reads Core and has its own tests; it isn't
// what this test is about.
vi.mock('./useGroupAccessNotifications', () => ({
  useGroupAccessNotifications: () => {},
}));
// Invite polling and the admins' check for members waiting for the group key
// too (each has its own tests).
vi.mock('./useGroupInviteNotifications', () => ({
  useGroupInviteNotifications: () => {},
}));
vi.mock('./useGroupKeyWaitingNotifications', () => ({
  useGroupKeyWaitingNotifications: () => {},
}));

import { WebSocketNotifications } from './WebsocketNotifications';

const SEALED =
  '{"e2e":1,"s":"d","n":"AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA","c":"AAAAAAAAAAAAAAAAAAAAAA==","expiryDurationMs":0}';

async function flush(times = 12) {
  for (let i = 0; i < times; i += 1) await Promise.resolve();
}

function setHubHidden(hidden: boolean) {
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    get: () => (hidden ? 'hidden' : 'visible'),
  });
  Object.defineProperty(document, 'hasFocus', {
    configurable: true,
    value: () => !hidden,
  });
}

async function notifyFor(event: Record<string, unknown>) {
  let fire: ((payload: { event: unknown }) => void) | undefined;
  (window as any).reticulumChat = {
    getChannels: vi.fn(async () => []),
    getDirectCallHistory: vi.fn(async () => []),
    setViewContext: vi.fn(async () => undefined),
    onDirectEvent: (cb: (payload: { event: unknown }) => void) => {
      fire = cb;
      return () => {
        fire = undefined;
      };
    },
  };
  render(<WebSocketNotifications myAddress={ME} userName="me" />);
  await act(async () => {
    await flush();
  });
  await act(async () => {
    fire?.({
      event: {
        eventId: 'dm-event-1',
        eventType: 'message',
        senderAddress: SENDER,
        recipientAddress: ME,
        timestamp: Date.now(),
        ...event,
      },
    });
    await flush();
  });
  expect(fireOsNotificationPayment).toHaveBeenCalledTimes(1);
  return fireOsNotificationPayment.mock.calls[0];
}

describe('Reticulum DM OS notification', () => {
  beforeEach(() => {
    invalidateNotificationSession();
    fireOsNotificationPayment.mockClear();
    setHubHidden(true);
  });

  afterEach(() => {
    cleanup();
    delete (window as any).reticulumChat;
    setHubHidden(false);
  });

  it('shows a generic text for a DM main has not opened', async () => {
    const call = await notifyFor({
      payload: SEALED,
      payloadState: 'waiting_key',
    });
    expect(call[1]).toBe(
      'core:message.generic.dm_sent_you<core:message.generic.dm_from_friend>'
    );
    expect(call[2]).toBe('core:message.generic.new_encrypted_dm');
    expect(JSON.stringify(call)).not.toContain('"e2e"');
  });

  it('shows the text of a DM main opened', async () => {
    const call = await notifyFor({
      payload: SEALED,
      payloadState: 'opened',
      openedPayload: JSON.stringify({ messageText: '<p>see you soon</p>' }),
    });
    expect(call[2]).toBe('see you soon');
  });

  it('titles a plain DM through i18n and shows its text as before', async () => {
    const call = await notifyFor({
      payload: JSON.stringify({ messageText: 'plain hello' }),
      payloadState: 'plain',
    });
    expect(call[1]).toBe(
      'core:message.generic.dm_sent_you<core:message.generic.dm_from_friend>'
    );
    expect(call[2]).toBe('plain hello');
  });
});
