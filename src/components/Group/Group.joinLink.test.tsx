import { createContext, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { createStore, Provider } from 'jotai';
import i18n from 'i18next';
import { I18nextProvider } from 'react-i18next';

// Group draws the whole signed-in window. Everything it only draws is left
// out here; its own handlers, its member list and the event bus are real.
const { none, wrap, manageMembers, addGroup } = vi.hoisted(() => ({
  none: () => null,
  wrap: ({ children }: { children?: ReactNode }) => children ?? null,
  // Draws nothing; its props show what Group asks of the members panel.
  manageMembers: vi.fn((_props: Record<string, unknown>) => null),
  // Draws nothing; its props show which tab of the groups window opens.
  addGroup: vi.fn((_props: Record<string, unknown>) => null),
}));

vi.mock('../../App', () => ({
  clearAllQueues: vi.fn(),
  getBaseApiReact: () => 'http://node',
  pauseAllQueues: vi.fn(),
  resumeAllQueues: vi.fn(),
  QORTAL_APP_CONTEXT: createContext({ show: vi.fn() }),
}));
vi.mock('../../background/background.ts', () => ({ getFee: vi.fn() }));
// Draws only its header's QortalLand button.
vi.mock('../Chat/ChatGroup', () => ({
  ChatGroup: (props: { onQortalLandClick?: () => void }) => (
    <button type="button" onClick={() => props.onQortalLandClick?.()}>
      chat-header-land
    </button>
  ),
}));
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
// Draws only the Q-Chat tab, where the group and its members panel show.
vi.mock('../Apps/AppsDesktop', () => ({
  AppsDesktop: ({
    renderInternalTab,
  }: {
    renderInternalTab?: (input: {
      hide: boolean;
      isSelected: boolean;
      tab: { internal: string };
    }) => ReactNode;
  }) =>
    renderInternalTab?.({
      hide: false,
      isSelected: true,
      tab: { internal: 'q-chat' },
    }) ?? null,
}));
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
  CenterBox: wrap,
  ChatContentBox: wrap,
  EncryptionKeyMessageDiv: wrap,
  InnerChatBox: wrap,
  MainContentBox: wrap,
  NewChatOverlay: wrap,
  NoSelectionTypography: wrap,
  NotPartGroupDiv: wrap,
  RootBox: wrap,
  SelectedDirectOverlay: wrap,
  SelectedGroupWrapper: wrap,
}));
vi.mock('./AddGroup', () => ({ AddGroup: addGroup }));
vi.mock('./FindGroupModal', () => ({
  FindGroupModal: none,
  FindGroupOverviewModal: none,
}));
vi.mock('./ManageMembers', () => ({ ManageMembers: manageMembers }));
vi.mock('./BlockedUsersModal', () => ({ BlockedUsersModal: none }));
vi.mock('../QortalLand/QortalLand', () => ({ QortalLand: none }));

import {
  joinRequestsOpenGroupIdAtom,
  memberGroupsAtom,
  selectedGroupIdAtom,
} from '../../atoms/global';
import { lightTheme } from '../../styles/theme-light';
import { openQortalLink } from '../../utils/qortalLink/openQortalLink';
import {
  executeEvent,
  subscribeToEvent,
  unsubscribeFromEvent,
} from '../../utils/events';
import { JoinGroup } from '../GlobalActions/JoinGroup';
import { Group } from './Group';

i18n.init({ lng: 'en', fallbackLng: 'en', resources: { en: { core: {} } } });

const ME = 'QtestAddressOfTheSignedInAccount00';

/** A click on a group's join link, in chat or anywhere else in Hub. */
const clickJoinLink = (groupId: number) =>
  act(async () => {
    await openQortalLink(`qortal://use-group/action-join/groupid-${groupId}`);
  });

// The member list as Hub's background sends it to the window.
const receiveGroups = (groups: unknown[]) =>
  act(async () => {
    window.dispatchEvent(
      new MessageEvent('message', {
        data: { action: 'SET_GROUPS', payload: groups },
        origin: window.location.origin,
      })
    );
  });

const renderHub = () => {
  const store = createStore();
  render(
    <Provider store={store}>
      <ThemeProvider theme={lightTheme}>
        <I18nextProvider i18n={i18n}>
          <Group
            desktopViewMode="home"
            myAddress={ME}
            setDesktopViewMode={vi.fn()}
          />
          <JoinGroup />
        </I18nextProvider>
      </ThemeProvider>
    </Provider>
  );
  return store;
};

describe("a group's join link, for a member", () => {
  beforeEach(() => {
    (window as unknown as { sendMessage: unknown }).sendMessage = vi.fn(
      async () => ({})
    );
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

  it('takes them to a group they joined a moment ago', async () => {
    const store = renderHub();
    await receiveGroups([{ groupId: 5, groupName: 'Five', timestamp: 1 }]);

    // A group they have been in for a while opens from its link.
    await clickJoinLink(5);
    await waitFor(() => expect(store.get(selectedGroupIdAtom)).toBe(5), {
      timeout: 3_000,
    });

    // They join another group from its link, and the join confirms: the
    // task list adds the group to the account's groups (TaskManager), before
    // Hub's background sends the whole list again.
    await act(async () => {
      store.set(memberGroupsAtom, (current: unknown[]) => [
        { groupId: 7, groupName: 'Seven' },
        ...current,
      ]);
    });

    // The same link again: they are in the group now, so it takes them
    // there, with no join window.
    await clickJoinLink(7);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    await waitFor(() => expect(store.get(selectedGroupIdAtom)).toBe(7), {
      timeout: 3_000,
    });
  });
});

describe("a join-request notification, for the group's admin", () => {
  beforeEach(() => {
    manageMembers.mockClear();
    (window as unknown as { sendMessage: unknown }).sendMessage = vi.fn(
      async () => ({})
    );
    global.fetch = vi.fn(
      async () => new Response(JSON.stringify([]))
    ) as unknown as typeof fetch;
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    delete (window as unknown as { reticulumChat?: unknown }).reticulumChat;
  });

  const lastProps = (sidebar: boolean) =>
    [...manageMembers.mock.calls]
      .map((call) => call[0])
      .reverse()
      .find((props) => (props?.reticulumSidebar === true) === sidebar);

  const openFromNotification = async (detail: Record<string, unknown>) => {
    const store = renderHub();
    await receiveGroups([
      { groupId: 5, groupName: 'Five', timestamp: 1 },
      { groupId: 6, groupName: 'Six', timestamp: 1 },
    ]);
    await act(async () => {
      executeEvent('openGroupMessage', detail);
    });
    await waitFor(() => expect(store.get(selectedGroupIdAtom)).toBe(6), {
      timeout: 3_000,
    });
    return store;
  };

  it('opens the group with its members panel asked for the join requests', async () => {
    (window as unknown as { reticulumChat: unknown }).reticulumChat = {
      isEnabled: async () => true,
    };
    const store = await openFromNotification({
      from: 6,
      openJoinRequests: true,
    });
    expect(store.get(joinRequestsOpenGroupIdAtom)).toBe(6);
    await waitFor(() => expect(lastProps(true)).toBeTruthy());
  });

  it('asks for nothing when a group is opened from a message notification', async () => {
    (window as unknown as { reticulumChat: unknown }).reticulumChat = {
      isEnabled: async () => true,
    };
    const store = await openFromNotification({ from: 6, channelId: 'general' });
    await waitFor(() => expect(lastProps(true)).toBeTruthy());
    expect(store.get(joinRequestsOpenGroupIdAtom)).toBeNull();
  });

  it('keeps the request while it moves from another open group', async () => {
    (window as unknown as { reticulumChat: unknown }).reticulumChat = {
      isEnabled: async () => true,
    };
    const store = renderHub();
    await receiveGroups([
      { groupId: 5, groupName: 'Five', timestamp: 1 },
      { groupId: 6, groupName: 'Six', timestamp: 1 },
    ]);
    await act(async () => {
      executeEvent('openGroupMessage', { from: 5, channelId: 'general' });
    });
    await waitFor(() => expect(store.get(selectedGroupIdAtom)).toBe(5), {
      timeout: 3_000,
    });
    await act(async () => {
      executeEvent('openGroupMessage', { from: 6, openJoinRequests: true });
    });
    await waitFor(() => expect(store.get(selectedGroupIdAtom)).toBe(6), {
      timeout: 3_000,
    });
    expect(store.get(joinRequestsOpenGroupIdAtom)).toBe(6);
  });

  it('drops the request when another group is opened first', async () => {
    (window as unknown as { reticulumChat: unknown }).reticulumChat = {
      isEnabled: async () => true,
    };
    const store = await openFromNotification({
      from: 6,
      openJoinRequests: true,
    });
    await act(async () => {
      executeEvent('openGroupMessage', { from: 5, channelId: 'general' });
    });
    await waitFor(() => expect(store.get(selectedGroupIdAtom)).toBe(5), {
      timeout: 3_000,
    });
    expect(store.get(joinRequestsOpenGroupIdAtom)).toBeNull();
  });

  it('opens the members window asked for the join requests with Reticulum chat off', async () => {
    const store = await openFromNotification({
      from: 6,
      openJoinRequests: true,
    });
    await waitFor(() => expect(lastProps(false)?.open).toBe(true));
    expect(lastProps(false)?.inline).toBeFalsy();
    expect(store.get(joinRequestsOpenGroupIdAtom)).toBe(6);
  });

  it('waits to know whether Reticulum chat is on before it opens anything', async () => {
    // Hub starts as if Reticulum chat were on until the bridge answers.
    let answer: (enabled: boolean) => void = () => undefined;
    const enabled = new Promise<boolean>((resolve) => {
      answer = resolve;
    });
    (window as unknown as { reticulumChat: unknown }).reticulumChat = {
      isEnabled: () => enabled,
    };
    const store = await openFromNotification({
      from: 6,
      openJoinRequests: true,
    });
    expect(lastProps(false)?.open).toBeFalsy();
    await act(async () => {
      answer(false);
    });
    await waitFor(() => expect(lastProps(false)?.open).toBe(true));
    expect(store.get(joinRequestsOpenGroupIdAtom)).toBe(6);
  });

  it('opens nothing when another group opens before Hub knows', async () => {
    let answer: (enabled: boolean) => void = () => undefined;
    const enabled = new Promise<boolean>((resolve) => {
      answer = resolve;
    });
    (window as unknown as { reticulumChat: unknown }).reticulumChat = {
      isEnabled: () => enabled,
    };
    const store = await openFromNotification({
      from: 6,
      openJoinRequests: true,
    });
    await act(async () => {
      executeEvent('openGroupMessage', { from: 5, channelId: 'general' });
    });
    await waitFor(() => expect(store.get(selectedGroupIdAtom)).toBe(5), {
      timeout: 3_000,
    });
    await act(async () => {
      answer(false);
    });
    expect(store.get(joinRequestsOpenGroupIdAtom)).toBeNull();
    expect(lastProps(false)?.open).toBeFalsy();
  });

  it('opens the members panel for a bell clicked while QortalLand shows', async () => {
    (window as unknown as { reticulumChat: unknown }).reticulumChat = {
      isEnabled: async () => true,
    };
    const store = await openFromNotification({ from: 6, channelId: 'general' });
    await waitFor(() => expect(lastProps(true)).toBeTruthy());
    await act(async () => {
      screen.getAllByText('chat-header-land')[0].click();
    });
    manageMembers.mockClear();
    await act(async () => {
      executeEvent('openGroupMessage', { from: 6, openJoinRequests: true });
    });
    await waitFor(() => expect(lastProps(true)).toBeTruthy());
    expect(store.get(joinRequestsOpenGroupIdAtom)).toBe(6);
  });

  it('ends the request when the members window closes before showing it', async () => {
    const store = await openFromNotification({
      from: 6,
      openJoinRequests: true,
    });
    await waitFor(() => expect(lastProps(false)?.open).toBe(true));
    expect(store.get(joinRequestsOpenGroupIdAtom)).toBe(6);
    const setOpen = lastProps(false)?.setOpen as (open: boolean) => void;
    await act(async () => {
      setOpen(false);
    });
    expect(store.get(joinRequestsOpenGroupIdAtom)).toBeNull();
  });

  it('ends the request when the members panel closes before showing it', async () => {
    (window as unknown as { reticulumChat: unknown }).reticulumChat = {
      isEnabled: async () => true,
    };
    const store = await openFromNotification({
      from: 6,
      openJoinRequests: true,
    });
    await waitFor(() => expect(lastProps(true)).toBeTruthy());
    // The section header's Members button: the one ChatGroup's header
    // also calls (ChatGroup draws only its Land button here).
    const membersButton = screen
      .getAllByRole('button', { hidden: true })
      .find((button) =>
        (button.getAttribute('aria-label') ?? '').includes('members_panel')
      );
    expect(membersButton).toBeTruthy();
    await act(async () => {
      membersButton?.click();
    });
    expect(store.get(joinRequestsOpenGroupIdAtom)).toBeNull();
  });

  it('ends the request when QortalLand shows before the join requests', async () => {
    (window as unknown as { reticulumChat: unknown }).reticulumChat = {
      isEnabled: async () => true,
    };
    const store = await openFromNotification({
      from: 6,
      openJoinRequests: true,
    });
    await waitFor(() => expect(lastProps(true)).toBeTruthy());
    expect(store.get(joinRequestsOpenGroupIdAtom)).toBe(6);
    // QortalLand's own members panel takes the chat's place.
    await act(async () => {
      screen.getAllByText('chat-header-land')[0].click();
    });
    expect(store.get(joinRequestsOpenGroupIdAtom)).toBeNull();
  });
});

describe('a group invite notification, for the account invited', () => {
  beforeEach(() => {
    addGroup.mockClear();
    (window as unknown as { sendMessage: unknown }).sendMessage = vi.fn(
      async () => ({})
    );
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

  const lastAddGroupProps = () =>
    addGroup.mock.calls[addGroup.mock.calls.length - 1]?.[0];

  it('opens the groups window on its invites, where the invite is taken up', async () => {
    const store = renderHub();
    await receiveGroups([{ groupId: 5, groupName: 'Five', timestamp: 1 }]);
    expect(addGroup).not.toHaveBeenCalled();
    const selectedBefore = store.get(selectedGroupIdAtom);
    await act(async () => {
      executeEvent('openGroupMessage', { openInvites: true });
    });
    await waitFor(() =>
      expect(lastAddGroupProps()).toMatchObject({ open: true, initialTab: 2 })
    );
    // No group is opened for it: the account isn't in the group yet.
    expect(store.get(selectedGroupIdAtom)).toBe(selectedBefore);
  });

  it('switches a groups window already open on another tab to its invites', async () => {
    renderHub();
    await receiveGroups([{ groupId: 5, groupName: 'Five', timestamp: 1 }]);
    await act(async () => {
      executeEvent('openGroupMessage', { openInvites: true });
    });
    await waitFor(() =>
      expect(lastAddGroupProps()).toMatchObject({ open: true, initialTab: 2 })
    );
    // The window listens for this while it is open (AddGroup.tsx).
    const switched = vi.fn();
    subscribeToEvent('openGroupInvitesRequest', switched);
    await act(async () => {
      executeEvent('openGroupMessage', { openInvites: true });
    });
    unsubscribeFromEvent('openGroupInvitesRequest', switched);
    expect(switched).toHaveBeenCalledTimes(1);
  });

  it('opens it on its invites when the window is already open elsewhere', async () => {
    renderHub();
    await receiveGroups([{ groupId: 5, groupName: 'Five', timestamp: 1 }]);
    await act(async () => {
      executeEvent('openGroupMessage', { openInvites: true });
    });
    await waitFor(() =>
      expect(lastAddGroupProps()).toMatchObject({ open: true, initialTab: 2 })
    );
    // Closed from inside the window: the next opening starts on Create.
    await act(async () => {
      (lastAddGroupProps()?.setOpen as (open: boolean) => void)(false);
    });
    await act(async () => {
      executeEvent('openGroupMessage', { openInvites: true });
    });
    await waitFor(() =>
      expect(lastAddGroupProps()).toMatchObject({ open: true, initialTab: 2 })
    );
  });
});
