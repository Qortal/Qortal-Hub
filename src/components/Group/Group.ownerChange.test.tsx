import { createContext, useEffect, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { createStore, Provider } from 'jotai';
import i18n from 'i18next';
import { I18nextProvider } from 'react-i18next';

// The group's owner changes while the group is open on this Hub: the owner
// hands it to another member with a Q-App's UPDATE_GROUP, or from another
// device. Core keeps the old owner as an admin and makes the new owner one.
// Group reads the open group's members and roles again while its chat or
// members are on screen (every minute, when Hub is shown again). The members
// list is drawn here as Group draws it, in Q-Chat's members panel and, with
// Q-Chat on Core's chat, in place of the chat or in its own window. The
// owner's actions on a member (make or remove an admin, kick, ban), Leave
// group (Core refuses it from the owner), the chat's owner flag (its group
// menu offers Update group to the owner, Leave group to others) and the admin
// space's must follow that read, for the old owner and the new one, without
// the group being opened again.
const {
  none,
  wrap,
  chat,
  header,
  adminSpace,
  qchatTab,
  tour,
  ME,
  PEER,
  MEMBER,
} = vi.hoisted(() => ({
  none: () => null,
  wrap: ({ children }: { children?: ReactNode }) => children ?? null,
  chat: {
    props: null as null | Record<string, unknown>,
    /** The group and the owner flag the chat had on each render. */
    ownerFlags: [] as [group: unknown, isOwner: unknown][],
  },
  /** The header Q-Chat has on Core's chat (its Members button). */
  header: { props: null as null | Record<string, unknown> },
  adminSpace: { props: null as null | Record<string, unknown> },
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
  /** The signed-in account. */
  ME: 'QtestAddressOfTheSignedInAccount00',
  /** The member the account hands the group to, or who hands it over. */
  PEER: 'QpeerBBBBBBBBBBBBBBBBBBBBBBBBBBBBB',
  MEMBER: 'QmemberCCCCCCCCCCCCCCCCCCCCCCCCCCC',
}));

vi.mock('../../App', () => ({
  clearAllQueues: vi.fn(),
  getArbitrarySearchSimpleEndpointReact: () => '/arbitrary/resources/search',
  getBaseApiReact: () => 'http://node',
  getBaseApiReactForPrimaryName: () => 'http://node',
  pauseAllQueues: vi.fn(),
  resumeAllQueues: vi.fn(),
  QORTAL_APP_CONTEXT: createContext({ show: vi.fn(async () => true) }),
}));
vi.mock('../../background/background.ts', () => ({
  getFee: vi.fn(async () => ({ fee: 0.01 })),
}));
vi.mock('../Chat/ChatGroup', () => ({
  ChatGroup: (props: Record<string, unknown>) => {
    chat.props = props;
    chat.ownerFlags.push([props.selectedGroup, props.isGroupOwner]);
    return null;
  },
}));
vi.mock('../Chat/ChatDirect', () => ({ ChatDirect: none }));
vi.mock('../Chat/GroupAnnouncements', () => ({ GroupAnnouncements: none }));
vi.mock('../Chat/GroupForum', () => ({ GroupForum: none }));
vi.mock('../Chat/AdminSpace', () => ({
  AdminSpace: (props: Record<string, unknown>) => {
    adminSpace.props = props;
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
vi.mock('../Desktop/DesktopHeader', () => ({
  DesktopHeader: (props: Record<string, unknown>) => {
    header.props = props;
    return null;
  },
}));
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
vi.mock('./BlockedUsersModal', () => ({ BlockedUsersModal: none }));
vi.mock('../QortalLand/QortalLand', () => ({ QortalLand: none }));
// The members panel is real; only its other tabs are left out.
vi.mock('./InviteMember', () => ({ InviteMember: none }));
vi.mock('./ListOfInvites', () => ({ ListOfInvites: none }));
vi.mock('./ListOfBans', () => ({ ListOfBans: none }));
vi.mock('./ListOfJoinRequests', () => ({ ListOfJoinRequests: none }));
// Everyone is online, so Q-Chat's list shows the admins first.
vi.mock('../../hooks/usePresence', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../hooks/usePresence')>()),
  useOnlineAddresses: () => new Set([ME, PEER, MEMBER]),
}));
vi.mock('react-virtualized', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-virtualized')>()),
  AutoSizer: ({
    children,
  }: {
    children: (size: { height: number; width: number }) => ReactNode;
  }) => children({ height: 640, width: 360 }),
}));
// Q-Chat's list wraps each row in the user card; the row's own right-click
// opens the owner's actions.
vi.mock('../WrapperUserAction', () => ({
  WrapperUserAction: ({ children }: { children: ReactNode }) => children,
}));

import { selectedGroupIdAtom } from '../../atoms/global';
import { executeEvent } from '../../utils/events';
import { lightTheme } from '../../styles/theme-light';
import { openQortalLink } from '../../utils/qortalLink/openQortalLink';
import { JoinGroup } from '../GlobalActions/JoinGroup';
import { Group } from './Group';
import { getGroupMembers, getNameInfo } from './groupApi';
import { QORTAL_PROJECT_GROUP_ID } from './findGroupsPinned';

i18n.init({ lng: 'en', fallbackLng: 'en', resources: { en: { core: {} } } });

const GROUP = 5;
/** The group Hub's tour opens (the Qortal project's). */
const TOUR_GROUP = QORTAL_PROJECT_GROUP_ID;
const NAMES: Record<string, string> = {
  [ME]: 'name-me',
  [PEER]: 'name-peer',
  [MEMBER]: 'name-member',
};

/**
 * Where the account has the group's members: Q-Chat's members panel (Q-Chat
 * on Reticulum), or with Q-Chat on Core's chat, in place of the chat (the
 * chat's Members) or in their own window (the header's Members).
 */
type Members = 'panel' | 'section' | 'window';
const MEMBERS: [where: string, members: Members][] = [
  ["in Q-Chat's members panel", 'panel'],
  ['in place of the chat', 'section'],
  ['in their window', 'window'],
];

/** What Core answers now. */
const core = {
  owner: ME,
  admins: [ME] as string[],
  /** Anyone may join (a public group) or only on request (private). */
  isOpen: false,
  /** Q-Chat runs on Reticulum (on) or on Core's chat (off). */
  reticulumChat: true,
  propertiesRead: false,
  /** Reads of `/groups/{GROUP}`. */
  groupReads: 0,
  /** The group's member list can't be read (as on a big group, timing out). */
  failMembers: false,
  /** The group's details (`/groups/{GROUP}`) can't be read. */
  failGroup: false,
};

/** Core's member list of the group as it is now. */
const membersAnswer = () => ({
  memberCount: 3,
  members: [ME, PEER, MEMBER].map((member) => ({
    member,
    primaryName: NAMES[member],
    joined: 1,
    isAdmin: core.admins.includes(member),
  })),
});

/** The owner hands the group over, and Core has it in a block. */
const handOver = (to: string) => {
  core.admins = [...new Set([...core.admins, to])];
  core.owner = to;
};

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

/** The members as the list shows them, top to bottom. */
const listed = () =>
  screen
    .queryAllByText(/^name-/)
    .map((element) => element.textContent)
    .filter((name, index, names) => names.indexOf(name) === index);

/**
 * The account opens the group and its members; the list shows them, unless
 * Core can't give the member list.
 */
const openGroup = async (members: Members) => {
  core.reticulumChat = members === 'panel';
  // Core's chat opens a private group only with its group key.
  core.isOpen = members !== 'panel';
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
  await waitFor(() => expect(chat.props?.isPrivate).toBe(!core.isOpen), {
    timeout: 5_000,
  });
  if (members === 'section') {
    await act(async () => {
      (chat.props?.onMembersClick as () => void)();
    });
  }
  if (members === 'window') {
    await act(async () => {
      (header.props?.setOpenManageMembers as (open: boolean) => void)(true);
    });
  }
  if (!core.failMembers) {
    await waitFor(() => expect(listed()).toHaveLength(3), { timeout: 5_000 });
  }
  return store;
};

/**
 * Hub is shown again: Group reads the open group's roles again, as it does
 * every minute while the chat shows. The list then shows the members in
 * their new order (the owner first, then the admins).
 */
const readAgain = async (listedAfter: string[]) => {
  await act(async () => {
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await waitFor(() => expect(listed()).toEqual(listedAfter), {
    timeout: 4_000,
  });
  await act(async () => undefined);
};

/** Times a read of the group's members and roles failed (Group logs each). */
const failedReads = () =>
  vi
    .mocked(console.error)
    .mock.calls.filter(([message]) =>
      String(message).startsWith('Failed to read the group members and roles')
    ).length;
/** Hub is shown again, and Group's read of the group fails in part. */
const readAgainFailing = async () => {
  const failed = failedReads();
  await act(async () => {
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await waitFor(() => expect(failedReads()).toBeGreaterThan(failed), {
    timeout: 4_000,
  });
  await act(async () => undefined);
};

const leaveGroupButton = () =>
  screen.queryByRole('button', { name: /leave_group/, hidden: true });
/** The owner's actions on a member, when they are open. */
const ownerActions = () =>
  screen.queryByRole('button', { name: /make_admin/, hidden: true });
/** A click on a member's row (a right-click in Q-Chat's members panel). */
const openActionsFor = async (members: Members, address: string) => {
  const row = screen.getByText(NAMES[address]);
  await act(async () => {
    if (members === 'panel') fireEvent.contextMenu(row);
    else fireEvent.click(row);
  });
};
/**
 * What the account is offered beside the owner's actions: in Q-Chat, the
 * chat's group menu (Update group to the owner, Leave group to others); on
 * Core's chat, the members' Leave group button (none for the owner).
 */
const expectOwnerOffers = (members: Members, isOwner: boolean) => {
  if (members === 'panel') {
    expect(chat.props?.isGroupOwner).toBe(isOwner);
    return;
  }
  expect(leaveGroupButton() === null).toBe(isOwner);
};
/** The admin space, opened: its owner options (a new group key). */
const expectAdminSpaceOwner = async (isOwner: boolean) => {
  await act(async () => {
    (chat.props?.onAdminsClick as () => void)();
  });
  expect(adminSpace.props?.isOwner).toBe(isOwner);
};

// Each test waits up to 5 s for the group to open and 4 s for each read: more
// than vitest's 5 s default on a slow PC.
describe(
  'Group: the owner changes while the group is open',
  { timeout: 30_000 },
  () => {
    beforeEach(() => {
      chat.props = null;
      chat.ownerFlags = [];
      header.props = null;
      adminSpace.props = null;
      tour.props = null;
      qchatTab.report = null;
      core.owner = ME;
      core.admins = [ME];
      core.isOpen = false;
      core.reticulumChat = true;
      core.propertiesRead = false;
      core.groupReads = 0;
      core.failMembers = false;
      core.failGroup = false;
      vi.clearAllMocks();
      vi.mocked(getGroupMembers).mockImplementation(async (groupId) => {
        if (groupId !== GROUP) return { error: 1, message: 'unavailable' };
        if (core.failMembers) throw new Error('unavailable');
        return membersAnswer();
      });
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
              ? async () => core.reticulumChat
              : prop === 'then'
                ? undefined
                : String(prop).startsWith('on')
                  ? () => () => undefined
                  : async () => ({ success: false }),
        }
      );
      global.fetch = vi.fn(async (url: string) => {
        const text = String(url);
        if (
          text.includes(`/groups/member/${ME}`) &&
          text.includes('adminOnly')
        ) {
          return new Response(
            JSON.stringify(
              core.admins.includes(ME)
                ? [{ groupId: GROUP, groupName: 'Five', isOpen: core.isOpen }]
                : []
            )
          );
        }
        if (text.includes(`/groups/member/${ME}`)) {
          const response = new Response(
            JSON.stringify([
              { groupId: GROUP, groupName: 'Five', isOpen: core.isOpen },
            ])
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
          core.groupReads += 1;
          if (core.failGroup) {
            return new Response('unavailable', { status: 503 });
          }
          return new Response(
            JSON.stringify({
              groupId: GROUP,
              groupName: 'Five',
              owner: core.owner,
              memberCount: 3,
              isOpen: core.isOpen,
            })
          );
        }
        if (text.endsWith(`/groups/${TOUR_GROUP}`)) {
          return new Response('unavailable', { status: 503 });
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

    it.each(MEMBERS)(
      "the old owner's Hub, members %s: the owner's actions go, Leave group comes",
      async (_where, members) => {
        await openGroup(members);
        expect(listed()).toEqual(['name-me', 'name-member', 'name-peer']);
        expectOwnerOffers(members, true);
        // The owner has a member's actions open when the change comes.
        await openActionsFor(members, MEMBER);
        expect(ownerActions()).not.toBeNull();

        handOver(PEER);
        await readAgain(['name-peer', 'name-me', 'name-member']);

        expect(ownerActions()).toBeNull();
        expectOwnerOffers(members, false);
        await openActionsFor(members, MEMBER);
        expect(ownerActions()).toBeNull();
        if (members === 'panel') {
          // Still an admin.
          expect(chat.props?.isReticulumChannelAdmin).toBe(true);
        } else {
          await expectAdminSpaceOwner(false);
        }
      }
    );

    it.each(MEMBERS)(
      "the new owner's Hub, members %s: the owner's actions come, Leave group goes",
      async (_where, members) => {
        core.owner = PEER;
        core.admins = [PEER];
        await openGroup(members);
        expect(listed()).toEqual(['name-peer', 'name-me', 'name-member']);
        expectOwnerOffers(members, false);
        await openActionsFor(members, MEMBER);
        expect(ownerActions()).toBeNull();

        handOver(ME);
        await readAgain(['name-me', 'name-peer', 'name-member']);

        expectOwnerOffers(members, true);
        await openActionsFor(members, MEMBER);
        expect(ownerActions()).not.toBeNull();
        if (members === 'panel') {
          expect(chat.props?.isReticulumChannelAdmin).toBe(true);
        } else {
          await expectAdminSpaceOwner(true);
        }
      }
    );

    it("opens the group again without the last visit's owner flag, also when Core can't give its details", async () => {
      const store = await openGroup('panel');
      expectOwnerOffers('panel', true);

      // The account goes to Find group. Meanwhile the group is handed over,
      // and Core can't give its details when it opens again.
      const closed = chat.ownerFlags.length;
      await act(async () => {
        executeEvent('open-group-discovery', {});
      });
      await waitFor(() => expect(store.get(selectedGroupIdAtom)).toBeFalsy(), {
        timeout: 4_000,
      });
      handOver(PEER);
      core.failGroup = true;
      const failed = failedReads();
      await act(async () => {
        await openQortalLink(`qortal://use-group/action-join/groupid-${GROUP}`);
      });
      await waitFor(() => expect(store.get(selectedGroupIdAtom)).toBe(GROUP), {
        timeout: 5_000,
      });
      await waitFor(() => expect(failedReads()).toBeGreaterThan(failed), {
        timeout: 4_000,
      });
      await act(async () => undefined);

      // Never the owner since the group closed: not on this visit before
      // Core answered, nor after it failed.
      const since = chat.ownerFlags.slice(closed);
      expect(since.some(([group]) => group === GROUP)).toBe(true);
      expect(since.filter(([, isOwner]) => isOwner)).toEqual([]);
      expect(chat.props?.isGroupOwner).toBe(false);
      await openActionsFor('panel', MEMBER);
      expect(ownerActions()).toBeNull();
    });

    it("keeps the owner's actions closed when the account owns the group again", async () => {
      await openGroup('section');
      await openActionsFor('section', MEMBER);
      expect(ownerActions()).not.toBeNull();

      handOver(PEER);
      await readAgain(['name-peer', 'name-me', 'name-member']);
      expect(ownerActions()).toBeNull();

      // The new owner hands the group back: nothing opens by itself.
      handOver(ME);
      await readAgain(['name-me', 'name-peer', 'name-member']);
      expect(leaveGroupButton()).toBeNull();
      expect(ownerActions()).toBeNull();
      await openActionsFor('section', MEMBER);
      expect(ownerActions()).not.toBeNull();
    });

    it.each(MEMBERS)(
      "the owner's Hub, members %s: still the owner when Core can't give the member list",
      async (_where, members) => {
        // Core names the account as the owner, but its member list fails (the
        // heavier read, as on a big group).
        core.failMembers = true;
        await openGroup(members);
        if (members === 'panel') {
          await waitFor(() => expect(chat.props?.isGroupOwner).toBe(true), {
            timeout: 4_000,
          });
        } else {
          // The members show without Leave group, which Core refuses from
          // the owner, and the admin space has its owner options.
          expect(screen.getByText(/join_link/)).toBeTruthy();
          await waitFor(() => expect(leaveGroupButton()).toBeNull(), {
            timeout: 4_000,
          });
          await expectAdminSpaceOwner(true);
        }
        expect(listed()).toEqual([]);
      }
    );

    it.each(MEMBERS)(
      "the owner's Hub, members %s: still the owner when a later read can't give the group's details",
      async (_where, members) => {
        await openGroup(members);
        expectOwnerOffers(members, true);

        // The member list comes, the group's details don't: the owner Core
        // named last stays, never "not the owner" from nothing.
        core.failGroup = true;
        await readAgainFailing();
        expectOwnerOffers(members, true);
        await openActionsFor(members, MEMBER);
        expect(ownerActions()).not.toBeNull();
      }
    );

    it("gives the new owner the owner's flag, actions and channel management while the member list fails", async () => {
      core.owner = PEER;
      core.admins = [PEER];
      await openGroup('panel');
      expect(chat.props?.isGroupOwner).toBe(false);
      expect(chat.props?.isReticulumChannelAdmin).toBe(false);
      await openActionsFor('panel', MEMBER);
      expect(ownerActions()).toBeNull();

      // The group is handed to the account. Core gives the group's details
      // but not its member list, so the list stays as Core last gave it.
      handOver(ME);
      core.failMembers = true;
      await readAgainFailing();
      await waitFor(() => expect(chat.props?.isGroupOwner).toBe(true), {
        timeout: 4_000,
      });
      expect(chat.props?.isReticulumChannelAdmin).toBe(true);
      expect(listed()).toEqual(['name-peer', 'name-me', 'name-member']);
      await openActionsFor('panel', MEMBER);
      expect(ownerActions()).not.toBeNull();
    });

    it("hands a group opened from Hub's tour none of the last group's owner flags, also from a late answer", async () => {
      await openGroup('panel');
      expect(chat.props?.isGroupOwner).toBe(true);

      // A read of the group starts, and is slow.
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
      // Hub's tour opens the Qortal project's group; Core can't be read for it.
      const switched = chat.ownerFlags.length;
      await act(async () => {
        await (tour.props?.openQortalProject as () => Promise<unknown>)();
      });
      await waitFor(() => expect(chat.props?.selectedGroup).toBe(TOUR_GROUP), {
        timeout: 5_000,
      });
      await act(async () => undefined);
      expect(chat.props?.isGroupOwner).toBe(false);
      // Not on the first render of the tour's group either.
      expect(
        chat.ownerFlags
          .slice(switched)
          .filter(([group, isOwner]) => group === TOUR_GROUP && isOwner)
      ).toEqual([]);

      await act(async () => {
        release();
      });
      await act(async () => undefined);
      expect(chat.props?.isGroupOwner).toBe(false);
      expect(listed()).toEqual([]);
    });

    it("reads the group's details only with its members, and looks up no name for its owner", async () => {
      core.owner = PEER;
      core.admins = [PEER];
      await openGroup('panel');
      handOver(ME);
      await readAgain(['name-me', 'name-peer', 'name-member']);

      const memberReads = vi
        .mocked(getGroupMembers)
        .mock.calls.filter(([groupId]) => groupId === GROUP).length;
      expect(memberReads).toBeGreaterThan(1);
      expect(core.groupReads).toBe(memberReads);
      expect(vi.mocked(getNameInfo)).not.toHaveBeenCalledWith(PEER);
      expect(vi.mocked(getNameInfo)).not.toHaveBeenCalledWith(ME);
    });
  }
);
