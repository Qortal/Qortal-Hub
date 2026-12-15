import { createContext, type ReactNode } from 'react';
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

// Group draws the whole signed-in window. Everything it only draws is left
// out here; its own handlers, its member list and the event bus are real. The
// chat records what Group hands it, and the key loader what Group asks of it.
const { none, wrap, chat, keys, prompt } = vi.hoisted(() => ({
  none: () => null,
  wrap: ({ children }: { children?: ReactNode }) => children ?? null,
  chat: { props: null as null | Record<string, unknown> },
  prompt: { props: null as null | Record<string, unknown> },
  keys: {
    props: null as null | Record<string, unknown>,
    reload: vi.fn(),
  },
}));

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
vi.mock('./useGroupE2eKeyLoader', () => ({
  useGroupE2eKeyLoader: (props: Record<string, unknown>) => {
    keys.props = props;
    return { reload: keys.reload };
  },
}));
vi.mock('./GroupKeyPrompt.tsx', () => ({
  GroupKeyPrompt: (props: Record<string, unknown>) => {
    prompt.props = props;
    return null;
  },
}));
vi.mock('./groupApi', () => {
  const getGroupAdmins = vi.fn(async (_groupId?: number) => ({
    names: ['Admin One'],
    addresses: ['QadminOne'],
    both: [{ name: 'Admin One', address: 'QadminOne' }],
  }));
  return {
    getAllPublishesFromAdmins: vi.fn(async () => []),
    getGroupAdmins,
    getGroupAdminsAddress: vi.fn(async () => []),
    // Core's member list marks the admins too (the open group reads its admins
    // from it); here they are the same ones getGroupAdmins gives.
    getGroupMembers: vi.fn(async (groupId: number) => {
      const admins = await getGroupAdmins(groupId);
      return {
        memberCount: admins.addresses.length,
        members: admins.addresses.map((address: string) => ({
          member: address,
          isAdmin: true,
          primaryName: admins.both.find(
            (entry: { address: string }) => entry.address === address
          )?.name,
        })),
      };
    }),
    getNameInfo: vi.fn(async () => ''),
    getNames: vi.fn(async () => []),
    getNamesForAdmins: vi.fn(async () => []),
    getPublishesFromAdmins: vi.fn(async () => []),
  };
});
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
  AppsDesktop: (props: { renderInternalTab: (tab: unknown) => ReactNode }) =>
    props.renderInternalTab({
      hide: false,
      isSelected: true,
      tab: { internal: 'q-chat' },
    }),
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
vi.mock('./ManageMembers', () => ({ ManageMembers: none }));
vi.mock('./BlockedUsersModal', () => ({ BlockedUsersModal: none }));
vi.mock('../QortalLand/QortalLand', () => ({ QortalLand: none }));

import { memberGroupsAtom, selectedGroupIdAtom } from '../../atoms/global';
import { groupE2eKeyStatesAtom } from '../../atoms/groupE2eKeys';
import { lightTheme } from '../../styles/theme-light';
import { openQortalLink } from '../../utils/qortalLink/openQortalLink';
import { JoinGroup } from '../GlobalActions/JoinGroup';
import { decideGroupSend } from '../Chat/groupE2eSendPolicy';
import { Group } from './Group';
import { getGroupAdmins, getPublishesFromAdmins } from './groupApi';

i18n.init({ lng: 'en', fallbackLng: 'en', resources: { en: { core: {} } } });

const ME = 'QtestAddressOfTheSignedInAccount00';
const GROUP = 5;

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

// The account is in one private group (Core says it isn't open), not as an
// admin, and opens it.
const openPrivateGroup = async () => {
  const store = renderHub();
  await receiveGroups([{ groupId: GROUP, groupName: 'Five', timestamp: 1 }]);
  await waitFor(() =>
    expect(keys.props?.groups).toEqual([{ groupId: GROUP, isAdmin: false }])
  );
  await act(async () => {
    await openQortalLink(`qortal://use-group/action-join/groupid-${GROUP}`);
  });
  await waitFor(() => expect(store.get(selectedGroupIdAtom)).toBe(GROUP), {
    timeout: 3_000,
  });
  await waitFor(() => expect(chat.props?.isPrivate).toBe(true));
  return store;
};

const setKeyState = (store: ReturnType<typeof createStore>, g: unknown) =>
  act(async () => {
    store.set(groupE2eKeyStatesAtom, {
      account: ME,
      states: { [String(GROUP)]: { g } } as never,
    });
  });

describe("a private group's keys in Reticulum chat", () => {
  beforeEach(() => {
    chat.props = null;
    keys.props = null;
    prompt.props = null;
    vi.mocked(getGroupAdmins).mockResolvedValue({
      names: ['Admin One'],
      addresses: ['QadminOne'],
      both: [{ name: 'Admin One', address: 'QadminOne' }],
    });
    keys.reload.mockReset();
    (window as unknown as { sendMessage: unknown }).sendMessage = vi.fn(
      async () => ({})
    );
    // Reticulum chat is on. Every other call into main answers nothing, and
    // a subscription gives back its unsubscribe.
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
    global.fetch = vi.fn(async (url: string) =>
      String(url).endsWith(`/groups/${GROUP}`)
        ? new Response(
            JSON.stringify({
              groupId: GROUP,
              owner: 'QadminOne',
              isOpen: false,
            })
          )
        : String(url).includes(`/groups/member/${ME}`) &&
            !String(url).includes('adminOnly')
          ? new Response(
              JSON.stringify([
                { groupId: GROUP, groupName: 'Five', isOpen: false },
              ])
            )
          : new Response(JSON.stringify([]))
    ) as unknown as typeof fetch;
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

  it('loads them for the signed-in account', async () => {
    await openPrivateGroup();
    expect(keys.props).toMatchObject({ account: ME, locked: false });
  });

  it("hands the chat the group's key state", async () => {
    const store = await openPrivateGroup();
    await setKeyState(store, { state: 'not_covered', marked: false });
    await waitFor(() =>
      expect(chat.props?.groupKeyState).toEqual({
        g: { state: 'not_covered', marked: false },
      })
    );
  });

  it.each([
    ['a member not in the key file', 'not_covered'],
    ['a member of a group without a key', 'no_key'],
  ] as const)(
    'leaves %s reading and writing as before: no old key panel, no key from the old loader',
    async (_, state) => {
      const store = await openPrivateGroup();
      await setKeyState(store, { state, marked: false });
      await waitFor(() =>
        expect(chat.props?.groupKeyState).toEqual({
          g: { state, marked: false },
        })
      );
      expect(chat.props?.secretKey).toBeNull();
      expect(chat.props?.triedToFetchSecretKey).toBe(true);
      await expect(
        (chat.props?.getSecretKey as () => Promise<unknown>)()
      ).resolves.toBeNull();
      expect(screen.queryByText(/not_part_group/)).toBeNull();
      expect(screen.queryByText(/only_encrypted/)).toBeNull();
      expect(screen.queryByRole('status')).toBeNull();
    }
  );

  it.each([
    ["couldn't be checked", { errorReason: 'network', envelopeStored: true }],
    ['has no key file', { errorReason: 'no_file', envelopeStored: true }],
    [
      "has no key file, recorded only from a key (doesn't encrypt with the switch off)",
      { errorReason: 'no_file', envelopeStored: false },
    ],
  ])(
    "leaves a group's key that %s to the chat's composer notice: no bar above the chat, and the chat's Retry loads the keys again",
    async (_, over) => {
      const store = await openPrivateGroup();
      await setKeyState(store, { state: 'error', marked: true, ...over });
      await waitFor(() =>
        expect(chat.props?.groupKeyState).toMatchObject({
          g: { state: 'error', ...over },
        })
      );
      // The chat's composer notice says it once (with Retry), and only
      // where a send would wait: nothing else is drawn above the chat.
      expect(screen.queryByRole('status')).toBeNull();
      expect(screen.queryByText(/check_failed/)).toBeNull();
      (chat.props?.onRetryGroupKeys as () => void)();
      expect(keys.reload).toHaveBeenCalledWith(GROUP);
    }
  );

  it("says nothing about a failed check in a group that doesn't encrypt", async () => {
    const store = await openPrivateGroup();
    await setKeyState(store, {
      state: 'error',
      errorReason: 'no_admin_names',
      marked: false,
    });
    await waitFor(() => expect(chat.props?.groupKeyState).toBeTruthy());
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('doesn\'t say "couldn\'t check" when the search found no key file in a group that encrypts', async () => {
    const store = await openPrivateGroup();
    await setKeyState(store, {
      state: 'error',
      errorReason: 'no_file',
      marked: true,
    });
    await waitFor(() =>
      expect(chat.props?.groupKeyState).toEqual({
        g: { state: 'error', errorReason: 'no_file', marked: true },
      })
    );
    expect(screen.queryByText(/check_failed/)).toBeNull();
    expect(screen.queryByRole('button', { name: /retry/i })).toBeNull();
  });

  it("knows the group is private when Core's answer comes after it was opened", async () => {
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const answer = global.fetch;
    global.fetch = vi.fn(async (url: string) => {
      if (
        String(url).includes(`/groups/member/${ME}`) &&
        !String(url).includes('adminOnly')
      )
        await held;
      return answer(url);
    }) as unknown as typeof fetch;
    const store = renderHub();
    await receiveGroups([{ groupId: GROUP, groupName: 'Five', timestamp: 1 }]);
    await act(async () => {
      await openQortalLink(`qortal://use-group/action-join/groupid-${GROUP}`);
    });
    await waitFor(() => expect(store.get(selectedGroupIdAtom)).toBe(GROUP), {
      timeout: 3_000,
    });
    await waitFor(() => expect(chat.props).toBeTruthy());
    expect(chat.props?.isPrivate).toBeNull();
    await act(async () => {
      release();
    });
    await waitFor(() => expect(chat.props?.isPrivate).toBe(true));
  });

  it("hands the chat the group's record while its privacy isn't known yet: a group whose sealed events were stored here waits, never plain", async () => {
    const answer = global.fetch;
    // Core's list of the account's groups doesn't come.
    global.fetch = vi.fn(async (url: string) =>
      String(url).includes(`/groups/member/${ME}`) &&
      !String(url).includes('adminOnly')
        ? new Response('no', { status: 503 })
        : answer(url)
    ) as unknown as typeof fetch;
    const store = renderHub();
    await receiveGroups([{ groupId: GROUP, groupName: 'Five', timestamp: 1 }]);
    await act(async () => {
      await openQortalLink(`qortal://use-group/action-join/groupid-${GROUP}`);
    });
    await waitFor(() => expect(store.get(selectedGroupIdAtom)).toBe(GROUP), {
      timeout: 3_000,
    });
    await waitFor(() => expect(chat.props).toBeTruthy());
    // No private group is known, so no key list loads: only the record.
    expect(keys.props?.groups).toEqual([]);
    const record = {
      state: 'loading',
      recordOnly: true,
      marked: true,
      envelopeStored: true,
    };
    await setKeyState(store, record);
    await waitFor(() =>
      expect(chat.props?.groupKeyState).toEqual({ g: record })
    );
    expect(chat.props?.isPrivate).toBeNull();
    // What the chat decides with it (the send switch off, as shipped).
    expect(
      decideGroupSend({
        sendSwitchOn: false,
        isPrivate: chat.props?.isPrivate as null,
        keyState: chat.props?.groupKeyState as never,
        wantScope: 'g',
        account: ME,
        groupId: GROUP,
        locked: false,
        now: Date.now(),
      })
    ).toEqual({ mode: 'wait', reason: 'privacy_unknown' });
  });

  it("ignores another account's key states", async () => {
    const store = await openPrivateGroup();
    await act(async () => {
      store.set(groupE2eKeyStatesAtom, {
        account: 'QsomeoneElse',
        states: {
          [String(GROUP)]: { g: { state: 'error', marked: true } },
        } as never,
      });
    });
    expect(chat.props?.groupKeyState).toBeNull();
    expect(screen.queryByRole('status')).toBeNull();
  });

  it("shows an admin the key prompt in the group's chat, with the group's key state", async () => {
    vi.mocked(getGroupAdmins).mockResolvedValue({
      names: ['Me'],
      addresses: [ME],
      both: [{ name: 'Me', address: ME }],
    });
    const store = await openPrivateGroup();
    const g = {
      state: 'covered',
      recipients: [ME],
      currentKeyNumber: 2,
      marked: true,
    };
    await setKeyState(store, g);
    await waitFor(() =>
      expect(prompt.props).toMatchObject({
        groupId: GROUP,
        myAddress: ME,
        keyState: { g },
      })
    );
  });

  it("reads the group key file with Reticulum chat off under its publisher's name, encoded for the URL", async () => {
    const name = 'Admin One+/?#';
    vi.mocked(getGroupAdmins).mockResolvedValue({
      names: [name],
      addresses: ['QadminOne'],
      both: [{ name, address: 'QadminOne' }],
    });
    vi.mocked(getPublishesFromAdmins).mockResolvedValue({
      name,
      identifier: 'symmetric-qchat-group-5',
      created: 1,
    } as never);
    const chatOff = new Proxy(
      {},
      {
        get: (_target, prop) =>
          prop === 'isEnabled'
            ? async () => false
            : prop === 'then'
              ? undefined
              : String(prop).startsWith('on')
                ? () => () => undefined
                : async () => ({ success: false }),
      }
    );
    (window as unknown as Record<string, unknown>).reticulumChat = chatOff;
    const store = renderHub();
    await receiveGroups([{ groupId: GROUP, groupName: 'Five', timestamp: 1 }]);
    await act(async () => {
      await openQortalLink(`qortal://use-group/action-join/groupid-${GROUP}`);
    });
    await waitFor(() => expect(store.get(selectedGroupIdAtom)).toBe(GROUP), {
      timeout: 3_000,
    });
    const keyFileUrl = `http://node/arbitrary/DOCUMENT_PRIVATE/${encodeURIComponent(name)}/symmetric-qchat-group-5?encoding=base64&rebuild=true`;
    await waitFor(
      () =>
        expect(
          vi.mocked(global.fetch).mock.calls.map(([url]) => String(url))
        ).toContain(keyFileUrl),
      { timeout: 3_000 }
    );
  });

  it("stops treating the account as the open group's admin as soon as the list of groups it administers drops the group, and reads the group's admins again", async () => {
    // Core says the account administers the group, in both lists.
    let adminGroups: unknown[] = [{ groupId: GROUP, groupName: 'Five' }];
    const answer = global.fetch;
    global.fetch = vi.fn(async (url: string) =>
      String(url).includes(`/groups/member/${ME}?adminOnly=true`)
        ? new Response(JSON.stringify(adminGroups))
        : answer(url)
    ) as unknown as typeof fetch;
    vi.mocked(getGroupAdmins).mockResolvedValue({
      names: ['Me', 'Admin One'],
      addresses: [ME, 'QadminOne'],
      both: [
        { name: 'Me', address: ME },
        { name: 'Admin One', address: 'QadminOne' },
      ],
    });
    const store = renderHub();
    const groups = [{ groupId: GROUP, groupName: 'Five', timestamp: 1 }];
    await receiveGroups(groups);
    await waitFor(() =>
      expect(keys.props?.groups).toEqual([{ groupId: GROUP, isAdmin: true }])
    );
    await act(async () => {
      await openQortalLink(`qortal://use-group/action-join/groupid-${GROUP}`);
    });
    await waitFor(() => expect(store.get(selectedGroupIdAtom)).toBe(GROUP), {
      timeout: 3_000,
    });
    await waitFor(() => expect(chat.props?.isPrivate).toBe(true));
    await waitFor(() => expect(chat.props?.isReticulumChannelAdmin).toBe(true));
    const readsBefore = vi.mocked(getGroupAdmins).mock.calls.length;

    // Demoted while the group stays open. The group's admin list, read
    // again, doesn't come back yet: the list of admin groups is enough.
    adminGroups = [];
    vi.mocked(getGroupAdmins).mockImplementation(() => new Promise(() => {}));
    await receiveGroups([...groups]);
    await waitFor(() =>
      expect(keys.props?.groups).toEqual([{ groupId: GROUP, isAdmin: false }])
    );
    await waitFor(() =>
      expect(chat.props?.isReticulumChannelAdmin).toBe(false)
    );
    expect(chat.props?.adminsWithNames).toEqual([
      { name: 'Admin One', address: 'QadminOne' },
    ]);
    expect(
      vi.mocked(getGroupAdmins).mock.calls.slice(readsBefore)
    ).toContainEqual([GROUP]);
  });

  it("shows no key prompt to a member who isn't an admin", async () => {
    const store = await openPrivateGroup();
    await setKeyState(store, { state: 'covered', marked: true });
    await waitFor(() => expect(chat.props?.groupKeyState).toBeTruthy());
    expect(prompt.props).toBeNull();
  });

  // Main takes the account's admin status from the list of groups it
  // administers, read every few minutes. A member just made an admin
  // shouldn't wait for that read.
  describe('when the account may just have been made an admin', () => {
    const OTHER = 'QanotherAccountSignedInLater000000';
    const main = (overrides: Record<string, unknown>) => {
      (window as unknown as Record<string, unknown>).reticulumChat = new Proxy(
        {},
        {
          get: (_target, prop) =>
            prop in overrides
              ? overrides[prop as string]
              : prop === 'isEnabled'
                ? async () => true
                : prop === 'then'
                  ? undefined
                  : String(prop).startsWith('on')
                    ? () => () => undefined
                    : async () => ({ success: false }),
        }
      );
    };
    const adminGroupReads = (account = ME) =>
      vi
        .mocked(global.fetch)
        .mock.calls.filter(([url]) =>
          String(url).includes(`/groups/member/${account}?adminOnly=true`)
        ).length;
    const answerAdminGroups = (groups: () => unknown[]) => {
      const answer = global.fetch;
      global.fetch = vi.fn(async (url: string) =>
        String(url).includes('?adminOnly=true')
          ? new Response(JSON.stringify(groups()))
          : answer(url)
      ) as unknown as typeof fetch;
    };
    const adminsWithMe = {
      names: ['Me', 'Admin One'],
      addresses: [ME, 'QadminOne'],
      both: [
        { name: 'Me', address: ME },
        { name: 'Admin One', address: 'QadminOne' },
      ],
    };

    it("hands main the account as the group's admin as soon as the group's admin list has it, not at the next regular read", async () => {
      const memberships: unknown[] = [];
      main({
        setLocalGroupMemberships: async (list: unknown) => {
          memberships.push(list);
          return { success: true };
        },
      });
      let adminGroups: unknown[] = [];
      answerAdminGroups(() => adminGroups);
      vi.mocked(getGroupAdmins).mockResolvedValue(adminsWithMe);
      const store = renderHub();
      await receiveGroups([
        { groupId: GROUP, groupName: 'Five', timestamp: 1 },
      ]);
      await waitFor(() =>
        expect(memberships[memberships.length - 1]).toEqual([
          expect.objectContaining({ groupId: GROUP, isAdmin: false }),
        ])
      );
      // Made an admin since that read: Core's lists say so now.
      adminGroups = [{ groupId: GROUP, groupName: 'Five' }];
      const readsBefore = adminGroupReads();
      await act(async () => {
        await openQortalLink(`qortal://use-group/action-join/groupid-${GROUP}`);
      });
      await waitFor(() => expect(store.get(selectedGroupIdAtom)).toBe(GROUP), {
        timeout: 3_000,
      });
      await waitFor(
        () =>
          expect(memberships[memberships.length - 1]).toEqual([
            expect.objectContaining({ groupId: GROUP, isAdmin: true }),
          ]),
        { timeout: 3_000 }
      );
      expect(adminGroupReads()).toBe(readsBefore + 1);
    });

    it('reads them again when main asks, for the signed-in account only, at most once in 30 s for a group', async () => {
      type Ask = { groupId: number; account: string };
      const subscribed: { listener: ((ask: Ask) => void) | null } = {
        listener: null,
      };
      const stale = (ask: Ask) => subscribed.listener?.(ask);
      main({
        onAdminGroupsStale: (listener: (ask: Ask) => void) => {
          subscribed.listener = listener;
          return () => {
            subscribed.listener = null;
          };
        },
      });
      await openPrivateGroup();
      await waitFor(() => expect(subscribed.listener).toBeTruthy());
      const readsBefore = adminGroupReads();
      act(() => stale({ groupId: GROUP, account: OTHER }));
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(adminGroupReads()).toBe(readsBefore);
      act(() => stale({ groupId: GROUP, account: ME }));
      await waitFor(() => expect(adminGroupReads()).toBe(readsBefore + 1));
      act(() => stale({ groupId: GROUP, account: ME }));
      act(() => stale({ groupId: GROUP, account: ME }));
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(adminGroupReads()).toBe(readsBefore + 1);
    });

    it('reads them again when the window gets focus and the last read is a minute old', async () => {
      await openPrivateGroup();
      const readsBefore = adminGroupReads();
      act(() => {
        window.dispatchEvent(new Event('focus'));
      });
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(adminGroupReads()).toBe(readsBefore);
      const realNow = Date.now.bind(Date);
      vi.spyOn(Date, 'now').mockImplementation(() => realNow() + 61_000);
      act(() => {
        window.dispatchEvent(new Event('focus'));
      });
      await waitFor(() => expect(adminGroupReads()).toBe(readsBefore + 1));
    });

    it('never lets an older read of them overwrite the answer of a newer one', async () => {
      type Ask = { groupId: number; account: string };
      const subscribed: { listener: ((ask: Ask) => void) | null } = {
        listener: null,
      };
      const memberships: unknown[] = [];
      main({
        setLocalGroupMemberships: async (list: unknown) => {
          memberships.push(list);
          return { success: true };
        },
        onAdminGroupsStale: (listener: (ask: Ask) => void) => {
          subscribed.listener = listener;
          return () => {
            subscribed.listener = null;
          };
        },
      });
      await openPrivateGroup();
      await waitFor(() => expect(subscribed.listener).toBeTruthy());
      // Two reads in flight: the older one is answered last.
      const answers: Array<(groups: unknown[]) => void> = [];
      const answer = global.fetch;
      global.fetch = vi.fn(async (url: string) =>
        String(url).includes('?adminOnly=true')
          ? new Promise<Response>((resolve) => {
              answers.push((groups) =>
                resolve(new Response(JSON.stringify(groups)))
              );
            })
          : answer(url)
      ) as unknown as typeof fetch;
      act(() => subscribed.listener?.({ groupId: GROUP, account: ME }));
      await waitFor(() => expect(answers).toHaveLength(1));
      const realNow = Date.now.bind(Date);
      vi.spyOn(Date, 'now').mockImplementation(() => realNow() + 61_000);
      act(() => {
        window.dispatchEvent(new Event('focus'));
      });
      await waitFor(() => expect(answers).toHaveLength(2));
      const newer = [{ groupId: GROUP, groupName: 'Five' }];
      await act(async () => {
        answers[1](newer);
      });
      await waitFor(() =>
        expect(memberships[memberships.length - 1]).toEqual([
          expect.objectContaining({ groupId: GROUP, isAdmin: true }),
        ])
      );
      await act(async () => {
        answers[0]([]);
      });
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(memberships[memberships.length - 1]).toEqual([
        expect.objectContaining({ groupId: GROUP, isAdmin: true }),
      ]);
    });

    it("doesn't read them for an account no longer signed in when the group's admin list comes late", async () => {
      let release: (admins: typeof adminsWithMe) => void = () => undefined;
      vi.mocked(getGroupAdmins).mockImplementation(
        () =>
          new Promise((resolve) => {
            release = resolve;
          })
      );
      const store = createStore();
      const hubFor = (account: string) => (
        <Provider store={store}>
          <ThemeProvider theme={lightTheme}>
            <I18nextProvider i18n={i18n}>
              <Group
                desktopViewMode="apps"
                myAddress={account}
                setDesktopViewMode={vi.fn()}
              />
              <JoinGroup />
            </I18nextProvider>
          </ThemeProvider>
        </Provider>
      );
      const view = render(hubFor(ME));
      await receiveGroups([
        { groupId: GROUP, groupName: 'Five', timestamp: 1 },
      ]);
      await waitFor(() =>
        expect(keys.props?.groups).toEqual([{ groupId: GROUP, isAdmin: false }])
      );
      await act(async () => {
        await openQortalLink(`qortal://use-group/action-join/groupid-${GROUP}`);
      });
      await waitFor(() =>
        expect(vi.mocked(getGroupAdmins).mock.calls.length).toBeGreaterThan(0)
      );
      // Another account signs in; then the group's admin list (with the
      // first account in it) comes.
      view.rerender(hubFor(OTHER));
      await new Promise((resolve) => setTimeout(resolve, 100));
      const readsBefore = adminGroupReads();
      await act(async () => {
        release(adminsWithMe);
      });
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(adminGroupReads()).toBe(readsBefore);
    });
  });
});
