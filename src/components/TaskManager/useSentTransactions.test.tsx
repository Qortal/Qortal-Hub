import { act, render } from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The real QDN publisher against a made-up node, for a publish still under
// way when the account changes.
const NODE = 'http://127.0.0.1:12391';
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

import '../../i18n/i18n';
import i18n from '../../i18n/i18n';
import Base58Untyped from '../../encryption/Base58';
import naclUntyped from '../../encryption/nacl-fast';
import publicKeyToAddressUntyped from '../../utils/generateWallet/publicKeyToAddress';
import { txListAtom, userInfoAtom } from '../../atoms/global';
import { publishData } from '../../qdn/publish/publish';
import { noteSentTransaction } from '../../transactions/sentTransactions';
import { SENT_KIND } from './txWindowData';
import {
  keepRecentSent,
  SENT_ADD_DELAY_MS,
  SENT_DONE_KEPT,
  sentTransactionLabel,
  useSentTransactions,
} from './useSentTransactions';

const SIG = '5'.repeat(88);
const ACCOUNT = `Q${'P'.repeat(33)}`;
const OTHER = `Q${'R'.repeat(33)}`;
const RECIPIENT = `QWWByH${'P'.repeat(23)}MUgKx`;
const t = i18n.t.bind(i18n);

const Base58 = Base58Untyped as unknown as {
  encode: (bytes: Uint8Array) => string;
};
const nacl = naclUntyped as unknown as {
  sign: {
    keyPair: {
      fromSeed: (seed: Uint8Array) => {
        secretKey: Uint8Array;
        publicKey: Uint8Array;
      };
    };
  };
};
const publicKeyToAddress = publicKeyToAddressUntyped as unknown as (
  publicKey: Uint8Array
) => string;

describe('sentTransactionLabel', () => {
  it('says what each kind of send is', () => {
    expect(
      sentTransactionLabel(
        { type: 'PAYMENT', amount: '5.00000000', recipient: RECIPIENT },
        t
      )
    ).toBe('Payment of 5 QORT to QWWByH…MUgKx');
    expect(
      sentTransactionLabel(
        { type: 'ARBITRARY', service: 500, name: 'Publisher' },
        t
      )
    ).toBe('QDN publish: VIDEO by Publisher');
    expect(
      sentTransactionLabel({ type: 'VOTE_ON_POLL', pollName: 'Second' }, t)
    ).toBe('Vote on poll Second');
    expect(
      sentTransactionLabel({ type: 'REGISTER_NAME', name: 'Publisher' }, t)
    ).toBe('Register a name: Publisher');
    expect(sentTransactionLabel({ type: 'SET_GROUP' }, t)).toBe(
      'Set the default group'
    );
    // Small amounts as decimals, never as 1e-8; big ones grouped.
    expect(
      sentTransactionLabel(
        { type: 'PAYMENT', amount: '0.00000001', recipient: RECIPIENT },
        t,
        'en'
      )
    ).toBe('Payment of 0.00000001 QORT to QWWByH…MUgKx');
    expect(
      sentTransactionLabel(
        {
          type: 'TRANSFER_ASSET',
          amount: '0.00000050',
          assetId: 1,
          recipient: RECIPIENT,
        },
        t,
        'en'
      )
    ).toBe('0.0000005 of asset 1 to QWWByH…MUgKx');
    expect(
      sentTransactionLabel(
        { type: 'PAYMENT', amount: '1000000', recipient: RECIPIENT },
        t,
        'en'
      )
    ).toBe('Payment of 1,000,000 QORT to QWWByH…MUgKx');
    // A type Hub has no words for keeps Core's name.
    expect(sentTransactionLabel({ type: 'NEW_KIND' }, t)).toBe('NEW_KIND');
  });
});

describe('useSentTransactions', () => {
  let store: ReturnType<typeof createStore>;
  const Host = () => {
    useSentTransactions();
    return null;
  };
  const mount = (records: object[] = []) => {
    store = createStore();
    store.set(userInfoAtom, { address: ACCOUNT, name: 'Viewer' });
    store.set(txListAtom, records as never);
    return render(
      <Provider store={store}>
        <Host />
      </Provider>
    );
  };
  const payment = {
    type: 'PAYMENT',
    signature: SIG,
    creatorAddress: ACCOUNT,
    amount: '5',
    recipient: RECIPIENT,
    timestamp: 1_700_000_000_000,
  };
  const list = () => store.get(txListAtom) as Record<string, any>[];

  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('puts a send on the task list after a short wait', async () => {
    mount();
    act(() => noteSentTransaction(payment));
    expect(list()).toEqual([]);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SENT_ADD_DELAY_MS);
    });
    expect(list()).toEqual([
      expect.objectContaining({
        type: SENT_KIND,
        txType: 'PAYMENT',
        signature: SIG,
        label: 'Payment of 5 QORT to QWWByH…MUgKx',
        done: false,
      }),
    ]);
  });

  it('leaves it to a Hub window that put its own record of it first', async () => {
    mount();
    act(() => noteSentTransaction(payment));
    const own = { signature: SIG, type: 'register-name', done: false };
    act(() => store.set(txListAtom, [own] as never));
    // Not even for a moment: two rows of one transaction.
    let doubled = false;
    store.sub(txListAtom, () => {
      if (list().some((record) => record?.type === SENT_KIND)) doubled = true;
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SENT_ADD_DELAY_MS);
    });
    expect(list()).toEqual([own]);
    expect(doubled).toBe(false);
  });

  it('gives way to a Hub window’s own record that comes later', async () => {
    mount();
    act(() => noteSentTransaction(payment));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SENT_ADD_DELAY_MS);
    });
    const own = { signature: SIG, type: 'add-rewardShare', done: false };
    await act(async () => {
      store.set(txListAtom, [own, ...list()] as never);
    });
    expect(list()).toEqual([own]);
  });

  it('leaves out another account’s send, and one from before a switch', async () => {
    mount();
    act(() => noteSentTransaction({ ...payment, creatorAddress: OTHER }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SENT_ADD_DELAY_MS);
    });
    expect(list()).toEqual([]);

    act(() => noteSentTransaction(payment));
    act(() => store.set(userInfoAtom, { address: OTHER, name: 'Second' }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SENT_ADD_DELAY_MS);
    });
    expect(list()).toEqual([]);
  });

  it('leaves out a send that doesn’t say whose it is', async () => {
    mount();
    act(() => noteSentTransaction({ ...payment, creatorAddress: undefined }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SENT_ADD_DELAY_MS);
    });
    expect(list()).toEqual([]);
  });

  it('keeps only the newest finished sends when it adds one', async () => {
    const doneSends = Array.from({ length: SENT_DONE_KEPT + 5 }, (_, i) => ({
      type: SENT_KIND,
      signature: `${i}`.padStart(88, '7'),
      done: true,
    }));
    mount(doneSends);
    act(() => noteSentTransaction(payment));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SENT_ADD_DELAY_MS);
    });
    expect(list()).toHaveLength(SENT_DONE_KEPT + 1);
    expect(list()[0]).toMatchObject({ signature: SIG, done: false });
  });

  it('adds nothing once unmounted', async () => {
    const view = mount();
    act(() => noteSentTransaction(payment));
    view.unmount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SENT_ADD_DELAY_MS);
    });
    expect(list()).toEqual([]);
  });
});

describe('a QDN publish whose first answer was lost', () => {
  // The node takes the transaction, its answer is lost on the way, and the
  // try 25 seconds later hears that the node already has it.
  const publisherPair = nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(1));
  const PUBLISHER = publicKeyToAddress(publisherPair.publicKey);
  const NEXT = `Q${'N'.repeat(33)}`;
  const Host = () => {
    useSentTransactions();
    return null;
  };
  const session = (store: ReturnType<typeof createStore>) =>
    render(
      <Provider store={store}>
        <Host />
      </Provider>
    );
  const publish = () =>
    publishData({
      registeredName: 'Publisher',
      data: 'QQ==',
      service: 'VIDEO',
      identifier: 'clip-1',
      uploadType: 'base64',
      withFee: true,
      feeAmount: 1000000,
    }).catch((error: unknown) => error);

  beforeEach(() => {
    keys.pair = {
      privateKey: Base58.encode(publisherPair.secretKey),
      publicKey: Base58.encode(publisherPair.publicKey),
    };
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
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('goes on the list of the account that published it', async () => {
    const store = createStore();
    store.set(userInfoAtom, { address: PUBLISHER, name: 'Publisher' });
    store.set(txListAtom, [] as never);
    session(store);
    const publishing = publish();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    await publishing;
    expect(store.get(txListAtom)).toEqual([
      expect.objectContaining({
        type: SENT_KIND,
        label: 'QDN publish: VIDEO by Publisher',
      }),
    ]);
  });

  it('stays off the list of the account signed in while it was retried', async () => {
    const store = createStore();
    store.set(userInfoAtom, { address: PUBLISHER, name: 'Publisher' });
    store.set(txListAtom, [] as never);
    const publisherSession = session(store);
    const publishing = publish();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });

    // Signed out (the nav bar goes, the list is emptied), then in as another
    // account, while the publish waits to try again.
    publisherSession.unmount();
    store.set(txListAtom, [] as never);
    store.set(userInfoAtom, { address: NEXT, name: 'Second' });
    session(store);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    await publishing;

    expect(store.get(txListAtom)).toEqual([]);
  });
});

describe('keepRecentSent', () => {
  it('keeps the newest finished sends, and every other record', () => {
    const doneSends = Array.from({ length: SENT_DONE_KEPT + 5 }, (_, i) => ({
      type: SENT_KIND,
      signature: `done-${i}`,
      done: true,
    }));
    const onItsWay = { type: SENT_KIND, signature: 'pending', done: false };
    const hubOwn = { type: 'joined-group', signature: 'join', done: true };
    const kept = keepRecentSent([onItsWay, ...doneSends, hubOwn]);
    expect(kept).toEqual([
      onItsWay,
      ...doneSends.slice(0, SENT_DONE_KEPT),
      hubOwn,
    ]);
  });
});
