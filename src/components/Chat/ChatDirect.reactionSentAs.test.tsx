import { createHash } from 'node:crypto';
import { createContext } from 'react';
import { ThemeProvider } from '@mui/material/styles';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
// Initialises the shared i18n instance so useTranslation resolves real strings.
import '../../i18n/i18n';
import { userInfoAtom } from '../../atoms/global';
import { darkTheme } from '../../styles/theme-dark';
import {
  chooseName,
  rememberAccountNames,
  resetChosenNameMemory,
} from '../../utils/chosenName';
import { resetSentAsNameCache } from './sentAsName';

// A reaction in a Reticulum DM, from the quick reaction button to the list of
// who reacted: ChatDirect sends it and draws its messages with MessageItem.
// The list draws only the messages and their reactions.

const { ME, PEER } = vi.hoisted(() => ({
  ME: 'QReactorAddress0000000000000000000',
  PEER: 'QPeerAddress0000000000000000000000',
}));

function none() {
  return null;
}

const chain: any = {
  focus: () => chain,
  clearContent: () => chain,
  insertContent: () => chain,
  run: () => true,
};
const fakeEditor = {
  getHTML: () => '<p></p>',
  on: () => undefined,
  off: () => undefined,
  chain: () => chain,
  // Each DM's draft goes into the composer when it opens.
  commands: { setContent: () => true, clearContent: () => true },
};

vi.mock('../../App', () => ({
  getBaseApiReact: () => 'http://node.test',
  getBaseApiReactSocket: () => 'ws://node.test',
  pauseAllQueues: vi.fn(),
  resumeAllQueues: vi.fn(),
  QORTAL_APP_CONTEXT: createContext({
    getIndividualUserInfo: vi.fn(async () => null),
    show: vi.fn(),
  }),
}));
vi.mock('../../utils/globalApi', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../utils/globalApi')>()),
  getBaseApiReact: () => 'http://node.test',
  getBaseApiReactForAvatar: () => 'http://node.test',
}));
vi.mock('../../background/background.ts', () => ({
  getPublicKey: vi.fn(async () => 'public-key'),
}));
vi.mock('../Group/Group', () => ({ getNameInfo: vi.fn(async () => '') }));
vi.mock('../Group/groupApi', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../Group/groupApi')>()),
  getPrimaryNamesForAddresses: vi.fn(async () => ({
    [ME]: 'Primary Name',
    [PEER]: 'Peer Name',
  })),
}));
// The queue sends at once.
vi.mock('../../messaging/MessageQueueContext.tsx', () => ({
  useMessageQueue: () => ({
    queueChats: {},
    addToQueue: (send: () => Promise<unknown>) => {
      void send();
    },
    processWithNewMessages: vi.fn(),
  }),
}));
vi.mock('../../context/VoiceCallContext', () => ({
  useVoiceCallContext: () => ({
    callState: 'idle',
    activeCallChatId: null,
    initiateCall: vi.fn(),
    hangUp: vi.fn(),
  }),
}));
vi.mock('../../contexts/CallSwitchGuardContext', () => ({
  useCallSwitchGuard: () => ({ confirmCallSwitch: vi.fn(async () => true) }),
}));
vi.mock('../../hooks/usePresence', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../hooks/usePresence')>()),
  useIsOnline: () => false,
  useStatus: () => null,
}));
vi.mock('../../hooks/useNameSearch', () => ({
  useNameSearch: () => ({ results: [], isLoading: false }),
}));
vi.mock('./ChatList', async () => {
  const { MessageItem } = await import('./MessageItem');
  return {
    ChatList: (props: any) =>
      (props.initialMessages || []).map((message: any) => (
        <MessageItem
          key={message.signature}
          handleReaction={props.handleReaction}
          isLast={false}
          isPrivate={false}
          isShowingAsReply={false}
          isTemp={false}
          isUpdating={false}
          lastSignature={null}
          message={message}
          myAddress={props.myAddress}
          onEdit={vi.fn()}
          onReply={vi.fn()}
          onSeen={vi.fn()}
          reactions={props.chatReferences?.[message.signature]?.reactions}
          reply={null}
          replyIndex={-1}
          reticulumChatEnabled={props.reticulumChatEnabled}
          scrollToItem={vi.fn()}
          selectedGroup={0}
        />
      )),
  };
});
vi.mock('./TipTap', () => ({
  default: (props: any) => {
    props.setEditorRef(fakeEditor);
    return null;
  },
}));
vi.mock('./SpellCheckContextMenu', () => ({
  SpellCheckContextMenu: ({ children }: any) => children,
}));
vi.mock('./ReticulumLargeImageDialog', () => ({
  ReticulumLargeImageDialog: none,
}));
vi.mock('./ReticulumMessageExpiryButton', () => ({
  ReticulumMessageExpiryButton: none,
}));
vi.mock('./ReticulumGifCompressionStatus', () => ({
  ReticulumGifCompressionStatus: none,
}));
vi.mock('./MessageSizeLimitLip', () => ({ MessageSizeLimitLip: none }));
vi.mock('../Snackbar/LoadingSnackbar', () => ({ LoadingSnackbar: none }));
vi.mock('../Snackbar/Snackbar', () => ({ CustomizedSnackbars: none }));

import { ChatDirect } from './ChatDirect';

const BASE = Date.now() - 60 * 60_000;

// The id useReticulumDirectChat computes, so live events pass its filter.
const conversationOf = (a: string, b: string) =>
  createHash('sha256')
    .update(`rchat-dm-v1:${[a, b].sort().join(':')}`)
    .digest('hex');

const peerMessage = {
  eventId: 'peer-message',
  conversationId: conversationOf(PEER, ME),
  senderAddress: PEER,
  recipientAddress: ME,
  senderPublicKey: `public-key-${PEER}`,
  senderSeq: BASE,
  timestamp: BASE,
  eventType: 'message',
  payload: JSON.stringify({ messageText: '<p>hello there</p>' }),
  payloadHash: 'hash-peer-message',
  signature: 'signature-peer-message',
  expiresAt: null,
};

const publishDirectEvent = vi.fn<
  (event: { eventType: string; payload: string }) => Promise<{
    success: boolean;
  }>
>(async () => ({ success: true }));

/** Core's answers to /names/{name}. */
const fetchMock = vi.fn(async (url: string) =>
  String(url).endsWith('/names/Second%20Name')
    ? new Response(JSON.stringify({ name: 'Second Name', owner: ME }))
    : new Response('{}', { status: 404 })
);

const unsubscribe = () => () => undefined;

beforeEach(() => {
  localStorage.clear();
  resetChosenNameMemory();
  resetSentAsNameCache();
  publishDirectEvent.mockClear();
  fetchMock.mockClear();
  vi.stubGlobal('fetch', fetchMock);
  (window as any).reticulumChat = {
    isEnabled: vi.fn(async () => true),
    getDirectHistory: vi.fn(async () => [peerMessage]),
    getDirectCallHistory: vi.fn(async () => []),
    markDirectRead: vi.fn(),
    publishDirectEvent,
    dismissNotifications: vi.fn(),
    onDirectEvent: vi.fn(unsubscribe),
    onDirectTyping: vi.fn(unsubscribe),
    onDirectSummaryChanged: vi.fn(unsubscribe),
    onSilenceChanged: vi.fn(unsubscribe),
    onDirectCallHistory: vi.fn(unsubscribe),
    getSilence: vi.fn(async () => null),
    getDirectExpiryPreference: vi.fn(async () => null),
    setActiveDirectChat: vi.fn(),
    sendDirectTyping: vi.fn(async () => ({ success: true })),
    getDirectAuthorStreamId: vi.fn(async () => 'a'.repeat(32)),
    // A plain conversation: nothing is sealed.
    getDirectE2eState: vi.fn(async (me: string, peer: string) => ({
      success: true,
      conversationId: conversationOf(me, peer),
      encrypted: false,
      streams: [],
      peerPublicKey: null,
    })),
  };
  (window as any).sendMessage = vi.fn(async (type: string) =>
    type === 'signReticulumChatEvent'
      ? {
          authorAddress: ME,
          authorPublicKey: `public-key-${ME}`,
          signature: 'signature',
        }
      : {}
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  delete (window as any).reticulumChat;
  delete (window as any).sendMessage;
});

const renderDirect = () => {
  const store = createStore();
  store.set(userInfoAtom, { address: ME, name: 'Primary Name' });
  render(
    <Provider store={store}>
      <ThemeProvider theme={darkTheme}>
        <ChatDirect
          myAddress={ME}
          isNewChat={false}
          selectedDirect={{ address: PEER, name: 'Peer Name' }}
          setSelectedDirect={vi.fn()}
          setNewChat={vi.fn()}
          getTimestampEnterChat={vi.fn()}
          close={vi.fn()}
          setMobileViewModeKeepOpen={vi.fn()}
          isActive
          reticulumChatEnabled
        />
      </ThemeProvider>
    </Provider>
  );
};

const reactWithThumbsUp = async () => {
  const [button] = await screen.findAllByRole('button', {
    name: 'React with 👍',
  });
  fireEvent.click(button);
};

/** The reaction's chip under the message, once it is there. */
const thumbsUpChip = () =>
  screen
    .queryAllByRole('button')
    .find(
      (element) =>
        element.textContent === '👍' && !element.hasAttribute('aria-label')
    ) ?? null;

/** Who reacted with 👍, as the list opened from its chip names them. */
const openReactors = async () => {
  await waitFor(() => expect(thumbsUpChip()).not.toBeNull());
  fireEvent.contextMenu(thumbsUpChip()!);
  return screen.findByRole('list');
};

const sentPayloads = () =>
  publishDirectEvent.mock.calls.map(([event]) => ({
    eventType: event.eventType,
    otherData: JSON.parse(event.payload).otherData,
  }));

describe('a DM reaction while another of the account’s names is chosen', () => {
  it('is sent as that name and listed under it', async () => {
    rememberAccountNames(ME, ['Primary Name', 'Second Name']);
    chooseName(ME, 'Second Name', 'Primary Name');
    renderDirect();

    await reactWithThumbsUp();

    await waitFor(() => expect(publishDirectEvent).toHaveBeenCalled());
    expect(sentPayloads()).toEqual([
      {
        eventType: 'reaction_add',
        otherData: expect.objectContaining({
          asName: 'Second Name',
          content: '👍',
        }),
      },
    ]);
    const reactors = await openReactors();
    expect(await within(reactors).findByText('Second Name')).toBeTruthy();
    expect(within(reactors).queryByText('Primary Name')).toBeNull();
  });

  it('is listed under the primary name with the primary name in use', async () => {
    renderDirect();

    await reactWithThumbsUp();

    await waitFor(() => expect(publishDirectEvent).toHaveBeenCalled());
    expect(sentPayloads()[0].otherData).not.toHaveProperty('asName');
    const reactors = await openReactors();
    expect(await within(reactors).findByText('Primary Name')).toBeTruthy();
  });

  it('is removed under that name too', async () => {
    rememberAccountNames(ME, ['Primary Name', 'Second Name']);
    chooseName(ME, 'Second Name', 'Primary Name');
    renderDirect();
    await reactWithThumbsUp();
    await waitFor(() => expect(thumbsUpChip()).not.toBeNull());

    // The same button again takes the reaction back.
    await reactWithThumbsUp();

    await waitFor(() => expect(publishDirectEvent).toHaveBeenCalledTimes(2));
    expect(sentPayloads()[1]).toEqual({
      eventType: 'reaction_remove',
      otherData: expect.objectContaining({ asName: 'Second Name' }),
    });
  });
});
