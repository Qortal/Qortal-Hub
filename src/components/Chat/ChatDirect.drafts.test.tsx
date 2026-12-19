import { createHash } from 'node:crypto';
import { ThemeProvider } from '@mui/material/styles';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { darkTheme } from '../../styles/theme-dark';
import {
  directDraftKey,
  getChatDraft,
  setChatDraft,
} from '../../utils/chatDrafts';
import { ChatDirect } from './ChatDirect';

// Each DM keeps its own unsent text. ChatDirect is switched from one DM to
// another the way Group does it: the same ChatDirect gets a new
// `selectedDirect`.

const captured = vi.hoisted(() => ({
  onEnter: null as null | (() => Promise<void>),
  tiptap: null as any,
  chatList: null as any,
}));

function none() {
  return null;
}

// A composer that keeps its text, so a DM switch shows what goes in.
const composer = vi.hoisted(() => {
  const state = {
    html: '',
    handlers: new Set<(update: unknown) => void>(),
  };
  const editor: any = {
    isDestroyed: false,
    isEditable: true,
    get isEmpty() {
      return state.html === '';
    },
    getHTML: () => state.html || '<p></p>',
    on: (event: string, handler: (update: unknown) => void) => {
      if (event === 'update') state.handlers.add(handler);
    },
    off: (event: string, handler: (update: unknown) => void) => {
      state.handlers.delete(handler);
    },
    commands: {
      setContent: (html: string) => {
        state.html = html;
        return true;
      },
      clearContent: () => {
        state.html = '';
        return true;
      },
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
const type = (html: string) =>
  act(() => {
    composer.state.html = html;
    for (const handler of [...composer.state.handlers]) {
      handler({ transaction: { docChanged: true } });
    }
  });

vi.mock('./ChatList', () => ({
  ChatList: (props: any) => {
    captured.chatList = props;
    return null;
  },
}));
vi.mock('./TipTap', () => ({
  default: (props: any) => {
    props.setEditorRef(composer.editor);
    captured.onEnter = props.onEnter;
    captured.tiptap = props;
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

let publishAnswer: ReturnType<typeof deferred<{ success: boolean }>>;
const publishDirectEvent = vi.fn<
  (event: { recipientAddress: string }) => Promise<{ success: boolean }>
>(() => publishAnswer.promise);
const unsubscribe = () => () => undefined;

const conversationOf = (a: string, b: string) =>
  createHash('sha256')
    .update(`rchat-dm-v1:${[a, b].sort().join(':')}`)
    .digest('hex');

beforeEach(() => {
  localStorage.clear();
  composer.state.html = '';
  composer.state.handlers.clear();
  publishAnswer = deferred();
  publishDirectEvent.mockClear();
  captured.onEnter = null;
  captured.tiptap = null;
  captured.chatList = null;
  (window as any).reticulumResources = {
    getPathForFile: (file: File) => `picked-files/${file.name}`,
    releaseConvertedMedia: vi.fn(async () => undefined),
    importFilePath: vi.fn(async ({ fileName }: { fileName: string }) => ({
      success: true,
      manifest: { fileName, fileHash: `hash-${fileName}`, sizeBytes: 8 },
    })),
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
  delete (window as any).reticulumChat;
  delete (window as any).reticulumResources;
  delete (window as any).sendMessage;
});

const inTheme = (address: string | null) => (
  <ThemeProvider theme={darkTheme}>
    <ChatDirect
      myAddress={ME}
      isNewChat={address === null}
      selectedDirect={address ? { address, name: '' } : null}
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

const composerText = () => composer.state.html;
const draftOf = (address: string) => getChatDraft(ME, directDraftKey(address));

const settle = (ms = 50) =>
  act(async () => {
    await new Promise((done) => setTimeout(done, ms));
  });

describe('ChatDirect: each DM keeps its own draft', () => {
  it('does not carry the text typed in one DM into the next', async () => {
    const view = render(inTheme(FIRST));
    await settle();
    await type('<p>for the first</p>');

    view.rerender(inTheme(SECOND));
    await settle();

    expect(composerText()).toBe('');
  });

  it("brings back each DM's own text when it is opened again", async () => {
    const view = render(inTheme(FIRST));
    await settle();
    await type('<p>for the first</p>');
    view.rerender(inTheme(SECOND));
    await settle();
    await type('<p>for the second</p>');

    view.rerender(inTheme(FIRST));
    await settle();
    expect(composerText()).toBe('<p>for the first</p>');

    view.rerender(inTheme(SECOND));
    await settle();
    expect(composerText()).toBe('<p>for the second</p>');
    expect(draftOf(FIRST)).toBe('<p>for the first</p>');
  });

  it("keeps a DM's draft when the chat closes and shows it next time", async () => {
    const first = render(inTheme(FIRST));
    await settle();
    await type('<p>not sent yet</p>');
    first.unmount();
    composer.state.html = '';

    render(inTheme(FIRST));
    await settle();

    expect(draftOf(FIRST)).toBe('<p>not sent yet</p>');
    expect(composerText()).toBe('<p>not sent yet</p>');
  });

  it("starts a new chat empty, and keeps the DM's draft", async () => {
    const view = render(inTheme(FIRST));
    await settle();
    await type('<p>for the first</p>');

    view.rerender(inTheme(null));
    await settle();

    expect(composerText()).toBe('');
    expect(draftOf(FIRST)).toBe('<p>for the first</p>');
  });

  it("drops a DM's draft once its text is sent", async () => {
    render(inTheme(FIRST));
    await settle();
    await type('<p>on its way</p>');
    await waitFor(() => expect(captured.onEnter).toBeTypeOf('function'));

    await act(async () => {
      const sending = captured.onEnter!();
      publishAnswer.resolve({ success: true });
      await sending;
    });
    await settle();

    expect(publishDirectEvent).toHaveBeenCalledTimes(1);
    expect(publishDirectEvent.mock.calls[0][0].recipientAddress).toBe(FIRST);
    expect(composerText()).toBe('');
    expect(draftOf(FIRST)).toBe('');
  });

  it("leaves the next DM's draft alone when a send ends after it opened", async () => {
    setChatDraft(ME, directDraftKey(SECOND), '<p>second draft</p>');
    const view = render(inTheme(FIRST));
    await settle();
    await type('<p>sent from the first</p>');
    await waitFor(() => expect(captured.onEnter).toBeTypeOf('function'));

    let sending: Promise<void> | undefined;
    await act(async () => {
      sending = captured.onEnter!();
    });
    await waitFor(() => expect(publishDirectEvent).toHaveBeenCalledTimes(1));
    view.rerender(inTheme(SECOND));
    await settle();
    expect(composerText()).toBe('<p>second draft</p>');

    await act(async () => {
      publishAnswer.resolve({ success: true });
      await sending;
    });
    await settle();

    expect(composerText()).toBe('<p>second draft</p>');
    expect(draftOf(SECOND)).toBe('<p>second draft</p>');
    expect(draftOf(FIRST)).toBe('');
  });

  describe('an edit', () => {
    const pickFile = async (name: string) => {
      await act(async () => {
        await captured.tiptap.insertFiles([
          new File(['contents'], name, { type: 'application/pdf' }),
        ]);
      });
      await settle();
    };
    const editEarlierMessage = async () => {
      act(() => {
        captured.chatList.onEdit({
          signature: 'sig-earlier',
          sender: ME,
          text: '<p>earlier message</p>',
        });
      });
      await settle();
    };
    const isPicked = (name: string) => screen.queryByText(name) !== null;

    it("goes out without the draft's file, which comes back after", async () => {
      render(inTheme(FIRST));
      await settle();
      await type('<p>my draft</p>');
      await pickFile('report.pdf');
      expect(isPicked('report.pdf')).toBe(true);

      await editEarlierMessage();
      expect(isPicked('report.pdf')).toBe(false);
      await type('<p>earlier message, fixed</p>');
      await act(async () => {
        const sending = captured.onEnter!();
        publishAnswer.resolve({ success: true });
        await sending;
      });
      await settle();

      expect(publishDirectEvent).toHaveBeenCalledTimes(1);
      const edit = publishDirectEvent.mock.calls[0][0] as any;
      expect(edit.eventType).toBe('edit');
      expect(JSON.parse(edit.payload).otherData?.attachments).toBeUndefined();
      expect(composerText()).toBe('<p>my draft</p>');
      expect(isPicked('report.pdf')).toBe(true);
    });

    it("gives the draft's file back when it is closed with its ✕", async () => {
      render(inTheme(FIRST));
      await settle();
      await type('<p>my draft</p>');
      await pickFile('report.pdf');
      await editEarlierMessage();

      const close = [...document.querySelectorAll('button')].find(
        (button) =>
          button.querySelector('svg[viewBox="0 0 12 12"]') &&
          !button.getAttribute('aria-label')
      );
      expect(close).toBeTruthy();
      act(() => close!.click());
      await settle();

      expect(composerText()).toBe('<p>my draft</p>');
      expect(isPicked('report.pdf')).toBe(true);
    });

    it("gives the draft's file back when a reply ends it", async () => {
      render(inTheme(FIRST));
      await settle();
      await type('<p>my draft</p>');
      await pickFile('report.pdf');
      await editEarlierMessage();

      act(() => {
        captured.chatList.onReply({
          signature: 'sig-other',
          sender: FIRST,
          text: '<p>a question</p>',
        });
      });
      await settle();

      expect(composerText()).toBe('<p>my draft</p>');
      expect(isPicked('report.pdf')).toBe(true);
    });

    it("keeps the draft's file when the edit is sent just as another DM opens", async () => {
      const view = render(inTheme(FIRST));
      await settle();
      await type('<p>my draft</p>');
      await pickFile('report.pdf');
      await editEarlierMessage();
      await type('<p>earlier message, fixed</p>');

      let sending: Promise<void> | undefined;
      await act(async () => {
        sending = captured.onEnter!();
      });
      await waitFor(() => expect(publishDirectEvent).toHaveBeenCalledTimes(1));
      view.rerender(inTheme(SECOND));
      await settle();
      await act(async () => {
        publishAnswer.resolve({ success: true });
        await sending;
      });
      await settle();

      view.rerender(inTheme(FIRST));
      await settle();
      expect(composerText()).toBe('<p>my draft</p>');
      expect(isPicked('report.pdf')).toBe(true);
    });

    it("leaves the draft's file in its DM when another DM opens", async () => {
      const view = render(inTheme(FIRST));
      await settle();
      await type('<p>my draft</p>');
      await pickFile('report.pdf');
      await editEarlierMessage();

      view.rerender(inTheme(SECOND));
      await settle();
      expect(isPicked('report.pdf')).toBe(false);

      view.rerender(inTheme(FIRST));
      await settle();
      expect(composerText()).toBe('<p>my draft</p>');
      expect(isPicked('report.pdf')).toBe(true);
    });
  });
});
