import { ThemeProvider } from '@mui/material/styles';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { Editor } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getDefaultStore } from 'jotai';
import { RESET } from 'jotai/utils';
import { balanceAtom, userInfoAtom } from '../../atoms/global';
import { MAX_SIZE_MESSAGE } from '../../constants/constants';
import nacl from '../../encryption/nacl-fast';
import { darkTheme } from '../../styles/theme-dark';
import {
  directDraftKey,
  getChatDraft,
  setChatDraft,
} from '../../utils/chatDrafts';
import {
  chooseName,
  rememberAccountNames,
  resetChosenNameMemory,
} from '../../utils/chosenName';
import { executeEvent } from '../../utils/events';
import '../../i18n/i18n';
import {
  MessageQueueProvider,
  useMessageQueue,
} from '../../messaging/MessageQueueContext';
import { ChatDirect } from './ChatDirect';
import { planDirectComposerMessages } from './directMessageParts';
import { sentAsNameBytes } from './sentAsName';

// The first message to someone new, on-chain (no Reticulum), over the size
// limit. Group shows the new-chat composer in its own overlay and, once the
// first message has gone, the DM in another one: a new ChatDirect with its
// own composer. Each mounted composer gets a real editor of its own, and the
// message queue is the real one, mounted above both as main.tsx mounts it.

const captured = vi.hoisted(() => ({
  onEnter: null as null | (() => Promise<void>),
  editor: null as any,
  editors: [] as any[],
  // The rows each mounted chat list shows, by the DM it shows.
  rows: {} as Record<string, any[]>,
  // What the chat list showing a DM was given last.
  chatList: null as any,
  signOut: null as null | (() => void),
}));

function none() {
  return null;
}

vi.mock('./TipTap', async () => {
  const react = await import('react');
  const { Editor } = await import('@tiptap/core');
  const StarterKit = (await import('@tiptap/starter-kit')).default;
  function MockTiptap(props: any) {
    const [editor] = react.useState(
      () => new Editor({ extensions: [StarterKit], content: '' })
    );
    captured.editor = editor;
    captured.onEnter = props.onEnter;
    react.useEffect(() => {
      captured.editors.push(editor);
      props.setEditorRef(editor);
      // TipTap's own composer goes with its view.
      return () => editor.destroy();
    }, [editor]);
    return null;
  }
  return { default: MockTiptap };
});
vi.mock('./ChatList', () => ({
  ChatList: (props: any) => {
    if (props.chatId) {
      captured.rows[props.chatId] = props.tempMessages;
      captured.chatList = props;
    }
    return null;
  },
}));
vi.mock('./SpellCheckContextMenu', () => ({
  SpellCheckContextMenu: ({ children }: any) => children,
}));
vi.mock('../../App', () => ({
  getBaseApiReact: () => 'http://127.0.0.1:12391',
  getBaseApiReactSocket: () => 'ws://127.0.0.1:12391',
  pauseAllQueues: vi.fn(),
  resumeAllQueues: vi.fn(),
}));
vi.mock('../../background/background.ts', () => ({
  getPublicKey: vi.fn(async () => 'public-key'),
}));
vi.mock('../Group/Group', () => ({ getNameInfo: vi.fn(async () => '') }));
vi.mock('../Group/groupApi', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../Group/groupApi')>()),
  getPrimaryNamesForAddresses: vi.fn(async () => ({})),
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
vi.mock('../../hooks/usePresence', () => ({ useIsOnline: () => false }));
vi.mock('../../hooks/useNameSearch', () => ({
  useNameSearch: () => ({ results: [], isLoading: false }),
}));
vi.mock('./MessageItem', () => ({ ReplyPreview: none }));
vi.mock('../ReactionPicker', () => ({ ReactionPicker: none }));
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

const ME = 'QaU2XUB6iMgM9YUJnYRkxwVKJd322hJh91';
const FIRST = 'QeLB8NZBjQkWYkRdw3renvRgB63DWR9E5E';
const NEXT_ACCOUNT = 'QNextAccount';

// The chat's own connection to the node: it never connects in these tests.
class SilentWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  readyState = SilentWebSocket.CONNECTING;
  onopen: unknown = null;
  onmessage: unknown = null;
  onerror: unknown = null;
  onclose: unknown = null;
  send() {}
  close() {}
}

// The node's answer to each on-chain DM, in order; taken when none is set.
// Each DM is signed with the key of the account signed in when it goes out.
let sends: Array<{
  messageText: string;
  otherData?: Record<string, any>;
  signedInAs: string;
}>;
let answers: Array<() => unknown>;
let signedInAs: string;

beforeEach(() => {
  localStorage.clear();
  sends = [];
  answers = [];
  captured.onEnter = null;
  captured.editor = null;
  captured.editors = [];
  captured.rows = {};
  captured.chatList = null;
  captured.signOut = null;
  signedInAs = ME;
  // Enough QORT for on-chain chat.
  getDefaultStore().set(balanceAtom, 100);
  vi.stubGlobal('WebSocket', SilentWebSocket);
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => ({
      ok: false,
      status: 404,
      json: async () => null,
      text: async () => '',
    }))
  );
  (window as any).sendMessage = vi.fn(async (type: string, payload: any) => {
    if (type === 'sendChatDirect') {
      sends.push({ ...payload, signedInAs });
      const answer = answers[sends.length - 1];
      return answer ? answer() : { signature: `signature-${sends.length}` };
    }
    return {};
  });
});

afterEach(() => {
  cleanup();
  for (const editor of captured.editors) {
    if (!editor.isDestroyed) editor.destroy();
  }
  vi.unstubAllGlobals();
  delete (window as any).sendMessage;
});

// Group's two overlays: the new chat, then the DM it opened.
function Host() {
  const [newChat, setNewChat] = useState<boolean | null>(true);
  const [selectedDirect, setSelectedDirect] = useState<any>(null);
  const common = {
    myAddress: ME,
    setSelectedDirect,
    setNewChat,
    getTimestampEnterChat: vi.fn(),
    close: vi.fn(),
    setMobileViewModeKeepOpen: vi.fn(),
    isActive: true,
    reticulumChatEnabled: false,
  };
  return (
    <ThemeProvider theme={darkTheme}>
      {newChat ? (
        <div data-overlay="new-chat">
          <ChatDirect
            {...(common as any)}
            isNewChat={newChat}
            selectedDirect={undefined}
          />
        </div>
      ) : selectedDirect ? (
        <section data-overlay="direct">
          <ChatDirect
            {...(common as any)}
            isNewChat={newChat}
            selectedDirect={selectedDirect}
          />
        </section>
      ) : null}
    </ThemeProvider>
  );
}

// Hub's views while the account is signed in. Signing out removes them, and
// Group clears the message queue, which main.tsx mounts above them.
function SignedInViews() {
  const [signedIn, setSignedIn] = useState(true);
  const { clearStatesMessageQueueProvider } = useMessageQueue();
  captured.signOut = () => {
    setSignedIn(false);
    clearStatesMessageQueueProvider();
  };
  return signedIn ? <Host /> : null;
}

const settle = (ms = 50) =>
  act(async () => {
    await new Promise((done) => setTimeout(done, ms));
  });

// Paragraphs of distinct words, about 1,000 bytes each.
const PARAGRAPHS = Array.from({ length: 10 }, (_, paragraph) =>
  Array.from({ length: 140 }, (_, word) => `p${paragraph}w${word}`).join(' ')
);
const ALL_WORDS = PARAGRAPHS.flatMap((text) => text.split(' '));

const wordsOfHtml = (html: string) =>
  html
    .replace(/<[^>]*>/g, ' ')
    .split(/\s+/)
    .filter(Boolean);

/** Types the long text in the new-chat composer and sends it. */
const sendLongTextToNewChat = async () => {
  render(
    <MessageQueueProvider>
      <SignedInViews />
    </MessageQueueProvider>
  );
  await settle();
  await act(async () => {
    executeEvent('setDirectToValueNewChat', { directToValue: FIRST });
  });
  await settle();
  const newChatEditor = captured.editor;
  await act(async () => {
    newChatEditor.commands.setContent(
      PARAGRAPHS.map((text) => `<p>${text}</p>`).join(''),
      true
    );
  });
  await waitFor(() => expect(captured.onEnter).toBeTypeOf('function'));
  // Enter; the send itself is not waited for here.
  await act(async () => {
    void captured.onEnter!();
  });
};

// The node takes the first message and refuses every try of the second, the
// first refusal once the DM has opened (each part waits for its proof of
// work).
const refuseSecondPart = () => {
  let refuse!: () => void;
  const refused = new Promise<void>((done) => {
    refuse = done;
  });
  answers = [
    () => ({ recipient: FIRST, signature: 'signature-1' }),
    async () => {
      await refused;
      return { error: 'refused' };
    },
    () => ({ error: 'refused' }),
    () => ({ error: 'refused' }),
  ];
  return refuse;
};

describe('ChatDirect: a long first message to someone new, on-chain', () => {
  it('goes out as consecutive messages, in order', async () => {
    answers = [() => ({ recipient: FIRST, signature: 'signature-1' })];
    await sendLongTextToNewChat();
    await waitFor(
      () =>
        expect(sends.flatMap((send) => wordsOfHtml(send.messageText))).toEqual(
          ALL_WORDS
        ),
      { timeout: 3000 }
    );
    expect(sends.length).toBeGreaterThan(1);
    expect(sends.every((send: any) => send.directTo === FIRST)).toBe(true);
  });

  it('puts the rest into the DM it opened when the node refuses a later part', async () => {
    const refuse = refuseSecondPart();
    await sendLongTextToNewChat();
    // The DM opened in its own composer.
    await waitFor(() => expect(captured.editors).toHaveLength(2));
    expect(captured.editors[0].isDestroyed).toBe(true);
    const dmEditor = captured.editors[1];
    await act(async () => {
      refuse();
    });
    // Three tries, 750 ms apart.
    await waitFor(() => expect(dmEditor.isEmpty).toBe(false), {
      timeout: 4000,
    });

    expect(sends).toHaveLength(4);
    const sent = wordsOfHtml(sends[0].messageText);
    expect(sent).toEqual(ALL_WORDS.slice(0, sent.length));
    const rest = ALL_WORDS.slice(sent.length);
    expect(wordsOfHtml(dmEditor.getHTML())).toEqual(rest);

    // What is typed next in that DM goes after it, also in its draft.
    await act(async () => {
      dmEditor.commands.insertContentAt(
        dmEditor.state.doc.content.size,
        '<p>hello</p>'
      );
    });
    await settle(600);
    expect(wordsOfHtml(getChatDraft(ME, directDraftKey(FIRST)))).toEqual([
      ...rest,
      'hello',
    ]);
  });

  it('shows the part the node refused as not sent, in the DM it opened', async () => {
    const refuse = refuseSecondPart();
    await sendLongTextToNewChat();
    await waitFor(() => expect(captured.editors).toHaveLength(2));
    await act(async () => {
      refuse();
    });

    await waitFor(
      () =>
        expect(
          (captured.rows[FIRST] || []).map((row: any) => row.status)
        ).toEqual(['failed-permanent']),
      { timeout: 4000 }
    );
    expect(wordsOfHtml(captured.rows[FIRST][0].message.text)).toEqual(
      wordsOfHtml(sends[1].messageText)
    );
  });

  it('sends nothing after a sign-out while the first part is out; the rest waits in the DM draft of that account', async () => {
    let answer!: () => void;
    const answered = new Promise<void>((done) => {
      answer = done;
    });
    answers = [
      async () => {
        await answered;
        return { recipient: FIRST, signature: 'signature-1' };
      },
    ];
    await sendLongTextToNewChat();
    await waitFor(() => expect(sends).toHaveLength(1));
    // The first part still waits for its proof of work when the account
    // signs out and another one signs in.
    await act(async () => {
      captured.signOut!();
      signedInAs = NEXT_ACCOUNT;
    });
    await act(async () => {
      answer();
    });

    const sent = wordsOfHtml(sends[0].messageText);
    await waitFor(() =>
      expect(wordsOfHtml(getChatDraft(ME, directDraftKey(FIRST)))).toEqual(
        ALL_WORDS.slice(sent.length)
      )
    );
    expect(sends.map((send) => send.signedInAs)).toEqual([ME]);
    expect(getChatDraft(NEXT_ACCOUNT, directDraftKey(FIRST))).toBe('');
  });
});

describe('ChatDirect: a long message sent as another of the account’s names, on-chain', () => {
  // Registered names take up to 40 characters.
  const LONG_NAME = 'A Name Forty Characters Long For Testing';

  const chooseOtherName = (name: string) => {
    getDefaultStore().set(userInfoAtom, { address: ME, name: 'Primary Name' });
    rememberAccountNames(ME, ['Primary Name', name]);
    chooseName(ME, name, 'Primary Name');
  };

  beforeEach(() => {
    resetChosenNameMemory();
  });

  afterEach(() => {
    getDefaultStore().set(userInfoAtom, RESET);
    resetChosenNameMemory();
  });

  // nacl-fast is untyped; this is the call ChatTransaction encrypts with.
  const { secretbox } = nacl as {
    secretbox: (
      message: Uint8Array,
      nonce: Uint8Array,
      key: Uint8Array
    ) => Uint8Array;
  };
  // The bytes background sendChatDirect puts in the CHAT transaction.
  const onChainSize = (send: (typeof sends)[number]) =>
    secretbox(
      new TextEncoder().encode(
        JSON.stringify({
          message: send.messageText,
          version: 2,
          ...(send.otherData || {}),
        })
      ),
      new Uint8Array(24),
      new Uint8Array(32)
    ).length;

  it('sends every message of a new chat as that name, and shows the rest under it while it waits', async () => {
    chooseOtherName('Second Name');
    let answerSecond!: () => void;
    const secondAnswered = new Promise<void>((done) => {
      answerSecond = done;
    });
    answers = [
      () => ({ recipient: FIRST, signature: 'signature-1' }),
      async () => {
        await secondAnswered;
        return { signature: 'signature-2' };
      },
    ];
    await sendLongTextToNewChat();
    // The rest waits in the DM the first message opened.
    await waitFor(() => expect(sends).toHaveLength(2));
    await waitFor(() =>
      expect((captured.rows[FIRST] || []).length).toBeGreaterThan(0)
    );
    for (const row of captured.rows[FIRST]) {
      expect(row.message.senderName).toBe('Second Name');
    }
    await act(async () => {
      answerSecond();
    });
    await waitFor(
      () =>
        expect(sends.flatMap((send) => wordsOfHtml(send.messageText))).toEqual(
          ALL_WORDS
        ),
      { timeout: 3000 }
    );

    expect(sends.length).toBeGreaterThan(2);
    expect(sends.map((send) => send.otherData?.asName)).toEqual(
      sends.map(() => 'Second Name')
    );
  });

  it('sends each part of a long reply as that name, within the CHAT limit', async () => {
    chooseOtherName(LONG_NAME);
    render(
      <MessageQueueProvider>
        <ThemeProvider theme={darkTheme}>
          <ChatDirect
            {...({
              myAddress: ME,
              isNewChat: false,
              selectedDirect: { address: FIRST, name: '' },
              setSelectedDirect: vi.fn(),
              setNewChat: vi.fn(),
              getTimestampEnterChat: vi.fn(),
              close: vi.fn(),
              setMobileViewModeKeepOpen: vi.fn(),
              isActive: true,
              reticulumChatEnabled: false,
            } as any)}
          />
        </ThemeProvider>
      </MessageQueueProvider>
    );
    await settle();
    const replySignature = '5'.repeat(88);
    await waitFor(() => expect(captured.chatList).not.toBeNull());
    await act(async () => {
      captured.chatList.onReply({
        signature: replySignature,
        sender: FIRST,
        text: '<p>a question</p>',
      });
    });
    // One paragraph with no breaks fills each part up to its last word.
    await act(async () => {
      captured.editor.commands.setContent(
        `<p>${ALL_WORDS.join(' ')}</p>`,
        true
      );
    });
    await waitFor(() => expect(captured.onEnter).toBeTypeOf('function'));
    await act(async () => {
      void captured.onEnter!();
    });
    await waitFor(
      () =>
        expect(sends.flatMap((send) => wordsOfHtml(send.messageText))).toEqual(
          ALL_WORDS
        ),
      { timeout: 3000 }
    );

    expect(sends.length).toBeGreaterThan(1);
    expect(sends[0].otherData?.repliedTo).toBe(replySignature);
    for (const send of sends) {
      expect(send.otherData?.asName).toBe(LONG_NAME);
      expect(onChainSize(send)).toBeLessThanOrEqual(MAX_SIZE_MESSAGE);
    }
    // Shown under that name while they are sent.
    expect(
      (captured.rows[FIRST] || []).map((row: any) => row.message.senderName)
    ).toEqual(sends.map(() => LONG_NAME));
  });

  // The fewest words that need `parts` messages with room in each for the
  // name, planned as the send plans them: one fewer holds them at 4,000
  // bytes.
  const wordsTippedOverByTheName = (parts = 3) => {
    const scratch = new Editor({ extensions: [StarterKit], content: '' });
    const partsOf = (count: number, maximum: number) => {
      scratch.commands.setContent(
        `<p>${ALL_WORDS.slice(0, count).join(' ')}</p>`
      );
      const plan = planDirectComposerMessages(
        scratch,
        scratch.getHTML(),
        false,
        maximum
      );
      return plan.parts?.length ?? 0;
    };
    const withRoom = MAX_SIZE_MESSAGE - sentAsNameBytes({ asName: LONG_NAME });
    let count = 1;
    let most = ALL_WORDS.length;
    while (count < most) {
      const middle = Math.floor((count + most) / 2);
      if (partsOf(middle, withRoom) >= parts) most = middle;
      else count = middle + 1;
    }
    expect(partsOf(count, withRoom)).toBe(parts);
    expect(partsOf(count, MAX_SIZE_MESSAGE)).toBe(parts - 1);
    scratch.destroy();
    return ALL_WORDS.slice(0, count);
  };

  /** Opens the on-chain DM with FIRST, and types `words` in its composer. */
  const openChat = async () => {
    render(
      <MessageQueueProvider>
        <ThemeProvider theme={darkTheme}>
          <ChatDirect
            {...({
              myAddress: ME,
              isNewChat: false,
              selectedDirect: { address: FIRST, name: '' },
              setSelectedDirect: vi.fn(),
              setNewChat: vi.fn(),
              getTimestampEnterChat: vi.fn(),
              close: vi.fn(),
              setMobileViewModeKeepOpen: vi.fn(),
              isActive: true,
              reticulumChatEnabled: false,
            } as any)}
          />
        </ThemeProvider>
      </MessageQueueProvider>
    );
    await settle();
    await waitFor(() => expect(captured.editor).not.toBeNull());
  };
  const typeInOpenChat = async (words: string[]) => {
    await openChat();
    await act(async () => {
      captured.editor.commands.setContent(`<p>${words.join(' ')}</p>`, true);
    });
  };

  const sizeLine = (count: number) =>
    screen.findByText(`Long message: it will be sent as ${count} messages.`);

  it('says under the composer as many messages as go out, when the name tips a part over', async () => {
    chooseOtherName(LONG_NAME);
    const words = wordsTippedOverByTheName();
    await typeInOpenChat(words);
    expect(await sizeLine(3)).toBeInTheDocument();

    await waitFor(() => expect(captured.onEnter).toBeTypeOf('function'));
    await act(async () => {
      void captured.onEnter!();
    });
    await waitFor(
      () =>
        expect(sends.flatMap((send) => wordsOfHtml(send.messageText))).toEqual(
          words
        ),
      { timeout: 3000 }
    );
    expect(sends).toHaveLength(3);
    expect(sends.map((send) => send.otherData?.asName)).toEqual(
      sends.map(() => LONG_NAME)
    );
  });

  it('says it goes out as two messages when the name tips a text that fits alone', async () => {
    chooseOtherName(LONG_NAME);
    const words = wordsTippedOverByTheName(2);
    await typeInOpenChat(words);
    expect(await sizeLine(2)).toBeInTheDocument();

    await waitFor(() => expect(captured.onEnter).toBeTypeOf('function'));
    await act(async () => {
      void captured.onEnter!();
    });
    await waitFor(
      () =>
        expect(sends.flatMap((send) => wordsOfHtml(send.messageText))).toEqual(
          words
        ),
      { timeout: 3000 }
    );
    expect(sends).toHaveLength(2);
    expect(sends.map((send) => send.otherData?.asName)).toEqual([
      LONG_NAME,
      LONG_NAME,
    ]);
  });

  it('counts no name for an edit, which keeps its message’s name', async () => {
    chooseOtherName(LONG_NAME);
    const words = wordsTippedOverByTheName(2);
    await openChat();
    await act(async () => {
      captured.chatList.onEdit({
        signature: 'sig-earlier',
        sender: ME,
        text: '<p>earlier message</p>',
        decryptedData: { specialId: 'earlier', type: '' },
      });
    });
    await act(async () => {
      captured.editor.commands.setContent(`<p>${words.join(' ')}</p>`, true);
    });
    // Within the limit, as the edit is sent: one message, no name.
    expect(
      await screen.findByText(/^Your message size is of /)
    ).toBeInTheDocument();
    expect(screen.queryByText(/^Edited messages cannot be split/)).toBeNull();

    await act(async () => {
      void captured.onEnter!();
    });
    await waitFor(() => expect(sends).toHaveLength(1));
    expect(sends[0].otherData?.asName).toBeUndefined();
    expect(wordsOfHtml(sends[0].messageText)).toEqual(words);
  });

  it('counts again when the name is chosen while the text is in the composer', async () => {
    getDefaultStore().set(userInfoAtom, { address: ME, name: 'Primary Name' });
    rememberAccountNames(ME, ['Primary Name', LONG_NAME]);
    await typeInOpenChat(wordsTippedOverByTheName());
    expect(await sizeLine(2)).toBeInTheDocument();

    await act(async () => {
      chooseName(ME, LONG_NAME, 'Primary Name');
    });
    expect(await sizeLine(3)).toBeInTheDocument();
  });

  it('counts a draft that comes back into the composer the same way', async () => {
    chooseOtherName(LONG_NAME);
    const words = wordsTippedOverByTheName();
    setChatDraft(ME, directDraftKey(FIRST), `<p>${words.join(' ')}</p>`);
    await openChat();
    expect(await sizeLine(3)).toBeInTheDocument();
  });
});
