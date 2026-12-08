import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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
import { NodeAnswerError } from './nodeAnswer';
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
  // The node takes the transaction, its answer is lost on the way, and the
  // try 25 seconds later hears that the node already has it. `copy` is the
  // node's answer for the transaction by its signature, if it gives one.
  let tries = 0;
  const stubLostAnswer = (copy?: (signature: string) => object) => {
    tries = 0;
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
        if (copy && path.startsWith('/transactions/signature/'))
          return new Response(
            JSON.stringify(copy(path.slice('/transactions/signature/'.length)))
          );
        throw new Error(`unexpected request ${url}`);
      })
    );
  };
  /** The publish's outcome, once the try after the lost answer is made. */
  const publishThroughLostAnswer = async () => {
    const outcome = publish().then(
      (value) => ({ published: true as const, value }),
      (error: unknown) => ({ published: false as const, error })
    );
    await vi.advanceTimersByTimeAsync(30_000);
    return await outcome;
  };
  const announcedTx = () =>
    vi
      .mocked(executeEvent)
      .mock.calls.find(([event]) => event === SENT_TRANSACTION_EVENT)?.[1]?.tx;

  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('is published, with the node’s own copy as its answer', async () => {
    const copyOf = (signature: string) => ({
      ...TAKEN,
      signature,
      creatorAddress: publicKeyToAddress(pair.publicKey),
      timestamp: 1_700_000_000_000,
      fee: '0.01000000',
    });
    stubLostAnswer(copyOf);
    const outcome = await publishThroughLostAnswer();
    expect(tries).toBe(2);
    // Not a failure: trying again would be a second transaction and fee.
    expect(outcome).toEqual({
      published: true,
      value: copyOf(announcedTx()?.signature),
    });
    expect(announcedTx()).toEqual(copyOf(announcedTx()?.signature));
  });

  it('is published and announced as it was signed when the copy can’t be read', async () => {
    stubLostAnswer();
    const sentAt = Date.now();
    const outcome = await publishThroughLostAnswer();
    expect(tries).toBe(2);
    expect(outcome).toEqual({ published: true, value: announcedTx() });
    expect(announcedTx()).toEqual({
      type: 'ARBITRARY',
      name: 'Publisher',
      service: 'BLOG_POST',
      identifier: 'post-1',
      signature: expect.stringMatching(/^[1-9A-HJ-NP-Za-km-z]{86,90}$/),
      // Whose it is: the account whose key signed it.
      creatorAddress: publicKeyToAddress(pair.publicKey),
      // When it was first sent, not when the node said it already had it.
      timestamp: expect.any(Number),
    });
    expect(announcedTx()?.timestamp).toBeGreaterThanOrEqual(sentAt);
    expect(announcedTx()?.timestamp).toBeLessThan(sentAt + 25_000);
  });
});

describe('a QDN publish whose answers were lost', () => {
  // Each try's answer is lost on the way (a gateway that gives up, a
  // connection dropped). Whether the node took the transaction all the same
  // is what its answer for the signature says: `holdsIt`.
  let tries = 0;
  const copyOf = (signature: string) => ({
    ...TAKEN,
    signature,
    creatorAddress: publicKeyToAddress(pair.publicKey),
    timestamp: 1_700_000_000_000,
    fee: '0.01000000',
  });
  const gatewayTimeOut = () =>
    new Response('<html>504 Gateway Time-out</html>', { status: 504 });
  const droppedConnection = (): Response => {
    throw new TypeError('Failed to fetch');
  };
  const alreadyExists = () =>
    new Response(
      JSON.stringify({
        error: 312,
        message:
          'transaction invalid: transaction already exists (TRANSACTION_ALREADY_EXISTS)',
      }),
      { status: 400 }
    );
  /** The node answers the tries in turn, the last one again after that. */
  const stubLostAnswers = (answers: (() => Response)[], holdsIt: boolean) => {
    tries = 0;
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
          return answers[Math.min(tries, answers.length) - 1]();
        }
        if (path.startsWith('/transactions/signature/')) {
          const signature = path.slice('/transactions/signature/'.length);
          return holdsIt
            ? new Response(JSON.stringify(copyOf(signature)))
            : new Response(
                JSON.stringify({ error: 311, message: 'transaction unknown' }),
                { status: 404 }
              );
        }
        throw new Error(`unexpected request ${url}`);
      })
    );
  };
  /** The publish's outcome, once its tries, 25 seconds apart, are made. */
  const publishThroughLostAnswers = async () => {
    const outcome = publish().then(
      (value) => ({ published: true as const, value }),
      (error: unknown) => ({ published: false as const, error })
    );
    await vi.advanceTimersByTimeAsync(60_000);
    return await outcome;
  };
  const announced = () =>
    vi
      .mocked(executeEvent)
      .mock.calls.filter(([event]) => event === SENT_TRANSACTION_EVENT)
      .map(([, detail]) => detail?.tx);

  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('is published after three gateway time-outs when the node holds it, with the node’s copy as its answer', async () => {
    stubLostAnswers([gatewayTimeOut], true);
    const outcome = await publishThroughLostAnswers();
    expect(tries).toBe(3);
    // Not a failure: trying again would be a second transaction and fee.
    const [tx] = announced();
    expect(announced()).toHaveLength(1);
    expect(tx).toEqual(copyOf(tx?.signature));
    expect(outcome).toEqual({ published: true, value: tx });
  });

  it('is announced once after a dropped connection and “already exists”', async () => {
    stubLostAnswers([droppedConnection, alreadyExists], true);
    const outcome = await publishThroughLostAnswers();
    expect(tries).toBe(2);
    expect(outcome.published).toBe(true);
    expect(announced()).toHaveLength(1);
  });

  it('fails with a plain error, and is not announced, after three gateway time-outs when the node doesn’t hold it', async () => {
    stubLostAnswers([gatewayTimeOut], false);
    const outcome = await publishThroughLostAnswers();
    expect(tries).toBe(3);
    expect(outcome.published).toBe(false);
    // Not an answer worth retrying: a caller that tried again by itself
    // would pay a second fee if the node takes the first one after all.
    const { error } = outcome as { error?: unknown };
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(NodeAnswerError);
    expect(announced()).toEqual([]);
  });
});
