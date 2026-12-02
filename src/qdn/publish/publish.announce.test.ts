import { beforeEach, describe, expect, it, vi } from 'vitest';

// publishData against a fake node: once the node takes the QDN transaction,
// it is announced to Hub's ongoing transactions window.

const NODE = 'http://127.0.0.1:12391';
const SIG = '3'.repeat(88);

vi.mock('../../background/background', () => ({
  createEndpoint: vi.fn(async (path: string) => `${NODE}${path}`),
  getBaseApi: vi.fn(async () => NODE),
}));
const keys = vi.hoisted(() => ({ pair: null as null | object }));
vi.mock('../../utils/chromeStorage', () => ({
  getData: vi.fn(async (key: string) => (key === 'keyPair' ? keys.pair : null)),
}));
// src/test/setup.ts stubs asmcrypto out; the signer's address needs the
// real SHA-256.
vi.mock('asmcrypto.js/asmcrypto.all.js', async (importOriginal) =>
  importOriginal()
);
vi.mock('../../utils/events', () => ({ executeEvent: vi.fn() }));

import Base58Untyped from '../../encryption/Base58';
import naclUntyped from '../../encryption/nacl-fast';
import { executeEvent } from '../../utils/events';
import publicKeyToAddressUntyped from '../../utils/generateWallet/publicKeyToAddress';
import { SENT_TRANSACTION_EVENT } from '../../transactions/sentTransactions';
import { publishData } from './publish';

const Base58 = Base58Untyped as any;
const nacl = naclUntyped as any;
const publicKeyToAddress = publicKeyToAddressUntyped as unknown as (
  publicKey: Uint8Array
) => string;
const pair = nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(1));

const TAKEN = {
  type: 'ARBITRARY',
  signature: SIG,
  name: 'Publisher',
  service: 777,
  identifier: 'post-1',
};

const stubNode = (answer: unknown) =>
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      const path = String(url).slice(NODE.length);
      if (path.startsWith('/names/'))
        return new Response(JSON.stringify({ name: 'Publisher' }));
      if (path.startsWith('/arbitrary/'))
        return new Response(Base58.encode(new Uint8Array([1, 2, 3, 4])));
      if (path === '/transactions/convert')
        return new Response(Base58.encode(new Uint8Array([5, 6, 7, 8])));
      if (path.startsWith('/transactions/process'))
        return new Response(JSON.stringify(answer));
      throw new Error(`unexpected request ${url}`);
    })
  );

const publish = () =>
  publishData({
    registeredName: 'Publisher',
    data: 'QQ==',
    service: 'BLOG_POST',
    identifier: 'post-1',
    uploadType: 'base64',
    withFee: true,
    feeAmount: 1000000,
  });

beforeEach(() => {
  keys.pair = {
    privateKey: Base58.encode(pair.secretKey),
    publicKey: Base58.encode(pair.publicKey),
  };
  vi.mocked(executeEvent).mockClear();
  vi.unstubAllGlobals();
});

describe('a QDN publish the node took', () => {
  it('is announced to the ongoing transactions window', async () => {
    stubNode(TAKEN);
    await publish();
    expect(executeEvent).toHaveBeenCalledWith(SENT_TRANSACTION_EVENT, {
      tx: TAKEN,
    });
  });

  it('is not announced when the node refuses it', async () => {
    stubNode({ error: 1200, message: 'invalid data' });
    await publish().catch(() => {});
    expect(executeEvent).not.toHaveBeenCalledWith(
      SENT_TRANSACTION_EVENT,
      expect.anything()
    );
  });
});

describe('a QDN publish whose first answer was lost', () => {
  it('is still announced once the node says it already has it', async () => {
    vi.useFakeTimers();
    try {
      let tries = 0;
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string) => {
          const path = String(url).slice(NODE.length);
          if (path.startsWith('/names/'))
            return new Response(JSON.stringify({ name: 'Publisher' }));
          if (path.startsWith('/arbitrary/'))
            return new Response(Base58.encode(new Uint8Array([1, 2, 3, 4])));
          if (path === '/transactions/convert')
            return new Response(Base58.encode(new Uint8Array([5, 6, 7, 8])));
          if (path.startsWith('/transactions/process')) {
            tries += 1;
            if (tries === 1)
              return new Response('<html>504 Gateway Time-out</html>', {
                status: 504,
              });
            return new Response(
              JSON.stringify({
                error: 312,
                message:
                  'transaction invalid: transaction already exists (TRANSACTION_ALREADY_EXISTS)',
              }),
              { status: 400 }
            );
          }
          throw new Error(`unexpected request ${url}`);
        })
      );
      const sentAt = Date.now();
      const done = publish().catch((error) => error);
      await vi.advanceTimersByTimeAsync(30_000);
      await done;
      expect(tries).toBe(2);
      // When it was first sent, not when the node said it already had it.
      const announced = vi
        .mocked(executeEvent)
        .mock.calls.find(([event]) => event === SENT_TRANSACTION_EVENT);
      const timestamp = Number(announced?.[1]?.tx?.timestamp);
      expect(timestamp).toBeGreaterThanOrEqual(sentAt);
      expect(timestamp).toBeLessThan(sentAt + 25_000);
      expect(executeEvent).toHaveBeenCalledWith(SENT_TRANSACTION_EVENT, {
        tx: expect.objectContaining({
          type: 'ARBITRARY',
          name: 'Publisher',
          service: 'BLOG_POST',
          identifier: 'post-1',
          signature: expect.stringMatching(/^[1-9A-HJ-NP-Za-km-z]{86,90}$/),
          // Whose it is: the account whose key signed it.
          creatorAddress: publicKeyToAddress(pair.publicKey),
        }),
      });
    } finally {
      vi.useRealTimers();
    }
  });
});
