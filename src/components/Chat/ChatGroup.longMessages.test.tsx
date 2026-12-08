import { ThemeProvider } from '@mui/material/styles';
import { Editor } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import type { ComponentProps } from 'react';
import { screen } from '@testing-library/react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { darkTheme } from '../../styles/theme-dark';
// A real i18n instance, so `t` keeps its identity between renders.
import '../../i18n/i18n';
import {
  GROUP_MESSAGE_LIMIT_WARNING,
  MAX_SIZE_MESSAGE,
} from '../../constants/constants';
import { jsonPayloadSize } from '../../utils/chat/splitLongMessage';
import {
  MessageQueueProvider,
  useMessageQueue,
} from '../../messaging/MessageQueueContext';
import { getDefaultStore } from 'jotai';
import { RESET } from 'jotai/utils';
import { balanceAtom, userInfoAtom } from '../../atoms/global';
import { getChatDraft, groupChannelDraftKey } from '../../utils/chatDrafts';
import {
  chooseName,
  rememberAccountNames,
  resetChosenNameMemory,
} from '../../utils/chosenName';
import { utf8ByteLength } from '../../utils/chat/splitLongMessage';
import { subscribeToEvent, unsubscribeFromEvent } from '../../utils/events';
import { ChatGroup } from './ChatGroup';
import { sentAsNameBytes } from './sentAsName';

// A text over the size limit, sent from ChatGroup's composer the way Group
// mounts it: a real editor, the real message queue, and the node's answers
// read through window.reticulumChat (or, for an on-chain group,
// window.sendMessage).

const captured = vi.hoisted(() => ({
  tiptap: null as any,
  chatList: null as any,
  editor: null as any,
  // What the chat published, in order.
  published: [] as any[],
  // Whether the node takes the nth publish (1-based); all by default.
  accepts: null as null | ((count: number) => boolean),
  publishCalls: 0,
  // How long the node takes to answer each publish.
  publishDelayMs: 0,
  // Holds the nth publish (1-based) until released; none by default.
  holds: {} as Record<number, Promise<void>>,
  // The message queue, as Group reads it (its sign-out clears it).
  queue: null as any,
  // Off for an on-chain group.
  reticulumEnabled: true,
  // The CHAT texts an on-chain group sent, in order.
  chatTexts: [] as string[],
  // A group key load still under way, as getSecretKey answers it.
  keyLoad: null as null | Promise<unknown>,
  // What the thread (discussion) dialog was given last.
  discussion: null as any,
  // How encryption answers, when set; by default it leaves the data as it is.
  encryptAnswer: null as null | ((data: string) => unknown),
}));

function none() {
  return null;
}

vi.mock('./TipTap', async () => {
  const { useEffect } = await import('react');
  function MockTiptap(props: any) {
    captured.tiptap = props;
    useEffect(() => {
      props.setEditorRef(captured.editor);
    }, [props.setEditorRef]);
    return null;
  }
  return { default: MockTiptap };
});
vi.mock('./ChatList', () => ({
  ChatList: (props: any) => {
    captured.chatList = props;
    return null;
  },
}));
vi.mock('./SpellCheckContextMenu', () => ({
  SpellCheckContextMenu: ({ children }: any) => children,
}));
vi.mock('../../App', async () => {
  const { createContext } = await import('react');
  return {
    getBaseApiReact: () => 'http://127.0.0.1:12391',
    getBaseApiReactSocket: () => 'ws://127.0.0.1:12391',
    pauseAllQueues: () => undefined,
    resumeAllQueues: () => undefined,
    QORTAL_APP_CONTEXT: createContext({ show: async () => undefined }),
  };
});
vi.mock('../../background/background.ts', () => ({
  getFee: async () => ({ fee: '0' }),
  isExtMsg: () => false,
}));
vi.mock('../../hooks/useReticulumGroupChat', () => {
  const noop = async () => undefined;
  const chat = {
    events: [],
    initialHistoryReady: true,
    hasOlder: false,
    hasNewer: false,
    historyWindowRevision: 0,
    loadingOlder: false,
    loadingNewer: false,
    loadOlder: noop,
    loadNewer: noop,
    jumpToLatest: noop,
    openAroundEvent: noop,
    publishEvent: async (event: unknown) => {
      captured.publishCalls += 1;
      const hold = captured.holds[captured.publishCalls];
      if (hold) await hold;
      if (captured.publishDelayMs) {
        await new Promise((done) => setTimeout(done, captured.publishDelayMs));
      }
      if (captured.accepts && !captured.accepts(captured.publishCalls)) {
        return { success: false, error: 'offline' };
      }
      captured.published.push(event);
      return { success: true };
    },
    sendTyping: noop,
    typing: {},
    visibilityChange: null,
    discussionIndex: { rootByEventId: {}, replyCounts: {} },
    getDiscussionMessages: async () => [],
  };
  return {
    isDisabledTyping: true,
    useReticulumGroupChat: () => ({
      ...chat,
      enabled: captured.reticulumEnabled,
    }),
  };
});
vi.mock('../Group/groupApi', () => ({
  getGroupMembers: async () => ({ members: [] }),
  getGroupAdminsAddress: async () => [],
  getPrimaryNamesForAddresses: async () => ({}),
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
vi.mock('./ReticulumDiscussionDialog', () => ({
  ReticulumDiscussionDialog: (props: any) => {
    captured.discussion = props;
    return null;
  },
}));
vi.mock('./ReticulumGroupCalendarDialog', () => ({
  ReticulumGroupCalendarDialog: none,
}));
vi.mock('./AdminSpaceInner', () => ({ AdminSpaceInner: none }));
vi.mock('../Apps/AppViewerContainer', () => ({ default: none }));
vi.mock('../Snackbar/LoadingSnackbar', () => ({ LoadingSnackbar: none }));
vi.mock('../Snackbar/Snackbar', () => ({ CustomizedSnackbars: none }));
vi.mock('emoji-picker-react', () => ({
  default: none,
  EmojiStyle: { NATIVE: 'native' },
  Theme: { DARK: 'dark', LIGHT: 'light' },
}));
vi.mock('./reticulumImagePreparation', () => ({
  compressReticulumImageFile: async (file: File) => file,
  convertReticulumGifFile: async () => null,
  isReticulumCompressibleImage: () => false,
  isReticulumGifFile: async () => false,
}));

const ME = 'QaU2XUB6iMgM9YUJnYRkxwVKJd322hJh91';

const channel = (groupId: number, channelId: string) => ({
  channelId,
  groupId,
  name: channelId,
  categoryId: null,
  position: 0,
  archived: false,
});

// Anything the chat asks the node answers "nothing", but the channel list.
const stubReticulum = (groupId: number) => {
  const known: Record<string, unknown> = {
    isEnabled: async () => captured.reticulumEnabled,
    listSilences: async () => [],
    getCalendarEvents: async () => [],
    getMessageHistory: async () => [],
    search: async () => ({ results: [] }),
    subscribeGroup: async () => ({ success: true }),
    reserveAuthorSequence: async () => ({
      authorStreamId: 'a'.repeat(32),
      authorSeq: 1,
    }),
    getChannelMetadataBundle: async () => ({
      ready: true,
      categories: [],
      channels: [channel(groupId, 'general')],
    }),
  };
  (window as any).reticulumChat = new Proxy(known, {
    get(target, prop) {
      if (prop in target) return target[prop as string];
      if (typeof prop === 'string' && /^on[A-Z]/.test(prop)) {
        return () => () => undefined;
      }
      return async () => null;
    },
  });
  (window as any).reticulumResources = new Proxy(
    {} as Record<string, unknown>,
    {
      get(target, prop) {
        if (prop in target) return target[prop as string];
        return async () => null;
      },
    }
  );
};

class NoopObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
  takeRecords() {
    return [];
  }
}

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

let root: Root | null = null;
let container: HTMLDivElement | null = null;

beforeEach(() => {
  // Driven by React's scheduler, as the app runs it (see the drafts test).
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', false);
  vi.stubGlobal('ResizeObserver', NoopObserver);
  vi.stubGlobal('IntersectionObserver', NoopObserver);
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
  localStorage.clear();
  captured.tiptap = null;
  captured.chatList = null;
  captured.published = [];
  captured.accepts = null;
  captured.publishCalls = 0;
  captured.publishDelayMs = 0;
  captured.holds = {};
  captured.queue = null;
  captured.reticulumEnabled = true;
  captured.chatTexts = [];
  captured.keyLoad = null;
  captured.discussion = null;
  captured.encryptAnswer = null;
  captured.editor = new Editor({ extensions: [StarterKit], content: '' });
  stubReticulum(101);
  (window as any).sendMessage = async (type: string, payload: any) => {
    if (type === 'signReticulumChatEvent') {
      return {
        authorAddress: ME,
        authorPublicKey: `public-key-${ME}`,
        signature: 'signature',
      };
    }
    // Encryption leaves the base64 as it is, so what was sent can be read.
    if (type === 'encryptSingle') {
      return captured.encryptAnswer
        ? captured.encryptAnswer(payload.data)
        : payload.data;
    }
    if (type === 'sendChatGroup') {
      captured.chatTexts.push(payload.messageText);
      return { signature: `signature-${captured.chatTexts.length}` };
    }
    return {};
  };
});

afterEach(() => {
  root?.unmount();
  root = null;
  container?.remove();
  container = null;
  captured.editor?.destroy();
  vi.unstubAllGlobals();
  delete (window as any).reticulumChat;
  delete (window as any).reticulumResources;
  delete (window as any).sendMessage;
});

function QueueProbe() {
  captured.queue = useMessageQueue();
  return null;
}

const show = (props: Record<string, unknown> = {}) => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  root.render(
    <ThemeProvider theme={darkTheme}>
      <MessageQueueProvider>
        <QueueProbe />
        <ChatGroup
          {...({
            myAddress: ME,
            selectedGroup: 101,
            selectedGroupName: 'Group 101',
            getSecretKey: async () => null,
            secretKey: null,
            isPrivate: false,
            isActive: true,
            hide: false,
            hideView: false,
            triedToFetchSecretKey: true,
            handleSecretKeyCreationInProgress: () => undefined,
            getTimestampEnterChatParent: () => undefined,
            ...props,
          } as unknown as ComponentProps<typeof ChatGroup>)}
        />
      </MessageQueueProvider>
    </ThemeProvider>
  );
};

const settle = (ms = 100) => new Promise<void>((done) => setTimeout(done, ms));

const waitUntil = async (check: () => boolean, ms = 5000) => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out');
    await settle(50);
  }
};

/**
 * Mounts the chat of a Reticulum group, which sends nothing until the group's
 * channel list is in.
 */
const showReady = async () => {
  show();
  await waitUntil(() =>
    screen
      .queryAllByText('general')
      .some((element) => Boolean(element.closest('button')))
  );
};

// Paragraphs of distinct words, about 1,000 bytes each.
const PARAGRAPHS = Array.from({ length: 10 }, (_, paragraph) =>
  Array.from({ length: 140 }, (_, word) => `p${paragraph}w${word}`).join(' ')
);

const type = (paragraphs: string[]) => {
  captured.editor.commands.setContent(
    paragraphs.map((text) => `<p>${text}</p>`).join(''),
    true
  );
};

/** The words a document holds, in order. */
const wordsOf = (node: any): string[] =>
  node?.type === 'text'
    ? String(node.text).split(/\s+/).filter(Boolean)
    : (node?.content || []).flatMap(wordsOf);

const sentDocs = () =>
  captured.published.map(
    (event) => JSON.parse(event.encryptedPayload).messageText
  );

const ALL_WORDS = PARAGRAPHS.flatMap((text) => text.split(' '));

const wordsOfHtml = (html: string) =>
  html
    .replace(/<[^>]*>/g, ' ')
    .split(/\s+/)
    .filter(Boolean);

// The line under the composer: the text's size in bytes, or over the limit
// how many messages the text will be sent as.
const sizeLine = () => screen.queryByText(/bytes out of a maximum of/);
const SPLIT_LINE = /it will be sent as \d+ messages/;

/** A one-paragraph document the group composer counts as `size` bytes. */
const docOfSize = (size: number) => {
  const docOf = (letters: number) => ({
    type: 'doc',
    content: [
      {
        type: 'paragraph',
        content: [{ type: 'text', text: 'a'.repeat(letters) }],
      },
    ],
  });
  return docOf(1 + size - jsonPayloadSize(docOf(1)));
};

describe('ChatGroup: a text over the size limit', () => {
  it('goes out as consecutive messages, in order, each within the limit', async () => {
    // The composer empties once the parts are queued; a node that takes a
    // while answers each of them later.
    captured.publishDelayMs = 120;
    await showReady();
    type(PARAGRAPHS);
    await captured.tiptap.onEnter();
    await waitUntil(() => captured.editor.isEmpty);
    await waitUntil(
      () => sentDocs().flatMap(wordsOf).length >= ALL_WORDS.length
    );

    expect(captured.published.length).toBeGreaterThan(1);
    for (const event of captured.published) {
      expect(event.eventType).toBe('message');
      expect(
        new TextEncoder().encode(
          JSON.stringify(JSON.parse(event.encryptedPayload).messageText)
        ).byteLength
      ).toBeLessThanOrEqual(MAX_SIZE_MESSAGE);
    }
    expect(sentDocs().flatMap(wordsOf)).toEqual(ALL_WORDS);
  }, 15000);

  it('puts the rest back in the composer once the queue gives up on a part', async () => {
    // The node takes the first message and never the second.
    captured.accepts = (count) => count === 1;
    await showReady();
    type(PARAGRAPHS);
    await captured.tiptap.onEnter();
    // Three tries of the second part, 750 ms apart, then the rest comes back.
    await waitUntil(() => !captured.editor.isEmpty, 8000);
    await settle(300);

    expect(captured.published).toHaveLength(1);
    const sent = sentDocs().flatMap(wordsOf);
    const all = PARAGRAPHS.flatMap((text) => text.split(' '));
    expect(sent).toEqual(all.slice(0, sent.length));
    // Nothing after the gap went out: the composer holds all of the rest.
    expect(wordsOf(captured.editor.getJSON())).toEqual(all.slice(sent.length));
    expect(captured.publishCalls).toBe(4);
  }, 15000);

  it('puts the text of the last part back once the queue gives up on it', async () => {
    // Two parts; the node takes the first and never the second, the last.
    const words = PARAGRAPHS.slice(0, 5).flatMap((text) => text.split(' '));
    captured.accepts = (count) => count === 1;
    await showReady();
    type(PARAGRAPHS.slice(0, 5));
    await captured.tiptap.onEnter();
    await waitUntil(() => captured.editor.isEmpty);
    // The last part is tried three times, 750 ms apart.
    await waitUntil(() => captured.publishCalls >= 4, 8000);
    await waitUntil(() => !captured.editor.isEmpty, 3000);

    expect(captured.published).toHaveLength(1);
    expect(captured.publishCalls).toBe(4);
    const sent = sentDocs().flatMap(wordsOf);
    expect(sent).toEqual(words.slice(0, sent.length));
    expect(wordsOf(captured.editor.getJSON())).toEqual(
      words.slice(sent.length)
    );
  }, 15000);

  it('keeps the rest of the text when the queue is cleared at sign-out', async () => {
    let releaseFirst!: () => void;
    captured.holds[1] = new Promise<void>((done) => {
      releaseFirst = done;
    });
    await showReady();
    type(PARAGRAPHS);
    await captured.tiptap.onEnter();
    await waitUntil(() => captured.editor.isEmpty);
    await waitUntil(() => captured.publishCalls === 1);

    // Signing out clears the message queue while the first part is out.
    captured.queue.clearStatesMessageQueueProvider();
    releaseFirst();
    const draft = () =>
      wordsOfHtml(getChatDraft(ME, groupChannelDraftKey(101, 'general')));
    await waitUntil(() => !captured.editor.isEmpty || draft().length > 0, 3000);

    expect(captured.published).toHaveLength(1);
    const sent = sentDocs().flatMap(wordsOf);
    expect(sent).toEqual(ALL_WORDS.slice(0, sent.length));
    // The rest waits in the composer, or in the channel's draft.
    const inComposer = wordsOf(captured.editor.getJSON());
    expect(inComposer.length ? inComposer : draft()).toEqual(
      ALL_WORDS.slice(sent.length)
    );
  }, 15000);

  it('keeps an edit over the limit in the composer, unsent', async () => {
    await showReady();
    captured.chatList.onEdit({
      signature: 'sig-earlier',
      sender: ME,
      messageText: '<p>earlier message</p>',
      text: '<p>earlier message</p>',
    });
    await settle(200);
    type(PARAGRAPHS);
    await captured.tiptap.onEnter();
    await settle(300);

    expect(captured.publishCalls).toBe(0);
    expect(wordsOf(captured.editor.getJSON())).toEqual(
      PARAGRAPHS.flatMap((text) => text.split(' '))
    );
  });
});

describe('ChatGroup: the size line under the composer', () => {
  const typeOfSize = (size: number) => {
    captured.editor.commands.setContent(docOfSize(size), true);
    expect(jsonPayloadSize(captured.editor.getJSON())).toBe(size);
  };

  it('shows the size only once the text is over GROUP_MESSAGE_LIMIT_WARNING bytes', async () => {
    await showReady();
    typeOfSize(GROUP_MESSAGE_LIMIT_WARNING + 1);
    await waitUntil(
      () =>
        sizeLine()?.textContent ===
        `Your message size is of ${GROUP_MESSAGE_LIMIT_WARNING + 1} bytes out of a maximum of ${MAX_SIZE_MESSAGE}`
    );

    typeOfSize(GROUP_MESSAGE_LIMIT_WARNING);
    await waitUntil(
      () =>
        !sizeLine()?.textContent?.includes(
          `${GROUP_MESSAGE_LIMIT_WARNING + 1} bytes`
        )
    );

    expect(sizeLine()).toBeNull();
  });
});

describe('ChatGroup: a text over the size limit in a private on-chain group', () => {
  const KEY = { 0: { messageKey: 'group-key', nonce: 'nonce' } };

  /** The HTML of each CHAT message sent, read from its base64 JSON. */
  const sentHtml = () =>
    captured.chatTexts.map(
      (text) =>
        JSON.parse(
          new TextDecoder().decode(
            Uint8Array.from(atob(text), (char) => char.charCodeAt(0))
          )
        ).message as string
    );
  const sentWords = () => sentHtml().flatMap(wordsOfHtml);

  const showPrivateGroup = () =>
    show({
      // Loading the group key goes to the network once the key loaded last
      // is more than ten minutes old.
      getSecretKey: () => captured.keyLoad || Promise.resolve(KEY),
      secretKey: KEY,
      isPrivate: true,
    });

  beforeEach(() => {
    captured.reticulumEnabled = false;
    // Enough QORT for on-chain chat.
    getDefaultStore().set(balanceAtom, 100);
  });

  it('goes out as consecutive messages, in order', async () => {
    showPrivateGroup();
    await settle(300);
    type(PARAGRAPHS);
    await captured.tiptap.onEnter();
    await waitUntil(() => sentWords().length >= ALL_WORDS.length, 10000);
    await settle(300);

    expect(captured.chatTexts.length).toBeGreaterThan(1);
    expect(sentWords()).toEqual(ALL_WORDS);
  }, 20000);

  it('sends only the text the composer held at Enter, not what is typed while the group key loads', async () => {
    let keyLoaded!: (key: unknown) => void;
    captured.keyLoad = new Promise((done) => {
      keyLoaded = done;
    });
    showPrivateGroup();
    await settle(300);
    type(PARAGRAPHS);
    const sending = captured.tiptap.onEnter();
    // The next message is typed while the key loads.
    captured.editor.commands.insertContentAt(
      captured.editor.state.doc.content.size,
      '<p>next1 next2 next3</p>'
    );
    keyLoaded(KEY);
    await sending;
    await waitUntil(() => sentWords().length >= ALL_WORDS.length, 10000);
    await settle(300);

    expect(sentWords()).toEqual(ALL_WORDS);
  }, 20000);

  it('shows no size or message count of an earlier text once measuring fails', async () => {
    showPrivateGroup();
    await settle(300);
    type(PARAGRAPHS);
    // The composer measures by encrypting the text, as sending does.
    await waitUntil(() => Boolean(screen.queryByText(SPLIT_LINE)), 10000);

    // From now on encrypting fails, and the text changes.
    let failures = 0;
    captured.encryptAnswer = () => {
      failures += 1;
      return { error: 'Encryption failed' };
    };
    type(PARAGRAPHS.slice(0, 6));
    await waitUntil(() => failures > 0);
    await settle(200);

    expect(screen.queryByText(SPLIT_LINE)).toBeNull();
    expect(sizeLine()).toBeNull();

    // Once encrypting works again, the text the composer holds is measured.
    captured.encryptAnswer = null;
    type(PARAGRAPHS.slice(0, 5));
    await waitUntil(() => Boolean(screen.queryByText(SPLIT_LINE)), 10000);
  }, 20000);

  it('keeps the count of a later text when measuring an earlier one fails after it', async () => {
    showPrivateGroup();
    await settle(300);
    // The first encryption answers only when released, and with a failure.
    let releaseFirst!: () => void;
    let calls = 0;
    captured.encryptAnswer = (data) => {
      calls += 1;
      if (calls > 1) return data;
      return new Promise((done) => {
        releaseFirst = () => done({ error: 'Encryption failed' });
      });
    };
    type(PARAGRAPHS.slice(0, 6));
    await waitUntil(() => calls === 1);
    // The text changes while that measurement waits; the next one is shown.
    type(PARAGRAPHS);
    await waitUntil(() => Boolean(screen.queryByText(SPLIT_LINE)), 10000);
    const line = screen.getByText(SPLIT_LINE).textContent;

    releaseFirst();
    await settle(300);

    expect(screen.queryByText(SPLIT_LINE)?.textContent).toBe(line);
  }, 20000);
});

describe('ChatGroup: a long text sent as another of the account’s names', () => {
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
  const publishedNames = () =>
    captured.published.map(
      (event) => JSON.parse(event.encryptedPayload).asName
    );
  /** Every message the queue holds, in every chat. */
  const queuedRows = () =>
    Object.values(captured.queue.queueChats || {}).flat() as any[];

  it('sends every part as that name, and shows them under it while they wait', async () => {
    let releaseFirst!: () => void;
    captured.holds[1] = new Promise<void>((done) => {
      releaseFirst = done;
    });
    await showReady();
    type(PARAGRAPHS);
    await captured.tiptap.onEnter();
    await waitUntil(() => captured.publishCalls === 1);

    expect(queuedRows().length).toBeGreaterThan(1);
    for (const row of queuedRows()) {
      expect(row.message.senderName).toBe('Second Name');
    }
    releaseFirst();
    await waitUntil(
      () => sentDocs().flatMap(wordsOf).length >= ALL_WORDS.length
    );

    expect(sentDocs().flatMap(wordsOf)).toEqual(ALL_WORDS);
    expect(publishedNames()).toEqual(
      captured.published.map(() => 'Second Name')
    );
  }, 15000);

  it('sends an edit as the name its message was sent as', async () => {
    await showReady();
    for (const decryptedData of [
      { specialId: 'old-1', type: '', asName: 'Earlier Name' },
      { specialId: 'old-2', type: '' },
    ]) {
      captured.chatList.onEdit({
        signature: `sig-${decryptedData.specialId}`,
        sender: ME,
        messageText: '<p>earlier message</p>',
        text: '<p>earlier message</p>',
        decryptedData,
      });
      await settle(200);
      type(['edited message']);
      const before = captured.published.length;
      await captured.tiptap.onEnter();
      await waitUntil(() => captured.published.length === before + 1);
    }

    expect(captured.published.map((event) => event.eventType)).toEqual([
      'edit',
      'edit',
    ]);
    expect(publishedNames()).toEqual(['Earlier Name', undefined]);
  }, 15000);

  it('sends every reply of a long thread reply as that name', async () => {
    await showReady();
    captured.chatList.onOpenReticulumDiscussion({ signature: 'root-event' });
    await waitUntil(() => Boolean(captured.discussion?.open));
    const drafts = ['one', 'two', 'three'].map((word) => ({
      htmlContent: `<p>${word}</p>`,
      messageText: {
        type: 'doc',
        content: [
          { type: 'paragraph', content: [{ type: 'text', text: word }] },
        ],
      },
    }));

    expect(await captured.discussion.onSend(drafts)).toBe(3);
    expect(sentDocs().flatMap(wordsOf)).toEqual(['one', 'two', 'three']);
    expect(
      captured.published.map(
        (event) => JSON.parse(event.encryptedPayload).repliedTo
      )
    ).toEqual(['root-event', 'root-event', 'root-event']);
    expect(publishedNames()).toEqual([
      'Second Name',
      'Second Name',
      'Second Name',
    ]);
  }, 15000);

  it('sends every message of a private on-chain group as that name, each within the limit', async () => {
    const KEY = { 0: { messageKey: 'group-key', nonce: 'nonce' } };
    captured.reticulumEnabled = false;
    getDefaultStore().set(balanceAtom, 100);
    show({
      getSecretKey: () => Promise.resolve(KEY),
      secretKey: KEY,
      isPrivate: true,
    });
    await settle(300);
    type(PARAGRAPHS);
    await captured.tiptap.onEnter();
    // Encryption leaves the base64 as it is, so what was sent can be read.
    const sent = () =>
      captured.chatTexts.map((text) =>
        JSON.parse(
          new TextDecoder().decode(
            Uint8Array.from(atob(text), (char) => char.charCodeAt(0))
          )
        )
      );
    await waitUntil(
      () =>
        sent().flatMap((json) => wordsOfHtml(json.message)).length >=
        ALL_WORDS.length,
      10000
    );
    await settle(300);

    expect(sent().flatMap((json) => wordsOfHtml(json.message))).toEqual(
      ALL_WORDS
    );
    expect(sent().map((json) => json.asName)).toEqual(
      captured.chatTexts.map(() => 'Second Name')
    );
    for (const text of captured.chatTexts) {
      expect(text.length).toBeLessThanOrEqual(MAX_SIZE_MESSAGE);
    }
  }, 20000);
});

describe('ChatGroup: the size line of a private on-chain group, sent as a long name', () => {
  // Registered names take up to 40 characters.
  const LONG_NAME = 'A Name Forty Characters Long For Testing';
  const KEY = { 0: { messageKey: 'group-key', nonce: 'nonce' } };

  beforeEach(() => {
    resetChosenNameMemory();
    getDefaultStore().set(userInfoAtom, { address: ME, name: 'Primary Name' });
    getDefaultStore().set(balanceAtom, 100);
    rememberAccountNames(ME, ['Primary Name', LONG_NAME]);
    captured.reticulumEnabled = false;
  });

  afterEach(() => {
    getDefaultStore().set(userInfoAtom, RESET);
    resetChosenNameMemory();
  });

  const showGroup = async () => {
    show({
      getSecretKey: () => Promise.resolve(KEY),
      secretKey: KEY,
      isPrivate: true,
    });
    await settle(300);
  };

  // The legacy private-group rule with this test's encryption, which leaves
  // the base64 as it is: the HTML as JSON, as JSON again with `extraBytes`
  // beside it, in base64, plus 200.
  const ruleSize = (html: string, extraBytes: number) =>
    4 *
      Math.ceil(
        utf8ByteLength(
          JSON.stringify(JSON.stringify(html) + ' '.repeat(extraBytes))
        ) / 3
      ) +
    200;

  // The fewest words one message holds only without the name.
  const wordsThatFitAloneOnly = () => {
    const nameBytes = sentAsNameBytes({ asName: LONG_NAME });
    const htmlOf = (count: number) =>
      `<p>${ALL_WORDS.slice(0, count).join(' ')}</p>`;
    let count = 1;
    while (ruleSize(htmlOf(count), nameBytes) <= MAX_SIZE_MESSAGE) count += 1;
    expect(ruleSize(htmlOf(count), 0)).toBeLessThanOrEqual(MAX_SIZE_MESSAGE);
    return ALL_WORDS.slice(0, count);
  };

  const sizeLineSays = (text: string | RegExp) =>
    waitUntil(() => Boolean(screen.queryByText(text)));
  const SPLIT_IN_TWO = 'Long message: it will be sent as 2 messages.';

  /** The payloads of the CHAT texts sent (the base64 is left as it is). */
  const sent = () =>
    captured.chatTexts.map((text) =>
      JSON.parse(
        new TextDecoder().decode(
          Uint8Array.from(atob(text), (char) => char.charCodeAt(0))
        )
      )
    );

  it('says a text the name tips over the limit goes out as two messages, and sends two', async () => {
    chooseName(ME, LONG_NAME, 'Primary Name');
    const words = wordsThatFitAloneOnly();
    await showGroup();
    type([words.join(' ')]);
    await sizeLineSays(SPLIT_IN_TWO);

    await captured.tiptap.onEnter();
    await waitUntil(
      () =>
        sent().flatMap((json) => wordsOfHtml(json.message)).length >=
        words.length,
      10000
    );
    await settle(300);

    expect(sent().flatMap((json) => wordsOfHtml(json.message))).toEqual(words);
    expect(sent().map((json) => json.asName)).toEqual([LONG_NAME, LONG_NAME]);
    for (const text of captured.chatTexts) {
      expect(text.length).toBeLessThanOrEqual(MAX_SIZE_MESSAGE);
    }
  }, 20000);

  it('counts no name for an edit, which keeps its message’s name', async () => {
    chooseName(ME, LONG_NAME, 'Primary Name');
    const words = wordsThatFitAloneOnly();
    await showGroup();
    captured.chatList.onEdit({
      signature: 'sig-earlier',
      sender: ME,
      messageText: '<p>earlier message</p>',
      text: '<p>earlier message</p>',
      decryptedData: { specialId: 'earlier', type: '' },
    });
    await settle(200);
    type([words.join(' ')]);
    // Within the limit, as the edit is sent: one message, no name.
    await sizeLineSays(/^Your message size is of /);
    expect(screen.queryByText(/^Edited messages cannot be split/)).toBeNull();

    await captured.tiptap.onEnter();
    await waitUntil(() => captured.chatTexts.length === 1);
    await settle(300);
    expect(captured.chatTexts).toHaveLength(1);
    expect(sent()[0].asName).toBeUndefined();
    expect(wordsOfHtml(sent()[0].message)).toEqual(words);
  }, 20000);

  it('counts again when the name is chosen while the text is in the composer', async () => {
    const words = wordsThatFitAloneOnly();
    await showGroup();
    type([words.join(' ')]);
    await sizeLineSays(/^Your message size is of /);

    chooseName(ME, LONG_NAME, 'Primary Name');
    await sizeLineSays(SPLIT_IN_TWO);
  }, 20000);
});

// A moment after a message goes out, the chat list hears of it (it scrolls
// down): only while the chat is still shown. Nothing may come once the chat
// has unmounted, such as at the end of a test.
describe('ChatGroup: telling the chat list of a send', () => {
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

  it('tells it a moment after a message goes out', async () => {
    await showReady();
    type(['a message']);
    await captured.tiptap.onEnter();
    await waitUntil(() => captured.published.length === 1);
    await settle(300);

    expect(heard).toBe(1);
  }, 15000);

  it('tells it nothing once the chat has closed', async () => {
    await showReady();
    type(['a message']);
    await captured.tiptap.onEnter();
    root?.unmount();
    root = null;
    await settle(300);

    expect(heard).toBe(0);
  }, 15000);

  it('tells it nothing for a send that ends after the chat closed', async () => {
    // A private on-chain group whose key is still loading: the send waits
    // for it.
    const key = { 0: { messageKey: 'group-key', nonce: 'nonce' } };
    let keyLoaded!: (loaded: unknown) => void;
    const keyLoad = new Promise((done) => {
      keyLoaded = done;
    });
    captured.reticulumEnabled = false;
    const store = getDefaultStore();
    const balanceBefore = store.get(balanceAtom);
    store.set(balanceAtom, 100);
    try {
      show({ getSecretKey: () => keyLoad, secretKey: key, isPrivate: true });
      await settle(300);
      type(['a message']);
      const sending = captured.tiptap.onEnter();
      root?.unmount();
      root = null;
      keyLoaded(key);
      await sending;
      await settle(300);

      expect(heard).toBe(0);
    } finally {
      store.set(balanceAtom, balanceBefore);
    }
  }, 15000);
});
