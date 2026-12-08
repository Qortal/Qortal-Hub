import { getDefaultStore } from 'jotai';
import { createHash } from 'crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appLockedAtom } from '../../atoms/presence';

// The cached key is the array handed to bytesToBase64 for main: record it to
// see that a drop zeroes it.
const handedToMain: Uint8Array[] = [];
vi.mock('../../../electron/src/reticulum-e2e', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('../../../electron/src/reticulum-e2e')
    >();
  return {
    ...actual,
    bytesToBase64: vi.fn((bytes: Uint8Array) => {
      handedToMain.push(bytes);
      return actual.bytesToBase64(bytes);
    }),
  };
});

import { reticulumDmConversationIdFor } from './dmConversationId';
import {
  dropReticulumDmKeys,
  getReticulumDmKey,
  hasReticulumDmKey,
  markReticulumDmKeysNotInMain,
  resendReticulumDmKeysToMain,
  setReticulumDmKeyAccount,
} from './e2eDmKeys';

const ACCOUNT = 'Account-A';
const PEER = 'Account-B';
const OTHER_PEER = 'Account-C';
const PEER_KEY = 'PeerPublicKeyBase58';

/** Base64 without the recorded helper, so only main's copies are recorded. */
function b64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64');
}

function keyBytes(fill: number): Uint8Array {
  const bytes = new Uint8Array(32).fill(fill);
  bytes[0] = 1;
  return bytes;
}

function expectedConversationId(a: string, b: string): string {
  const [x, y] = [a, b].sort();
  return createHash('sha256').update(`rchat-dm-v1:${x}:${y}`).digest('hex');
}

type Answer = Record<string, unknown> | Promise<Record<string, unknown>>;

let sendMessage: ReturnType<typeof vi.fn>;
let setE2eKeys: ReturnType<typeof vi.fn>;
let originalSendMessage: typeof window.sendMessage;
let originalReticulumChat: typeof window.reticulumChat;

/** The background answers for `account`, the account signed in there. */
function background(account = ACCOUNT, fill = 7) {
  sendMessage.mockImplementation(
    async (
      _action: string,
      payload: { peerAddress: string }
    ): Promise<unknown> => ({
      conversationId: expectedConversationId(account, payload.peerAddress),
      key: b64(keyBytes(fill)),
    })
  );
}

beforeEach(() => {
  originalSendMessage = window.sendMessage;
  originalReticulumChat = window.reticulumChat;
  sendMessage = vi.fn();
  setE2eKeys = vi.fn(async () => ({ success: true }));
  window.sendMessage = sendMessage as never;
  (window as { reticulumChat?: unknown }).reticulumChat = { setE2eKeys };
  getDefaultStore().set(appLockedAtom, false);
  setReticulumDmKeyAccount(null);
  dropReticulumDmKeys();
  handedToMain.length = 0;
});

afterEach(() => {
  window.sendMessage = originalSendMessage;
  (window as { reticulumChat?: unknown }).reticulumChat = originalReticulumChat;
  getDefaultStore().set(appLockedAtom, false);
  setReticulumDmKeyAccount(null);
});

describe('reticulumDmConversationIdFor', () => {
  it("is main's conversation ID", async () => {
    await expect(
      reticulumDmConversationIdFor(` ${PEER}`, ACCOUNT)
    ).resolves.toBe(expectedConversationId(ACCOUNT, PEER));
    await expect(reticulumDmConversationIdFor('', ACCOUNT)).resolves.toBe('');
  });
});

describe('getReticulumDmKey', () => {
  it('derives a key, hands it to main first, and caches it', async () => {
    background();
    let releaseMain: (value: unknown) => void = () => {};
    setE2eKeys.mockImplementationOnce(
      () => new Promise((resolve) => (releaseMain = resolve))
    );
    const pending = getReticulumDmKey({
      account: ACCOUNT,
      peerAddress: PEER,
      peerPublicKey: PEER_KEY,
    });
    let settled = false;
    void pending.then(() => (settled = true));
    await vi.waitFor(() => expect(setE2eKeys).toHaveBeenCalledTimes(1));
    expect(settled).toBe(false);
    const conversationId = expectedConversationId(ACCOUNT, PEER);
    expect(setE2eKeys).toHaveBeenCalledWith({
      account: ACCOUNT,
      dm: [{ conversationId, key: b64(keyBytes(7)) }],
    });
    releaseMain({ success: true });
    const result = await pending;
    expect(result).toEqual({
      ok: true,
      account: ACCOUNT,
      conversationId,
      key: keyBytes(7),
    });
    expect(sendMessage).toHaveBeenCalledWith('deriveReticulumDmKey', {
      peerAddress: PEER,
      peerPublicKey: PEER_KEY,
    });

    // A copy each time: the caller may zero it.
    if (result.ok) result.key.fill(0);
    const again = await getReticulumDmKey({
      account: ACCOUNT,
      peerAddress: PEER,
      peerPublicKey: PEER_KEY,
    });
    expect(again.ok && again.key).toEqual(keyBytes(7));
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(setE2eKeys).toHaveBeenCalledTimes(1);
  });

  it('derives once for calls made at the same time', async () => {
    let answer: (value: Answer) => void = () => {};
    sendMessage.mockImplementation(
      () => new Promise((resolve) => (answer = resolve))
    );
    const args = {
      account: ACCOUNT,
      peerAddress: PEER,
      peerPublicKey: PEER_KEY,
    };
    const firstCall = getReticulumDmKey(args);
    await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(1));
    const secondCall = getReticulumDmKey(args);
    await new Promise((resolve) => setTimeout(resolve, 20));
    answer({
      conversationId: expectedConversationId(ACCOUNT, PEER),
      key: b64(keyBytes(7)),
    });
    const [first, second] = await Promise.all([firstCall, secondCall]);
    expect(first.ok && second.ok).toBe(true);
    expect(sendMessage).toHaveBeenCalledTimes(1);
    if (first.ok && second.ok) expect(first.key).not.toBe(second.key);
  });

  it('works for a self-DM', async () => {
    background();
    const result = await getReticulumDmKey({
      account: ACCOUNT,
      peerAddress: ACCOUNT,
      peerPublicKey: 'OwnPublicKey',
    });
    expect(result).toMatchObject({
      ok: true,
      conversationId: expectedConversationId(ACCOUNT, ACCOUNT),
    });
  });

  it('derives nothing while Hub is locked', async () => {
    background();
    getDefaultStore().set(appLockedAtom, true);
    await expect(
      getReticulumDmKey({
        account: ACCOUNT,
        peerAddress: PEER,
        peerPublicKey: PEER_KEY,
      })
    ).resolves.toEqual({ ok: false, code: 'locked' });
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it('drops a key derived while the keys were dropped, and tells main nothing', async () => {
    let answer: (value: Answer) => void = () => {};
    sendMessage.mockImplementation(
      () => new Promise((resolve) => (answer = resolve))
    );
    const pending = getReticulumDmKey({
      account: ACCOUNT,
      peerAddress: PEER,
      peerPublicKey: PEER_KEY,
    });
    await vi.waitFor(() => expect(sendMessage).toHaveBeenCalled());
    dropReticulumDmKeys();
    answer({
      conversationId: expectedConversationId(ACCOUNT, PEER),
      key: b64(keyBytes(7)),
    });
    await expect(pending).resolves.toEqual({ ok: false, code: 'no_account' });
    expect(setE2eKeys).not.toHaveBeenCalled();
    expect(
      hasReticulumDmKey(ACCOUNT, expectedConversationId(ACCOUNT, PEER))
    ).toBe(false);
  });

  it('answers locked for a key derived while Hub locked', async () => {
    let answer: (value: Answer) => void = () => {};
    sendMessage.mockImplementation(
      () => new Promise((resolve) => (answer = resolve))
    );
    const pending = getReticulumDmKey({
      account: ACCOUNT,
      peerAddress: PEER,
      peerPublicKey: PEER_KEY,
    });
    await vi.waitFor(() => expect(sendMessage).toHaveBeenCalled());
    getDefaultStore().set(appLockedAtom, true);
    answer({
      conversationId: expectedConversationId(ACCOUNT, PEER),
      key: b64(keyBytes(7)),
    });
    await expect(pending).resolves.toEqual({ ok: false, code: 'locked' });
    expect(setE2eKeys).not.toHaveBeenCalled();
  });

  it('zeroes the cached keys when they are dropped', async () => {
    background();
    await getReticulumDmKey({
      account: ACCOUNT,
      peerAddress: PEER,
      peerPublicKey: PEER_KEY,
    });
    const cached = handedToMain.find((bytes) => bytes[1] === 7);
    expect(cached?.some((byte) => byte !== 0)).toBe(true);
    dropReticulumDmKeys();
    expect(cached?.every((byte) => byte === 0)).toBe(true);
    await getReticulumDmKey({
      account: ACCOUNT,
      peerAddress: PEER,
      peerPublicKey: PEER_KEY,
    });
    expect(sendMessage).toHaveBeenCalledTimes(2);
  });

  it('refuses a key the background made for another account', async () => {
    background('Account-Z');
    await expect(
      getReticulumDmKey({
        account: ACCOUNT,
        peerAddress: PEER,
        peerPublicKey: PEER_KEY,
      })
    ).resolves.toEqual({ ok: false, code: 'no_account' });
    expect(setE2eKeys).not.toHaveBeenCalled();
  });

  it('answers for another account than the signed-in one with no_account', async () => {
    background();
    setReticulumDmKeyAccount('Account-Z');
    await expect(
      getReticulumDmKey({
        account: ACCOUNT,
        peerAddress: PEER,
        peerPublicKey: PEER_KEY,
      })
    ).resolves.toEqual({ ok: false, code: 'no_account' });
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it("passes the background's refusals on", async () => {
    const args = {
      account: ACCOUNT,
      peerAddress: PEER,
      peerPublicKey: PEER_KEY,
    };
    for (const [answer, code] of [
      [{ error: 'x', code: 'bad_peer_key' }, 'bad_peer_key'],
      [{ error: 'x', code: 'zero_shared' }, 'zero_shared'],
      [{ error: 'x', code: 'no_account' }, 'no_account'],
      [{ error: 'x', code: 'something' }, 'error'],
      [{ error: 'x' }, 'error'],
    ] as const) {
      sendMessage.mockResolvedValueOnce(answer);
      await expect(getReticulumDmKey(args)).resolves.toEqual({
        ok: false,
        code,
      });
    }
    sendMessage.mockRejectedValueOnce({ error: 'timeout' });
    await expect(getReticulumDmKey(args)).resolves.toEqual({
      ok: false,
      code: 'error',
    });
    expect(setE2eKeys).not.toHaveBeenCalled();
  });

  it('refuses a key that is not 32 non-zero bytes in canonical base64', async () => {
    const args = {
      account: ACCOUNT,
      peerAddress: PEER,
      peerPublicKey: PEER_KEY,
    };
    const conversationId = expectedConversationId(ACCOUNT, PEER);
    for (const key of [
      b64(new Uint8Array(32)),
      b64(new Uint8Array(31).fill(3)),
      `${b64(keyBytes(7)).slice(0, 42)}B=`,
      7,
    ]) {
      sendMessage.mockResolvedValueOnce({ conversationId, key });
      await expect(getReticulumDmKey(args)).resolves.toEqual({
        ok: false,
        code: 'error',
      });
    }
    expect(setE2eKeys).not.toHaveBeenCalled();
  });

  it('keeps a key main refused, and hands it over again next time', async () => {
    background();
    const args = {
      account: ACCOUNT,
      peerAddress: PEER,
      peerPublicKey: PEER_KEY,
    };
    setE2eKeys.mockResolvedValueOnce({ success: false, error: 'not_running' });
    await expect(getReticulumDmKey(args)).resolves.toEqual({
      ok: false,
      code: 'error',
    });
    setE2eKeys.mockResolvedValueOnce({ success: false, error: 'locked' });
    await expect(getReticulumDmKey(args)).resolves.toEqual({
      ok: false,
      code: 'locked',
    });
    await expect(getReticulumDmKey(args)).resolves.toMatchObject({ ok: true });
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(setE2eKeys).toHaveBeenCalledTimes(3);
  });

  it('needs an account and a peer key', async () => {
    background();
    await expect(
      getReticulumDmKey({
        account: '',
        peerAddress: PEER,
        peerPublicKey: PEER_KEY,
      })
    ).resolves.toEqual({ ok: false, code: 'no_account' });
    await expect(
      getReticulumDmKey({
        account: ACCOUNT,
        peerAddress: PEER,
        peerPublicKey: '',
      })
    ).resolves.toEqual({ ok: false, code: 'bad_peer_key' });
    expect(sendMessage).not.toHaveBeenCalled();
  });
});

describe('account changes and main starting again', () => {
  it('drops every key when another account signs in', async () => {
    background();
    setReticulumDmKeyAccount(ACCOUNT);
    await getReticulumDmKey({
      account: ACCOUNT,
      peerAddress: PEER,
      peerPublicKey: PEER_KEY,
    });
    const conversationId = expectedConversationId(ACCOUNT, PEER);
    expect(hasReticulumDmKey(ACCOUNT, conversationId)).toBe(true);
    setReticulumDmKeyAccount(ACCOUNT);
    expect(hasReticulumDmKey(ACCOUNT, conversationId)).toBe(true);
    setReticulumDmKeyAccount('Account-Z');
    expect(hasReticulumDmKey(ACCOUNT, conversationId)).toBe(false);
    expect(handedToMain[0].every((byte) => byte === 0)).toBe(true);
  });

  it('hands main every key again in one call once it starts again', async () => {
    background();
    for (const peer of [PEER, OTHER_PEER]) {
      await getReticulumDmKey({
        account: ACCOUNT,
        peerAddress: peer,
        peerPublicKey: PEER_KEY,
      });
    }
    setE2eKeys.mockClear();
    await expect(resendReticulumDmKeysToMain(ACCOUNT)).resolves.toBe(0);
    expect(setE2eKeys).not.toHaveBeenCalled();
    markReticulumDmKeysNotInMain();
    setE2eKeys.mockResolvedValueOnce({ success: false, error: 'not_running' });
    await expect(resendReticulumDmKeysToMain(ACCOUNT)).resolves.toBe(2);
    await expect(resendReticulumDmKeysToMain(ACCOUNT)).resolves.toBe(0);
    expect(setE2eKeys).toHaveBeenCalledTimes(2);
    expect(setE2eKeys.mock.calls[1][0].dm).toHaveLength(2);
    getDefaultStore().set(appLockedAtom, true);
    markReticulumDmKeysNotInMain();
    await expect(resendReticulumDmKeysToMain(ACCOUNT)).resolves.toBe(2);
    expect(setE2eKeys).toHaveBeenCalledTimes(2);
  });
});
