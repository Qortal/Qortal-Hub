import { createContext, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, waitFor } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { createStore, Provider } from 'jotai';
import i18n from 'i18next';
import { I18nextProvider } from 'react-i18next';

// Group draws the whole signed-in window. Everything it only draws is left
// out here; its own handlers, its member list and the event bus are real.
const { none, wrap, mocks, widget } = vi.hoisted(() => ({
  none: () => null,
  wrap: ({ children }: { children?: ReactNode }) => children ?? null,
  mocks: {
    admins: vi.fn(),
    latest: vi.fn(),
    decrypt: vi.fn(),
  },
  widget: { getSecretKeyForGroup: null as null | ((group: unknown) => any) },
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
  getGroupAdmins: mocks.admins,
  getGroupAdminsAddress: vi.fn(async () => []),
  getGroupMembers: vi.fn(async () => ({})),
  getNameInfo: vi.fn(async () => ''),
  getNames: vi.fn(async () => []),
  getNamesForAdmins: vi.fn(async () => []),
  getPublishesFromAdmins: mocks.latest,
}));
vi.mock('./groupDataPublishes', () => ({
  addDataPublishesFunc: vi.fn(),
  decryptResource: mocks.decrypt,
  getDataPublishesFunc: vi.fn(),
}));
vi.mock('./groupQueues', () => ({
  requestQueueAdminMemberNames: { enqueue: vi.fn() },
  requestQueueMemberNames: { enqueue: vi.fn() },
}));
// A key file's contents stand for the key in it: decrypting and decoding pass
// the text through, and the decoded text names the key.
vi.mock('../../qdn/encryption/group-encryption', () => ({
  base64ToUint8Array: (data: string) => data,
}));
vi.mock('../../encryption/encryption', () => ({
  uint8ArrayToObject: (data: string) => ({ '1': { messageKey: data } }),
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
// The chat widget gets the group key through Group's getSecretKeyForGroup.
vi.mock('./GlobalChatWidget', () => ({
  GlobalChatWidget: (props: {
    getSecretKeyForGroup: (group: unknown) => any;
  }) => {
    widget.getSecretKeyForGroup = props.getSecretKeyForGroup;
    return null;
  },
}));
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

import { lightTheme } from '../../styles/theme-light';
import { Group } from './Group';

i18n.init({ lng: 'en', fallbackLng: 'en', resources: { en: { core: {} } } });

const ME = 'QtestAddressOfTheSignedInAccount00';
const GROUP = { groupId: '5' };
const IDENTIFIER = 'symmetric-qchat-group-5';
const keyFile = (name: string) => ({
  name,
  identifier: IDENTIFIER,
  created: 1,
});

// What Hub stored after an earlier search: the key file's contents, the file
// and the admin names the search was made with.
let stored: unknown;

const renderHub = () =>
  render(
    <Provider store={createStore()}>
      <ThemeProvider theme={lightTheme}>
        <I18nextProvider i18n={i18n}>
          <Group
            desktopViewMode="home"
            myAddress={ME}
            setDesktopViewMode={vi.fn()}
          />
        </I18nextProvider>
      </ThemeProvider>
    </Provider>
  );

const widgetKey = async () => {
  renderHub();
  await waitFor(() =>
    expect(widget.getSecretKeyForGroup).toBeTypeOf('function')
  );
  return widget.getSecretKeyForGroup(GROUP);
};

const keyFileReads = () =>
  vi
    .mocked(global.fetch)
    .mock.calls.map(([url]) => String(url))
    .filter((url) => url.includes('/arbitrary/DOCUMENT_PRIVATE/'));

describe("the chat widget's stored group key", () => {
  beforeEach(() => {
    widget.getSecretKeyForGroup = null;
    stored = null;
    (window as unknown as { sendMessage: unknown }).sendMessage = vi.fn(
      async (action: string) => (action === 'getGroupDataSingle' ? stored : {})
    );
    mocks.admins.mockReset().mockResolvedValue({
      names: ['Alice'],
      addresses: ['QAlice'],
      both: [{ name: 'Alice', address: 'QAlice' }],
    });
    mocks.latest.mockReset().mockResolvedValue(keyFile('Alice'));
    mocks.decrypt
      .mockReset()
      .mockImplementation(async (data: string) => ({ data }));
    global.fetch = vi.fn(async (url: string) =>
      String(url).includes('/arbitrary/DOCUMENT_PRIVATE/Alice/')
        ? new Response('key-from-alice')
        : new Response(JSON.stringify([]))
    ) as unknown as typeof fetch;
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('is used when an admin it was searched with published it', async () => {
    stored = {
      secretKeyData: 'stored-key',
      secretKeyResource: keyFile('Alice'),
      admins: { names: ['Alice'], addresses: ['QAlice'] },
    };
    await expect(widgetKey()).resolves.toEqual({
      '1': { messageKey: 'stored-key' },
    });
    expect(keyFileReads()).toEqual([]);
  });

  it("is searched for again when its file came from a name that only starts with an admin's name", async () => {
    stored = {
      secretKeyData: 'stored-key',
      secretKeyResource: keyFile('Alice2'),
      admins: { names: ['Alice'], addresses: ['QAlice'] },
    };
    await expect(widgetKey()).resolves.toEqual({
      '1': { messageKey: 'key-from-alice' },
    });
    expect(mocks.latest).toHaveBeenCalledWith(['Alice'], '5');
    expect(keyFileReads()).toEqual([
      `http://node/arbitrary/DOCUMENT_PRIVATE/Alice/${IDENTIFIER}?encoding=base64&rebuild=true`,
    ]);
  });

  it("reads a key file under its publisher's name, encoded for the URL", async () => {
    const name = 'Ali ce+/?#';
    mocks.admins.mockResolvedValue({
      names: [name],
      addresses: ['QAlice'],
      both: [{ name, address: 'QAlice' }],
    });
    mocks.latest.mockResolvedValue(keyFile(name));
    stored = null;
    await widgetKey();
    expect(keyFileReads()).toEqual([
      `http://node/arbitrary/DOCUMENT_PRIVATE/${encodeURIComponent(name)}/${IDENTIFIER}?encoding=base64&rebuild=true`,
    ]);
  });

  it('is searched for again when it was stored without its file or admin names', async () => {
    stored = { secretKeyData: 'stored-key' };
    await expect(widgetKey()).resolves.toEqual({
      '1': { messageKey: 'key-from-alice' },
    });
  });
});
