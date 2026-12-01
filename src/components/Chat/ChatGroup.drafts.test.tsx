import { ThemeProvider } from '@mui/material/styles';
import { screen } from '@testing-library/react';
import type { ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { darkTheme } from '../../styles/theme-dark';
// A real i18n instance, so `t` keeps its identity between renders.
import '../../i18n/i18n';
import {
  getChatDraft,
  groupChannelDraftKey,
  setChatDraft,
} from '../../utils/chatDrafts';
import { ChatGroup } from './ChatGroup';

// Each channel keeps its own draft, with ChatGroup mounted the way Group
// mounts it: one ChatGroup that gets a new `selectedGroup`, its channel list
// read from the node through window.reticulumChat.

const captured = vi.hoisted(() => ({
  tiptap: null as any,
  chatList: null as any,
  // What the chat published, in order.
  published: [] as any[],
}));

function none() {
  return null;
}

// A composer that keeps its text, so a switch shows what goes in.
const composer = vi.hoisted(() => {
  const state = {
    html: '',
    handlers: new Set<(update: unknown) => void>(),
  };
  const textOf = () => state.html.replace(/<[^>]*>/g, '');
  const editor: any = {
    isDestroyed: false,
    isEditable: true,
    get isEmpty() {
      return textOf() === '';
    },
    getHTML: () => state.html || '<p></p>',
    getJSON: () => ({ type: 'doc', content: [] }),
    getText: () => textOf(),
    on: (event: string, handler: (update: unknown) => void) => {
      if (event === 'update') state.handlers.add(handler);
    },
    off: (_event: string, handler: (update: unknown) => void) => {
      state.handlers.delete(handler);
    },
    setEditable: () => undefined,
    commands: {
      setContent: (html: unknown) => {
        state.html = typeof html === 'string' ? html : '';
        return true;
      },
      clearContent: () => {
        state.html = '';
        return true;
      },
      blur: () => true,
      focus: () => true,
    },
  };
  const chain: any = {
    focus: () => chain,
    clearContent: () => {
      state.html = '';
      return chain;
    },
    setContent: (html: unknown) => {
      state.html = typeof html === 'string' ? html : '';
      return chain;
    },
    insertContent: () => chain,
    run: () => true,
  };
  editor.chain = () => chain;
  return { state, editor };
});

/** What the user typed: the text changes and the editor says so. */
const type = (html: string) => {
  composer.state.html = html;
  for (const handler of [...composer.state.handlers]) {
    handler({ transaction: { docChanged: true } });
  }
};

vi.mock('./TipTap', async () => {
  const { useEffect } = await import('react');
  function MockTiptap(props: any) {
    captured.tiptap = props;
    useEffect(() => {
      props.setEditorRef(composer.editor);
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
    enabled: true,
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
      captured.published.push(event);
      return { success: true };
    },
    sendTyping: noop,
    typing: {},
    visibilityChange: null,
    discussionIndex: { rootByEventId: {}, replyCounts: {} },
    getDiscussionMessages: async () => [],
  };
  return { isDisabledTyping: true, useReticulumGroupChat: () => chat };
});
vi.mock('../../messaging/MessageQueueContext.tsx', () => {
  const queue = {
    queueChats: {},
    // Sends at once, as the queue does when nothing waits before it.
    addToQueue: (send: () => Promise<unknown>) => {
      void send();
    },
    processWithNewMessages: (items: unknown[]) => items,
  };
  return { useMessageQueue: () => queue };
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
  ReticulumDiscussionDialog: none,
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

const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

const channel = (groupId: number, channelId: string) => ({
  channelId,
  groupId,
  name: channelId,
  categoryId: null,
  position: 0,
  archived: false,
});

// The node's channel lists, by group; a group without an answer yet waits.
let channelAnswers: Map<number, Promise<unknown>>;
const answerChannels = (groupId: number, channelIds: string[]) =>
  channelAnswers.set(
    groupId,
    Promise.resolve({
      ready: true,
      categories: [],
      channels: channelIds.map((id) => channel(groupId, id)),
    })
  );

// Anything else the chat asks the node answers "nothing".
const stubReticulum = () => {
  const known: Record<string, unknown> = {
    isEnabled: async () => true,
    listSilences: async () => [],
    getCalendarEvents: async () => [],
    getMessageHistory: async () => [],
    search: async () => ({ results: [] }),
    subscribeGroup: async () => ({ success: true }),
    reserveAuthorSequence: async () => ({
      authorStreamId: 'a'.repeat(32),
      authorSeq: 1,
    }),
    getChannelMetadataBundle: (groupId: number) =>
      channelAnswers.get(Number(groupId)) ?? new Promise(() => undefined),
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
    {
      getPathForFile: (file: File) => `picked-files/${file.name}`,
      releaseConvertedMedia: async () => undefined,
    } as Record<string, unknown>,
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

beforeEach(() => {
  // ChatGroup is driven the way the app runs it, by React's scheduler, not
  // inside act(): while a group's channel list loads, the search effect sets
  // state on every render (a new [] each time), and act() would keep
  // flushing those renders without letting the node's answer arrive.
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', false);
  vi.stubGlobal('ResizeObserver', NoopObserver);
  vi.stubGlobal('IntersectionObserver', NoopObserver);
  // No request leaves the test: the node is not asked anything.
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
  composer.state.html = '';
  composer.state.handlers.clear();
  captured.tiptap = null;
  captured.chatList = null;
  captured.published = [];
  channelAnswers = new Map();
  stubReticulum();
  (window as any).sendMessage = async (type: string) =>
    type === 'signReticulumChatEvent'
      ? {
          authorAddress: ME,
          authorPublicKey: `public-key-${ME}`,
          signature: 'signature',
        }
      : {};
});

afterEach(() => {
  root?.unmount();
  root = null;
  container?.remove();
  container = null;
  vi.unstubAllGlobals();
  delete (window as any).reticulumChat;
  delete (window as any).reticulumResources;
  delete (window as any).sendMessage;
});

// The props Group gives a ChatGroup; the others stay at their defaults.
const chatGroupProps = (groupId: number) =>
  ({
    myAddress: ME,
    selectedGroup: groupId,
    selectedGroupName: `Group ${groupId}`,
    getSecretKey: async () => null,
    secretKey: null,
    isPrivate: false,
    isActive: true,
    hide: false,
    hideView: false,
    triedToFetchSecretKey: true,
    handleSecretKeyCreationInProgress: () => undefined,
    getTimestampEnterChatParent: () => undefined,
  }) as unknown as ComponentProps<typeof ChatGroup>;

const chatGroup = (groupId: number) => (
  <ThemeProvider theme={darkTheme}>
    <ChatGroup {...chatGroupProps(groupId)} />
  </ThemeProvider>
);

let root: Root | null = null;
let container: HTMLDivElement | null = null;

const show = (groupId: number) => {
  if (!container) {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  }
  root!.render(chatGroup(groupId));
};

const settle = (ms = 100) => new Promise<void>((done) => setTimeout(done, ms));

/** Clicks a channel in the group's channel list. */
const openChannel = (name: string) => {
  const button = screen
    .getAllByText(name)
    .map((element) => element.closest('button'))
    .find(Boolean);
  if (!button) throw new Error(`no channel button for ${name}`);
  button.click();
};

const storedDraftKeys = () => {
  try {
    return Object.keys(
      JSON.parse(localStorage.getItem(`qortal-chat-drafts:${ME}`) || '{}')
    );
  } catch {
    return [];
  }
};

const pickFile = async (name: string) => {
  await captured.tiptap.insertFiles([
    new File(['contents'], name, { type: 'application/pdf' }),
  ]);
  await settle(200);
};

const editEarlierMessage = async () => {
  captured.chatList.onEdit({
    signature: 'sig-earlier',
    sender: ME,
    messageText: '<p>earlier message</p>',
    text: '<p>earlier message</p>',
  });
  await settle(200);
};

const isPicked = (name: string) => screen.queryByText(name) !== null;

describe('ChatGroup: each channel keeps its own draft', () => {
  it("puts a channel's stored draft into the composer when the group opens", async () => {
    answerChannels(101, ['general', 'random']);
    setChatDraft(ME, groupChannelDraftKey(101, 'general'), '<p>kept</p>');
    show(101);
    await settle(300);
    expect(composer.state.html).toBe('<p>kept</p>');
  });

  it("keeps text typed while a group's channels load, in the channel it opens on", async () => {
    // The user is in group 101's 'random' channel. Group 202 has only
    // 'general', and its channel list is still on its way.
    answerChannels(101, ['general', 'random']);
    show(101);
    await settle(300);
    openChannel('random');
    await settle(300);
    type('<p>for random in 101</p>');
    await settle(500);
    expect(getChatDraft(ME, groupChannelDraftKey(101, 'random'))).toBe(
      '<p>for random in 101</p>'
    );

    const group202 = deferred<unknown>();
    channelAnswers.set(202, group202.promise);
    show(202);
    await settle();
    // The composer is group 202's (General's, empty) right away.
    expect(composer.state.html).toBe('');
    type('<p>hello 202</p>');
    await settle(500);

    group202.resolve({
      ready: true,
      categories: [],
      channels: [channel(202, 'general')],
    });
    await settle(300);

    expect(composer.state.html).toBe('<p>hello 202</p>');
    expect(
      storedDraftKeys().filter((key) => key.startsWith('group:202'))
    ).toEqual(['group:202']);
    // Group 101's draft stayed where it was typed.
    expect(getChatDraft(ME, groupChannelDraftKey(101, 'random'))).toBe(
      '<p>for random in 101</p>'
    );
  });

  it('keeps text typed while channels load in the channel the group last had open', async () => {
    // Group 303 last had 'news' open, and its draft there is waiting.
    answerChannels(101, ['general']);
    show(101);
    await settle(300);
    localStorage.setItem(
      `qchat_last_channel_per_group_${ME}`,
      JSON.stringify({ '303': 'news' })
    );
    setChatDraft(ME, groupChannelDraftKey(303, 'news'), '<p>news draft</p>');
    const group303 = deferred<unknown>();
    channelAnswers.set(303, group303.promise);

    show(303);
    await settle(300);
    expect(composer.state.html).toBe('<p>news draft</p>');
    type('<p>news draft, more</p>');
    await settle(500);

    group303.resolve({
      ready: true,
      categories: [],
      channels: [channel(303, 'general'), channel(303, 'news')],
    });
    await settle(300);

    expect(composer.state.html).toBe('<p>news draft, more</p>');
    expect(getChatDraft(ME, groupChannelDraftKey(303, 'news'))).toBe(
      '<p>news draft, more</p>'
    );
    expect(getChatDraft(ME, groupChannelDraftKey(303, 'general'))).toBe('');
  });

  it("keeps the draft's picked file when an edit is cancelled with Escape", async () => {
    answerChannels(101, ['general']);
    show(101);
    await settle(300);
    type('<p>my draft</p>');
    await settle(100);
    await pickFile('report.pdf');
    expect(isPicked('report.pdf')).toBe(true);

    await editEarlierMessage();
    // The edit shows the message, and the draft's file waits.
    expect(composer.state.html).toBe('<p>earlier message</p>');
    expect(isPicked('report.pdf')).toBe(false);
    captured.tiptap.onKeyDown(
      { key: 'Escape', preventDefault: () => undefined },
      composer.editor
    );
    await settle(200);

    expect(composer.state.html).toBe('<p>my draft</p>');
    expect(isPicked('report.pdf')).toBe(true);
  });

  it("keeps the draft's picked file when an edit is closed with its ✕", async () => {
    answerChannels(101, ['general']);
    show(101);
    await settle(300);
    type('<p>my draft</p>');
    await settle(100);
    await pickFile('report.pdf');
    await editEarlierMessage();

    // The edit's ✕, beside the message being edited (ExitIcon, 12 px).
    const close = [...document.querySelectorAll('button')].find(
      (button) =>
        button.querySelector('svg[viewBox="0 0 12 12"]') &&
        !button.getAttribute('aria-label')
    );
    expect(close).toBeTruthy();
    close!.click();
    await settle(200);

    expect(composer.state.html).toBe('<p>my draft</p>');
    expect(isPicked('report.pdf')).toBe(true);
  });

  it("saves an edit without the draft's file, and gives the file back", async () => {
    answerChannels(101, ['general']);
    show(101);
    await settle(300);
    type('<p>my draft</p>');
    await settle(100);
    await pickFile('report.pdf');

    await editEarlierMessage();
    type('<p>earlier message, fixed</p>');
    await settle(100);
    await captured.tiptap.onEnter();
    await settle(300);

    expect(captured.published).toHaveLength(1);
    const edit = captured.published[0];
    expect(edit.eventType).toBe('edit');
    const payload = JSON.parse(edit.encryptedPayload);
    expect(payload.attachments).toBeUndefined();
    expect(payload.images).toEqual([]);
    // The draft is the composer's again, file and all.
    expect(composer.state.html).toBe('<p>my draft</p>');
    expect(isPicked('report.pdf')).toBe(true);
  });

  it("gives the draft's file back when a reply ends the edit", async () => {
    answerChannels(101, ['general']);
    show(101);
    await settle(300);
    type('<p>my draft</p>');
    await settle(100);
    await pickFile('report.pdf');

    await editEarlierMessage();
    captured.chatList.onReply({
      signature: 'sig-other',
      sender: 'QsomeoneElse0000000000000000000000',
      messageText: '<p>a question</p>',
      text: '<p>a question</p>',
    });
    await settle(200);

    expect(composer.state.html).toBe('<p>my draft</p>');
    expect(isPicked('report.pdf')).toBe(true);
  });

  it("keeps the draft's file when an edit is sent just as another channel opens", async () => {
    answerChannels(101, ['general', 'random']);
    show(101);
    await settle(300);
    type('<p>my draft</p>');
    await settle(100);
    await pickFile('report.pdf');
    await editEarlierMessage();
    type('<p>earlier message, fixed</p>');
    await settle(100);

    // The edit goes out while the user opens another channel.
    const sending = captured.tiptap.onEnter();
    openChannel('random');
    await sending;
    await settle(300);
    expect(captured.published).toHaveLength(1);
    expect(captured.published[0].eventType).toBe('edit');

    openChannel('general');
    await settle(300);
    expect(composer.state.html).toBe('<p>my draft</p>');
    expect(isPicked('report.pdf')).toBe(true);
  });

  it("keeps the draft's file in its channel when another channel opens during an edit", async () => {
    answerChannels(101, ['general', 'random']);
    show(101);
    await settle(300);
    type('<p>my draft</p>');
    await settle(100);
    await pickFile('report.pdf');
    await editEarlierMessage();

    openChannel('random');
    await settle(300);
    expect(composer.state.html).toBe('');
    expect(isPicked('report.pdf')).toBe(false);

    openChannel('general');
    await settle(300);
    expect(composer.state.html).toBe('<p>my draft</p>');
    expect(isPicked('report.pdf')).toBe(true);
  });
});
