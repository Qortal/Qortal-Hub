import { createHash } from 'node:crypto';
import { act, renderHook, waitFor } from '@testing-library/react';
import { getDefaultStore } from 'jotai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appLockedAtom } from '../atoms/presence';
import {
  openPayload,
  parseE2eEnvelope,
  sealPayload,
} from '../../electron/src/reticulum-e2e';
import {
  dropReticulumDmKeys,
  setReticulumDmKeyAccount,
} from '../lib/reticulum/e2eDmKeys';
import {
  useReticulumDirectChat,
  type ReticulumDmEvent,
} from './useReticulumDirectChat';

// Sealing a DM with the real conversation key module (e2eDmKeys and the key
// bridge), as Hub's window does: the background derives the key, main gets it
// before anything is signed or sent, and every failure sends nothing.

vi.mock('../constants/featureFlags', () => ({
  isDisabledLegacy: true,
  qchatE2eDmSend: 'off',
}));
vi.mock('../components/Group/groupApi', () => ({
  getPrimaryNamesForAddresses: vi.fn(async () => ({})),
}));

const ME = 'QaU2XUB6iMgM9YUJnYRkxwVKJd322hJh91';
const PEER = 'QeLB8NZBjQkWYkRdw3renvRgB63DWR9E5E';
const PEER_KEY = 'PeerPublicKeyBase58';
const WRONG_KEY = 'SomeoneElsesPublicKey';

const conversationOf = (a: string, b: string) =>
  createHash('sha256')
    .update(`rchat-dm-v1:${[a, b].sort().join(':')}`)
    .digest('hex');

const CONV_KEY = (() => {
  const key = new Uint8Array(32).fill(5);
  key[0] = 2;
  return key;
})();
const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64');

/** What happened, in order: key hand-overs to main and publishes. */
let calls: string[];
let published: ReticulumDmEvent[];
let handedToMain: Array<{ account: string; dm: any[] }>;
let mainAnswer: { success: boolean; error?: string };
let deriveRequests: Array<{ peerAddress: string; peerPublicKey: string }>;

beforeEach(() => {
  calls = [];
  published = [];
  handedToMain = [];
  deriveRequests = [];
  mainAnswer = { success: true };
  getDefaultStore().set(appLockedAtom, false);
  setReticulumDmKeyAccount(null);
  dropReticulumDmKeys();
  (window as any).reticulumChat = {
    isEnabled: vi.fn(async () => true),
    getDirectHistory: vi.fn(async () => []),
    onDirectEvent: vi.fn(() => () => undefined),
    onDirectTyping: vi.fn(() => () => undefined),
    onSilenceChanged: vi.fn(() => () => undefined),
    onDirectSummaryChanged: vi.fn(() => () => undefined),
    getDirectAuthorStreamId: vi.fn(async () => 'a'.repeat(32)),
    // A conversation that already encrypts: sealed whatever the switch says.
    getDirectE2eState: vi.fn(async (me: string, peer: string) => ({
      success: true,
      conversationId: conversationOf(me, peer),
      encrypted: true,
      streams: [],
      peerPublicKey: null,
    })),
    setE2eKeys: vi.fn(async (input: { account: string; dm: any[] }) => {
      calls.push('setE2eKeys');
      handedToMain.push(input);
      return mainAnswer;
    }),
    publishDirectEvent: vi.fn(async (event: ReticulumDmEvent) => {
      calls.push('publish');
      published.push(event);
      return { success: true };
    }),
  };
  (window as any).sendMessage = vi.fn(
    async (type: string, fields: Record<string, any>) => {
      if (type === 'deriveReticulumDmKey') {
        deriveRequests.push({
          peerAddress: fields.peerAddress,
          peerPublicKey: fields.peerPublicKey,
        });
        if (fields.peerPublicKey !== PEER_KEY) {
          return {
            error: "That public key doesn't belong to this address.",
            code: 'bad_peer_key',
          };
        }
        return {
          conversationId: conversationOf(ME, fields.peerAddress),
          key: b64(CONV_KEY),
        };
      }
      if (type === 'signReticulumChatEvent') {
        return {
          authorAddress: ME,
          authorPublicKey: 'my-public-key',
          signature: 'signature',
        };
      }
      return {};
    }
  );
});

afterEach(() => {
  delete (window as any).reticulumChat;
  delete (window as any).sendMessage;
  getDefaultStore().set(appLockedAtom, false);
  setReticulumDmKeyAccount(null);
  dropReticulumDmKeys();
});

const mountHook = async (peer = PEER) => {
  const hook = renderHook(() => useReticulumDirectChat(ME, peer));
  await waitFor(() => expect(hook.result.current.enabled).toBe(true));
  await waitFor(() => expect(hook.result.current.e2e.known).toBe(true));
  return hook;
};

const send = async (
  hook: Awaited<ReturnType<typeof mountHook>>,
  args: Parameters<ReturnType<typeof useReticulumDirectChat>['publish']>[0]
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

const opens = (event: ReticulumDmEvent, sender = ME) =>
  openPayload(event.payload, CONV_KEY, {
    conversationId: event.conversationId,
    eventId: event.eventId,
    senderAddress: sender,
    eventType: event.eventType,
  });

describe('sealing with the real conversation key module', () => {
  it('hands main the key before the event goes out, and the sent copy opens with it', async () => {
    const hook = await mountHook();
    const result = await send(hook, {
      messageText: '<p>hello</p>',
      peerPublicKey: PEER_KEY,
    });
    expect(result).toMatchObject({ success: true });
    expect(lastSentSealed()).toBe(true);
    expect(calls).toEqual(['setE2eKeys', 'publish']);
    expect(handedToMain[0]).toEqual({
      account: ME,
      dm: [{ conversationId: conversationOf(ME, PEER), key: b64(CONV_KEY) }],
    });
    expect(published[0].conversationId).toBe(conversationOf(ME, PEER));
    const opened = opens(published[0]);
    expect(opened.ok).toBe(true);
    expect(JSON.parse((opened as any).plaintext).messageText).toBe(
      '<p>hello</p>'
    );

    // The next one uses the cached key: no second derivation or hand-over.
    await send(hook, { messageText: '<p>again</p>', peerPublicKey: PEER_KEY });
    expect(deriveRequests).toHaveLength(1);
    expect(calls).toEqual(['setE2eKeys', 'publish', 'publish']);
    expect(opens(published[1]).ok).toBe(true);
  });

  it("skips a key the background says isn't the peer's, and seals with the next", async () => {
    const hook = await mountHook();
    const result = await send(hook, {
      messageText: '<p>hello</p>',
      peerPublicKey: WRONG_KEY,
      resolvePeerPublicKey: async () => PEER_KEY,
    });
    expect(result).toMatchObject({ success: true });
    expect(lastSentSealed()).toBe(true);
    expect(deriveRequests.map((request) => request.peerPublicKey)).toEqual([
      WRONG_KEY,
      PEER_KEY,
    ]);
    expect(opens(published[0]).ok).toBe(true);
  });

  it('sends nothing when no key fits: never plain', async () => {
    const hook = await mountHook();
    const result = await send(hook, {
      messageText: '<p>hello</p>',
      peerPublicKey: WRONG_KEY,
    });
    expect(result).toMatchObject({
      success: false,
      code: 'e2e_key_failed',
      keyFailure: 'bad_peer_key',
    });
    expect(published).toHaveLength(0);
  });

  it('sends nothing while main refuses the key, and seals once it takes it', async () => {
    mainAnswer = { success: false, error: 'account_changed' };
    const hook = await mountHook();
    const refused = await send(hook, {
      messageText: '<p>hello</p>',
      peerPublicKey: PEER_KEY,
    });
    expect(refused).toMatchObject({
      success: false,
      code: 'e2e_key_failed',
      keyFailure: 'error',
    });
    expect(published).toHaveLength(0);

    mainAnswer = { success: true };
    const result = await send(hook, {
      messageText: '<p>hello</p>',
      peerPublicKey: PEER_KEY,
    });
    expect(result).toMatchObject({ success: true });
    expect(lastSentSealed()).toBe(true);
    // The kept key is handed over again, not derived again.
    expect(deriveRequests).toHaveLength(1);
    expect(calls).toEqual(['setE2eKeys', 'setE2eKeys', 'publish']);
    expect(opens(published[0]).ok).toBe(true);
  });

  it('derives nothing and sends nothing while Hub is locked', async () => {
    const hook = await mountHook();
    act(() => {
      getDefaultStore().set(appLockedAtom, true);
    });
    const result = await send(hook, {
      messageText: '<p>hello</p>',
      peerPublicKey: PEER_KEY,
    });
    expect(result).toMatchObject({
      success: false,
      code: 'e2e_key_failed',
      keyFailure: 'locked',
    });
    expect(deriveRequests).toHaveLength(0);
    expect(published).toHaveLength(0);
    hook.unmount();
  });

  it('seals Saved Messages with the key of your own conversation', async () => {
    const hook = await mountHook(ME);
    (window as any).sendMessage.mockImplementation(
      async (type: string, fields: Record<string, any>) => {
        if (type === 'deriveReticulumDmKey') {
          deriveRequests.push({
            peerAddress: fields.peerAddress,
            peerPublicKey: fields.peerPublicKey,
          });
          return {
            conversationId: conversationOf(ME, ME),
            key: b64(CONV_KEY),
          };
        }
        return {
          authorAddress: ME,
          authorPublicKey: 'my-public-key',
          signature: 'signature',
        };
      }
    );
    const result = await send(hook, {
      messageText: '<p>note to self</p>',
      peerPublicKey: 'MyOwnPublicKey',
    });
    expect(result).toMatchObject({ success: true });
    expect(lastSentSealed()).toBe(true);
    expect(deriveRequests).toEqual([
      { peerAddress: ME, peerPublicKey: 'MyOwnPublicKey' },
    ]);
    expect(published[0].conversationId).toBe(conversationOf(ME, ME));
    expect(opens(published[0]).ok).toBe(true);
  });

  it("refuses a key the background made for another account's conversation", async () => {
    (window as any).sendMessage.mockImplementation(
      async (type: string, fields: Record<string, any>) => {
        if (type === 'deriveReticulumDmKey') {
          deriveRequests.push({
            peerAddress: fields.peerAddress,
            peerPublicKey: fields.peerPublicKey,
          });
          // Signed in there as someone else.
          return {
            conversationId: conversationOf(
              'QQ5wTU5WP1fFb8a4fdXqpoBA2BhsTnysSk',
              fields.peerAddress
            ),
            key: b64(CONV_KEY),
          };
        }
        return {
          authorAddress: ME,
          authorPublicKey: 'my-public-key',
          signature: 'signature',
        };
      }
    );
    const hook = await mountHook();
    const result = await send(hook, {
      messageText: '<p>hello</p>',
      peerPublicKey: PEER_KEY,
    });
    expect(result).toMatchObject({
      success: false,
      code: 'e2e_key_failed',
      keyFailure: 'no_account',
    });
    expect(handedToMain).toHaveLength(0);
    expect(published).toHaveLength(0);
  });
});

describe('the key of an encrypted conversation when it is opened', () => {
  const PEER2 = 'QQ5wTU5WP1fFb8a4fdXqpoBA2BhsTnysSk';
  const ME2 = 'QYv1E9gWBLHcBBvVTLuSAoBmpz9hYqTAz9';

  /** Main's answer: encrypting, with the peer's key from their stored DMs. */
  const encryptedWithKey = (peerPublicKey: string) =>
    vi.fn(async (me: string, peer: string) => ({
      success: true,
      conversationId: conversationOf(me, peer),
      encrypted: true,
      streams: [],
      peerPublicKey,
    }));

  /** A sealed DM from the peer that main couldn't open yet. */
  const waitingEnvelope = (): ReticulumDmEvent => {
    const conversationId = conversationOf(ME, PEER);
    const eventId = 'e'.repeat(64);
    return {
      eventId,
      conversationId,
      senderAddress: PEER,
      recipientAddress: ME,
      senderPublicKey: PEER_KEY,
      senderSeq: 1,
      timestamp: 1_700_000_000_000,
      eventType: 'message',
      payload: sealPayload({
        plaintext: JSON.stringify({ messageText: '<p>sealed</p>' }),
        scope: 'd',
        key: CONV_KEY,
        info: {
          conversationId,
          eventId,
          senderAddress: PEER,
          eventType: 'message',
        },
      }),
      payloadHash: 'hash',
      signature: 'signature',
      payloadState: 'waiting_key',
    };
  };

  /** Lets the hook's open-time work finish. */
  const settle = async () => {
    for (let i = 0; i < 5; i += 1) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    }
  };

  it('derives the key once and hands it to main, so its envelopes open', async () => {
    window.reticulumChat.getDirectE2eState = encryptedWithKey(PEER_KEY);
    const hook = await mountHook();
    await waitFor(() => expect(handedToMain).toHaveLength(1));
    expect(deriveRequests).toEqual([
      { peerAddress: PEER, peerPublicKey: PEER_KEY },
    ]);
    expect(handedToMain[0]).toEqual({
      account: ME,
      dm: [{ conversationId: conversationOf(ME, PEER), key: b64(CONV_KEY) }],
    });
    expect(published).toHaveLength(0);

    // Seen again (a rerender, a later answer from main): not derived again,
    // and sending uses the key it already has.
    hook.rerender();
    await settle();
    const result = await send(hook, { messageText: '<p>hi</p>' });
    expect(result).toMatchObject({ success: true });
    expect(lastSentSealed()).toBe(true);
    expect(deriveRequests).toHaveLength(1);
    expect(calls).toEqual(['setE2eKeys', 'publish']);
  });

  it('derives nothing for a conversation that does not encrypt', async () => {
    window.reticulumChat.getDirectE2eState = vi.fn(
      async (me: string, peer: string) => ({
        success: true,
        conversationId: conversationOf(me, peer),
        encrypted: false,
        streams: [],
        peerPublicKey: PEER_KEY,
      })
    );
    await mountHook();
    await settle();
    expect(deriveRequests).toHaveLength(0);
    expect(handedToMain).toHaveLength(0);
  });

  it('derives it again after a lock drops the keys, and when opened again', async () => {
    window.reticulumChat.getDirectE2eState = encryptedWithKey(PEER_KEY);
    const hook = await mountHook();
    await waitFor(() => expect(handedToMain).toHaveLength(1));

    // Locking drops every key (useReticulumDmKeys); nothing is derived while
    // locked.
    act(() => {
      getDefaultStore().set(appLockedAtom, true);
    });
    dropReticulumDmKeys();
    await settle();
    expect(deriveRequests).toHaveLength(1);

    act(() => {
      getDefaultStore().set(appLockedAtom, false);
    });
    await waitFor(() => expect(handedToMain).toHaveLength(2));
    expect(deriveRequests).toHaveLength(2);
    expect(handedToMain[1].dm[0].conversationId).toBe(conversationOf(ME, PEER));

    // Signed out and in again: the keys went, the conversation is opened
    // again.
    hook.unmount();
    dropReticulumDmKeys();
    await mountHook();
    await waitFor(() => expect(handedToMain).toHaveLength(3));
    expect(deriveRequests).toHaveLength(3);
  });

  it("changes nothing when the key can't be had, and sending still handles its own", async () => {
    // Main's stored key isn't the peer's: the background refuses it.
    window.reticulumChat.getDirectE2eState = encryptedWithKey(WRONG_KEY);
    window.reticulumChat.getDirectHistory = vi.fn(async () => [
      waitingEnvelope(),
    ]);
    const hook = await mountHook();
    await waitFor(() => expect(hook.result.current.messages).toHaveLength(1));
    await waitFor(() => expect(deriveRequests).toHaveLength(1));
    await settle();
    expect(deriveRequests).toEqual([
      { peerAddress: PEER, peerPublicKey: WRONG_KEY },
    ]);
    expect(handedToMain).toHaveLength(0);
    expect(published).toHaveLength(0);
    expect(hook.result.current.e2e).toEqual({ known: true, sealsNext: true });
    expect(hook.result.current.messages[0]).toMatchObject({
      reticulumPayloadState: 'waiting_key',
    });

    const result = await send(hook, {
      messageText: '<p>hi</p>',
      peerPublicKey: PEER_KEY,
    });
    expect(result).toMatchObject({ success: true });
    expect(lastSentSealed()).toBe(true);
    expect(handedToMain).toHaveLength(1);
  });

  it("never pairs one conversation's peer key with another conversation", async () => {
    window.reticulumChat.getDirectE2eState = vi.fn(
      async (me: string, peer: string) => ({
        success: true,
        conversationId: conversationOf(me, peer),
        encrypted: peer === PEER,
        streams: [],
        peerPublicKey: peer === PEER ? PEER_KEY : null,
      })
    );
    const hook = renderHook(
      ({ me, peer }: { me: string; peer: string }) =>
        useReticulumDirectChat(me, peer),
      { initialProps: { me: ME, peer: PEER } }
    );
    await waitFor(() => expect(handedToMain).toHaveLength(1));

    // Another account and another conversation at once: the state shown
    // until main answers is still the first conversation's.
    hook.rerender({ me: ME2, peer: PEER2 });
    await settle();
    expect(deriveRequests).toEqual([
      { peerAddress: PEER, peerPublicKey: PEER_KEY },
    ]);
    expect(handedToMain).toHaveLength(1);
  });
});
