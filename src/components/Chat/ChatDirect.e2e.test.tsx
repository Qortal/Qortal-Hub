import { createHash } from 'node:crypto';
import { ThemeProvider } from '@mui/material/styles';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { darkTheme } from '../../styles/theme-dark';
import {
  openPayload,
  parseE2eEnvelope,
} from '../../../electron/src/reticulum-e2e';
import { ChatDirect } from './ChatDirect';

// ChatDirect sending Reticulum DMs encrypted (docs/qchat-encryption.md,
// "Encrypted DMs"): the header label, the outbox for a peer whose key isn't
// known, the size check and the friend paths.

const captured = vi.hoisted(() => ({
  onEnter: null as null | (() => Promise<void>),
  listMessages: [] as any[],
  snack: null as any,
  html: '<p>see you soon</p>',
  shakeKey: 0,
  expiry: null as any,
}));
const peerKeys = vi.hoisted(() => ({
  core: {} as Record<string, string>,
  // When set, Core's answer waits for it; `asked` counts those looks.
  held: null as null | Promise<string>,
  asked: 0,
}));
const dmKeys = vi.hoisted(() => ({
  getReticulumDmKey: vi.fn(),
  dropReticulumDmKeys: vi.fn(),
}));
vi.mock('../../lib/reticulum/e2eDmKeys', () => dmKeys);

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
  getHTML: () => captured.html,
  on: () => undefined,
  off: () => undefined,
  chain: () => chain,
  // The DM's draft is put back on open; the text sent stays `captured.html`.
  commands: { setContent: () => true, clearContent: () => true },
};

vi.mock('../../App', () => ({
  getBaseApiReact: () => 'http://127.0.0.1:12391',
  getBaseApiReactSocket: () => 'ws://127.0.0.1:12391',
  pauseAllQueues: vi.fn(),
  resumeAllQueues: vi.fn(),
}));
vi.mock('../../background/background.ts', () => ({
  // Core's answer: only keys of accounts that made a transaction.
  getPublicKey: vi.fn(async (address: string) => {
    if (peerKeys.held) {
      peerKeys.asked += 1;
      return peerKeys.held;
    }
    const key = peerKeys.core[address];
    if (!key) throw new Error('no public key');
    return key;
  }),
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
vi.mock('./ChatList', () => ({
  ChatList: (props: any) => {
    captured.listMessages = props.initialMessages || [];
    return null;
  },
}));
vi.mock('./TipTap', () => ({
  default: (props: any) => {
    props.setEditorRef(fakeEditor);
    captured.onEnter = props.onEnter;
    return null;
  },
}));
vi.mock('./SpellCheckContextMenu', () => ({
  SpellCheckContextMenu: ({ children }: any) => children,
}));
vi.mock('./MessageItem', () => ({ ReplyPreview: none }));
vi.mock('../ReactionPicker', () => ({ ReactionPicker: none }));
vi.mock('./ReticulumLargeImageDialog', () => ({
  ReticulumLargeImageDialog: none,
}));
vi.mock('./ReticulumMessageExpiryButton', () => ({
  ReticulumMessageExpiryButton: (props: any) => {
    captured.expiry = props;
    return null;
  },
}));
vi.mock('./ReticulumGifCompressionStatus', () => ({
  ReticulumGifCompressionStatus: none,
}));
vi.mock('./MessageSizeLimitLip', () => ({
  MessageSizeLimitLip: (props: any) => {
    captured.shakeKey = props.shakeKey;
    return null;
  },
}));
vi.mock('../Snackbar/LoadingSnackbar', () => ({ LoadingSnackbar: none }));
vi.mock('../Snackbar/Snackbar', () => ({
  CustomizedSnackbars: (props: any) => {
    if (props.open) captured.snack = props.info;
    return null;
  },
}));

const ME = 'QaU2XUB6iMgM9YUJnYRkxwVKJd322hJh91';
const PEER = 'QeLB8NZBjQkWYkRdw3renvRgB63DWR9E5E';
const PEER_KEY = 'peer-public-key';

const conversationOf = (a: string, b: string) =>
  createHash('sha256')
    .update(`rchat-dm-v1:${[a, b].sort().join(':')}`)
    .digest('hex');

const CONV_KEY = (() => {
  const key = new Uint8Array(32).fill(5);
  key[0] = 1;
  return key;
})();

let encrypted: boolean;
let storedPeerKey: string | null;
const directHandlers = new Set<(payload: { event: unknown }) => void>();
const publishDirectEvent = vi.fn<
  (event: {
    payload: string;
    recipientAddress: string;
  }) => Promise<{ success: boolean }>
>(async () => ({ success: true }));

const unsubscribe = () => () => undefined;

beforeEach(() => {
  encrypted = true;
  storedPeerKey = null;
  peerKeys.core = {};
  peerKeys.held = null;
  peerKeys.asked = 0;
  captured.snack = null;
  captured.onEnter = null;
  captured.html = '<p>see you soon</p>';
  captured.shakeKey = 0;
  captured.expiry = null;
  directHandlers.clear();
  publishDirectEvent.mockClear();
  dmKeys.getReticulumDmKey.mockReset();
  dmKeys.getReticulumDmKey.mockImplementation(
    async ({ account, peerAddress, peerPublicKey }) =>
      peerPublicKey === PEER_KEY
        ? {
            ok: true,
            account,
            conversationId: conversationOf(account, peerAddress),
            key: new Uint8Array(CONV_KEY),
          }
        : { ok: false, code: 'bad_peer_key' }
  );
  (window as any).reticulumChat = {
    isEnabled: vi.fn(async () => true),
    getDirectHistory: vi.fn(async () => []),
    getDirectCallHistory: vi.fn(async () => []),
    markDirectRead: vi.fn(),
    publishDirectEvent,
    dismissNotifications: vi.fn(),
    onDirectEvent: vi.fn((handler: (payload: { event: unknown }) => void) => {
      directHandlers.add(handler);
      return () => directHandlers.delete(handler);
    }),
    onDirectTyping: vi.fn(unsubscribe),
    onDirectSummaryChanged: vi.fn(unsubscribe),
    onSilenceChanged: vi.fn(unsubscribe),
    onDirectCallHistory: vi.fn(unsubscribe),
    getSilence: vi.fn(async () => null),
    getDirectExpiryPreference: vi.fn(async () => null),
    setActiveDirectChat: vi.fn(),
    sendDirectTyping: vi.fn(async () => ({ success: true })),
    getDirectAuthorStreamId: vi.fn(async () => 'a'.repeat(32)),
    getDirectE2eState: vi.fn(async (me: string, peer: string) => ({
      success: true,
      conversationId: conversationOf(me, peer),
      encrypted,
      streams: [],
      peerPublicKey: storedPeerKey,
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
  delete (window as any).sendMessage;
});

const view = () =>
  render(
    <ThemeProvider theme={darkTheme}>
      <ChatDirect
        {...({
          myAddress: ME,
          isNewChat: false,
          selectedDirect: { address: PEER, name: 'Peer' },
          setSelectedDirect: vi.fn(),
          setNewChat: vi.fn(),
          getTimestampEnterChat: vi.fn(),
          close: vi.fn(),
          setMobileViewModeKeepOpen: vi.fn(),
          isActive: true,
          reticulumChatEnabled: true,
        } as any)}
      />
    </ThemeProvider>
  );

const settle = (ms = 50) =>
  act(async () => {
    await new Promise((done) => setTimeout(done, ms));
  });

const sendFromComposer = async () => {
  await waitFor(() => expect(captured.onEnter).toBeTypeOf('function'));
  await act(async () => {
    await captured.onEnter!();
  });
};

// The texts of the DMs sent, each opened with the conversation key.
const sentTexts = () =>
  publishDirectEvent.mock.calls.map(([sent]: any[]) => {
    const opened = openPayload(sent.payload, CONV_KEY, {
      conversationId: sent.conversationId,
      eventId: sent.eventId,
      senderAddress: ME,
      eventType: sent.eventType,
    }) as any;
    return JSON.parse(opened.plaintext).messageText;
  });

const peerMessage = (eventId: string, at: number) => ({
  eventId,
  conversationId: conversationOf(PEER, ME),
  senderAddress: PEER,
  recipientAddress: ME,
  senderPublicKey: PEER_KEY,
  senderSeq: at,
  timestamp: at,
  eventType: 'message',
  payload: JSON.stringify({ messageText: `text of ${eventId}` }),
  payloadHash: `hash-${eventId}`,
  signature: `signature-${eventId}`,
  expiresAt: null,
});

describe('ChatDirect: encrypted Reticulum DMs', () => {
  it('says the conversation is end-to-end encrypted when it is', async () => {
    view();
    expect(
      await screen.findByTestId('reticulum-dm-e2e-label')
    ).toBeInTheDocument();
  });

  it('says photos and files are not encrypted yet', async () => {
    view();
    fireEvent.mouseOver(await screen.findByTestId('reticulum-dm-e2e-label'));
    expect(
      await screen.findByText(/Photos and files aren't encrypted yet\./)
    ).toBeInTheDocument();
  });

  it('shows no encrypted label for a plain conversation', async () => {
    encrypted = false;
    view();
    await waitFor(() =>
      expect(window.reticulumChat.getDirectE2eState).toHaveBeenCalled()
    );
    await settle();
    expect(screen.queryByTestId('reticulum-dm-e2e-label')).toBeNull();
  });

  it('holds a message for an unknown peer key and sends it sealed once known', async () => {
    view();
    await screen.findByTestId('reticulum-dm-e2e-label');
    await sendFromComposer();
    // Never plain instead: nothing went out, the message waits.
    expect(publishDirectEvent).not.toHaveBeenCalled();
    expect(
      await screen.findByTestId('reticulum-dm-outbox')
    ).toBeInTheDocument();
    expect(captured.snack).toBeNull();

    // The peer's key becomes known (Core now has it), and a DM from them
    // comes in: the waiting message goes out, sealed.
    peerKeys.core[PEER] = PEER_KEY;
    act(() => {
      for (const handler of directHandlers) {
        handler({ event: peerMessage('peer-live', Date.now()) });
      }
    });
    await waitFor(() => expect(publishDirectEvent).toHaveBeenCalledTimes(1));
    const [sent] = publishDirectEvent.mock.calls[0];
    expect(sent.recipientAddress).toBe(PEER);
    expect(parseE2eEnvelope(sent.payload)?.s).toBe('d');
    await waitFor(() =>
      expect(screen.queryByTestId('reticulum-dm-outbox')).toBeNull()
    );
  });

  it('says waiting messages are never sent plain and go only while the chat is open', async () => {
    view();
    await screen.findByTestId('reticulum-dm-e2e-label');
    await sendFromComposer();
    const outbox = await screen.findByTestId('reticulum-dm-outbox');
    expect(outbox).toHaveTextContent("Waiting for Peer's key.");
    expect(outbox).toHaveTextContent("They're never sent unencrypted.");
    expect(outbox).toHaveTextContent(
      "If you close this chat, they're dropped. Waiting: 1"
    );
  });

  it('drops waiting messages when the chat closes', async () => {
    const first = view();
    await screen.findByTestId('reticulum-dm-e2e-label');
    await sendFromComposer();
    await screen.findByTestId('reticulum-dm-outbox');
    first.unmount();
    // The key becomes known after the chat closed: nothing goes out, and the
    // chat opened again holds nothing waiting.
    peerKeys.core[PEER] = PEER_KEY;
    view();
    await screen.findByTestId('reticulum-dm-e2e-label');
    act(() => {
      for (const handler of directHandlers) {
        handler({ event: peerMessage('peer-live', Date.now()) });
      }
    });
    await settle(400);
    expect(publishDirectEvent).not.toHaveBeenCalled();
    expect(screen.queryByTestId('reticulum-dm-outbox')).toBeNull();
  });

  it('keeps waiting messages while Hub is locked', async () => {
    view();
    await screen.findByTestId('reticulum-dm-e2e-label');
    await sendFromComposer();
    await screen.findByTestId('reticulum-dm-outbox');
    // The key is known now, but Hub locked before the message could go.
    peerKeys.core[PEER] = PEER_KEY;
    dmKeys.getReticulumDmKey.mockResolvedValueOnce({
      ok: false,
      code: 'locked',
    });
    act(() => {
      for (const handler of directHandlers) {
        handler({ event: peerMessage('peer-live', Date.now()) });
      }
    });
    await waitFor(() =>
      expect(dmKeys.getReticulumDmKey).toHaveBeenCalledWith(
        expect.objectContaining({ peerPublicKey: PEER_KEY })
      )
    );
    await settle(100);
    expect(publishDirectEvent).not.toHaveBeenCalled();
    expect(screen.getByTestId('reticulum-dm-outbox')).toBeInTheDocument();
    expect(captured.snack).toBeNull();
    // Unlocked: the next look sends it.
    act(() => {
      for (const handler of directHandlers) {
        handler({ event: peerMessage('peer-live-2', Date.now() + 1) });
      }
    });
    await waitFor(() => expect(publishDirectEvent).toHaveBeenCalledTimes(1));
  });

  it('keeps waiting messages while another Hub keeps the database busy', async () => {
    view();
    await screen.findByTestId('reticulum-dm-e2e-label');
    await sendFromComposer();
    await screen.findByTestId('reticulum-dm-outbox');
    peerKeys.core[PEER] = PEER_KEY;
    publishDirectEvent.mockResolvedValueOnce({
      success: false,
      error: 'database_busy',
    } as any);
    const peerWrites = (eventId: string, at: number) =>
      act(() => {
        for (const handler of directHandlers) {
          handler({ event: peerMessage(eventId, at) });
        }
      });
    peerWrites('peer-live', Date.now());
    await waitFor(() => expect(publishDirectEvent).toHaveBeenCalledTimes(1));
    await settle(100);
    expect(screen.getByTestId('reticulum-dm-outbox')).toBeInTheDocument();
    // Free again: the next look sends it.
    peerWrites('peer-live-2', Date.now() + 1);
    await waitFor(() => expect(publishDirectEvent).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(screen.queryByTestId('reticulum-dm-outbox')).toBeNull()
    );
  });

  it('says that nothing was sent when another Hub keeps the database busy', async () => {
    peerKeys.core[PEER] = PEER_KEY;
    publishDirectEvent.mockResolvedValueOnce({
      success: false,
      error: 'database_busy',
    } as any);
    view();
    await screen.findByTestId('reticulum-dm-e2e-label');
    await sendFromComposer();
    await waitFor(() =>
      expect(captured.snack?.message).toBe(
        'Another Qortal Hub on this computer is still saving, so nothing was sent. Please try again.'
      )
    );
  });

  it('shows the saved expiry again when a new one could not be saved', async () => {
    const chat = (window as any).reticulumChat;
    const day = 24 * 60 * 60 * 1000;
    chat.getDirectExpiryPreference = vi.fn(async () => ({
      success: true,
      preference: { durationMs: 7 * day },
    }));
    chat.setDirectExpiryPreference = vi
      .fn()
      .mockRejectedValueOnce(new Error('database is locked'))
      .mockResolvedValue({ success: true });
    view();
    await waitFor(() => expect(captured.expiry?.value).toBe(7 * day));
    act(() => captured.expiry.onChange(day));
    expect(captured.expiry.value).toBe(day);
    await waitFor(() => expect(captured.expiry.value).toBe(7 * day));

    act(() => captured.expiry.onChange(day));
    await settle(50);
    expect(captured.expiry.value).toBe(day);
  });

  it('keeps a newer expiry when an older one could not be saved', async () => {
    const chat = (window as any).reticulumChat;
    const day = 24 * 60 * 60 * 1000;
    chat.getDirectExpiryPreference = vi.fn(async () => ({
      success: true,
      preference: { durationMs: 7 * day },
    }));
    let giveUp!: (error: Error) => void;
    chat.setDirectExpiryPreference = vi
      .fn()
      .mockReturnValueOnce(
        new Promise((_resolve, reject) => {
          giveUp = reject;
        })
      )
      .mockResolvedValue({ success: true });
    view();
    await waitFor(() => expect(captured.expiry?.value).toBe(7 * day));
    act(() => captured.expiry.onChange(day));
    act(() => captured.expiry.onChange(2 * day));
    await act(async () => giveUp(new Error('database is locked')));
    await settle(50);
    expect(captured.expiry.value).toBe(2 * day);
  });

  it('drops waiting messages on Cancel', async () => {
    view();
    await screen.findByTestId('reticulum-dm-e2e-label');
    await sendFromComposer();
    const outbox = await screen.findByTestId('reticulum-dm-outbox');
    fireEvent.click(outbox.querySelector('button')!);
    await waitFor(() =>
      expect(screen.queryByTestId('reticulum-dm-outbox')).toBeNull()
    );
    peerKeys.core[PEER] = PEER_KEY;
    act(() => {
      for (const handler of directHandlers) {
        handler({ event: peerMessage('peer-live', Date.now()) });
      }
    });
    await settle(400);
    expect(publishDirectEvent).not.toHaveBeenCalled();
  });

  // A message waits; a DM from the peer starts a look for the key, and
  // Core's answer is held. Returns what answers it.
  const holdKeyLookForWaitingMessage = async () => {
    view();
    await screen.findByTestId('reticulum-dm-e2e-label');
    captured.html = '<p>waiting</p>';
    await sendFromComposer();
    await screen.findByTestId('reticulum-dm-outbox');
    let answer!: (key: string) => void;
    peerKeys.held = new Promise<string>((resolve) => {
      answer = resolve;
    });
    act(() => {
      for (const handler of directHandlers) {
        handler({ event: peerMessage('peer-live', Date.now()) });
      }
    });
    await waitFor(() => expect(peerKeys.asked).toBeGreaterThan(0));
    return answer;
  };

  it('does not send a waiting message cancelled while its key is looked up', async () => {
    const answer = await holdKeyLookForWaitingMessage();
    fireEvent.click(
      screen.getByTestId('reticulum-dm-outbox').querySelector('button')!
    );
    await waitFor(() =>
      expect(screen.queryByTestId('reticulum-dm-outbox')).toBeNull()
    );
    await act(async () => {
      answer(PEER_KEY);
    });
    // A message written next goes out at once, and alone.
    peerKeys.held = null;
    peerKeys.core[PEER] = PEER_KEY;
    captured.html = '<p>written next</p>';
    await sendFromComposer();
    await waitFor(() => expect(sentTexts()).toContain('<p>written next</p>'));
    expect(sentTexts()).toEqual(['<p>written next</p>']);
    expect(captured.snack).toBeNull();
  });

  it('does not send a waiting message once its panel has closed', async () => {
    const answer = await holdKeyLookForWaitingMessage();
    cleanup();
    await act(async () => {
      answer(PEER_KEY);
    });
    // Opened again, a message written there goes out alone.
    peerKeys.held = null;
    peerKeys.core[PEER] = PEER_KEY;
    captured.onEnter = null;
    captured.html = '<p>written next</p>';
    view();
    await screen.findByTestId('reticulum-dm-e2e-label');
    await sendFromComposer();
    await waitFor(() => expect(sentTexts()).toContain('<p>written next</p>'));
    expect(sentTexts()).toEqual(['<p>written next</p>']);
  });

  it('refuses a message too long to send, in the composer, with a clear message', async () => {
    storedPeerKey = PEER_KEY;
    // One word longer than a message: it can't be split into messages.
    captured.html = `<p>${'x'.repeat(25_000)}</p>`;
    view();
    await screen.findByTestId('reticulum-dm-e2e-label');
    await sendFromComposer();
    expect(
      await screen.findByText(/cannot be split small enough to send/)
    ).toBeTruthy();
    // Caught in the composer, before anything is built, sealed or signed.
    expect(captured.shakeKey).toBeGreaterThan(0);
    expect(publishDirectEvent).not.toHaveBeenCalled();
  });

  it('sends the composer’s message sealed with the peer key it fetched', async () => {
    peerKeys.core[PEER] = PEER_KEY;
    view();
    await screen.findByTestId('reticulum-dm-e2e-label');
    await sendFromComposer();
    await waitFor(() => expect(publishDirectEvent).toHaveBeenCalledTimes(1));
    expect(
      parseE2eEnvelope(publishDirectEvent.mock.calls[0][0].payload)
    ).not.toBeNull();
    expect(dmKeys.getReticulumDmKey).toHaveBeenCalledWith({
      account: ME,
      peerAddress: PEER,
      peerPublicKey: PEER_KEY,
    });
  });

  it('seals the add-friend notice with the key it fetched for that peer', async () => {
    peerKeys.core[PEER] = PEER_KEY;
    view();
    await screen.findByTestId('reticulum-dm-e2e-label');
    fireEvent.click(
      screen.getByTestId('PersonAddRoundedIcon').closest('button')!
    );
    await waitFor(() => expect(publishDirectEvent).toHaveBeenCalledTimes(1));
    const [sent] = publishDirectEvent.mock.calls[0];
    expect(parseE2eEnvelope(sent.payload)?.s).toBe('d');
    expect(dmKeys.getReticulumDmKey).toHaveBeenCalledWith({
      account: ME,
      peerAddress: PEER,
      peerPublicKey: PEER_KEY,
    });
  });

  it('sends a message written while others wait after them, in order', async () => {
    view();
    await screen.findByTestId('reticulum-dm-e2e-label');
    captured.html = '<p>first</p>';
    await sendFromComposer();
    await screen.findByTestId('reticulum-dm-outbox');
    // The key becomes known before the next look; a second message is sent.
    peerKeys.core[PEER] = PEER_KEY;
    captured.html = '<p>second</p>';
    await sendFromComposer();
    await waitFor(() => expect(publishDirectEvent).toHaveBeenCalledTimes(2));
    expect(sentTexts()).toEqual(['<p>first</p>', '<p>second</p>']);
    await waitFor(() =>
      expect(screen.queryByTestId('reticulum-dm-outbox')).toBeNull()
    );
  });

  it("asks for the peer's key again after one that wasn't theirs", async () => {
    peerKeys.core[PEER] = 'not-the-peers-key';
    view();
    await screen.findByTestId('reticulum-dm-e2e-label');
    await sendFromComposer();
    await waitFor(() =>
      expect(String(captured.snack?.message)).toContain("couldn't be encrypted")
    );
    expect(publishDirectEvent).not.toHaveBeenCalled();
    // Core answers the right key now: the next message goes out sealed.
    peerKeys.core[PEER] = PEER_KEY;
    await sendFromComposer();
    await waitFor(() => expect(publishDirectEvent).toHaveBeenCalledTimes(1));
    expect(
      parseE2eEnvelope(publishDirectEvent.mock.calls[0][0].payload)?.s
    ).toBe('d');
  });
});
