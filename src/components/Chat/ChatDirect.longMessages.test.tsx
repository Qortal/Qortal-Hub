import { createHash } from 'node:crypto';
import { ThemeProvider } from '@mui/material/styles';
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { Editor } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import { getDefaultStore } from 'jotai';
import { RESET } from 'jotai/utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { userInfoAtom } from '../../atoms/global';
import { darkTheme } from '../../styles/theme-dark';
import { directDraftKey, getChatDraft } from '../../utils/chatDrafts';
import {
  chooseName,
  rememberAccountNames,
  resetChosenNameMemory,
} from '../../utils/chosenName';
import {
  executeEvent,
  subscribeToEvent,
  unsubscribeFromEvent,
} from '../../utils/events';
import { ChatDirect } from './ChatDirect';

// A Reticulum DM over the size limit, sent from ChatDirect's composer with a
// real editor: its parts go out one after another, and the rest waits in the
// DM's draft once another DM is opened.

const captured = vi.hoisted(() => ({
  onEnter: null as null | (() => Promise<void>),
  editor: null as any,
  chatList: null as any,
}));

function none() {
  return null;
}

vi.mock('./ChatList', () => ({
  ChatList: (props: any) => {
    captured.chatList = props;
    return null;
  },
}));
vi.mock('./TipTap', () => ({
  default: (props: any) => {
    props.setEditorRef(captured.editor);
    captured.onEnter = props.onEnter;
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
vi.mock('../../messaging/MessageQueueContext.tsx', () => ({
  useMessageQueue: () => ({
    queueChats: {},
    addToQueue: vi.fn(),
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
// The size check before a DM is built, wrapped so a test can read what it
// counted; it answers as the real one.
const wireBytesChecks = vi.hoisted(
  () => [] as Array<Record<string, unknown> | undefined>
);
vi.mock('../../hooks/useReticulumDirectChat', async (importOriginal) => {
  const real =
    await importOriginal<typeof import('../../hooks/useReticulumDirectChat')>();
  return {
    ...real,
    reticulumDirectWireBytes: (
      input: Parameters<typeof real.reticulumDirectWireBytes>[0]
    ) => {
      wireBytesChecks.push(input.otherData);
      return real.reticulumDirectWireBytes(input);
    },
  };
});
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
const SECOND = 'QQ5wTU5WP1fFb8a4fdXqpoBA2BhsTnysSk';

const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

// The node's answer to each publish, in order; each waits until resolved.
let publishAnswers: Array<ReturnType<typeof deferred<{ success: boolean }>>>;
const publishDirectEvent = vi.fn<
  (event: {
    eventType: string;
    recipientAddress: string;
    payload: string;
  }) => Promise<{
    success: boolean;
  }>
>(() => {
  const answer = deferred<{ success: boolean }>();
  publishAnswers.push(answer);
  return answer.promise;
});
const unsubscribe = () => () => undefined;

const conversationOf = (a: string, b: string) =>
  createHash('sha256')
    .update(`rchat-dm-v1:${[a, b].sort().join(':')}`)
    .digest('hex');

beforeEach(() => {
  localStorage.clear();
  publishAnswers = [];
  publishDirectEvent.mockClear();
  wireBytesChecks.length = 0;
  captured.onEnter = null;
  captured.editor = new Editor({ extensions: [StarterKit], content: '' });
  (window as any).reticulumResources = {
    releaseConvertedMedia: vi.fn(async () => undefined),
  };
  (window as any).reticulumChat = {
    isEnabled: vi.fn(async () => true),
    getDirectHistory: vi.fn(async () => []),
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
  captured.editor?.destroy();
  delete (window as any).reticulumChat;
  delete (window as any).reticulumResources;
  delete (window as any).sendMessage;
});

const inTheme = (address: string | null) => (
  <ThemeProvider theme={darkTheme}>
    <ChatDirect
      myAddress={ME}
      isNewChat={address === null}
      selectedDirect={address === null ? undefined : { address, name: '' }}
      setSelectedDirect={vi.fn()}
      setNewChat={vi.fn()}
      getTimestampEnterChat={vi.fn()}
      close={vi.fn()}
      setMobileViewModeKeepOpen={vi.fn()}
      isActive
      reticulumChatEnabled
    />
  </ThemeProvider>
);

const settle = (ms = 50) =>
  act(async () => {
    await new Promise((done) => setTimeout(done, ms));
  });

// Paragraphs of distinct words, about 1,000 bytes each.
const PARAGRAPHS = Array.from({ length: 10 }, (_, paragraph) =>
  Array.from({ length: 140 }, (_, word) => `p${paragraph}w${word}`).join(' ')
);
const ALL_WORDS = PARAGRAPHS.flatMap((text) => text.split(' '));

const type = (paragraphs: string[]) =>
  act(() => {
    captured.editor.commands.setContent(
      paragraphs.map((text) => `<p>${text}</p>`).join(''),
      true
    );
  });

const wordsOfHtml = (html: string) =>
  html
    .replace(/<[^>]*>/g, ' ')
    .split(/\s+/)
    .filter(Boolean);

const sentWords = () =>
  publishDirectEvent.mock.calls.flatMap(([event]) =>
    wordsOfHtml(JSON.parse(event.payload).messageText)
  );

/** Lets the publish waiting now go through. */
const answerNext = async (success = true) => {
  const before = publishDirectEvent.mock.calls.length;
  await waitFor(() => expect(publishAnswers).toHaveLength(before));
  await act(async () => {
    publishAnswers[before - 1].resolve({ success });
  });
};

describe('ChatDirect: a Reticulum DM over the size limit', () => {
  it('goes out as consecutive messages, one after another', async () => {
    render(inTheme(FIRST));
    await settle();
    await type(PARAGRAPHS);
    await waitFor(() => expect(captured.onEnter).toBeTypeOf('function'));

    let sending: Promise<void> | undefined;
    await act(async () => {
      sending = captured.onEnter!();
    });
    // The next part waits for the one before it.
    await waitFor(() => expect(publishDirectEvent).toHaveBeenCalledTimes(1));
    await settle();
    expect(publishDirectEvent).toHaveBeenCalledTimes(1);
    // The composer is emptied at once.
    expect(captured.editor.isEmpty).toBe(true);

    let answered = 0;
    while (answered < publishDirectEvent.mock.calls.length) {
      await answerNext();
      answered += 1;
      await settle();
    }
    await act(async () => {
      await sending;
    });

    expect(publishDirectEvent.mock.calls.length).toBeGreaterThan(1);
    for (const [event] of publishDirectEvent.mock.calls) {
      expect(event.recipientAddress).toBe(FIRST);
    }
    expect(sentWords()).toEqual(ALL_WORDS);
    expect(getChatDraft(ME, directDraftKey(FIRST))).toBe('');
  });

  it('sends a text longer than one DM can carry, part by part', async () => {
    // About 40 KB: more than the 32 KiB one Reticulum DM may carry, while each
    // part is far below it.
    const paragraphs = Array.from({ length: 40 }, (_, paragraph) =>
      Array.from({ length: 140 }, (_, word) => `q${paragraph}w${word}`).join(
        ' '
      )
    );
    render(inTheme(FIRST));
    await settle();
    await type(paragraphs);
    await waitFor(() => expect(captured.onEnter).toBeTypeOf('function'));

    let sending: Promise<void> | undefined;
    await act(async () => {
      sending = captured.onEnter!();
    });
    await waitFor(() => expect(publishDirectEvent).toHaveBeenCalledTimes(1));
    let answered = 0;
    while (answered < publishDirectEvent.mock.calls.length) {
      await answerNext();
      answered += 1;
      await settle();
    }
    await act(async () => {
      await sending;
    });

    expect(sentWords()).toEqual(paragraphs.flatMap((text) => text.split(' ')));
  });

  it('keeps the rest in its DM once another DM is opened', async () => {
    const view = render(inTheme(FIRST));
    await settle();
    await type(PARAGRAPHS);
    await waitFor(() => expect(captured.onEnter).toBeTypeOf('function'));

    let sending: Promise<void> | undefined;
    await act(async () => {
      sending = captured.onEnter!();
    });
    await waitFor(() => expect(publishDirectEvent).toHaveBeenCalledTimes(1));
    view.rerender(inTheme(SECOND));
    await settle();
    await answerNext();
    await act(async () => {
      await sending;
    });
    await settle();

    // Only the first part went, to the first DM.
    expect(publishDirectEvent).toHaveBeenCalledTimes(1);
    const sent = sentWords();
    expect(sent).toEqual(ALL_WORDS.slice(0, sent.length));
    // The rest waits in the first DM's draft; the second DM's composer is
    // left alone.
    expect(wordsOfHtml(getChatDraft(ME, directDraftKey(FIRST)))).toEqual(
      ALL_WORDS.slice(sent.length)
    );
    expect(captured.editor.isEmpty).toBe(true);
  });

  it('puts the rest back in the composer when a part fails', async () => {
    render(inTheme(FIRST));
    await settle();
    await type(PARAGRAPHS);
    await waitFor(() => expect(captured.onEnter).toBeTypeOf('function'));

    let sending: Promise<void> | undefined;
    await act(async () => {
      sending = captured.onEnter!();
    });
    await waitFor(() => expect(publishDirectEvent).toHaveBeenCalledTimes(1));
    await answerNext();
    await waitFor(() => expect(publishDirectEvent).toHaveBeenCalledTimes(2));
    await answerNext(false);
    await act(async () => {
      await sending;
    });
    await settle();

    expect(publishDirectEvent).toHaveBeenCalledTimes(2);
    const sentFirst = wordsOfHtml(
      JSON.parse(publishDirectEvent.mock.calls[0][0].payload).messageText
    );
    expect(wordsOfHtml(captured.editor.getHTML())).toEqual(
      ALL_WORDS.slice(sentFirst.length)
    );
  });
});

describe('ChatDirect: a long Reticulum DM sent as another of the account’s names', () => {
  beforeEach(() => {
    resetChosenNameMemory();
    getDefaultStore().set(userInfoAtom, { address: ME, name: 'Primary Name' });
    rememberAccountNames(ME, ['Primary Name', 'Second Name']);
    chooseName(ME, 'Second Name', 'Primary Name');
  });

  afterEach(() => {
    getDefaultStore().set(userInfoAtom, RESET);
    resetChosenNameMemory();
  });

  /** The name each published event says it was sent as. */
  const sentAsNames = () =>
    publishDirectEvent.mock.calls.map(
      ([event]) => JSON.parse(event.payload).otherData?.asName
    );

  /** Sends what the composer holds and lets every part go through. */
  const sendAll = async () => {
    await waitFor(() => expect(captured.onEnter).toBeTypeOf('function'));
    let sending: Promise<void> | undefined;
    await act(async () => {
      sending = captured.onEnter!();
    });
    let answered = 0;
    await waitFor(() => expect(publishDirectEvent).toHaveBeenCalled());
    while (answered < publishDirectEvent.mock.calls.length) {
      await answerNext();
      answered += 1;
      await settle();
    }
    await act(async () => {
      await sending;
    });
  };

  it('sends every part as that name', async () => {
    render(inTheme(FIRST));
    await settle();
    await type(PARAGRAPHS);
    await sendAll();

    expect(publishDirectEvent.mock.calls.length).toBeGreaterThan(1);
    expect(sentWords()).toEqual(ALL_WORDS);
    expect(sentAsNames()).toEqual(
      publishDirectEvent.mock.calls.map(() => 'Second Name')
    );
  });

  it('counts that name in the size check of every part', async () => {
    render(inTheme(FIRST));
    await settle();
    await type(PARAGRAPHS);
    await sendAll();

    expect(publishDirectEvent.mock.calls.length).toBeGreaterThan(1);
    expect(wireBytesChecks).toHaveLength(publishDirectEvent.mock.calls.length);
    for (const otherData of wireBytesChecks) {
      expect(otherData).toMatchObject({ asName: 'Second Name' });
    }
  });

  it('sends every message of a new chat as that name', async () => {
    render(inTheme(null));
    await settle();
    await act(async () => {
      executeEvent('setDirectToValueNewChat', { directToValue: FIRST });
    });
    await settle();
    await type(PARAGRAPHS);
    await sendAll();

    expect(publishDirectEvent.mock.calls.length).toBeGreaterThan(1);
    for (const [event] of publishDirectEvent.mock.calls) {
      expect(event.recipientAddress).toBe(FIRST);
    }
    expect(sentWords()).toEqual(ALL_WORDS);
    expect(sentAsNames()).toEqual(
      publishDirectEvent.mock.calls.map(() => 'Second Name')
    );
  });

  it('sends an edit as the name its message was sent as', async () => {
    render(inTheme(FIRST));
    await settle();
    for (const decryptedData of [
      { specialId: 'old-1', type: '', asName: 'Earlier Name' },
      { specialId: 'old-2', type: '' },
    ]) {
      await act(async () => {
        captured.chatList.onEdit({
          signature: `sig-${decryptedData.specialId}`,
          sender: ME,
          text: '<p>earlier message</p>',
          decryptedData,
        });
      });
      await type(['edited message']);
      await sendAll();
    }

    expect(
      publishDirectEvent.mock.calls.map(([event]) => event.eventType)
    ).toEqual(['edit', 'edit']);
    expect(sentAsNames()).toEqual(['Earlier Name', undefined]);
  });
});

// A moment after a message goes out, the chat list hears of it (it scrolls
// down): only while the DM is still shown. Nothing may come once the chat
// has unmounted, such as at the end of a test.
describe('ChatDirect: telling the chat list of a send', () => {
  let heard = 0;
  const hear = () => {
    heard += 1;
  };

  beforeEach(() => {
    heard = 0;
    subscribeToEvent('sent-new-message-group', hear);
  });

  afterEach(() => {
    unsubscribeFromEvent('sent-new-message-group', hear);
  });

  /**
   * Sends a short message; the node takes it once answered. The send is
   * handed back in an object, so that awaiting this doesn't wait for it.
   */
  const startSend = async () => {
    await type(['a message']);
    await waitFor(() => expect(captured.onEnter).toBeTypeOf('function'));
    let sending: Promise<void> | undefined;
    await act(async () => {
      sending = captured.onEnter!();
    });
    await waitFor(() => expect(publishDirectEvent).toHaveBeenCalledTimes(1));
    return { sending: sending! };
  };

  it('tells it a moment after a message goes out', async () => {
    render(inTheme(FIRST));
    await settle();
    const { sending } = await startSend();
    await answerNext();
    await act(async () => {
      await sending;
    });
    await settle(300);

    expect(heard).toBe(1);
  });

  it('tells it nothing once the DM has closed', async () => {
    const view = render(inTheme(FIRST));
    await settle();
    const { sending } = await startSend();
    await waitFor(() => expect(publishAnswers).toHaveLength(1));
    // The send ends and the DM closes in one go: in separate steps, a slow
    // runner could let the 150 ms pass in between, while the DM was shown.
    await act(async () => {
      publishAnswers[0].resolve({ success: true });
      await sending;
      view.unmount();
    });
    await settle(300);

    expect(heard).toBe(0);
  });

  it('tells it nothing for a send that ends after the DM closed', async () => {
    const view = render(inTheme(FIRST));
    await settle();
    const { sending } = await startSend();
    view.unmount();
    await answerNext();
    await act(async () => {
      await sending;
    });
    await settle(300);

    expect(heard).toBe(0);
  });
});
