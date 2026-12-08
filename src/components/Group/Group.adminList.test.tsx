import { createContext, useEffect, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { createStore, Provider } from 'jotai';
import i18n from 'i18next';
import { I18nextProvider } from 'react-i18next';

// Group holds the open group's admin list (`admins` / `adminsWithNames`):
// it hands it to the chat (`adminsWithNames`: the admin keys panel's key-file
// search names, the notify-admins list) and works out from it, with the
// account's admin-groups list, whether this account administers the group
// (`isReticulumChannelAdmin`: admin features, admins-only channels, the
// members panel's admin tabs). It also hands the chat and the members panel
// the group's members and roles (`groupRoles`). Core's lists change while
// the group stays open; Hub's own refresh paths then run (Hub's group list
// arrives again, which re-reads the account's admin groups, and the window
// comes back), or the owner's change from the members panel was sent.
const { none, wrap, chat, panel, qchatTab, tour, groupList } = vi.hoisted(
  () => ({
    none: () => null,
    wrap: ({ children }: { children?: ReactNode }) => children ?? null,
    chat: { props: null as null | Record<string, unknown> },
    panel: { props: null as null | Record<string, unknown> },
    /** The apps area: whether the Q-Chat tab is the one shown. */
    qchatTab: {
      report: null as
        | null
        | ((args: { isVisible: boolean; tab: { internal: string } }) => void),
      show(isVisible: boolean) {
        this.report?.({ isVisible, tab: { internal: 'q-chat' } });
      },
    },
    tour: { props: null as null | Record<string, unknown> },
    groupList: { props: null as null | Record<string, unknown> },
  })
);

vi.mock('../../App', () => ({
  clearAllQueues: vi.fn(),
  getBaseApiReact: () => 'http://node',
  pauseAllQueues: vi.fn(),
  resumeAllQueues: vi.fn(),
  QORTAL_APP_CONTEXT: createContext({ show: vi.fn() }),
}));
vi.mock('../../background/background.ts', () => ({ getFee: vi.fn() }));
vi.mock('../Chat/ChatGroup', () => ({
  ChatGroup: (props: Record<string, unknown>) => {
    chat.props = props;
    return null;
  },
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
  getGroupAdmins: vi.fn(),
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
// The apps area shows the Q-Chat tab, selected.
vi.mock('../Apps/AppsDesktop', () => ({
  AppsDesktop: (props: {
    onInternalTabVisibilityChange: NonNullable<typeof qchatTab.report>;
    renderInternalTab: (tab: unknown) => ReactNode;
  }) => {
    qchatTab.report = props.onInternalTabVisibilityChange;
    useEffect(() => {
      qchatTab.show(true);
    }, []);
    return props.renderInternalTab({
      hide: false,
      isSelected: true,
      tab: { internal: 'q-chat' },
    });
  },
}));
vi.mock('../Desktop/DesktopLeftSideBar', () => ({ DesktopSideBar: none }));
vi.mock('../Save/LayoutRestoreOffer', () => ({ LayoutRestoreOffer: none }));
vi.mock('../Save/LayoutSavePrompt', () => ({ LayoutSavePrompt: none }));
vi.mock('../Save/QdnSettingsCard', () => ({ QdnCardDock: none }));
vi.mock('./WalletsAppWrapper', () => ({ WalletsAppWrapper: none }));
vi.mock('./GroupList', () => ({
  GroupList: (props: Record<string, unknown>) => {
    groupList.props = props;
    return null;
  },
}));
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
vi.mock('../Onboarding/HubOnboardingTour', () => ({
  HubOnboardingTour: (props: Record<string, unknown>) => {
    tour.props = props;
    return null;
  },
}));
vi.mock('../Onboarding/OnboardingQChatPreview', () => ({
  OnboardingQChatPreview: none,
}));
vi.mock('./Group.styles', () => ({
  AdminRowBox: wrap,
  CenterBox: wrap,
  ChatContentBox: wrap,
  EncryptionKeyMessageDiv: wrap,
  FloatingButtonContainerBox: wrap,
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
vi.mock('./ManageMembers', () => ({
  ManageMembers: (props: Record<string, unknown>) => {
    panel.props = props;
    return null;
  },
}));
vi.mock('./BlockedUsersModal', () => ({ BlockedUsersModal: none }));
vi.mock('../QortalLand/QortalLand', () => ({ QortalLand: none }));

import { selectedGroupIdAtom } from '../../atoms/global';
import { lightTheme } from '../../styles/theme-light';
import { openQortalLink } from '../../utils/qortalLink/openQortalLink';
import { JoinGroup } from '../GlobalActions/JoinGroup';
import { Group } from './Group';
import { getGroupAdmins, getGroupMembers } from './groupApi';
import {
  GROUP_ROLES_CHANGED_EVENT,
  OPEN_GROUP_ROLES_MIN_GAP_MS,
} from './useOpenGroupRoles';
import { executeEvent } from '../../utils/events';
import { QORTAL_PROJECT_GROUP_ID } from './findGroupsPinned';

i18n.init({ lng: 'en', fallbackLng: 'en', resources: { en: { core: {} } } });

const ME = 'QtestAddressOfTheSignedInAccount00';
const OWNER = 'QownerAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const OTHER = 'QotherCCCCCCCCCCCCCCCCCCCCCCCCCCCC';
const GROUP = 5;
/** The group Hub's tour opens (the Qortal project's). */
const TOUR_GROUP = QORTAL_PROJECT_GROUP_ID;

/** What Core answers now. */
const core = {
  admins: [] as string[],
  propertiesRead: false,
  adminGroupReads: 0,
  membersFail: false,
};
const nameOf = (address: string) => `name-${address.slice(1, 6)}`;
/** Core's member list of the group as it is now. */
const membersAnswer = () => ({
  memberCount: 3,
  members: [OWNER, ME, OTHER].map((member) => ({
    member,
    primaryName: nameOf(member),
    joined: 1,
    isAdmin: core.admins.includes(member),
  })),
});

const receiveGroups = (timestamp: number) =>
  act(async () => {
    window.dispatchEvent(
      new MessageEvent('message', {
        data: {
          action: 'SET_GROUPS',
          payload: [
            { groupId: GROUP, groupName: 'Five', timestamp },
            { groupId: TOUR_GROUP, groupName: 'Tour', timestamp },
          ],
        },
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
            desktopViewMode="apps"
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

const adminAddresses = () =>
  ((chat.props?.adminsWithNames as { address: string }[]) ?? []).map(
    (admin) => admin.address
  );

/** Who the roles handed to the chat or the members panel mark as admins. */
const rolesAdmins = (props: null | Record<string, unknown>) => {
  const roles = props?.groupRoles as
    | undefined
    | null
    | { groupId: number; members: { member: string; isAdmin?: boolean }[] };
  return roles?.groupId === GROUP
    ? roles.members
        .filter((member) => member.isAdmin)
        .map((member) => member.member)
    : null;
};

/** The account opens its private group; the admin list has loaded. */
const openGroup = async () => {
  const store = renderHub();
  await receiveGroups(1);
  // Core's group properties are in before the group opens.
  await waitFor(() => expect(core.propertiesRead).toBe(true), {
    timeout: 5_000,
  });
  await act(async () => undefined);
  await act(async () => {
    await openQortalLink(`qortal://use-group/action-join/groupid-${GROUP}`);
  });
  await waitFor(() => expect(store.get(selectedGroupIdAtom)).toBe(GROUP), {
    timeout: 5_000,
  });
  await waitFor(() => expect(chat.props?.isPrivate).toBe(true), {
    timeout: 5_000,
  });
  await waitFor(
    () => expect(adminAddresses().sort()).toEqual([...core.admins].sort()),
    { timeout: 5_000 }
  );
  return store;
};

/**
 * Hub's refresh paths while the group stays open: the group list arrives
 * again (that re-reads the account's admin groups from Core) and the window
 * is shown / focused again.
 */
const letRefreshPathsRun = async () => {
  const before = core.adminGroupReads;
  await receiveGroups(2);
  await act(async () => {
    document.dispatchEvent(new Event('visibilitychange'));
    window.dispatchEvent(new Event('focus'));
  });
  await waitFor(() => expect(core.adminGroupReads).toBeGreaterThan(before), {
    timeout: 5_000,
  });
  await act(async () => undefined);
};

// Each test waits up to 5 s for the group to open, 5 s for the refresh and
// 4 s for the result: more than vitest's 5 s default on a slow PC.
describe('Group: the open group admin list', { timeout: 30_000 }, () => {
  beforeEach(() => {
    chat.props = null;
    panel.props = null;
    tour.props = null;
    groupList.props = null;
    qchatTab.report = null;
    core.admins = [];
    core.propertiesRead = false;
    core.adminGroupReads = 0;
    core.membersFail = false;
    vi.mocked(getGroupMembers).mockImplementation(async (groupId) =>
      core.membersFail || groupId === TOUR_GROUP
        ? { error: 1, message: 'unavailable' }
        : membersAnswer()
    );
    vi.mocked(getGroupAdmins).mockImplementation(async () => ({
      names: core.admins.map(nameOf),
      addresses: [...core.admins],
      both: core.admins.map((address) => ({
        name: nameOf(address),
        address,
      })),
    }));
    (window as unknown as { sendMessage: unknown }).sendMessage = vi.fn(
      async () => ({})
    );
    (window as unknown as Record<string, unknown>).electronAPI = {
      getAppSettings: async () => ({}),
      onAppSettingsChanged: () => () => undefined,
    };
    (window as unknown as Record<string, unknown>).reticulumChat = new Proxy(
      {},
      {
        get: (_target, prop) =>
          prop === 'isEnabled'
            ? async () => true
            : prop === 'then'
              ? undefined
              : String(prop).startsWith('on')
                ? () => () => undefined
                : async () => ({ success: false }),
      }
    );
    global.fetch = vi.fn(async (url: string) => {
      const text = String(url);
      if (text.includes(`/groups/member/${ME}`) && text.includes('adminOnly')) {
        core.adminGroupReads += 1;
        return new Response(
          JSON.stringify(
            core.admins.includes(ME)
              ? [{ groupId: GROUP, groupName: 'Five', isOpen: false }]
              : []
          )
        );
      }
      if (text.includes(`/groups/member/${ME}`)) {
        const response = new Response(
          JSON.stringify([{ groupId: GROUP, groupName: 'Five', isOpen: false }])
        );
        const json = response.json.bind(response);
        response.json = async () => {
          const data = await json();
          core.propertiesRead = true;
          return data;
        };
        return response;
      }
      if (text.endsWith(`/groups/${GROUP}`)) {
        return new Response(JSON.stringify({ groupId: GROUP, owner: OWNER }));
      }
      return new Response(JSON.stringify([]));
    }) as unknown as typeof fetch;
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    delete (window as unknown as Record<string, unknown>).electronAPI;
    delete (window as unknown as Record<string, unknown>).reticulumChat;
  });

  describe("the promoting admin's Hub", () => {
    it('hands the chat the new admin after it made a member an admin', async () => {
      core.admins = [OWNER, ME];
      await openGroup();
      expect(chat.props?.isReticulumChannelAdmin).toBe(true);

      // ME makes OTHER an admin; ADD_GROUP_ADMIN confirms on Core.
      core.admins = [OWNER, ME, OTHER];
      await letRefreshPathsRun();

      await waitFor(() => expect(adminAddresses()).toContain(OTHER), {
        timeout: 4_000,
      });
    });

    it('hands the chat and the members panel the new admin', async () => {
      core.admins = [OWNER, ME];
      await openGroup();
      await waitFor(
        () => expect(rolesAdmins(chat.props)).toEqual([OWNER, ME]),
        { timeout: 4_000 }
      );
      expect(rolesAdmins(panel.props)).toEqual([OWNER, ME]);

      core.admins = [OWNER, ME, OTHER];
      await letRefreshPathsRun();

      await waitFor(
        () => expect(rolesAdmins(chat.props)).toEqual([OWNER, ME, OTHER]),
        { timeout: 4_000 }
      );
      expect(rolesAdmins(panel.props)).toEqual([OWNER, ME, OTHER]);
    });

    it('reads the roles again once its change from the members panel was sent', async () => {
      core.admins = [OWNER, ME];
      await openGroup();

      // The change confirmed before the read right after sending it.
      core.admins = [OWNER, ME, OTHER];
      await act(async () => {
        executeEvent(GROUP_ROLES_CHANGED_EVENT, { groupId: GROUP });
      });

      await waitFor(() => expect(adminAddresses()).toContain(OTHER), {
        timeout: 4_000,
      });
      expect(rolesAdmins(chat.props)).toEqual([OWNER, ME, OTHER]);
    });

    it('reads the roles again when the members panel opens', async () => {
      core.admins = [OWNER, ME];
      await openGroup();

      // Changed since the last read; nothing else reads it again.
      core.admins = [OWNER, ME, OTHER];
      const refreshGroupRoles = panel.props?.refreshGroupRoles as
        | undefined
        | ((groupId: number) => Promise<void>);
      expect(refreshGroupRoles).toBeTypeOf('function');
      await act(async () => {
        await refreshGroupRoles?.(GROUP);
      });

      expect(rolesAdmins(panel.props)).toEqual([OWNER, ME, OTHER]);
      expect(adminAddresses()).toContain(OTHER);
    });

    it('keeps the admin list when Core cannot be read', async () => {
      core.admins = [OWNER, ME, OTHER];
      await openGroup();

      core.membersFail = true;
      const reads = vi.mocked(getGroupMembers).mock.calls.length;
      await letRefreshPathsRun();
      // Group did ask Core again (so the list kept is not a missed read).
      await waitFor(
        () =>
          expect(vi.mocked(getGroupMembers).mock.calls.length).toBeGreaterThan(
            reads
          ),
        { timeout: 4_000 }
      );
      await act(async () => undefined);

      expect(adminAddresses().sort()).toEqual([OWNER, ME, OTHER].sort());
      expect(rolesAdmins(chat.props)).toEqual([OWNER, ME, OTHER]);
      expect(chat.props?.isReticulumChannelAdmin).toBe(true);
    });

    it('takes no admins from a read started before it opened the group again', async () => {
      core.admins = [OWNER, ME, OTHER];
      await openGroup();

      // A read starts while OTHER is still an admin, and is slow.
      let release: () => void = () => undefined;
      vi.mocked(getGroupMembers).mockImplementationOnce(() => {
        const answer = membersAnswer();
        return new Promise((resolve) => {
          release = () => resolve(answer);
        });
      });
      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'));
      });
      // OTHER is demoted; the group is opened again from the group list.
      core.admins = [OWNER, ME];
      const selectGroup = groupList.props?.selectGroupFunc as (
        group: unknown
      ) => void;
      await act(async () => {
        selectGroup({ groupId: GROUP, groupName: 'Five' });
      });

      await waitFor(
        () => expect(adminAddresses().sort()).toEqual([OWNER, ME].sort()),
        { timeout: 4_000 }
      );
      await act(async () => {
        release();
      });
      expect(adminAddresses()).not.toContain(OTHER);
      expect(rolesAdmins(chat.props)).toEqual([OWNER, ME]);
    });

    it('takes a demoted admin out of the list it hands the chat', async () => {
      core.admins = [OWNER, ME, OTHER];
      await openGroup();

      core.admins = [OWNER, ME];
      await letRefreshPathsRun();

      await waitFor(() => expect(adminAddresses()).not.toContain(OTHER), {
        timeout: 4_000,
      });
    });
  });

  describe("the promoted member's Hub", () => {
    it('turns on admin features once Hub re-reads its admin groups', async () => {
      core.admins = [OWNER];
      await openGroup();
      expect(chat.props?.isReticulumChannelAdmin).toBe(false);

      core.admins = [OWNER, ME];
      await letRefreshPathsRun();

      await waitFor(
        () => expect(chat.props?.isReticulumChannelAdmin).toBe(true),
        { timeout: 4_000 }
      );
    });

    it('also reads the group admin list again (itself among the admins)', async () => {
      core.admins = [OWNER];
      await openGroup();

      core.admins = [OWNER, ME];
      await letRefreshPathsRun();

      await waitFor(() => expect(adminAddresses()).toContain(ME), {
        timeout: 4_000,
      });
    });
  });

  describe("the demoted admin's Hub", () => {
    it('turns admin features off once Hub re-reads its admin groups', async () => {
      core.admins = [OWNER, ME];
      await openGroup();
      expect(chat.props?.isReticulumChannelAdmin).toBe(true);

      core.admins = [OWNER];
      await letRefreshPathsRun();

      await waitFor(
        () => expect(chat.props?.isReticulumChannelAdmin).toBe(false),
        { timeout: 4_000 }
      );
    });
  });

  describe("the open group's roles", () => {
    it('reads none in the background while Q-Chat is not shown, and reads them when it shows', async () => {
      const realNow = Date.now.bind(Date);
      let later = 0;
      vi.spyOn(Date, 'now').mockImplementation(() => realNow() + later);
      core.admins = [OWNER, ME];
      await openGroup();
      await act(async () => {
        qchatTab.show(false);
      });

      core.admins = [OWNER, ME, OTHER];
      const reads = vi.mocked(getGroupMembers).mock.calls.length;
      later = OPEN_GROUP_ROLES_MIN_GAP_MS;
      await letRefreshPathsRun();
      expect(vi.mocked(getGroupMembers).mock.calls.length).toBe(reads);
      expect(adminAddresses()).not.toContain(OTHER);

      await act(async () => {
        qchatTab.show(true);
      });
      await waitFor(() => expect(adminAddresses()).toContain(OTHER), {
        timeout: 4_000,
      });
      expect(rolesAdmins(chat.props)).toEqual([OWNER, ME, OTHER]);
    });

    it("hands on no admin list of the last group when the next one can't be read", async () => {
      core.admins = [OWNER, ME, OTHER];
      await openGroup();
      expect(chat.props?.isReticulumChannelAdmin).toBe(true);

      // Hub's tour opens the Qortal project's group; Core can't be read for it.
      const openTourGroup = tour.props
        ?.openQortalProject as () => Promise<unknown>;
      await act(async () => {
        await openTourGroup();
      });
      await waitFor(() => expect(chat.props?.selectedGroup).toBe(TOUR_GROUP), {
        timeout: 5_000,
      });
      await waitFor(
        () =>
          expect(vi.mocked(getGroupMembers)).toHaveBeenCalledWith(TOUR_GROUP),
        { timeout: 4_000 }
      );
      await act(async () => undefined);

      expect(adminAddresses()).toEqual([]);
      expect(rolesAdmins(chat.props)).toBeNull();
      expect(chat.props?.isReticulumChannelAdmin).toBe(false);
    });
  });
});
