import { createContext, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { createStore, Provider } from 'jotai';
import i18n from 'i18next';
import { I18nextProvider } from 'react-i18next';

// Group draws the whole signed-in window. Everything it only draws is left
// out here; its own handlers, its member list and the event bus are real.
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

import { muteExpiryTickAtom } from '../../atoms/global';
import { lightTheme } from '../../styles/theme-light';
import {
  setScopeMuted,
  unmuteScope,
} from '../../utils/qChatNotificationSettings';
import { Group } from './Group';

i18n.init({ lng: 'en', fallbackLng: 'en', resources: { en: { core: {} } } });

const ACCOUNT = 'QtestAddressOfTheSignedInAccount00';
const GROUP_SETTINGS_KEY = 'q-chat-notif-301';

// Group 301 as main reports it: three unread messages in #news, each one a
// mention of the reader.
const summaryWithMentions = () => ({
  groupId: 301,
  unreadCount: 3,
  mentionCount: 3,
  replyCount: 0,
  mentionOrReplyCount: 3,
  hasUnreadMention: true,
  updatedAt: 1_000,
  lastEvent: null,
  channels: [
    {
      groupId: 301,
      channelId: 'news',
      unreadCount: 3,
      mentionCount: 3,
      replyCount: 0,
      mentionOrReplyCount: 3,
      hasUnreadMention: true,
      updatedAt: 1_000,
      lastEvent: null,
    },
  ],
});

type AppSettings = { reticulumEnabled?: boolean };

let userSettings: Record<string, unknown>;
// When set, the first read of group 301's notification settings waits until
// the test releases it, and then answers what was stored when it was asked.
let holdFirstGroupSettingsRead: boolean;
let releaseHeldRead: (() => void) | null;
let changeAppSettings: ((settings: AppSettings) => void) | null;
let badge: ReturnType<typeof vi.fn<(count: number) => Promise<unknown>>>;
let getSummaries: ReturnType<typeof vi.fn<() => Promise<unknown[]>>>;
let settingsReads: number;

const installBridges = () => {
  badge = vi.fn(async (_count: number) => ({ success: true }));
  getSummaries = vi.fn(async () => [summaryWithMentions()]);
  (window as unknown as { reticulumChat: unknown }).reticulumChat = {
    isEnabled: vi.fn(async () => true),
    getSummaries,
    updateMentionBadge: badge,
    onSummaryChanged: vi.fn(() => () => undefined),
  };
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    onAppSettingsChanged: (listener: (settings: AppSettings) => void) => {
      changeAppSettings = listener;
      return () => undefined;
    },
  };
  (window as unknown as { sendMessage: unknown }).sendMessage = vi.fn(
    async (action: string, payload: any) => {
      if (action === 'getUserSettings') {
        const key = String(payload?.key);
        if (key === GROUP_SETTINGS_KEY) settingsReads += 1;
        if (key === GROUP_SETTINGS_KEY && holdFirstGroupSettingsRead) {
          holdFirstGroupSettingsRead = false;
          const stored = userSettings[key] ?? null;
          return new Promise((resolve) => {
            releaseHeldRead = () => resolve(stored);
          });
        }
        return userSettings[key] ?? null;
      }
      if (action === 'addUserSettings') {
        userSettings[payload.keyValue.key] = payload.keyValue.value;
        return true;
      }
      return {};
    }
  );
};

const renderHub = () => {
  const store = createStore();
  render(
    <Provider store={store}>
      <ThemeProvider theme={lightTheme}>
        <I18nextProvider i18n={i18n}>
          <Group
            desktopViewMode="home"
            myAddress={ACCOUNT}
            setDesktopViewMode={vi.fn()}
          />
        </I18nextProvider>
      </ThemeProvider>
    </Provider>
  );
  return store;
};

const badgeWrites = () => badge.mock.calls.map(([count]) => count);
const lastBadge = () => badgeWrites()[badgeWrites().length - 1];

describe("the app's badge (dock, taskbar)", () => {
  beforeEach(() => {
    userSettings = {};
    holdFirstGroupSettingsRead = false;
    releaseHeldRead = null;
    changeAppSettings = null;
    settingsReads = 0;
    global.fetch = vi.fn(
      async () => new Response(JSON.stringify([]))
    ) as unknown as typeof fetch;
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('shows the mentions and replies of the groups', async () => {
    installBridges();
    renderHub();
    await waitFor(() => expect(lastBadge()).toBe(3), { timeout: 3_000 });
  });

  it('keeps 0 when Reticulum chat is turned off while a refresh reads the group settings', async () => {
    holdFirstGroupSettingsRead = true;
    installBridges();
    renderHub();
    // The refresh has the summaries and is reading the group's settings.
    await waitFor(() => expect(releaseHeldRead).not.toBeNull(), {
      timeout: 3_000,
    });

    await act(async () => {
      changeAppSettings?.({ reticulumEnabled: false });
    });
    expect(badgeWrites()).toEqual([0]);

    // The settings read answers after that.
    await act(async () => {
      releaseHeldRead?.();
      await new Promise((resolve) => setTimeout(resolve, 200));
    });

    expect(badgeWrites()).toEqual([0]);
  });

  it('follows the group badges when the reader mutes and unmutes the channel with the mentions', async () => {
    installBridges();
    renderHub();
    await waitFor(() => expect(lastBadge()).toBe(3), { timeout: 3_000 });
    const summaryRequests = getSummaries.mock.calls.length;

    // The reader mutes #news from its menu. The group's badge in the rail
    // reads the new setting at once: no number and no dot are left.
    await act(async () => {
      await setScopeMuted({ groupId: 301, channelId: 'news' }, null);
    });
    await waitFor(() => expect(lastBadge()).toBe(0), { timeout: 3_000 });

    await act(async () => {
      await unmuteScope({ groupId: 301, channelId: 'news' });
    });
    await waitFor(() => expect(lastBadge()).toBe(3), { timeout: 3_000 });

    // Only the badge was computed again: main wasn't asked for summaries.
    expect(getSummaries.mock.calls.length).toBe(summaryRequests);
  });

  it('keeps the muted number when a refresh that read the settings before the mute answers after it', async () => {
    holdFirstGroupSettingsRead = true;
    installBridges();
    renderHub();
    // The refresh has the summaries and is reading the group's settings.
    await waitFor(() => expect(releaseHeldRead).not.toBeNull(), {
      timeout: 3_000,
    });

    await act(async () => {
      await setScopeMuted({ groupId: 301, channelId: 'news' }, null);
    });
    await waitFor(() => expect(lastBadge()).toBe(0), { timeout: 3_000 });

    // The refresh's read answers with the settings from before the mute.
    await act(async () => {
      releaseHeldRead?.();
      await new Promise((resolve) => setTimeout(resolve, 200));
    });

    expect(lastBadge()).toBe(0);
  });

  it('shows the number again at the mute tick after a timed mute runs out', async () => {
    installBridges();
    const store = renderHub();
    await waitFor(() => expect(lastBadge()).toBe(3), { timeout: 3_000 });

    const mutedUntil = Date.now() + 3_000;
    await act(async () => {
      await setScopeMuted({ groupId: 301, channelId: 'news' }, mutedUntil);
    });
    await waitFor(() => expect(lastBadge()).toBe(0), { timeout: 3_000 });

    // A tick while the mute is on reads nothing and changes nothing.
    const readsBeforeTick = settingsReads;
    act(() => {
      store.set(muteExpiryTickAtom, (tick) => tick + 1);
    });
    expect(settingsReads).toBe(readsBeforeTick);
    expect(lastBadge()).toBe(0);

    // The mute runs out, and the next tick brings the number back, as it
    // brings it back on the group's badge in the rail.
    await act(async () => {
      await new Promise((resolve) =>
        setTimeout(resolve, Math.max(0, mutedUntil - Date.now()) + 50)
      );
    });
    act(() => {
      store.set(muteExpiryTickAtom, (tick) => tick + 1);
    });
    await waitFor(() => expect(lastBadge()).toBe(3), { timeout: 3_000 });
  });
});
