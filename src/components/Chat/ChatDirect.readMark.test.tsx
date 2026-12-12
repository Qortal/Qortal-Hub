import { createHash } from 'node:crypto';
import { ThemeProvider } from '@mui/material/styles';
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { darkTheme } from '../../styles/theme-dark';
import { ChatDirect } from './ChatDirect';

// ChatDirect marking a Reticulum DM read, through switches from one DM to
// another the way Group does it: the same ChatDirect gets a new
// `selectedDirect`.

const captured = vi.hoisted(() => ({
  onEnter: null as null | (() => Promise<void>),
  listMessages: [] as any[],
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
  getHTML: () => '<p>see you soon</p>',
  on: () => undefined,
  off: () => undefined,
  chain: () => chain,
  // Each DM's draft goes into the composer when it opens.
  commands: { setContent: () => true, clearContent: () => true },
};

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
const BASE = Date.now() - 60 * 60_000;
// The first DM ends with a call newer than anything in the second DM.
const FIRST_MESSAGE_AT = BASE + 5_000;
const FIRST_CALL_ENDED_AT = BASE + 6_000;
const SECOND_MESSAGE_AT = BASE + 1_000;

// The id useReticulumDirectChat computes, so live events pass its filter.
const conversationOf = (a: string, b: string) =>
  createHash('sha256')
    .update(`rchat-dm-v1:${[a, b].sort().join(':')}`)
    .digest('hex');

const message = (eventId: string, from: string, to: string, at: number) => ({
  eventId,
  conversationId: conversationOf(from, to),
  senderAddress: from,
  recipientAddress: to,
  senderPublicKey: `public-key-${from}`,
  senderSeq: at,
  timestamp: at,
  eventType: 'message',
  payload: JSON.stringify({ messageText: `text of ${eventId}` }),
  payloadHash: `hash-${eventId}`,
  signature: `signature-${eventId}`,
  expiresAt: null,
});

const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

const call = (callId: string, peer: string, endedAt: number) => ({
  callId,
  ownerAddress: ME,
  peerAddress: peer,
  direction: 'outgoing',
  outcome: 'cancelled',
  startedAt: endedAt - 30_000,
  endedAt,
  updatedAt: endedAt,
});

// Each read of a DM's history takes the next answer queued for it; with none
// queued it answers at once with that DM's stored messages. Calls the same.
const storedHistory: Record<string, unknown[]> = {};
const storedCalls: Record<string, unknown[]> = {};
let queuedHistory: Record<string, Array<Promise<unknown[]>>> = {};
let publishAnswer: ReturnType<typeof deferred<{ success: boolean }>>;
const directHandlers = new Set<(payload: { event: unknown }) => void>();
const markDirectRead =
  vi.fn<
    (ownerAddress: string, peerAddress: string, upToTimestamp: number) => void
  >();
const publishDirectEvent = vi.fn<
  (event: {
    recipientAddress: string;
    timestamp: number;
  }) => Promise<{ success: boolean }>
>(() => publishAnswer.promise);

const unsubscribe = () => () => undefined;

beforeEach(() => {
  storedHistory[FIRST] = [
    message('first-message', FIRST, ME, FIRST_MESSAGE_AT),
  ];
  storedHistory[SECOND] = [
    message('second-message', SECOND, ME, SECOND_MESSAGE_AT),
  ];
  storedCalls[FIRST] = [call('first-call', FIRST, FIRST_CALL_ENDED_AT)];
  storedCalls[SECOND] = [];
  queuedHistory = {};
  publishAnswer = deferred();
  directHandlers.clear();
  markDirectRead.mockClear();
  publishDirectEvent.mockClear();
  captured.onEnter = null;
  captured.listMessages = [];
  (window as any).reticulumChat = {
    isEnabled: vi.fn(async () => true),
    getDirectHistory: vi.fn((_me: string, peer: string) => {
      const next = queuedHistory[peer]?.shift();
      return next ?? Promise.resolve(storedHistory[peer] ?? []);
    }),
    getDirectCallHistory: vi.fn((_me: string, peer: string) =>
      Promise.resolve(storedCalls[peer] ?? [])
    ),
    markDirectRead,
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
  delete (window as any).sendMessage;
});

const props = (address: string) => ({
  myAddress: ME,
  isNewChat: false,
  selectedDirect: { address, name: '' },
  setSelectedDirect: vi.fn(),
  setNewChat: vi.fn(),
  getTimestampEnterChat: vi.fn(),
  close: vi.fn(),
  setMobileViewModeKeepOpen: vi.fn(),
  isActive: true,
  reticulumChatEnabled: true,
});

const inTheme = (address: string) => (
  <ThemeProvider theme={darkTheme}>
    <ChatDirect {...props(address)} />
  </ThemeProvider>
);

const readCallsFor = (peer: string): number[] =>
  markDirectRead.mock.calls
    .filter(([ownerAddress, peerAddress]) => {
      return ownerAddress === ME && peerAddress === peer;
    })
    .map(([, , upToTimestamp]) => upToTimestamp);

const shownTimes = (): number[] =>
  captured.listMessages.map((item) => Number(item?.timestamp));

const settle = (ms = 50) =>
  act(async () => {
    await new Promise((done) => setTimeout(done, ms));
  });

describe('ChatDirect: marking a Reticulum DM read', () => {
  it('marks the DM read up to its newest message or call', async () => {
    render(inTheme(FIRST));

    await waitFor(() =>
      expect(readCallsFor(FIRST)).toContain(FIRST_CALL_ENDED_AT)
    );
  });

  it('does not mark the next DM read up to the previous DM’s newest time', async () => {
    const view = render(inTheme(FIRST));
    await waitFor(() =>
      expect(readCallsFor(FIRST)).toContain(FIRST_CALL_ENDED_AT)
    );

    const secondHistory = deferred<unknown[]>();
    queuedHistory[SECOND] = [secondHistory.promise];
    view.rerender(inTheme(SECOND));
    // The second DM's history hasn't come in yet: nothing on screen is the
    // second DM's, so it must not be marked read at all.
    await settle();
    expect(readCallsFor(SECOND)).toEqual([]);

    await act(async () => {
      secondHistory.resolve(storedHistory[SECOND]);
    });
    await waitFor(() =>
      expect(readCallsFor(SECOND)).toContain(SECOND_MESSAGE_AT)
    );
    expect(Math.max(...readCallsFor(SECOND))).toBe(SECOND_MESSAGE_AT);
  });

  it('marks the previous DM again with its own time when it is opened again', async () => {
    const view = render(inTheme(FIRST));
    await waitFor(() =>
      expect(readCallsFor(FIRST)).toContain(FIRST_CALL_ENDED_AT)
    );
    view.rerender(inTheme(SECOND));
    await waitFor(() =>
      expect(readCallsFor(SECOND)).toContain(SECOND_MESSAGE_AT)
    );

    markDirectRead.mockClear();
    view.rerender(inTheme(FIRST));
    await waitFor(() =>
      expect(readCallsFor(FIRST)).toContain(FIRST_CALL_ENDED_AT)
    );
    expect(Math.max(...readCallsFor(FIRST))).toBe(FIRST_CALL_ENDED_AT);
    expect(readCallsFor(SECOND)).toEqual([]);
  });

  it('does not mark a DM read with the other DM’s calls when it is opened again before that DM loaded', async () => {
    // The second DM's calls come in at once, its messages never do; then the
    // first DM is opened again. Its messages are already the ones on screen,
    // but the calls are still the second DM's.
    const SECOND_CALL_ENDED_AT = BASE + 9_000;
    storedCalls[SECOND] = [call('second-call', SECOND, SECOND_CALL_ENDED_AT)];
    const view = render(inTheme(FIRST));
    await waitFor(() =>
      expect(readCallsFor(FIRST)).toContain(FIRST_CALL_ENDED_AT)
    );
    queuedHistory[SECOND] = [new Promise<unknown[]>(() => undefined)];
    view.rerender(inTheme(SECOND));
    await settle();

    markDirectRead.mockClear();
    view.rerender(inTheme(FIRST));
    await settle();
    await waitFor(() =>
      expect(readCallsFor(FIRST)).toContain(FIRST_CALL_ENDED_AT)
    );
    expect(Math.max(...readCallsFor(FIRST))).toBe(FIRST_CALL_ENDED_AT);
    expect(readCallsFor(SECOND)).toEqual([]);
  });

  it('does not mark the next DM read with a message just sent in the previous one', async () => {
    const view = render(inTheme(FIRST));
    await waitFor(() =>
      expect(readCallsFor(FIRST)).toContain(FIRST_CALL_ENDED_AT)
    );
    view.rerender(inTheme(SECOND));
    await waitFor(() =>
      expect(readCallsFor(SECOND)).toContain(SECOND_MESSAGE_AT)
    );

    // A message is sent in the second DM, and the first DM is opened again
    // while it is still being sent.
    await waitFor(() => expect(captured.onEnter).toBeTypeOf('function'));
    let sending: Promise<void> | undefined;
    await act(async () => {
      sending = captured.onEnter!();
    });
    await waitFor(() => expect(publishDirectEvent).toHaveBeenCalledTimes(1));
    const [sent] = publishDirectEvent.mock.calls[0];
    expect(sent.recipientAddress).toBe(SECOND);

    markDirectRead.mockClear();
    view.rerender(inTheme(FIRST));
    await waitFor(() =>
      expect(readCallsFor(FIRST)).toContain(FIRST_CALL_ENDED_AT)
    );

    await act(async () => {
      publishAnswer.resolve({ success: true });
      await sending;
    });
    await settle();

    // The first DM's newest item is its call: the message sent in the second
    // DM isn't the first DM's, so it neither shows there nor moves its mark.
    expect(Math.max(...readCallsFor(FIRST))).toBe(FIRST_CALL_ENDED_AT);
    expect(readCallsFor(FIRST)).not.toContain(sent.timestamp);
    expect(shownTimes()).not.toContain(sent.timestamp);
  });

  it('does not mark a DM read with a live message of the DM that was still loading', async () => {
    const view = render(inTheme(FIRST));
    await waitFor(() =>
      expect(readCallsFor(FIRST)).toContain(FIRST_CALL_ENDED_AT)
    );

    // The second DM's history is slow to come in; a message of the second
    // DM arrives live meanwhile.
    queuedHistory[SECOND] = [new Promise<unknown[]>(() => undefined)];
    view.rerender(inTheme(SECOND));
    await settle();
    const LIVE_AT = BASE + 20_000;
    act(() => {
      for (const handler of directHandlers) {
        handler({ event: message('second-live', SECOND, ME, LIVE_AT) });
      }
    });
    // The hook batches live events for 250 ms.
    await settle(400);
    expect(readCallsFor(SECOND)).toEqual([]);

    // Back to the first DM. Its history is read again, slower than its calls
    // (the history waits on a name lookup at the node).
    const firstAgain = deferred<unknown[]>();
    queuedHistory[FIRST] = [firstAgain.promise];
    markDirectRead.mockClear();
    view.rerender(inTheme(FIRST));
    await settle();

    expect(readCallsFor(FIRST)).not.toContain(LIVE_AT);
    expect(shownTimes()).not.toContain(LIVE_AT);

    await act(async () => {
      firstAgain.resolve(storedHistory[FIRST]);
    });
    await waitFor(() =>
      expect(readCallsFor(FIRST)).toContain(FIRST_CALL_ENDED_AT)
    );
    expect(Math.max(...readCallsFor(FIRST))).toBe(FIRST_CALL_ENDED_AT);
  });
});
