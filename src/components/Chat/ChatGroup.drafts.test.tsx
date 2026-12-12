import { ThemeProvider } from '@mui/material/styles';
import { fireEvent, screen } from '@testing-library/react';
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
    // The text goes into what is sent, so a test can see which text went.
    getJSON: () =>
      textOf()
        ? {
            type: 'doc',
            content: [
              {
                type: 'paragraph',
                content: [{ type: 'text', text: textOf() }],
              },
            ],
          }
        : { type: 'doc', content: [] },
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
    // As TipTap does: a composer turned read-only is emptied, with no update.
    useEffect(() => {
      if (props.readOnly) composer.editor.commands.clearContent(false);
    }, [props.readOnly]);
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

// What the chat listens to for a group's channel list changing.
const summaryHandlers = new Set<(payload: unknown) => void>();
/** The node reports that a group's channels changed. */
const channelsChanged = (groupId: number) => {
  for (const handler of [...summaryHandlers]) {
    handler({ groupId, metadataChanged: true });
  }
};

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
    // As the node answers: archived channels only when asked for.
    getChannelMetadataBundle: (groupId: number, includeArchived?: boolean) =>
      (
        channelAnswers.get(Number(groupId)) ?? new Promise(() => undefined)
      ).then((answer: any) =>
        includeArchived || !Array.isArray(answer?.channels)
          ? answer
          : {
              ...answer,
              channels: answer.channels.filter(
                (channel: any) => !channel.archived
              ),
            }
      ),
    onSummaryChanged: (handler: (payload: unknown) => void) => {
      summaryHandlers.add(handler);
      return () => summaryHandlers.delete(handler);
    },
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
  summaryHandlers.clear();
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
const chatGroupProps = (
  groupId: number,
  extra: Partial<ComponentProps<typeof ChatGroup>> = {}
) =>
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
    ...extra,
  }) as unknown as ComponentProps<typeof ChatGroup>;

const chatGroup = (
  groupId: number,
  extra: Partial<ComponentProps<typeof ChatGroup>> = {}
) => (
  <ThemeProvider theme={darkTheme}>
    <ChatGroup {...chatGroupProps(groupId, extra)} />
  </ThemeProvider>
);

let root: Root | null = null;
let container: HTMLDivElement | null = null;

const show = (
  groupId: number,
  extra: Partial<ComponentProps<typeof ChatGroup>> = {}
) => {
  if (!container) {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  }
  root!.render(chatGroup(groupId, extra));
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

const LAST_CHANNEL_KEY = `qchat_last_channel_per_group_${ME}`;
/** The channel a group last had open, as Hub keeps it. */
const saveLastChannel = (groupId: number, channelId: string) =>
  localStorage.setItem(
    LAST_CHANNEL_KEY,
    JSON.stringify({
      ...JSON.parse(localStorage.getItem(LAST_CHANNEL_KEY) || '{}'),
      [String(groupId)]: channelId,
    })
  );

const groupDraftKeys = (groupId: number) =>
  storedDraftKeys().filter(
    (key) => key === `group:${groupId}` || key.startsWith(`group:${groupId}/`)
  );

/** Waits for `check` to hold, as the node's answers arrive. */
const eventually = async (check: () => boolean) => {
  for (let tries = 0; tries < 60 && !check(); tries += 1) await settle(50);
};

/** Waits until the channel list shows `name`, then clicks it. */
const openListedChannel = async (name: string) => {
  await eventually(() =>
    screen.queryAllByText(name).some((element) => element.closest('button'))
  );
  openChannel(name);
  await settle(300);
};

const archived = (groupId: number, channelId: string) => ({
  ...channel(groupId, channelId),
  archived: true,
});

const adminsOnly = (groupId: number, channelId: string) => ({
  ...channel(groupId, channelId),
  readMode: 'admins',
});

const AS_ADMIN = {
  isReticulumChannelAdmin: true,
  reticulumChannelAccessReady: true,
} as Partial<ComponentProps<typeof ChatGroup>>;

const adminsWrite = (groupId: number, channelId: string) => ({
  ...channel(groupId, channelId),
  writeMode: 'admins',
});

// What the node answers when it cannot read a group's channels (the user is
// not a local member of it yet).
const unreadable = () =>
  Promise.resolve({
    ready: false,
    categories: [],
    channels: [],
    snapshotVersion: 0,
  });

/** In a group whose channel list cannot be read: waits until its load gave up. */
const waitForLoadToGiveUp = async () => {
  // Its retries take 100 + 250 + 500 + 1000 ms.
  await settle(2500);
};

/** Each message published: its channel, its type and its text. */
const publishedTexts = () =>
  captured.published.map((event) => [
    event.channelId,
    event.eventType,
    JSON.stringify(
      JSON.parse(event.encryptedPayload || '{}').messageText ?? ''
    ),
  ]);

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
    await openListedChannel('random');
    type('<p>for random in 101</p>');
    await settle(500);
    expect(getChatDraft(ME, groupChannelDraftKey(101, 'random'))).toBe(
      '<p>for random in 101</p>'
    );

    const group202 = deferred<unknown>();
    channelAnswers.set(202, group202.promise);
    show(202);
    // The composer is group 202's (General's, empty) right away.
    await eventually(() => composer.state.html === '');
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

    await openListedChannel('general');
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

    await openListedChannel('random');
    expect(composer.state.html).toBe('');
    expect(isPicked('report.pdf')).toBe(false);

    await openListedChannel('general');
    expect(composer.state.html).toBe('<p>my draft</p>');
    expect(isPicked('report.pdf')).toBe(true);
  });
});

describe("ChatGroup: drafts while a group's channel list loads", () => {
  it('sends nothing until the channel list is in, and keeps the text', async () => {
    // Group 202 last had 'ch-news' open, and its draft there waits.
    answerChannels(101, ['general']);
    show(101);
    await settle(300);
    saveLastChannel(202, 'ch-news');
    setChatDraft(ME, groupChannelDraftKey(202, 'ch-news'), '<p>for news</p>');
    const group202 = deferred<unknown>();
    channelAnswers.set(202, group202.promise);

    show(202);
    await settle(300);
    await captured.tiptap.onEnter();
    screen.getByText('Send').click();
    await settle(300);
    expect(captured.published).toEqual([]);
    expect(composer.state.html).toBe('<p>for news</p>');

    group202.resolve({
      ready: true,
      categories: [],
      channels: [channel(202, 'general'), channel(202, 'ch-news')],
    });
    await settle(300);
    await captured.tiptap.onEnter();
    await eventually(() => captured.published.length > 0);
    expect(
      captured.published.map((event) => [event.channelId, event.eventType])
    ).toEqual([['ch-news', 'message']]);
  });

  it('keeps text typed while channels load when the channel the group last had open was archived', async () => {
    answerChannels(101, ['general']);
    show(101);
    await settle(300);
    saveLastChannel(303, 'ch-news');
    const group303 = deferred<unknown>();
    channelAnswers.set(303, group303.promise);

    show(303);
    await settle(300);
    type('<p>typed while loading</p>');
    await settle(500);
    group303.resolve({
      ready: true,
      categories: [],
      channels: [channel(303, 'general'), archived(303, 'ch-news')],
    });
    await eventually(() => groupDraftKeys(303).join() === 'group:303');

    // The group opens on General, with the text.
    expect(composer.state.html).toBe('<p>typed while loading</p>');
    expect(groupDraftKeys(303)).toEqual(['group:303']);
  });

  it('keeps text typed while channels load with a channel the list does not show', async () => {
    // Not archived: it may only be missing so far (admins-only, not loaded).
    answerChannels(101, ['general']);
    show(101);
    await settle(300);
    saveLastChannel(202, 'ch-unlisted');
    setChatDraft(ME, groupChannelDraftKey(202, 'general'), '<p>earlier</p>');
    const group202 = deferred<unknown>();
    channelAnswers.set(202, group202.promise);

    show(202);
    await settle(300);
    type('<p>typed while loading</p>');
    await settle(500);
    group202.resolve({
      ready: true,
      categories: [],
      channels: [channel(202, 'general')],
    });
    await eventually(() => composer.state.html === '<p>earlier</p>');

    expect(composer.state.html).toBe('<p>earlier</p>');
    expect(getChatDraft(ME, groupChannelDraftKey(202, 'ch-unlisted'))).toBe(
      '<p>typed while loading</p>'
    );
    expect(getChatDraft(ME, groupChannelDraftKey(202, 'general'))).toBe(
      '<p>earlier</p>'
    );
  });

  it("leaves text typed while channels load with its channel while the group's list is not complete", async () => {
    answerChannels(101, ['general']);
    show(101);
    await settle(300);
    saveLastChannel(202, 'ch-a');
    const group202 = deferred<unknown>();
    channelAnswers.set(202, group202.promise);

    show(202);
    await settle(300);
    type('<p>for a</p>');
    await settle(500);
    // A first answer without the group's channel metadata: the group shows
    // General for now, and the text waits with 'ch-a'.
    const complete = deferred<unknown>();
    group202.resolve({
      ready: false,
      categories: [],
      channels: [channel(202, 'general')],
    });
    channelAnswers.set(202, complete.promise);
    await eventually(() => composer.state.html === '');
    expect(composer.state.html).toBe('');
    expect(groupDraftKeys(202)).toEqual(['group:202/ch-a']);

    complete.resolve({
      ready: true,
      categories: [],
      channels: [channel(202, 'general'), channel(202, 'ch-a')],
    });
    await eventually(() => composer.state.html === '<p>for a</p>');
    expect(composer.state.html).toBe('<p>for a</p>');
    expect(groupDraftKeys(202)).toEqual(['group:202/ch-a']);
  });

  it('keeps a file picked while channels load when the channel it was picked for was archived', async () => {
    answerChannels(101, ['general']);
    show(101);
    await settle(300);
    saveLastChannel(202, 'ch-gone');
    const group202 = deferred<unknown>();
    channelAnswers.set(202, group202.promise);

    show(202);
    await settle(300);
    await pickFile('report.pdf');
    group202.resolve({
      ready: true,
      categories: [],
      channels: [channel(202, 'general'), archived(202, 'ch-gone')],
    });
    await settle(500);

    expect(isPicked('report.pdf')).toBe(true);
  });

  it("keeps a channel's picked file with its text when the group opens on another channel", async () => {
    answerChannels(101, ['general', 'ch-a']);
    answerChannels(202, ['general']);
    show(101);
    await openListedChannel('ch-a');
    type('<p>for a</p>');
    await settle(500);
    await pickFile('report.pdf');
    show(202);
    await settle(600);

    // Back in 101, whose list does not show 'ch-a' now.
    const again = deferred<unknown>();
    channelAnswers.set(101, again.promise);
    show(101);
    await eventually(() => composer.state.html === '<p>for a</p>');
    again.resolve({
      ready: true,
      categories: [],
      channels: [channel(101, 'general')],
    });
    await settle(800);

    // Both stay with 'ch-a', or both go along.
    const textShown = composer.state.html.includes('for a');
    expect(isPicked('report.pdf')).toBe(textShown);
  });

  it("keeps text typed while channels load in an admins-only channel the group's first list lacks", async () => {
    answerChannels(101, ['general']);
    show(101, AS_ADMIN);
    await settle(300);
    saveLastChannel(202, 'ch-admins');
    setChatDraft(ME, groupChannelDraftKey(202, 'ch-admins'), '<p>plan</p>');
    const first = deferred<unknown>();
    channelAnswers.set(202, first.promise);

    show(202, AS_ADMIN);
    await eventually(() => composer.state.html === '<p>plan</p>');
    type('<p>plan, more</p>');
    await settle(500);
    // A list with only the public channels, then the rest.
    first.resolve({
      ready: true,
      categories: [],
      channels: [channel(202, 'general')],
    });
    await settle(600);
    await captured.tiptap.onEnter();
    await settle(300);
    channelAnswers.set(
      202,
      Promise.resolve({
        ready: true,
        categories: [],
        channels: [channel(202, 'general'), adminsOnly(202, 'ch-admins')],
      })
    );
    channelsChanged(202);
    await eventually(() => composer.state.html === '<p>plan, more</p>');

    // Nothing of it went to General, and it is back in its channel.
    expect(
      publishedTexts().filter(([, , text]) => String(text).includes('plan'))
    ).toEqual([]);
    expect(composer.state.html).toBe('<p>plan, more</p>');
    expect(getChatDraft(ME, groupChannelDraftKey(202, 'general'))).toBe('');
  });

  it('sends to the channel the composer shows once the channel list could not be read', async () => {
    saveLastChannel(101, 'ch-x');
    setChatDraft(ME, groupChannelDraftKey(101, 'ch-x'), '<p>for x</p>');
    // What the node answers when it cannot read the group's channels.
    channelAnswers.set(
      101,
      Promise.resolve({
        ready: false,
        categories: [],
        channels: [],
        snapshotVersion: 0,
      })
    );
    show(101);
    await eventually(() => composer.state.html === '<p>for x</p>');
    // The load gives up after its retries (100 + 250 + 500 + 1000 ms).
    await settle(2500);
    await captured.tiptap.onEnter();
    await eventually(() => captured.published.length > 0);

    expect(
      captured.published.map((event) => [event.channelId, event.eventType])
    ).toEqual([['ch-x', 'message']]);
  }, 20_000);

  it("keeps text typed while a group's channels load in its own channel, with another group's notification still open", async () => {
    answerChannels(101, ['general']);
    show(101);
    await settle(300);
    // A notification opened group 202 on 'ch-n'; the user went on to 303
    // before 202's list was in, so the notification is still open.
    channelAnswers.set(202, new Promise(() => undefined));
    show(202, { notificationReticulumChannelId: 'ch-n' });
    await settle(300);
    const group303 = deferred<unknown>();
    channelAnswers.set(303, group303.promise);
    show(303, { notificationReticulumChannelId: 'ch-n' });
    await settle(300);
    type('<p>hello 303</p>');
    await settle(500);
    group303.resolve({
      ready: true,
      categories: [],
      channels: [channel(303, 'general')],
    });
    await settle(800);

    expect(composer.state.html).toBe('<p>hello 303</p>');
    expect(groupDraftKeys(303)).toEqual(['group:303']);
  });

  it('opens the first group shown on the channel it last had open', async () => {
    saveLastChannel(101, 'random');
    setChatDraft(ME, groupChannelDraftKey(101, 'random'), '<p>r</p>');
    answerChannels(101, ['general', 'random']);
    show(101);
    await eventually(() => composer.state.html === '<p>r</p>');

    expect(composer.state.html).toBe('<p>r</p>');
  });

  it('opens a group on the channel it last had open after it was left before its list arrived', async () => {
    answerChannels(101, ['general', 'ch-a']);
    show(101);
    await openListedChannel('ch-a');
    saveLastChannel(202, 'ch-b');
    setChatDraft(ME, groupChannelDraftKey(202, 'ch-b'), '<p>for b</p>');
    // Group 202 is left for 303 before its channel list arrived.
    channelAnswers.set(202, new Promise(() => undefined));
    show(202);
    await settle(100);
    answerChannels(303, ['general']);
    show(303);
    await settle(300);

    answerChannels(202, ['general', 'ch-b']);
    show(202);
    await eventually(() => composer.state.html === '<p>for b</p>');

    expect(composer.state.html).toBe('<p>for b</p>');
  });
});

describe('ChatGroup: drafts of channels archived since', () => {
  it("drops a draft whose channel was archived once the group's channels load", async () => {
    setChatDraft(ME, groupChannelDraftKey(101, 'ch-x'), '<p>for x</p>');
    channelAnswers.set(
      101,
      Promise.resolve({
        ready: true,
        categories: [],
        channels: [channel(101, 'general'), archived(101, 'ch-x')],
      })
    );
    show(101);
    await eventually(() => groupDraftKeys(101).length === 0);

    expect(groupDraftKeys(101)).toEqual([]);
  });

  it("keeps drafts when the group's channel list cannot be read", async () => {
    setChatDraft(ME, groupChannelDraftKey(101, 'ch-x'), '<p>for x</p>');
    // What the node answers when it cannot read the group's channels.
    channelAnswers.set(
      101,
      Promise.resolve({
        ready: false,
        categories: [],
        channels: [],
        snapshotVersion: 0,
      })
    );
    show(101);
    await settle(800);

    expect(groupDraftKeys(101)).toEqual(['group:101/ch-x']);
  });

  it('moves the draft of a channel archived while an edit is open', async () => {
    answerChannels(101, ['general', 'ch-a']);
    show(101);
    await openListedChannel('ch-a');
    type('<p>for a</p>');
    await settle(500);
    await editEarlierMessage();

    channelAnswers.set(
      101,
      Promise.resolve({
        ready: true,
        categories: [],
        channels: [channel(101, 'general'), archived(101, 'ch-a')],
      })
    );
    channelsChanged(101);
    await eventually(() => groupDraftKeys(101).join() === 'group:101');

    // The edit ended with the switch; the draft is General's now.
    expect(composer.state.html).toBe('<p>for a</p>');
    expect(groupDraftKeys(101)).toEqual(['group:101']);
  });

  it('moves text typed in a channel to the channel the group opens on when that one is archived', async () => {
    answerChannels(101, ['general', 'ch-a']);
    show(101);
    await openListedChannel('ch-a');
    type('<p>for a</p>');
    await settle(500);

    channelAnswers.set(
      101,
      Promise.resolve({
        ready: true,
        categories: [],
        channels: [channel(101, 'general'), archived(101, 'ch-a')],
      })
    );
    channelsChanged(101);
    await eventually(() => groupDraftKeys(101).join() === 'group:101');

    expect(composer.state.html).toBe('<p>for a</p>');
    expect(groupDraftKeys(101)).toEqual(['group:101']);
  });
});

describe("ChatGroup: a group shown again after another group's load gave up", () => {
  it('shows the draft of the channel the group had open while its list loads again', async () => {
    answerChannels(101, ['general', 'ch-a']);
    show(101);
    await openListedChannel('ch-a');
    type('<p>for a</p>');
    await settle(500);
    channelAnswers.set(202, unreadable());
    show(202);
    await waitForLoadToGiveUp();

    const again = deferred<unknown>();
    channelAnswers.set(101, again.promise);
    show(101);
    await settle(500);

    expect(composer.state.html).toBe('<p>for a</p>');
  }, 20_000);

  it('sends nothing, also not to General, while its list loads again', async () => {
    channelAnswers.set(
      101,
      Promise.resolve({
        ready: true,
        categories: [],
        channels: [channel(101, 'general'), adminsOnly(101, 'ch-admins')],
      })
    );
    show(101, AS_ADMIN);
    await openListedChannel('ch-admins');
    channelAnswers.set(202, unreadable());
    show(202, AS_ADMIN);
    await waitForLoadToGiveUp();

    const again = deferred<unknown>();
    channelAnswers.set(101, again.promise);
    show(101, AS_ADMIN);
    await settle(500);
    type('<p>admins plan</p>');
    await settle(300);
    await captured.tiptap.onEnter();
    await settle(500);
    expect(captured.published).toEqual([]);

    again.resolve({
      ready: true,
      categories: [],
      channels: [channel(101, 'general'), adminsOnly(101, 'ch-admins')],
    });
    await settle(500);
    await captured.tiptap.onEnter();
    await eventually(() => captured.published.length > 0);
    expect(
      publishedTexts().map(([channelId, eventType]) => [channelId, eventType])
    ).toEqual([['ch-admins', 'message']]);
  }, 20_000);

  it('keeps the channel the group last had open when it is left again before its list arrives', async () => {
    answerChannels(101, ['general', 'ch-a']);
    show(101);
    await openListedChannel('ch-a');
    type('<p>for a</p>');
    await settle(500);
    channelAnswers.set(202, unreadable());
    show(202);
    await waitForLoadToGiveUp();

    // Back in 101, and on to 303 before 101's list is in.
    channelAnswers.set(101, new Promise(() => undefined));
    show(101);
    await settle(300);
    answerChannels(303, ['general']);
    show(303);
    await settle(500);

    // 101 opens on 'ch-a' again, with its draft.
    answerChannels(101, ['general', 'ch-a']);
    show(101);
    await eventually(() => composer.state.html === '<p>for a</p>');
    expect(composer.state.html).toBe('<p>for a</p>');
  }, 20_000);
});

describe('ChatGroup: an archived channel and a group opening on a read-only channel', () => {
  it('opens General with the draft when the channel the composer holds is archived', async () => {
    // 202's last channel is 'ch-ann', where only admins write; the user is
    // in 'ch-x' (opened from a notification) when an admin archives it.
    saveLastChannel(202, 'ch-ann');
    channelAnswers.set(
      202,
      Promise.resolve({
        ready: true,
        categories: [],
        channels: [
          channel(202, 'general'),
          adminsWrite(202, 'ch-ann'),
          channel(202, 'ch-x'),
        ],
      })
    );
    show(202, { notificationReticulumChannelId: 'ch-x' });
    await eventually(() => captured.tiptap?.readOnly === false);
    await settle(500);
    type('<p>reply in x</p>');
    await settle(500);
    expect(getChatDraft(ME, groupChannelDraftKey(202, 'ch-x'))).toBe(
      '<p>reply in x</p>'
    );

    channelAnswers.set(
      202,
      Promise.resolve({
        ready: true,
        categories: [],
        channels: [
          channel(202, 'general'),
          adminsWrite(202, 'ch-ann'),
          archived(202, 'ch-x'),
        ],
      })
    );
    channelsChanged(202);
    await eventually(() => !groupDraftKeys(202).includes('group:202/ch-x'));
    await settle(300);

    // Not on 'ch-ann', which the user cannot write in: on General, with it.
    expect(captured.tiptap.readOnly).toBe(false);
    expect(composer.state.html).toBe('<p>reply in x</p>');
    expect(groupDraftKeys(202)).toEqual(['group:202']);
  }, 20_000);
});

/** Removes a channel as an admin does: its menu, Remove Channel, "delete". */
const removeChannelAsAdmin = async (name: string) => {
  const button = screen
    .getAllByText(name)
    .map((element) => element.closest('button'))
    .find(Boolean) as HTMLElement;
  fireEvent.contextMenu(button, { clientX: 10, clientY: 10 });
  await eventually(() => screen.queryByText('Remove Channel') !== null);
  fireEvent.click(screen.getByText('Remove Channel'));
  const confirmInput = () =>
    document.getElementById(
      'reticulum-channel-delete-confirmation-input'
    ) as HTMLInputElement | null;
  await eventually(() => confirmInput() !== null);
  fireEvent.change(confirmInput()!, { target: { value: 'delete' } });
  await settle(200);
  const deleteButton = screen
    .getAllByText('Delete channel')
    .map((element) => element.closest('button'))
    .filter(Boolean)
    .pop() as HTMLElement;
  fireEvent.click(deleteButton);
  await eventually(() =>
    captured.published.some((event) => event.eventType === 'channel_archive')
  );
};

describe('ChatGroup: an admin removing a channel', () => {
  it('moves the draft and files of the open channel to General when the admin removes it', async () => {
    answerChannels(101, ['general', 'ch-a']);
    show(101, AS_ADMIN);
    await openListedChannel('ch-a');
    type('<p>for a</p>');
    await settle(500);
    await pickFile('plan-a.pdf');

    // As main does: applying the removal takes a round trip, after which
    // the list shows the channel archived.
    let applied = false;
    (window as any).reticulumChat.applyChannelMetadata = async () => {
      await settle(150);
      channelAnswers.set(
        101,
        Promise.resolve({
          ready: true,
          categories: [],
          channels: [channel(101, 'general'), archived(101, 'ch-a')],
        })
      );
      applied = true;
      return { success: true };
    };
    await removeChannelAsAdmin('ch-a');
    await eventually(() => applied);
    await eventually(() => !groupDraftKeys(101).includes('group:101/ch-a'));
    await settle(500);

    expect(groupDraftKeys(101)).toEqual(['group:101']);
    expect(composer.state.html).toBe('<p>for a</p>');
    expect(isPicked('plan-a.pdf')).toBe(true);
  }, 20_000);

  it('still sends in the group the admin went on to when the removal finishes after leaving', async () => {
    answerChannels(101, ['general', 'ch-a']);
    answerChannels(202, ['general']);
    show(101, AS_ADMIN);
    await openListedChannel('ch-a');

    // Applying the removal takes a while; the admin goes on to 202 meanwhile.
    const applying = deferred<void>();
    (window as any).reticulumChat.applyChannelMetadata = async () => {
      await applying.promise;
      channelAnswers.set(
        101,
        Promise.resolve({
          ready: true,
          categories: [],
          channels: [channel(101, 'general'), archived(101, 'ch-a')],
        })
      );
      return { success: true };
    };
    await removeChannelAsAdmin('ch-a');
    show(202);
    await eventually(() =>
      screen
        .queryAllByText('general')
        .some((element) => element.closest('button'))
    );
    await settle(500);

    // The removal in 101 is applied, and 101's list read again.
    const chat = (window as any).reticulumChat;
    const readList = chat.getChannelMetadataBundle;
    const listsRead: number[] = [];
    chat.getChannelMetadataBundle = (groupId: number, ...rest: unknown[]) => {
      listsRead.push(Number(groupId));
      return readList(groupId, ...rest);
    };
    applying.resolve();
    await eventually(() => listsRead.includes(101));
    await settle(1_500);

    type('<p>hello 202</p>');
    await settle(300);
    await captured.tiptap.onEnter();
    await eventually(() =>
      captured.published.some((event) => event.eventType === 'message')
    );
    expect(
      captured.published
        .filter((event) => event.eventType === 'message')
        .map((event) => [event.groupId, event.channelId])
    ).toEqual([[202, 'general']]);
  }, 30_000);
});
