import { ThemeProvider } from '@mui/material/styles';
import { screen, waitFor } from '@testing-library/react';
import type { ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { darkTheme } from '../../styles/theme-dark';
import i18n from '../../i18n/i18n';
import { executeEvent } from '../../utils/events';
import { ChatGroup } from './ChatGroup';

// The shield button's admin popover, with ChatGroup mounted the way Group
// mounts it and the real key panel inside: a public group's chat isn't
// encrypted, so its admins get a note, with the keys behind "Keys for Q-Apps".

function none() {
  return null;
}

const editor = vi.hoisted(() => {
  const chain: any = {
    focus: () => chain,
    clearContent: () => chain,
    setContent: () => chain,
    insertContent: () => chain,
    run: () => true,
  };
  return {
    isDestroyed: false,
    isEditable: true,
    isEmpty: true,
    getHTML: () => '<p></p>',
    getJSON: () => ({ type: 'doc', content: [] }),
    getText: () => '',
    on: () => undefined,
    off: () => undefined,
    setEditable: () => undefined,
    commands: {
      setContent: () => true,
      clearContent: () => true,
      blur: () => true,
      focus: () => true,
    },
    chain: () => chain,
  };
});
// Key lookups the panel makes: no key published yet.
const keyLookups = vi.hoisted(() => ({
  latest: vi.fn(async () => false),
  all: vi.fn(async () => []),
}));

vi.mock('./TipTap', async () => {
  const { useEffect } = await import('react');
  function MockTiptap(props: any) {
    useEffect(() => {
      props.setEditorRef(editor);
    }, [props.setEditorRef]);
    return null;
  }
  return { default: MockTiptap };
});
vi.mock('./ChatList', () => ({ ChatList: none }));
vi.mock('./SpellCheckContextMenu', () => ({
  SpellCheckContextMenu: ({ children }: any) => children,
}));
vi.mock('../../App', async () => {
  const { createContext } = await import('react');
  return {
    getBaseApiReact: () => 'http://127.0.0.1:12391',
    getBaseApiReactSocket: () => 'ws://127.0.0.1:12391',
    getArbitrarySearchSimpleEndpointReact: () =>
      '/arbitrary/resources/searchsimple',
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
    publishEvent: async () => ({ success: true }),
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
    addToQueue: () => undefined,
    processWithNewMessages: (items: unknown[]) => items,
  };
  return { useMessageQueue: () => queue };
});
vi.mock('../Group/groupApi', () => ({
  getGroupMembers: async () => ({ members: [] }),
  getGroupAdminsAddress: async () => [],
  getPrimaryNamesForAddresses: async () => ({}),
  getPublishesFromAdmins: keyLookups.latest,
  getAllPublishesFromAdmins: keyLookups.all,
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

// Anything the chat asks the node answers "nothing".
const stubReticulum = () => {
  const known: Record<string, unknown> = {
    isEnabled: async () => true,
    listSilences: async () => [],
    getCalendarEvents: async () => [],
    getMessageHistory: async () => [],
    search: async () => ({ results: [] }),
    subscribeGroup: async () => ({ success: true }),
    getChannelMetadataBundle: async (groupId: number) => ({
      ready: true,
      categories: [],
      channels: [
        {
          channelId: 'general',
          groupId,
          name: 'general',
          categoryId: null,
          position: 0,
          archived: false,
        },
      ],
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
      get: () => async () => null,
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

let root: Root | null = null;
let container: HTMLDivElement | null = null;
let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  // Driven by React's scheduler as the app runs it, not inside act().
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', false);
  vi.stubGlobal('ResizeObserver', NoopObserver);
  vi.stubGlobal('IntersectionObserver', NoopObserver);
  // The node has no admin key file for any group.
  fetchMock = vi.fn(async () => ({
    ok: true,
    status: 200,
    json: async () => [],
    text: async () => '',
  }));
  vi.stubGlobal('fetch', fetchMock);
  localStorage.clear();
  keyLookups.latest.mockClear();
  keyLookups.all.mockClear();
  stubReticulum();
  (window as any).sendMessage = async () => ({});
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

// An admin of the group, with the props Group gives a ChatGroup.
const show = (isPrivate: boolean | null, groupId = 101) => {
  const props = {
    myAddress: ME,
    selectedGroup: groupId,
    selectedGroupName: `Group ${groupId}`,
    getSecretKey: async () => null,
    secretKey: null,
    isPrivate,
    isActive: true,
    hide: false,
    hideView: false,
    triedToFetchSecretKey: true,
    handleSecretKeyCreationInProgress: () => undefined,
    getTimestampEnterChatParent: () => undefined,
    isReticulumChannelAdmin: true,
    reticulumChannelAccessReady: true,
    adminsWithNames: [{ name: 'Admin', address: ME }],
  } as unknown as ComponentProps<typeof ChatGroup>;
  if (!container) {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  }
  root!.render(
    <ThemeProvider theme={darkTheme}>
      <ChatGroup {...props} />
    </ThemeProvider>
  );
};

const settle = (ms = 100) => new Promise<void>((done) => setTimeout(done, ms));

const text = (key: string) => i18n.t(key) as string;
const adminsLabel = () =>
  i18n.t('group:member_category.admins', {
    postProcess: 'capitalizeFirstChar',
  }) as string;

/** Clicks the shield button in the chat's header. */
const openShield = async () => {
  const holder = await screen.findByLabelText(adminsLabel());
  const button = holder.querySelector('button') ?? holder;
  (button as HTMLElement).click();
};

const keyButton = (key: string) =>
  screen.queryByRole('button', { name: text(key) });
const NOTE = () => text('group:admin_space.public_group_note');
const keysToggle = () => keyButton('group:admin_space.qapp_keys_toggle');

describe("ChatGroup: the shield's key panel, in a public group only for Q-Apps", () => {
  it('shows a public group the note, with no key buttons and no key lookups', async () => {
    show(false);
    await settle(300);
    await openShield();

    expect(await screen.findByText(NOTE())).toBeInTheDocument();
    expect(keyButton('group:admin_space.create_gsk')).toBeNull();
    expect(keyButton('group:admin_space.create_ask')).toBeNull();
    expect(keysToggle()).toHaveAttribute('aria-expanded', 'false');
    // No key file is looked up for the group.
    expect(keyLookups.latest).not.toHaveBeenCalled();
    expect(
      fetchMock.mock.calls.some(([url]) =>
        String(url).includes('symmetric-qchat-group')
      )
    ).toBe(false);
  });

  it("opens a public group's keys for Q-Apps on a click", async () => {
    show(false);
    await settle(300);
    await openShield();
    await screen.findByText(NOTE());

    keysToggle()!.click();

    await waitFor(() => {
      expect(keyButton('group:admin_space.create_gsk')).not.toBeNull();
      expect(keyButton('group:admin_space.create_ask')).not.toBeNull();
    });
    expect(keysToggle()).toHaveAttribute('aria-expanded', 'true');
  });

  it('closes the keys again when another public group opens', async () => {
    show(false, 101);
    await settle(300);
    await openShield();
    await screen.findByText(NOTE());
    keysToggle()!.click();
    await waitFor(() =>
      expect(keyButton('group:admin_space.create_gsk')).not.toBeNull()
    );

    show(false, 202);
    await settle(300);

    await waitFor(() =>
      expect(keysToggle()).toHaveAttribute('aria-expanded', 'false')
    );
    expect(keyButton('group:admin_space.create_gsk')).toBeNull();
    expect(keyButton('group:admin_space.create_ask')).toBeNull();
  });

  it('offers both keys in a private group', async () => {
    show(true);
    await settle(300);
    await openShield();

    await waitFor(() => {
      expect(keyButton('group:admin_space.create_gsk')).not.toBeNull();
      expect(keyButton('group:admin_space.create_ask')).not.toBeNull();
    });
    expect(screen.queryByText(NOTE())).toBeNull();
    expect(keysToggle()).toBeNull();
  });

  it("keeps the keys while the group's privacy isn't known yet", async () => {
    show(null);
    await settle(300);
    await openShield();

    await waitFor(() =>
      expect(keyButton('group:admin_space.create_gsk')).not.toBeNull()
    );
    expect(screen.queryByText(NOTE())).toBeNull();
    expect(keysToggle()).toBeNull();
  });

  it("opened from the group header's shield, a public group shows the note too", async () => {
    show(false);
    await settle(300);
    executeEvent('toggleReticulumAdminKeys', {
      anchorRect: { left: 10, width: 20, bottom: 30 },
    });

    expect(await screen.findByText(NOTE())).toBeInTheDocument();
    expect(keyButton('group:admin_space.create_gsk')).toBeNull();
    expect(keyButton('group:admin_space.create_ask')).toBeNull();
  });
});
