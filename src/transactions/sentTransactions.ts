import { executeEvent } from '../utils/events';

/**
 * Every transaction the node takes from Hub, announced to the ongoing
 * transactions window: payments, QDN publishes, votes, names, groups, trades,
 * whatever Hub or a Q-App sent. Chat messages are not announced: they go
 * through their own path (processTransactionVersion2Chat), and a CHAT answer
 * that comes through here is left out too.
 *
 * The detail is `{ tx }`: the node's own answer, the transaction as it took it.
 */
export const SENT_TRANSACTION_EVENT = 'hubTransactionSent';

const SIGNATURE = /^[1-9A-HJ-NP-Za-km-z]{86,90}$/;

/** Called with the node's answer to `/transactions/process`. */
export function noteSentTransaction(answer: unknown) {
  try {
    if (!answer || typeof answer !== 'object') return;
    const tx = answer as { signature?: unknown; type?: unknown };
    if (typeof tx.signature !== 'string' || !SIGNATURE.test(tx.signature))
      return;
    if (typeof tx.type !== 'string' || tx.type === 'CHAT') return;
    executeEvent(SENT_TRANSACTION_EVENT, { tx: answer });
  } catch {
    // Telling the window must never get in the way of the send.
  }
}
