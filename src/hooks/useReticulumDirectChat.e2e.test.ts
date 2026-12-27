import { createHash } from 'node:crypto';
import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  openPayload,
  parseE2eEnvelope,
  sealPayload,
} from '../../electron/src/reticulum-e2e';
import {
  reticulumDirectWireBytes,
  useReticulumDirectChat,
  type ReticulumDmEvent,
} from './useReticulumDirectChat';

// Sending Reticulum DMs encrypted (docs/qchat-encryption.md, "Encrypted DMs"):
// when a DM is sealed, what is signed, what plain DMs carry, and what waits.

const sendMode = vi.hoisted(() => ({
  current: 'off' as 'off' | 'when_ready' | 'always',
}));
vi.mock('../constants/featureFlags', () => ({
  isDisabledLegacy: true,
  get qchatE2eDmSend() {
    return sendMode.current;
  },
}));

const dmKeys = vi.hoisted(() => ({
  getReticulumDmKey: vi.fn(),
  dropReticulumDmKeys: vi.fn(),
}));
vi.mock('../lib/reticulum/e2eDmKeys', () => dmKeys);
vi.mock('../components/Group/groupApi', () => ({
  getPrimaryNamesForAddresses: vi.fn(async () => ({})),
}));

const ME = 'QaU2XUB6iMgM9YUJnYRkxwVKJd322hJh91';
const PEER = 'QeLB8NZBjQkWYkRdw3renvRgB63DWR9E5E';
const OTHER = 'QQ5wTU5WP1fFb8a4fdXqpoBA2BhsTnysSk';
const PEER_KEY = 'peer-public-key';
const STORED_PEER_KEY = 'stored-peer-public-key';
const DAY = 24 * 60 * 60 * 1000;

const conversationOf = (a: string, b: string) =>
  createHash('sha256')
    .update(`rchat-dm-v1:${[a, b].sort().join(':')}`)
    .digest('hex');
const sha256 = (value: string) =>
  createHash('sha256').update(value).digest('hex');

const CONV_KEY = (() => {
  const key = new Uint8Array(32).fill(9);
  key[0] = 1;
  return key;
})();

type State = {
  success: true;
  conversationId: string;
  encrypted: boolean;
  streams: Array<{ streamId: string; lastSeenAt: number; ready: boolean }>;
  peerPublicKey: string | null;
};

let e2eStates: Record<string, State | { success: false } | 'throw'>;
let signedFields: Array<Record<string, unknown>>;
let published: ReticulumDmEvent[];
let handedKeys: Uint8Array[];

const stateFor = (peer: string, overrides: Partial<State> = {}): State => ({
  success: true,
  conversationId: conversationOf(ME, peer),
  encrypted: false,
  streams: [],
  peerPublicKey: null,
  ...overrides,
});

beforeEach(() => {
  sendMode.current = 'off';
  e2eStates = {};
  signedFields = [];
  published = [];
  handedKeys = [];
  dmKeys.getReticulumDmKey.mockReset();
  dmKeys.getReticulumDmKey.mockImplementation(
    async ({ account, peerAddress, peerPublicKey }) => {
      if (peerPublicKey !== PEER_KEY && peerPublicKey !== STORED_PEER_KEY) {
        return { ok: false, code: 'bad_peer_key' };
      }
      const key = new Uint8Array(CONV_KEY);
      handedKeys.push(key);
      return {
        ok: true,
        account,
        conversationId: conversationOf(account, peerAddress),
        key,
      };
    }
  );
  (window as any).reticulumChat = {
    isEnabled: vi.fn(async () => true),
    getDirectHistory: vi.fn(async () => []),
    onDirectEvent: vi.fn(() => () => undefined),
    onDirectTyping: vi.fn(() => () => undefined),
    onSilenceChanged: vi.fn(() => () => undefined),
    onDirectSummaryChanged: vi.fn(() => () => undefined),
    getDirectAuthorStreamId: vi.fn(async () => 'a'.repeat(32)),
    getDirectE2eState: vi.fn(async (_me: string, peer: string) => {
      const state = e2eStates[peer] ?? stateFor(peer);
      if (state === 'throw') throw new Error('main went away');
      return state;
    }),
    publishDirectEvent: vi.fn(async (event: ReticulumDmEvent) => {
      published.push(event);
      return { success: true };
    }),
  };
  (window as any).sendMessage = vi.fn(
    async (type: string, fields: Record<string, unknown>) => {
      if (type !== 'signReticulumChatEvent') return {};
      signedFields.push(fields);
      return {
        authorAddress: ME,
        authorPublicKey: 'my-public-key',
        signature: `signature-${signedFields.length}`,
      };
    }
  );
});

afterEach(() => {
  delete (window as any).reticulumChat;
  delete (window as any).sendMessage;
});

const mountHook = async (peer = PEER) => {
  const hook = renderHook(() => useReticulumDirectChat(ME, peer));
  await waitFor(() => expect(hook.result.current.enabled).toBe(true));
  await waitFor(() => expect(hook.result.current.e2e.known).toBe(true));
  return hook;
};

const send = async (
  hook: Awaited<ReturnType<typeof mountHook>>,
  args: Parameters<ReturnType<typeof useReticulumDirectChat>['publish']>[0] = {
    messageText: '<p>hello</p>',
  }
) => {
  let result: any;
  await act(async () => {
    result = await hook.result.current.publish(args);
  });
  return result;
};

// Whether the event the last send published went out sealed (a DM envelope).
const lastSentSealed = () =>
  parseE2eEnvelope(published[published.length - 1]?.payload)?.s === 'd';

const openSent = (event: ReticulumDmEvent) =>
  openPayload(event.payload, CONV_KEY, {
    conversationId: event.conversationId,
    eventId: event.eventId,
    senderAddress: ME,
    eventType: event.eventType,
  });

describe('plain DMs', () => {
  it('carry e2eReady with the switch off, and ask for no key', async () => {
    const hook = await mountHook();
    const resolvePeerPublicKey = vi.fn(async () => PEER_KEY);
    const result = await send(hook, {
      messageText: '<p>hello</p>',
      resolvePeerPublicKey,
    });
    expect(result).toMatchObject({ success: true });
    expect(lastSentSealed()).toBe(false);
    expect(JSON.parse(published[0].payload)).toEqual({
      messageText: '<p>hello</p>',
      expiryDurationMs: 30 * DAY,
      e2eReady: 1,
    });
    expect(parseE2eEnvelope(published[0].payload)).toBeNull();
    // An unknown peer key changes nothing while nothing would be sealed.
    expect(resolvePeerPublicKey).not.toHaveBeenCalled();
    expect(dmKeys.getReticulumDmKey).not.toHaveBeenCalled();
  });

  it('stay plain when ready but switched off', async () => {
    e2eStates[PEER] = stateFor(PEER, {
      streams: [{ streamId: 's1', lastSeenAt: Date.now(), ready: true }],
      peerPublicKey: STORED_PEER_KEY,
    });
    const hook = await mountHook();
    expect(hook.result.current.e2e.sealsNext).toBe(false);
    const result = await send(hook);
    expect(result).toMatchObject({ success: true });
    expect(lastSentSealed()).toBe(false);
    expect(JSON.parse(published[0].payload).e2eReady).toBe(1);
  });

  it('stay plain with e2eReady while no stream of the peer was seen', async () => {
    sendMode.current = 'when_ready';
    const hook = await mountHook();
    const result = await send(hook);
    expect(result).toMatchObject({ success: true });
    expect(lastSentSealed()).toBe(false);
    expect(JSON.parse(published[0].payload).e2eReady).toBe(1);
  });

  it('stay plain while one of two peer streams is not ready', async () => {
    sendMode.current = 'when_ready';
    e2eStates[PEER] = stateFor(PEER, {
      streams: [
        { streamId: 's1', lastSeenAt: Date.now(), ready: true },
        { streamId: 's2', lastSeenAt: Date.now() - 3 * DAY, ready: false },
      ],
      peerPublicKey: STORED_PEER_KEY,
    });
    const hook = await mountHook();
    const result = await send(hook);
    expect(result).toMatchObject({ success: true });
    expect(lastSentSealed()).toBe(false);
    expect(JSON.parse(published[0].payload).e2eReady).toBe(1);
  });

  it('are not sent when main can’t say whether the conversation encrypts', async () => {
    e2eStates[PEER] = 'throw';
    const hook = renderHook(() => useReticulumDirectChat(ME, PEER));
    await waitFor(() => expect(hook.result.current.enabled).toBe(true));
    const result = await send(hook as any);
    expect(result).toMatchObject({
      success: false,
      code: 'e2e_state_unavailable',
    });
    e2eStates[PEER] = { success: false };
    expect(await send(hook as any)).toMatchObject({
      success: false,
      code: 'e2e_state_unavailable',
    });
    expect(signedFields).toEqual([]);
    expect(published).toEqual([]);
  });
});

describe('sealed DMs', () => {
  it('seal once every peer stream of the last 30 days is ready', async () => {
    sendMode.current = 'when_ready';
    e2eStates[PEER] = stateFor(PEER, {
      streams: [
        { streamId: 's1', lastSeenAt: Date.now(), ready: true },
        // Older than 30 days: doesn't count.
        { streamId: 's2', lastSeenAt: Date.now() - 31 * DAY, ready: false },
      ],
      peerPublicKey: STORED_PEER_KEY,
    });
    const hook = await mountHook();
    expect(hook.result.current.e2e.sealsNext).toBe(true);
    const result = await send(hook);
    expect(result).toMatchObject({ success: true });
    expect(lastSentSealed()).toBe(true);
    expect(parseE2eEnvelope(published[0].payload)?.s).toBe('d');
  });

  it('sign the envelope in both signatures and keep the expiry readable', async () => {
    e2eStates[PEER] = stateFor(PEER, { encrypted: true });
    const hook = await mountHook();
    const result = await send(hook, {
      messageText: '<p>secret</p>',
      peerPublicKey: PEER_KEY,
      expiryDurationMs: 7 * DAY,
    });
    expect(result).toMatchObject({ success: true });
    expect(lastSentSealed()).toBe(true);
    const [event] = published;
    const envelope = parseE2eEnvelope(event.payload);
    expect(envelope).toMatchObject({ s: 'd', expiryDurationMs: 7 * DAY });
    expect(event.payloadHash).toBe(sha256(event.payload));
    expect(signedFields).toHaveLength(2);
    for (const fields of signedFields) {
      expect(fields.payload).toBe(event.payload);
      expect(fields.payloadHash).toBe(event.payloadHash);
    }
    expect(signedFields[0].senderStreamId).toBe('a'.repeat(32));
    expect(signedFields[1]).not.toHaveProperty('senderStreamId');
    const opened = openSent(event);
    expect(opened.ok).toBe(true);
    // Today's payload, unchanged: no e2eReady inside.
    expect(JSON.parse((opened as any).plaintext)).toEqual({
      messageText: '<p>secret</p>',
      expiryDurationMs: 7 * DAY,
    });
    // Nothing local rides to main; the window's own copy shows the text.
    expect(event).not.toHaveProperty('openedPayload');
    expect(event).not.toHaveProperty('payloadState');
    await waitFor(() =>
      expect(hook.result.current.messages[0]?.messageText).toBe('<p>secret</p>')
    );
    expect(hook.result.current.messages[0].reticulumPayloadState).toBe(
      'opened'
    );
    // The key copy it was handed is wiped after sealing.
    expect(handedKeys).toHaveLength(1);
    expect(handedKeys[0].every((byte) => byte === 0)).toBe(true);
  });

  it('keep sealing a conversation that has an envelope, whatever the switch', async () => {
    e2eStates[PEER] = stateFor(PEER, {
      encrypted: true,
      peerPublicKey: STORED_PEER_KEY,
    });
    const hook = await mountHook();
    expect(hook.result.current.e2e.sealsNext).toBe(true);
    for (const mode of ['off', 'when_ready'] as const) {
      sendMode.current = mode;
      const result = await send(hook);
      expect(result).toMatchObject({ success: true });
      expect(lastSentSealed()).toBe(true);
    }
    expect(published.every((event) => parseE2eEnvelope(event.payload))).toBe(
      true
    );
    expect(dmKeys.getReticulumDmKey).toHaveBeenCalledWith({
      account: ME,
      peerAddress: PEER,
      peerPublicKey: STORED_PEER_KEY,
    });
  });

  it('seal edits, reactions and deletes with their own event type', async () => {
    e2eStates[PEER] = stateFor(PEER, {
      encrypted: true,
      peerPublicKey: STORED_PEER_KEY,
    });
    const hook = await mountHook();
    await send(hook, {
      chatReference: 'target-1',
      messageText: '<p>edited</p>',
      otherData: { type: 'edit', specialId: 'x1' },
    });
    await send(hook, {
      chatReference: 'target-1',
      messageText: '',
      otherData: { type: 'reaction', content: '👍', contentState: true },
    });
    await send(hook, {
      chatReference: 'target-1',
      messageText: '',
      otherData: { type: 'reaction', content: '👍', contentState: false },
    });
    await send(hook, {
      chatReference: 'target-1',
      messageText: '',
      otherData: { type: 'delete', specialId: 'x2' },
    });
    expect(published.map((event) => event.eventType)).toEqual([
      'edit',
      'reaction_add',
      'reaction_remove',
      'delete',
    ]);
    for (const event of published) {
      const envelope = parseE2eEnvelope(event.payload);
      expect(envelope?.s).toBe('d');
      // Only messages carry an expiry.
      expect(envelope).not.toHaveProperty('expiryDurationMs');
      expect(openSent(event).ok).toBe(true);
      // Opened under another event type, it doesn't open.
      expect(
        openPayload(event.payload, CONV_KEY, {
          conversationId: event.conversationId,
          eventId: event.eventId,
          senderAddress: ME,
          eventType: 'message',
        }).ok
      ).toBe(false);
    }
  });

  it('seal Saved Messages with your own key, over your own streams', async () => {
    sendMode.current = 'when_ready';
    e2eStates[ME] = stateFor(ME, {
      streams: [
        { streamId: 'mine-now', lastSeenAt: Date.now(), ready: true },
        // Another of your installations, still on an older Hub.
        { streamId: 'mine-old', lastSeenAt: Date.now() - DAY, ready: false },
      ],
    });
    const hook = await mountHook(ME);
    expect(await send(hook)).toMatchObject({ success: true });
    expect(lastSentSealed()).toBe(false);
    e2eStates[ME] = stateFor(ME, {
      streams: [{ streamId: 'mine-now', lastSeenAt: Date.now(), ready: true }],
    });
    const hook2 = await mountHook(ME);
    const result = await send(hook2, {
      messageText: '<p>note to self</p>',
      resolvePeerPublicKey: async () => PEER_KEY,
    });
    expect(result).toMatchObject({ success: true });
    expect(lastSentSealed()).toBe(true);
    expect(dmKeys.getReticulumDmKey).toHaveBeenLastCalledWith({
      account: ME,
      peerAddress: ME,
      peerPublicKey: PEER_KEY,
    });
    expect(published[1].recipientAddress).toBe(ME);
  });

  it('use the conversation of a friend path’s peer, not the open one', async () => {
    e2eStates[OTHER] = stateFor(OTHER, {
      encrypted: true,
      peerPublicKey: STORED_PEER_KEY,
    });
    const hook = await mountHook();
    const result = await send(hook, {
      messageText: '',
      otherData: { type: 'delete', specialId: 'x3' },
      chatReference: 'friend-event',
      peerAddressOverride: OTHER,
    });
    expect(result).toMatchObject({ success: true });
    expect(lastSentSealed()).toBe(true);
    expect(published[0].conversationId).toBe(conversationOf(ME, OTHER));
    expect(published[0].recipientAddress).toBe(OTHER);
    expect(window.reticulumChat.getDirectE2eState).toHaveBeenCalledWith(
      ME,
      OTHER
    );
  });
});

describe('when a DM can’t be sealed', () => {
  it('waits for an unknown peer key instead of sending plain', async () => {
    e2eStates[PEER] = stateFor(PEER, { encrypted: true });
    const hook = await mountHook();
    const resolvePeerPublicKey = vi.fn(async () => '');
    const result = await send(hook, {
      messageText: '<p>later</p>',
      resolvePeerPublicKey,
    });
    expect(result).toMatchObject({ success: false, code: 'peer_key_unknown' });
    expect(resolvePeerPublicKey).toHaveBeenCalledTimes(1);
    expect(signedFields).toEqual([]);
    expect(published).toEqual([]);
  });

  it('waits with the switch on always, also for a new conversation', async () => {
    sendMode.current = 'always';
    const hook = await mountHook();
    expect(await send(hook)).toMatchObject({
      success: false,
      code: 'peer_key_unknown',
    });
    expect(published).toEqual([]);
  });

  it('skips a key that isn’t the peer’s and tries the next one', async () => {
    e2eStates[PEER] = stateFor(PEER, {
      encrypted: true,
      peerPublicKey: STORED_PEER_KEY,
    });
    const hook = await mountHook();
    // The key asked for when the conversation opened.
    await waitFor(() =>
      expect(dmKeys.getReticulumDmKey).toHaveBeenCalledTimes(1)
    );
    dmKeys.getReticulumDmKey.mockClear();
    const result = await send(hook, {
      messageText: '<p>hi</p>',
      peerPublicKey: 'someone-elses-key',
    });
    expect(result).toMatchObject({ success: true });
    expect(lastSentSealed()).toBe(true);
    expect(dmKeys.getReticulumDmKey).toHaveBeenCalledTimes(2);
  });

  it('refuses when no key is the peer’s, or Hub is locked', async () => {
    e2eStates[PEER] = stateFor(PEER, { encrypted: true });
    const hook = await mountHook();
    expect(
      await send(hook, {
        messageText: '<p>hi</p>',
        peerPublicKey: 'someone-elses-key',
      })
    ).toMatchObject({
      success: false,
      code: 'e2e_key_failed',
      keyFailure: 'bad_peer_key',
    });
    dmKeys.getReticulumDmKey.mockResolvedValueOnce({
      ok: false,
      code: 'locked',
    });
    expect(
      await send(hook, { messageText: '<p>hi</p>', peerPublicKey: PEER_KEY })
    ).toMatchObject({
      success: false,
      code: 'e2e_key_failed',
      keyFailure: 'locked',
    });
    expect(published).toEqual([]);
  });

  it('refuses a key made for another conversation', async () => {
    e2eStates[PEER] = stateFor(PEER, { encrypted: true });
    const hook = await mountHook();
    const wrong = new Uint8Array(CONV_KEY);
    dmKeys.getReticulumDmKey.mockResolvedValueOnce({
      ok: true,
      account: ME,
      conversationId: conversationOf(ME, OTHER),
      key: wrong,
    });
    expect(
      await send(hook, { messageText: '<p>hi</p>', peerPublicKey: PEER_KEY })
    ).toMatchObject({ success: false, code: 'e2e_key_failed' });
    expect(wrong.every((byte) => byte === 0)).toBe(true);
    expect(published).toEqual([]);
  });

  it('says a message is too large once sealed, before signing', async () => {
    e2eStates[PEER] = stateFor(PEER, {
      encrypted: true,
      peerPublicKey: STORED_PEER_KEY,
    });
    const hook = await mountHook();
    // Fits plain (about 25 KiB), not once sealed (about 4/3 of it).
    const text = 'x'.repeat(25_000);
    expect(
      reticulumDirectWireBytes({
        messageText: text,
        eventType: 'message',
        expiryDurationMs: 0,
        sealed: false,
      })
    ).toBeLessThan(32 * 1024);
    expect(
      reticulumDirectWireBytes({
        messageText: text,
        eventType: 'message',
        expiryDurationMs: 0,
        sealed: true,
      })
    ).toBeGreaterThan(32 * 1024);
    expect(await send(hook, { messageText: text })).toMatchObject({
      success: false,
      code: 'too_large',
    });
    expect(signedFields).toEqual([]);
  });
});

describe('a DM its caller no longer wants', () => {
  it('is neither signed nor sent when withdrawn during the key lookup', async () => {
    e2eStates[PEER] = stateFor(PEER, { encrypted: true });
    const hook = await mountHook();
    let wanted = true;
    const result = await send(hook, {
      messageText: '<p>withdrawn</p>',
      resolvePeerPublicKey: async () => {
        wanted = false;
        return PEER_KEY;
      },
      stillWanted: () => wanted,
    });
    expect(result).toMatchObject({ success: false, code: 'withdrawn' });
    expect(signedFields).toEqual([]);
    expect(published).toEqual([]);
  });

  it('is not sent when withdrawn while it was signed', async () => {
    e2eStates[PEER] = stateFor(PEER, { encrypted: true });
    const hook = await mountHook();
    const result = await send(hook, {
      messageText: '<p>withdrawn</p>',
      peerPublicKey: PEER_KEY,
      stillWanted: () => signedFields.length === 0,
    });
    expect(result).toMatchObject({ success: false, code: 'withdrawn' });
    expect(published).toEqual([]);
  });

  it('goes out sealed while it is still wanted', async () => {
    e2eStates[PEER] = stateFor(PEER, { encrypted: true });
    const hook = await mountHook();
    const result = await send(hook, {
      messageText: '<p>wanted</p>',
      peerPublicKey: PEER_KEY,
      stillWanted: () => true,
    });
    expect(result).toMatchObject({ success: true });
    expect(lastSentSealed()).toBe(true);
    expect(published).toHaveLength(1);
  });
});

describe('the "Not encrypted" mark', () => {
  const plainEvent = (eventId: string, at: number): ReticulumDmEvent => ({
    eventId,
    conversationId: conversationOf(ME, PEER),
    senderAddress: PEER,
    recipientAddress: ME,
    senderPublicKey: 'peer',
    senderSeq: at,
    timestamp: at,
    eventType: 'message',
    payload: JSON.stringify({
      messageText: `text ${eventId}`,
      otherData: { reticulumNotEncrypted: false },
    }),
    payloadHash: 'hash',
    signature: 'signature',
    payloadState: 'plain',
  });

  it('marks old plain messages in a conversation that encrypts', async () => {
    (window as any).reticulumChat.getDirectHistory = vi.fn(async () => [
      plainEvent('old-1', 1000),
    ]);
    e2eStates[PEER] = stateFor(PEER, { encrypted: true });
    const hook = await mountHook();
    await waitFor(() => expect(hook.result.current.messages).toHaveLength(1));
    await waitFor(() =>
      expect(hook.result.current.messages[0].reticulumNotEncrypted).toBe(true)
    );
    expect(hook.result.current.messages[0].messageText).toBe('text old-1');
  });

  it('leaves plain messages unmarked in a plain conversation', async () => {
    (window as any).reticulumChat.getDirectHistory = vi.fn(async () => [
      {
        ...plainEvent('old-1', 1000),
        payload: JSON.stringify({
          messageText: 'text',
          otherData: { reticulumNotEncrypted: true },
        }),
      },
    ]);
    const hook = await mountHook();
    await waitFor(() => expect(hook.result.current.messages).toHaveLength(1));
    // The payload's own field can't set it.
    expect(hook.result.current.messages[0].reticulumNotEncrypted).toBe(false);
  });
});

describe('when another Hub keeps the database busy', () => {
  it('says so with a code of its own, and sends nothing again by itself', async () => {
    const hook = await mountHook();
    (window as any).reticulumChat.publishDirectEvent = vi.fn(async () => ({
      success: false,
      error: 'database_busy',
    }));
    await expect(send(hook)).resolves.toMatchObject({
      success: false,
      code: 'database_busy',
    });
    expect(
      (window as any).reticulumChat.publishDirectEvent
    ).toHaveBeenCalledTimes(1);
  });

  it('says the same when it was busy before the message had its number', async () => {
    const hook = await mountHook();
    const chat = (window as any).reticulumChat;
    chat.publishDirectEvent = vi.fn();
    chat.getDirectAuthorStreamId.mockRejectedValueOnce(
      new Error(
        "Error invoking remote method 'reticulumChat:getDirectAuthorStreamId': Error: database_busy"
      )
    );
    await expect(send(hook)).resolves.toMatchObject({
      success: false,
      code: 'database_busy',
    });
    expect(chat.publishDirectEvent).not.toHaveBeenCalled();
  });
});

describe('when main says the conversation turned encrypted', () => {
  it('sends again sealed, never plain', async () => {
    const hook = await mountHook();
    const attempts: ReticulumDmEvent[] = [];
    (window as any).reticulumChat.publishDirectEvent = vi.fn(
      async (event: ReticulumDmEvent) => {
        attempts.push(event);
        if (!parseE2eEnvelope(event.payload)) {
          // The peer's first envelope came in after the state was read.
          e2eStates[PEER] = stateFor(PEER, {
            encrypted: true,
            peerPublicKey: STORED_PEER_KEY,
          });
          return { success: false, error: 'e2e_required' };
        }
        published.push(event);
        return { success: true };
      }
    );
    const result = await send(hook);
    expect(result).toMatchObject({ success: true });
    expect(lastSentSealed()).toBe(true);
    expect(attempts).toHaveLength(2);
    expect(published).toHaveLength(1);
    expect(parseE2eEnvelope(published[0].payload)?.s).toBe('d');
    expect(
      JSON.parse((openSent(published[0]) as any).plaintext).messageText
    ).toBe('<p>hello</p>');
  });

  it('gives up without sending when main refuses again', async () => {
    const hook = await mountHook();
    (window as any).reticulumChat.publishDirectEvent = vi.fn(async () => ({
      success: false,
      error: 'e2e_required',
    }));
    const result = await send(hook);
    expect(result).toMatchObject({
      success: false,
      code: 'e2e_state_unavailable',
    });
    expect(
      (window as any).reticulumChat.publishDirectEvent
    ).toHaveBeenCalledTimes(2);
  });
});

describe('the "Not encrypted" mark on edits', () => {
  const event = (
    eventId: string,
    at: number,
    overrides: Partial<ReticulumDmEvent>
  ): ReticulumDmEvent => ({
    eventId,
    conversationId: conversationOf(ME, PEER),
    senderAddress: PEER,
    recipientAddress: ME,
    senderPublicKey: 'peer',
    senderSeq: at,
    timestamp: at,
    eventType: 'message',
    payload: JSON.stringify({ messageText: `text ${eventId}` }),
    payloadHash: 'hash',
    signature: 'signature',
    payloadState: 'plain',
    ...overrides,
  });

  const envelope = (
    eventId: string,
    eventType: ReticulumDmEvent['eventType']
  ) =>
    sealPayload({
      plaintext: '{"messageText":"x"}',
      scope: 'd',
      key: CONV_KEY,
      info: {
        conversationId: conversationOf(ME, PEER),
        eventId,
        senderAddress: PEER,
        eventType,
      },
      ...(eventType === 'message' ? { expiryDurationMs: 0 } : {}),
    });

  it('follows the edit shown, not the message it edits', async () => {
    (window as any).reticulumChat.getDirectHistory = vi.fn(async () => [
      // A sealed message, then a plain edit of it (from an older install).
      event('sealed-msg', 1000, {
        payload: envelope('sealed-msg', 'message'),
        openedPayload: JSON.stringify({ messageText: 'sealed text' }),
        payloadState: 'opened',
      } as Partial<ReticulumDmEvent>),
      event('plain-edit', 2000, {
        eventType: 'edit',
        targetEventId: 'sealed-msg',
        payload: JSON.stringify({ messageText: 'plain edit' }),
      }),
      // A plain message, then a sealed edit of it.
      event('plain-msg', 3000, {}),
      event('sealed-edit', 4000, {
        eventType: 'edit',
        targetEventId: 'plain-msg',
        payload: envelope('sealed-edit', 'edit'),
        openedPayload: JSON.stringify({ messageText: 'sealed edit' }),
        payloadState: 'opened',
      } as Partial<ReticulumDmEvent>),
    ]);
    e2eStates[PEER] = stateFor(PEER, { encrypted: true });
    const hook = await mountHook();
    await waitFor(() => expect(hook.result.current.messages).toHaveLength(2));
    await waitFor(() =>
      expect(
        (hook.result.current.chatReferences['sealed-msg']?.edit as any)
          ?.reticulumNotEncrypted
      ).toBe(true)
    );
    expect(
      (hook.result.current.chatReferences['plain-msg']?.edit as any)
        ?.reticulumNotEncrypted
    ).toBe(false);
    expect(hook.result.current.chatReferences['plain-msg']?.edit?.text).toBe(
      'sealed edit'
    );
  });
});

describe('opening a conversation that encrypts', () => {
  it('asks for its key once, with main’s peer key, and zeroes the copy', async () => {
    e2eStates[PEER] = stateFor(PEER, {
      encrypted: true,
      peerPublicKey: STORED_PEER_KEY,
    });
    let deliver: (payload: { event: ReticulumDmEvent }) => void = () =>
      undefined;
    (window as any).reticulumChat.onDirectEvent = vi.fn((listener) => {
      deliver = listener;
      return () => undefined;
    });
    const hook = await mountHook();
    await waitFor(() => expect(handedKeys).toHaveLength(1));
    expect(dmKeys.getReticulumDmKey).toHaveBeenCalledWith({
      account: ME,
      peerAddress: PEER,
      peerPublicKey: STORED_PEER_KEY,
    });
    expect(handedKeys[0].every((byte) => byte === 0)).toBe(true);

    // A new DM makes the hook read main's state again: same answer, no
    // second ask.
    const reads = (window as any).reticulumChat.getDirectE2eState.mock.calls
      .length;
    act(() => {
      deliver({
        event: {
          eventId: 'f'.repeat(64),
          conversationId: conversationOf(ME, PEER),
          senderAddress: PEER,
          recipientAddress: ME,
          senderPublicKey: STORED_PEER_KEY,
          senderSeq: 1,
          timestamp: Date.now(),
          eventType: 'message',
          payload: JSON.stringify({ messageText: '<p>hi</p>' }),
          payloadHash: 'hash',
          signature: 'signature',
        },
      });
    });
    await waitFor(() =>
      expect(
        (window as any).reticulumChat.getDirectE2eState.mock.calls.length
      ).toBeGreaterThan(reads)
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(hook.result.current.messages).toHaveLength(1);
    expect(dmKeys.getReticulumDmKey).toHaveBeenCalledTimes(1);
    expect(published).toEqual([]);
  });

  it('asks for no key once the conversation closed while its id was worked out', async () => {
    e2eStates[PEER] = stateFor(PEER, {
      encrypted: true,
      peerPublicKey: STORED_PEER_KEY,
    });
    // The conversation id is a SHA-256 digest; once main has said the
    // conversation encrypts, the next digests wait (a slow PC).
    const realDigest = crypto.subtle.digest.bind(crypto.subtle);
    const waiting: Array<() => void> = [];
    let slow = false;
    const digest = vi
      .spyOn(crypto.subtle, 'digest')
      .mockImplementation(
        async (...args: Parameters<SubtleCrypto['digest']>) => {
          if (slow) await new Promise<void>((resolve) => waiting.push(resolve));
          return realDigest(...args);
        }
      );
    const getState = (window as any).reticulumChat.getDirectE2eState;
    (window as any).reticulumChat.getDirectE2eState = vi.fn(
      async (...args: unknown[]) => {
        const state = await getState(...args);
        slow = true;
        return state;
      }
    );
    try {
      const hook = renderHook(() => useReticulumDirectChat(ME, PEER));
      await waitFor(() => expect(hook.result.current.e2e.known).toBe(true));
      await waitFor(() => expect(waiting.length).toBeGreaterThan(0));
      // Closed (or another DM opened) before the digest finished.
      hook.unmount();
      await act(async () => {
        waiting.splice(0).forEach((resolve) => resolve());
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(dmKeys.getReticulumDmKey).not.toHaveBeenCalled();
    } finally {
      digest.mockRestore();
    }
  });
});
