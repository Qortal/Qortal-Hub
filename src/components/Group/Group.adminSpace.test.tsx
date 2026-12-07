import { createContext, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { createStore, Provider } from 'jotai';
import i18n from 'i18next';
import { I18nextProvider } from 'react-i18next';

// The legacy admin section (Desktop header's Admins), with Group mounted the
// way App mounts it: Group tells it whether the group is private, so a public
// group's admins aren't offered keys. Everything Group only draws is left
// out; what the header and the admin section are given is kept.
const { none, wrap, seen } = vi.hoisted(() => ({
  none: () => null,
  wrap: ({ children }: { children?: ReactNode }) => children ?? null,
  seen: {
    header: null as null | { setGroupSection: (section: string) => void },
    adminSpace: null as null | Record<string, unknown>,
  },
}));
// The group key the admin can read: in a private group, Group loads it
// before it shows the group's sections.
const groupKey = vi.hoisted(() => ({
  publish: { name: 'Admin', identifier: 'symmetric-qchat-group-5', created: 1 },
  decrypted: { 0: { messageKey: 'message-key' } },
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
vi.mock('../Chat/AdminSpace', () => ({
  AdminSpace: (props: Record<string, unknown>) => {
    seen.adminSpace = props;
    return null;
  },
}));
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
  // The signed-in account is the group's only admin.
  getGroupAdmins: vi.fn(async () => ({
    names: ['Admin'],
    addresses: ['QtestAddressOfTheSignedInAccount00'],
    both: [{ name: 'Admin', address: 'QtestAddressOfTheSignedInAccount00' }],
  })),
  getGroupAdminsAddress: vi.fn(async () => []),
  // The open group's members and roles: Group takes its admin list from them.
  getGroupMembers: vi.fn(async () => ({
    memberCount: 1,
    members: [
      {
        member: 'QtestAddressOfTheSignedInAccount00',
        isAdmin: true,
        primaryName: 'Admin',
      },
    ],
  })),
  getNameInfo: vi.fn(async () => ''),
  getNames: vi.fn(async () => []),
  getNamesForAdmins: vi.fn(async () => []),
  getPublishesFromAdmins: vi.fn(async () => groupKey.publish),
}));
vi.mock('./groupDataPublishes', () => ({
  addDataPublishesFunc: vi.fn(),
  decryptResource: vi.fn(async () => ({ data: 'AAAA' })),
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
  uint8ArrayToObject: vi.fn(() => groupKey.decrypted),
}));
vi.mock('../../messaging/MessageQueueContext', () => ({
  useMessageQueue: () => ({ clearStatesMessageQueueProvider: vi.fn() }),
}));
vi.mock('./HomeDesktop', () => ({ HomeDesktop: none }));
vi.mock('../Desktop/DesktopHeader', () => ({
  DesktopHeader: (props: any) => {
    seen.header = props;
    return null;
  },
}));
// The Q-Chat tab, open: the group's sections are drawn inside it.
vi.mock('../Apps/AppsDesktop', async () => {
  const { QCHAT_INTERNAL_TAB_ID } = await import('../../utils/openQChatTab');
  return {
    AppsDesktop: ({ renderInternalTab }: any) =>
      renderInternalTab({
        hide: false,
        isSelected: true,
        tab: { internal: QCHAT_INTERNAL_TAB_ID },
      }),
  };
});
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

import { selectedGroupIdAtom } from '../../atoms/global';
import { lightTheme } from '../../styles/theme-light';
import { openQortalLink } from '../../utils/qortalLink/openQortalLink';
import { JoinGroup } from '../GlobalActions/JoinGroup';
import { Group } from './Group';

i18n.init({ lng: 'en', fallbackLng: 'en', resources: { en: { core: {} } } });

const ME = 'QtestAddressOfTheSignedInAccount00';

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

// What the node says about the account's groups: whether group 5 is open.
let groupFiveIsOpen = true;

/** Opens one of the account's groups from its link, then its admin section. */
const openAdminSection = async (isOpen: boolean) => {
  groupFiveIsOpen = isOpen;
  global.fetch = vi.fn(async (url: string) => {
    if (String(url).includes(`/groups/member/${ME}`)) {
      return new Response(
        JSON.stringify([
          { groupId: 5, isOpen: groupFiveIsOpen },
          { groupId: 6, isOpen: true },
        ])
      );
    }
    // Group 5's details, read with its members and roles.
    if (String(url).endsWith('/groups/5')) {
      return new Response(
        JSON.stringify({
          groupId: 5,
          groupName: 'Five',
          owner: ME,
          isOpen: groupFiveIsOpen,
          memberCount: 1,
        })
      );
    }
    return new Response(JSON.stringify([]));
  }) as unknown as typeof fetch;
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
  await receiveGroups([{ groupId: 5, groupName: 'Five', timestamp: 1 }]);
  // Group asks the node about the account's groups once it has the list,
  // as it does long before a user opens one.
  await waitFor(() =>
    expect(global.fetch).toHaveBeenCalledWith(
      expect.stringContaining(`/groups/member/${ME}`)
    )
  );
  await act(async () => {
    await new Promise((done) => setTimeout(done, 0));
  });
  await act(async () => {
    await openQortalLink('qortal://use-group/action-join/groupid-5');
  });
  await waitFor(() => expect(store.get(selectedGroupIdAtom)).toBe(5), {
    timeout: 3_000,
  });
  await waitFor(() => expect(seen.header).not.toBeNull());
  await act(async () => {
    seen.header!.setGroupSection('adminSpace');
  });
  await waitFor(() => expect(seen.adminSpace).not.toBeNull());
  return seen.adminSpace!;
};

describe("the legacy admin section is told the group's privacy", () => {
  beforeEach(() => {
    seen.header = null;
    seen.adminSpace = null;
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

  it("tells a public group's admin the group is public", async () => {
    const props = await openAdminSection(true);
    expect(props.isAdmin).toBe(true);
    expect(props.isPrivate).toBe(false);
  });

  it("tells a private group's admin the group is private", async () => {
    const props = await openAdminSection(false);
    expect(props.isAdmin).toBe(true);
    expect(props.isPrivate).toBe(true);
  });

  it('tells it at once when the open group turns private', async () => {
    await openAdminSection(true);
    expect(seen.adminSpace!.isPrivate).toBe(false);

    // The owner makes the group private; Hub reads the account's groups
    // again when its group list changes (here, a group it joined).
    groupFiveIsOpen = false;
    await receiveGroups([
      { groupId: 5, groupName: 'Five', timestamp: 1 },
      { groupId: 6, groupName: 'Six', timestamp: 2 },
    ]);

    // Without opening the group again, the section hears it's private.
    await waitFor(() => expect(seen.adminSpace!.isPrivate).toBe(true), {
      timeout: 3_000,
    });
  });
});
