import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'crypto';

// deriveReticulumDmKey: the key of a Reticulum DM conversation, from the
// signed-in account's key and the peer's public key, for Hub's own window.

vi.mock('../background/background.ts', () => ({ getKeyPair: vi.fn() }));
vi.mock('../qortal/get.ts', () => ({}));
vi.mock('../encryption/encryption.ts', () => ({}));
vi.mock('../qdn/encryption/group-encryption', () => ({}));
vi.mock('../utils/chromeStorage', () => ({}));
// src/test/setup.ts stubs asmcrypto out; addresses need the real SHA-256.
vi.mock('asmcrypto.js/asmcrypto.all.js', async (importOriginal) =>
  importOriginal()
);
const derived: Uint8Array[] = [];
vi.mock('../../electron/src/reticulum-e2e', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../electron/src/reticulum-e2e')>();
  return {
    ...actual,
    conversationKey: vi.fn((shared: Uint8Array, conversationId: string) => {
      const key = actual.conversationKey(shared, conversationId);
      derived.push(key);
      return key;
    }),
  };
});

import { deriveReticulumDmKeyCase } from './background-cases';
import { getKeyPair } from '../background/background.ts';
import naclUntyped from '../encryption/nacl-fast';
import ed2curve from '../encryption/ed2curve';
import Base58Untyped from '../encryption/Base58';
import publicKeyToAddressUntyped from '../utils/generateWallet/publicKeyToAddress';
import {
  bytesToBase64,
  conversationKey,
} from '../../electron/src/reticulum-e2e';

const Base58 = Base58Untyped as any;
const nacl = naclUntyped as any;
const publicKeyToAddress = publicKeyToAddressUntyped as any;

type Account = {
  address: string;
  publicKey: string;
  secretKey: Uint8Array;
};

function account(seedByte: number): Account {
  const pair = nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(seedByte));
  return {
    address: String(publicKeyToAddress(pair.publicKey)),
    publicKey: Base58.encode(pair.publicKey),
    secretKey: pair.secretKey,
  };
}

const ACCOUNT_A = account(11);
const ACCOUNT_B = account(22);
const ACCOUNT_C = account(33);

function signIn(who: Account) {
  const keyPair = {
    privateKey: Base58.encode(who.secretKey),
    publicKey: who.publicKey,
  };
  vi.mocked(getKeyPair).mockResolvedValue(keyPair);
  return keyPair;
}

function conversationIdOf(a: string, b: string): string {
  const [x, y] = [a, b].sort();
  return createHash('sha256').update(`rchat-dm-v1:${x}:${y}`).digest('hex');
}

async function derive(
  payload: unknown,
  source: unknown = window
): Promise<Record<string, unknown>> {
  const post = vi.fn();
  const event = {
    source: source === window ? window : source,
    origin: window.location.origin,
  };
  if (source === window) {
    vi.spyOn(window, 'postMessage').mockImplementation(post as never);
  } else {
    (source as { postMessage: unknown }).postMessage = post;
  }
  await deriveReticulumDmKeyCase(
    { requestId: 'request-1', payload },
    event as never
  );
  expect(post).toHaveBeenCalledTimes(1);
  const [message, origin] = post.mock.calls[0];
  expect(origin).toBe(window.location.origin);
  expect(message).toMatchObject({
    requestId: 'request-1',
    action: 'deriveReticulumDmKey',
    type: 'backgroundMessageResponse',
  });
  return message as Record<string, unknown>;
}

beforeEach(() => {
  derived.length = 0;
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.mocked(getKeyPair).mockReset();
});

describe('deriveReticulumDmKeyCase', () => {
  it('gives both accounts of a conversation the same key', async () => {
    signIn(ACCOUNT_A);
    const fromA = await derive({
      peerAddress: ACCOUNT_B.address,
      peerPublicKey: ACCOUNT_B.publicKey,
    });
    signIn(ACCOUNT_B);
    const fromB = await derive({
      peerAddress: ACCOUNT_A.address,
      peerPublicKey: ACCOUNT_A.publicKey,
    });
    const expectedId = conversationIdOf(ACCOUNT_A.address, ACCOUNT_B.address);
    expect(fromA.payload).toEqual(fromB.payload);
    expect(fromA.payload).toMatchObject({ conversationId: expectedId });

    // Checked against an independent computation: X25519 of the converted
    // keys, as Core DMs compute their shared secret, then conversationKey.
    const shared = nacl.scalarMult(
      ed2curve.convertSecretKey(ACCOUNT_A.secretKey),
      ed2curve.convertPublicKey(Base58.decode(ACCOUNT_B.publicKey))
    );
    const expectedKey = conversationKey(shared, expectedId);
    expect((fromA.payload as { key: string }).key).toBe(
      bytesToBase64(expectedKey)
    );
    // The Core DM key is SHA-256 of the same secret: this one differs.
    expect((fromA.payload as { key: string }).key).not.toBe(
      createHash('sha256').update(shared).digest('base64')
    );
  });

  it('gives another conversation another key', async () => {
    signIn(ACCOUNT_A);
    const withB = await derive({
      peerAddress: ACCOUNT_B.address,
      peerPublicKey: ACCOUNT_B.publicKey,
    });
    const withC = await derive({
      peerAddress: ACCOUNT_C.address,
      peerPublicKey: ` ${ACCOUNT_C.publicKey} `,
    });
    expect((withC.payload as { key: string }).key).not.toBe(
      (withB.payload as { key: string }).key
    );
    expect(withC.payload).toMatchObject({
      conversationId: conversationIdOf(ACCOUNT_A.address, ACCOUNT_C.address),
    });
  });

  it('works for a self-DM', async () => {
    signIn(ACCOUNT_A);
    const self = await derive({
      peerAddress: ACCOUNT_A.address,
      peerPublicKey: ACCOUNT_A.publicKey,
    });
    expect(self.error).toBeUndefined();
    expect(self.payload).toMatchObject({
      conversationId: conversationIdOf(ACCOUNT_A.address, ACCOUNT_A.address),
    });
    // Only the account holder can compute it: another account's own self-DM
    // key differs.
    signIn(ACCOUNT_B);
    const otherSelf = await derive({
      peerAddress: ACCOUNT_B.address,
      peerPublicKey: ACCOUNT_B.publicKey,
    });
    expect((otherSelf.payload as { key: string }).key).not.toBe(
      (self.payload as { key: string }).key
    );
  });

  it("refuses a peer key that doesn't belong to the address", async () => {
    signIn(ACCOUNT_A);
    for (const payload of [
      { peerAddress: ACCOUNT_C.address, peerPublicKey: ACCOUNT_B.publicKey },
      { peerAddress: 'not-an-address', peerPublicKey: ACCOUNT_B.publicKey },
      { peerAddress: ACCOUNT_B.address, peerPublicKey: '' },
      { peerAddress: ACCOUNT_B.address },
      null,
    ]) {
      const answer = await derive(payload);
      expect(answer.payload).toBeUndefined();
      expect(answer.code).toBe('bad_peer_key');
      vi.restoreAllMocks();
    }
    expect(getKeyPair).not.toHaveBeenCalled();
  });

  it('refuses a low-order peer key (all-zero shared secret)', async () => {
    signIn(ACCOUNT_A);
    // The Ed25519 identity point: its Curve25519 form is the zero point.
    const lowOrder = new Uint8Array(32);
    lowOrder[0] = 1;
    const answer = await derive({
      peerAddress: String(publicKeyToAddress(lowOrder)),
      peerPublicKey: Base58.encode(lowOrder),
    });
    expect(answer.payload).toBeUndefined();
    expect(answer.code).toBe('zero_shared');
    expect(derived).toHaveLength(0);
  });

  it('answers only the Hub window', async () => {
    signIn(ACCOUNT_A);
    const frame = { postMessage: vi.fn() };
    const answer = await derive(
      { peerAddress: ACCOUNT_B.address, peerPublicKey: ACCOUNT_B.publicKey },
      frame
    );
    expect(answer.payload).toBeUndefined();
    expect(answer.code).toBe('error');
    expect(getKeyPair).not.toHaveBeenCalled();
  });

  it.each([
    ['a Q-App request Hub forwarded', { isExtension: true }],
    ["a widget's request", { appInfo: { name: 'Some App' } }],
  ])('refuses %s, though it comes from the window', async (_, extra) => {
    signIn(ACCOUNT_A);
    const post = vi.fn();
    vi.spyOn(window, 'postMessage').mockImplementation(post as never);
    await deriveReticulumDmKeyCase(
      {
        requestId: 'request-1',
        payload: {
          peerAddress: ACCOUNT_B.address,
          peerPublicKey: ACCOUNT_B.publicKey,
        },
        ...extra,
      },
      { source: window, origin: window.location.origin } as never
    );
    expect(post).toHaveBeenCalledTimes(1);
    expect(post.mock.calls[0][0].payload).toBeUndefined();
    expect(post.mock.calls[0][0].code).toBe('error');
    expect(getKeyPair).not.toHaveBeenCalled();
  });

  it("isn't an action Q-Apps or widgets may ask for", async () => {
    const { readFileSync } = await import('fs');
    const { resolve } = await import('path');
    const read = (file: string) =>
      readFileSync(resolve(__dirname, file), 'utf8');
    expect(read('../hooks/useQortalMessageListener.tsx')).not.toContain(
      'deriveReticulumDmKey'
    );
    expect(read('../components/HomeWidgets/widgetRequests.ts')).not.toContain(
      'deriveReticulumDmKey'
    );
  });

  it('says when no account is signed in', async () => {
    vi.mocked(getKeyPair).mockRejectedValue(
      new Error('Wallet not authenticated')
    );
    const answer = await derive({
      peerAddress: ACCOUNT_B.address,
      peerPublicKey: ACCOUNT_B.publicKey,
    });
    expect(answer.code).toBe('no_account');
    expect(answer.payload).toBeUndefined();
  });

  it('wipes the private key, the shared secret and the key it made', async () => {
    const keyPair = signIn(ACCOUNT_A);
    const scalarMult = vi.spyOn(nacl, 'scalarMult');
    const answer = await derive({
      peerAddress: ACCOUNT_B.address,
      peerPublicKey: ACCOUNT_B.publicKey,
    });
    expect(answer.payload).toBeDefined();
    expect(keyPair.privateKey).toBe('');
    const shared = scalarMult.mock.results[0]?.value as Uint8Array;
    expect(shared).toBeInstanceOf(Uint8Array);
    expect(shared.every((byte) => byte === 0)).toBe(true);
    expect(derived).toHaveLength(1);
    expect(derived[0].every((byte) => byte === 0)).toBe(true);
  });
});
