import { createContext, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { createStore, Provider } from 'jotai';
import i18n from 'i18next';
import { I18nextProvider } from 'react-i18next';

// Group turns Hub's Reticulum chat events into Q-Chat notifications. Everything
// it only draws is left out here; its event handling and the event bus are
// real.
const { none, wrap } = vi.hoisted(() => ({
  none: () => null,
  wrap: ({ children }: { children?: ReactNode }) => children ?? null,
}));

vi.mock('../../App', () => ({
  clearAllQueues: vi.fn(),
  getBaseApiReact: () => 'http://node',
  pauseAllQueues: vi.fn(),
  resumeAllQueues: vi.fn(),
  QORTAL_APP_CONTEXT: createContext({ show: vi.fn() }),
}));
vi.mock('../../utils/globalApi', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../utils/globalApi')>()),
  getBaseApiReact: () => 'http://node',
}));
vi.mock('../../background/background.ts', () => ({ getFee: vi.fn() }));
vi.mock('../Chat/ChatGroup', () => ({ ChatGroup: none }));
vi.mock('../Chat/ChatDirect', () => ({ ChatDirect: none }));
vi.mock('../Chat/GroupAnnouncements', () => ({ GroupAnnouncements: none }));
vi.mock('../Chat/GroupForum', () => ({ GroupForum: none }));
vi.mock('../Chat/AdminSpace', () => ({ AdminSpace: none }));
vi.mock('../Chat/reticulumJoinUnreadBaseline', () => ({
  applyReticulumJoinUnreadBaseline: vi.fn(),
  resolveReticulumMembershipJoinedAt: vi.fn(async () => null),
}));
vi.mock('../common/ReticulumUnreadCountBadge', () => ({
  ReticulumUnreadCountBadge: none,
}));
vi.mock('./ReticulumModePill', () => ({ ReticulumModePill: none }));
vi.mock('../Snackbar/Snackbar', () => ({ CustomizedSnackbars: none }));
vi.mock('../Snackbar/LoadingSnackbar', () => ({ LoadingSnackbar: none }));
vi.mock('./WebsocketActive', () => ({ WebSocketActive: none }));
vi.mock('./WebsocketNotifications', () => ({ WebSocketNotifications: none }));
vi.mock('./groupApi', () => ({
  getAllPublishesFromAdmins: vi.fn(async () => []),
  getGroupAdmins: vi.fn(async () => ({})),
  getGroupAdminsAddress: vi.fn(async () => []),
  getGroupMembers: vi.fn(async () => ({})),
  getNameInfo: vi.fn(async () => ''),
  getNames: vi.fn(async () => []),
  getNamesForAdmins: vi.fn(async () => []),
  getPrimaryNamesForAddresses: vi.fn(async () => ({})),
  getPublishesFromAdmins: vi.fn(async () => []),
}));
vi.mock('./groupDataPublishes', () => ({
  addDataPublishesFunc: vi.fn(),
  decryptResource: vi.fn(),
  getDataPublishesFunc: vi.fn(),
}));
vi.mock('./groupQueues', () => ({
  requestQueueAdminMemberNames: { enqueue: vi.fn() },
  requestQueueMemberNames: { enqueue: vi.fn() },
}));
vi.mock('../../qdn/encryption/group-encryption', () => ({
  base64ToUint8Array: vi.fn(),
}));
vi.mock('../../encryption/encryption', () => ({
  uint8ArrayToObject: vi.fn(),
}));
vi.mock('../../messaging/MessageQueueContext', () => ({
  useMessageQueue: () => ({ clearStatesMessageQueueProvider: vi.fn() }),
}));
vi.mock('./HomeDesktop', () => ({ HomeDesktop: none }));
vi.mock('../Desktop/DesktopHeader', () => ({ DesktopHeader: none }));
vi.mock('../Apps/AppsDesktop', () => ({ AppsDesktop: none }));
vi.mock('../Desktop/DesktopLeftSideBar', () => ({ DesktopSideBar: none }));
vi.mock('../Save/LayoutRestoreOffer', () => ({ LayoutRestoreOffer: none }));
vi.mock('../Save/LayoutSavePrompt', () => ({ LayoutSavePrompt: none }));
vi.mock('../Save/QdnSettingsCard', () => ({ QdnCardDock: none }));
vi.mock('./WalletsAppWrapper', () => ({ WalletsAppWrapper: none }));
vi.mock('./GroupList', () => ({ GroupList: none }));
vi.mock('./ReticulumGroupAbout', () => ({ ReticulumGroupAboutModal: none }));
vi.mock('./FirstTimeQChatEmptyState', () => ({
  FirstTimeQChatEmptyState: none,
}));
vi.mock('./ReturningUserActivityDashboard', () => ({
  ReturningUserActivityDashboard: none,
}));
vi.mock('./ReturningUserCaughtUpState', () => ({
  ReturningUserCaughtUpState: none,
}));
vi.mock('./reticulumGroupScore', () => ({
  startReticulumGroupScoreScheduler: vi.fn(() => () => undefined),
}));
vi.mock('../../contexts/GroupCallContext', () => ({
  useGroupCallContext: () => ({
    joinGroupCall: vi.fn(),
    leaveGroupCall: vi.fn(),
    roomId: null,
    roomState: null,
  }),
}));
vi.mock('../../contexts/CallSwitchGuardContext', () => ({
  useCallSwitchGuard: () => ({ confirmCallSwitch: vi.fn(async () => true) }),
}));
vi.mock('../../lib/group-call/gcallAudioSurfaceTrace', () => ({
  traceGcallAudioSurface: vi.fn(),
}));
vi.mock('./useWebsocketStatus', () => ({ useWebsocketStatus: vi.fn() }));
vi.mock('./DirectsSidebar', () => ({ DirectsSidebar: none }));
vi.mock('./GlobalChatWidget', () => ({ GlobalChatWidget: none }));
vi.mock('../Onboarding/HubOnboardingTour', () => ({ HubOnboardingTour: none }));
vi.mock('../Onboarding/OnboardingQChatPreview', () => ({
  OnboardingQChatPreview: none,
}));
vi.mock('./Group.styles', () => ({
  AdminRowBox: wrap,
  CenterBox: wrap,
  ChatContentBox: wrap,
  EncryptionKeyMessageDiv: wrap,
  InnerChatBox: wrap,
  MainContentBox: wrap,
  NewChatOverlay: wrap,
  NoSelectionTypography: wrap,
  NotPartAdminListBox: wrap,
  NotPartGroupDiv: wrap,
  RootBox: wrap,
  SelectedDirectOverlay: wrap,
  SelectedGroupWrapper: wrap,
}));
vi.mock('./AddGroup', () => ({ AddGroup: none }));
vi.mock('./FindGroupModal', () => ({
  FindGroupModal: none,
  FindGroupOverviewModal: none,
}));
vi.mock('./ManageMembers', () => ({ ManageMembers: none }));
vi.mock('./BlockedUsersModal', () => ({ BlockedUsersModal: none }));
vi.mock('../QortalLand/QortalLand', () => ({ QortalLand: none }));

// The name check Group awaits, and how long it may take before Group names
// the primary name instead.
const nameCheck = vi.hoisted(() => ({
  answers: [] as Promise<unknown>[],
  waitMs: 3_000,
}));
vi.mock('../Chat/sentAsName', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../Chat/sentAsName')>();
  return {
    ...actual,
    get SENT_AS_NAME_NOTIFY_WAIT_MS() {
      return nameCheck.waitMs;
    },
    confirmedSentAsName: (
      ...args: Parameters<typeof actual.confirmedSentAsName>
    ) => {
      const answer = actual.confirmedSentAsName(...args);
      nameCheck.answers.push(answer);
      return answer;
    },
  };
});

import { groupsPropertiesAtom } from '../../atoms/global';
import { lightTheme } from '../../styles/theme-light';
import { subscribeToEvent, unsubscribeFromEvent } from '../../utils/events';
import { resetSentAsNameCache } from '../Chat/sentAsName';
import { Group } from './Group';

i18n.init({ lng: 'en', fallbackLng: 'en', resources: { en: { core: {} } } });

const ME = 'QtestAddressOfTheSignedInAccount00';
const ANOTHER_ACCOUNT = 'QtestAddressOfAnotherAccountHere0';
const PEER = 'QtestAddressOfAnotherGroupMember0';
const GROUP = 7;

/** When set, Core answers who owns "Second Name" only once this settles. */
let ownerAnswer: Promise<void> | null = null;

/** Core's answers: who owns a name, and the account's groups. */
const fetchMock = vi.fn(async (url: string) => {
  const path = String(url);
  if (path.endsWith('/names/Second%20Name')) {
    if (ownerAnswer) await ownerAnswer;
    return new Response(JSON.stringify({ name: 'Second Name', owner: PEER }));
  }
  if (path.includes('/names/')) return new Response('{}', { status: 404 });
  if (path.endsWith(`/groups/${GROUP}`)) {
    return new Response(JSON.stringify({ groupId: GROUP, groupName: 'Seven' }));
  }
  if (path.includes('/groups/member/')) {
    return new Response(JSON.stringify([{ groupId: GROUP, isOpen: true }]));
  }
  return new Response('[]');
});

type Deliver = (payload: { event: Record<string, unknown> }) => void;
let deliver: Deliver | null = null;

/** Hub's chat engine: delivers events, and finds the post reacted to. */
const chatEngine = () =>
  new Proxy(
    {
      isEnabled: async () => true,
      onEvent: (handler: Deliver) => {
        deliver = handler;
        return () => undefined;
      },
      getHistory: async () => [],
      getMessageWindowAroundEvent: async () => [
        {
          eventId: 'my-post',
          authorAddress: ME,
          encryptedPayload: JSON.stringify({ messageText: '<p>my post</p>' }),
        },
      ],
    } as Record<string, unknown>,
    {
      get: (target, key) => {
        if (typeof key !== 'string' || key === 'then') return undefined;
        if (key in target) return target[key];
        if (key.startsWith('on')) return () => () => undefined;
        return async () => undefined;
      },
    }
  );

const renderHub = () => {
  const store = createStore();
  store.set(groupsPropertiesAtom, {
    [String(GROUP)]: { groupId: GROUP, isOpen: true },
  });
  const hub = (account: string) => (
    <Provider store={store}>
      <ThemeProvider theme={lightTheme}>
        <I18nextProvider i18n={i18n}>
          <Group
            desktopViewMode="home"
            myAddress={account}
            setDesktopViewMode={vi.fn()}
          />
        </I18nextProvider>
      </ThemeProvider>
    </Provider>
  );
  const view = render(hub(ME));
  return {
    switchAccount: (account: string) =>
      act(async () => {
        view.rerender(hub(account));
      }),
  };
};

const stopCollecting: Array<() => void> = [];

/** Every detail of a Q-Chat notification event, until the test ends. */
const collect = (eventName: string) => {
  const details: Record<string, unknown>[] = [];
  const listener = (event: CustomEvent) => {
    details.push(event.detail);
  };
  subscribeToEvent(eventName, listener);
  stopCollecting.push(() => unsubscribeFromEvent(eventName, listener));
  return details;
};

/** The next detail of a Q-Chat notification event. */
const nextNotification = (eventName: string) =>
  new Promise<Record<string, unknown>>((resolve) => {
    const listener = (event: CustomEvent) => {
      unsubscribeFromEvent(eventName, listener);
      resolve(event.detail);
    };
    subscribeToEvent(eventName, listener);
  });

const receive = async (event: Record<string, unknown>) => {
  await waitFor(() => expect(deliver).not.toBeNull());
  await act(async () => {
    deliver?.({
      event: {
        authorAddress: PEER,
        authorPrimaryName: 'Primary Name',
        channelId: 'general',
        groupId: GROUP,
        timestamp: Date.now(),
        ...event,
      },
    });
  });
};

describe('Q-Chat notifications for a post or reaction sent as another name', () => {
  beforeEach(() => {
    resetSentAsNameCache();
    nameCheck.answers = [];
    nameCheck.waitMs = 3_000;
    ownerAnswer = null;
    deliver = null;
    fetchMock.mockClear();
    vi.stubGlobal('fetch', fetchMock);
    (window as any).reticulumChat = chatEngine();
    (window as any).sendMessage = vi.fn(async () => null);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
  });

  afterEach(() => {
    stopCollecting.splice(0).forEach((stop) => stop());
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    delete (window as any).reticulumChat;
    delete (window as any).sendMessage;
  });

  it('names the reactor by that name once Core confirms they own it', async () => {
    renderHub();
    const notified = nextNotification('q-chat-reaction-notification');

    await receive({
      eventId: 'reaction-1',
      eventType: 'reaction_add',
      targetEventId: 'my-post',
      encryptedPayload: JSON.stringify({
        asName: 'Second Name',
        content: '👍',
        type: 'reaction',
      }),
    });

    expect(await notified).toMatchObject({
      reactionEmoji: '👍',
      senderName: 'Second Name',
    });
  });

  it('names the author of a post by that name once Core confirms they own it', async () => {
    renderHub();
    const notified = nextNotification('q-chat-message-notification');

    await receive({
      eventId: 'post-1',
      eventType: 'message',
      encryptedPayload: JSON.stringify({
        asName: 'Second Name',
        messageText: '<p>hello all</p>',
      }),
    });

    expect(await notified).toMatchObject({ senderName: 'Second Name' });
  });

  it('keeps the primary name for a name the author does not own', async () => {
    renderHub();
    const notified = nextNotification('q-chat-message-notification');

    await receive({
      eventId: 'post-2',
      eventType: 'message',
      encryptedPayload: JSON.stringify({
        asName: 'Unknown Name',
        messageText: '<p>hello all</p>',
      }),
    });

    expect(await notified).toMatchObject({ senderName: 'Primary Name' });
  });

  // Core is slow to say who owns the name, and the account changes before
  // it answers.
  const holdOwnerAnswer = () => {
    let answer = () => undefined as void;
    ownerAnswer = new Promise<void>((resolve) => {
      answer = resolve;
    });
    return async (switchAccount: (account: string) => Promise<void>) => {
      await waitFor(() =>
        expect(
          fetchMock.mock.calls.some(([url]) =>
            String(url).endsWith('/names/Second%20Name')
          )
        ).toBe(true)
      );
      await switchAccount(ANOTHER_ACCOUNT);
      answer();
      // Group awaits the check first, so it has moved on once this settles.
      await act(async () => {
        await Promise.all(nameCheck.answers);
      });
    };
  };

  it('drops a reaction notification when the account changed while Core was asked', async () => {
    nameCheck.waitMs = 60_000;
    const answerAfterSwitch = holdOwnerAnswer();
    const { switchAccount } = renderHub();
    const notified = collect('q-chat-reaction-notification');

    await receive({
      eventId: 'reaction-2',
      eventType: 'reaction_add',
      targetEventId: 'my-post',
      encryptedPayload: JSON.stringify({
        asName: 'Second Name',
        content: '👍',
        type: 'reaction',
      }),
    });
    await answerAfterSwitch(switchAccount);

    expect(nameCheck.answers).toHaveLength(1);
    expect(await nameCheck.answers[0]).toBe('Second Name');
    expect(notified).toEqual([]);
  });

  it('drops a post notification when the account changed while Core was asked', async () => {
    nameCheck.waitMs = 60_000;
    const answerAfterSwitch = holdOwnerAnswer();
    const { switchAccount } = renderHub();
    const notified = collect('q-chat-message-notification');

    await receive({
      eventId: 'post-3',
      eventType: 'message',
      encryptedPayload: JSON.stringify({
        asName: 'Second Name',
        messageText: '<p>hello all</p>',
      }),
    });
    await answerAfterSwitch(switchAccount);

    expect(nameCheck.answers).toHaveLength(1);
    expect(await nameCheck.answers[0]).toBe('Second Name');
    expect(notified).toEqual([]);
  });

  it('names the primary name when Core doesn’t answer in time', async () => {
    nameCheck.waitMs = 50;
    ownerAnswer = new Promise<void>(() => undefined);
    renderHub();
    const notified = nextNotification('q-chat-message-notification');

    await receive({
      eventId: 'post-4',
      eventType: 'message',
      encryptedPayload: JSON.stringify({
        asName: 'Second Name',
        messageText: '<p>hello all</p>',
      }),
    });

    expect(await notified).toMatchObject({ senderName: 'Primary Name' });
  });
});
