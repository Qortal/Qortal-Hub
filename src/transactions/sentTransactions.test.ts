import { afterEach, describe, expect, it } from 'vitest';
import {
  noteSentTransaction,
  SENT_TRANSACTION_EVENT,
} from './sentTransactions';

const SIG = '2'.repeat(88);

const heard: unknown[] = [];
const listen = (event: Event) => heard.push((event as CustomEvent).detail);
document.addEventListener(SENT_TRANSACTION_EVENT, listen);
afterEach(() => {
  heard.length = 0;
});

describe('noteSentTransaction', () => {
  it('announces a transaction the node took', () => {
    const tx = { type: 'PAYMENT', signature: SIG, amount: '5' };
    noteSentTransaction(tx);
    expect(heard).toEqual([{ tx }]);
  });

  it('leaves out chat messages, refusals and answers that are no transaction', () => {
    noteSentTransaction({ type: 'CHAT', signature: SIG });
    noteSentTransaction({ error: 1201, message: 'invalid name' });
    noteSentTransaction('true');
    noteSentTransaction(null);
    noteSentTransaction({ type: 'PAYMENT', signature: 'short' });
    noteSentTransaction({ signature: SIG });
    expect(heard).toEqual([]);
  });

  it('never throws, whatever it is given', () => {
    const tricky = {
      get signature(): string {
        throw new Error('broken');
      },
    };
    expect(() => noteSentTransaction(tricky)).not.toThrow();
  });
});
