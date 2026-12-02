import { ThemeProvider } from '@mui/material/styles';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { createContext } from 'react';
import { createStore, Provider } from 'jotai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
// Initialises the shared i18n instance so useTranslation resolves real strings.
import '../../i18n/i18n';
import { lightTheme } from '../../styles/theme-light';
import { projectReticulumReactionReferences } from '../../utils/reticulumReactionProjection';
import { resetSentAsNameCache } from './sentAsName';

vi.mock('../../App', () => ({
  getBaseApiReact: () => 'http://node.test',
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

import { MessageItem } from './MessageItem';

const SENDER = 'QSenderAddress000000000000000000';

const fetchMock = vi.fn(async (url: string) =>
  String(url).endsWith('/names/Second%20Name')
    ? ({
        ok: true,
        status: 200,
        json: async () => ({ name: 'Second Name', owner: SENDER }),
      } as Response)
    : ({ ok: false, status: 404, json: async () => ({}) } as Response)
);

const renderMessage = (
  message: Record<string, unknown>,
  reply: Record<string, unknown> | null = null,
  reactions: Record<string, Array<Record<string, unknown>>> | null = null,
  replyExpiredMeta: Record<string, unknown> | null = null
) =>
  render(
    <Provider store={createStore()}>
      <ThemeProvider theme={lightTheme}>
        <MessageItem
          handleReaction={vi.fn()}
          isLast={false}
          isPrivate={false}
          isShowingAsReply={false}
          isTemp={false}
          isUpdating={false}
          lastSignature={null}
          // MessageItemProps types `message` as a string; it is the message.
          message={message as never}
          myAddress="QReaderAddress00000000000000000000"
          onEdit={vi.fn()}
          onReply={vi.fn()}
          onSeen={vi.fn()}
          // ReactionsMap types each reactor's sender as required text.
          reactions={reactions as never}
          // MessageItemProps types `reply` as a string; it is the message.
          reply={reply as never}
          replyExpiredMeta={replyExpiredMeta}
          replyIndex={-1}
          scrollToItem={vi.fn()}
          selectedGroup={1}
        />
      </ThemeProvider>
    </Provider>
  );

const sentAs = (asName: string) => ({
  asName,
  sender: SENDER,
  senderName: 'Primary Name',
  signature: 'sig-1',
  text: '<p>hello</p>',
  timestamp: 1_700_000_000_000,
});

describe('a message sent as another of its sender’s names', () => {
  beforeEach(() => {
    resetSentAsNameCache();
    fetchMock.mockClear();
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('shows that name once Core confirms the sender owns it', async () => {
    renderMessage(sentAs('Second Name'));
    expect(await screen.findByText('Second Name')).toBeInTheDocument();
    expect(screen.queryByText('Primary Name')).not.toBeInTheDocument();
  });

  it('names a reply to it by that name', async () => {
    renderMessage(
      {
        repliedTo: 'sig-1',
        sender: 'QReplierAddress00000000000000000',
        senderName: 'Replier',
        signature: 'sig-2',
        text: '<p>hi back</p>',
        timestamp: 1_700_000_000_001,
      },
      sentAs('Second Name')
    );
    expect(
      await screen.findByText(/replied to Second Name/i)
    ).toBeInTheDocument();
    expect(screen.queryByText(/replied to Primary Name/i)).toBeNull();
  });

  it('names a reply to it by that name when it is not in the loaded list', async () => {
    renderMessage(
      {
        repliedTo: 'sig-1',
        sender: 'QReplierAddress00000000000000000',
        senderName: 'Replier',
        signature: 'sig-2',
        text: '<p>hi back</p>',
        timestamp: 1_700_000_000_001,
      },
      null,
      null,
      // What the list knows of a message that is not loaded: its edit.
      {
        asName: 'Second Name',
        messageText: '<p>hello, edited</p>',
        sender: SENDER,
        senderName: 'Primary Name',
      }
    );
    expect(
      await screen.findByText(/replied to Second Name/i)
    ).toBeInTheDocument();
    expect(screen.queryByText(/replied to Primary Name/i)).toBeNull();
  });

  it('shows the primary name for a name Core does not give the sender', async () => {
    renderMessage(sentAs('Unknown Name'));
    expect(await screen.findByText('Primary Name')).toBeInTheDocument();
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(screen.queryByText('Unknown Name')).not.toBeInTheDocument();
  });
});

describe('a group reaction sent as another of its sender’s names', () => {
  beforeEach(() => {
    resetSentAsNameCache();
    fetchMock.mockClear();
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // A reaction event as the group's event stream holds it, and the reactions
  // ChatGroup draws from it.
  const reactionsFrom = (asName: string) =>
    projectReticulumReactionReferences([
      {
        authorAddress: SENDER,
        authorPrimaryName: 'Primary Name',
        authorSeq: 1,
        authorStreamId: 'a'.repeat(32),
        encryptedPayload: JSON.stringify({
          asName,
          content: '👍',
          contentState: true,
          message: '',
          type: 'reaction',
        }),
        eventId: 'reaction-1',
        eventType: 'reaction_add',
        targetEventId: 'sig-9',
        timestamp: 1_700_000_000_100,
      },
    ])['sig-9'].reactions;

  /** Who reacted with 👍, as the list opened from its chip names them. */
  const openReactors = () => {
    const chip = screen
      .getAllByRole('button')
      .find((element) => element.textContent === '👍');
    fireEvent.contextMenu(chip as HTMLElement);
    return screen.getByRole('list');
  };

  const readersMessage = {
    sender: 'QReaderAddress00000000000000000000',
    senderName: 'Reader',
    signature: 'sig-9',
    text: '<p>my post</p>',
    timestamp: 1_700_000_000_000,
  };

  it('lists the reactor under that name once Core confirms they own it', async () => {
    renderMessage(readersMessage, null, reactionsFrom('Second Name'));
    const reactors = openReactors();
    expect(await within(reactors).findByText('Second Name')).toBeTruthy();
    expect(within(reactors).queryByText('Primary Name')).toBeNull();
  });

  it('lists the reactor under the primary name for a name they do not own', async () => {
    renderMessage(readersMessage, null, reactionsFrom('Unknown Name'));
    const reactors = openReactors();
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(await within(reactors).findByText('Primary Name')).toBeTruthy();
    expect(within(reactors).queryByText('Unknown Name')).toBeNull();
  });
});
