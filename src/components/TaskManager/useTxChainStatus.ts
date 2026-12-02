import { useCallback, useEffect, useRef, useState } from 'react';
import { getBaseApiReact } from '../../utils/globalApi';
import { readHeight, readTransaction, type ChainRead } from './txWindowData';

/** How often the window asks again while it is open. */
export const CHAIN_STATUS_INTERVAL_MS = 10_000;

/** A read that can't change any more: the transaction is in a block. */
const inBlock = (read: ChainRead | undefined) =>
  read?.state === 'found' && Boolean(read.tx.blockHeight);

/**
 * Where each transaction stands, read from the node only while the window
 * is open (`active`): every transaction not yet in a block, and the chain's
 * height for the confirmations. A transaction in a block isn't read again.
 *
 * Each read stands on its own: one the node is slow to answer doesn't hold
 * up the others or the height, and isn't asked again until it answers. A
 * failed read keeps what an earlier read found, and is tried again on the
 * next round or on `refresh`. Answers that come after the window closed, or
 * after the list changed, are dropped.
 *
 * Once the window closes only the reads of transactions in a block stay:
 * the others would go stale with nothing reading them, so Hub's own task
 * stands for them until the window reads them again.
 */
export function useTxChainStatus(signatures: string[], active: boolean) {
  const [reads, setReads] = useState<Record<string, ChainRead>>({});
  const [height, setHeight] = useState<number | null>(null);
  const readsRef = useRef(reads);
  readsRef.current = reads;
  const roundRef = useRef<(() => void) | null>(null);
  const list = signatures.join(',');

  useEffect(() => {
    const wanted = list ? list.split(',') : [];
    if (!active || wanted.length === 0) {
      roundRef.current = null;
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    const reading = new Set<string>();
    let readingHeight = false;

    const readOne = async (signature: string) => {
      reading.add(signature);
      try {
        const answer = await readTransaction(
          getBaseApiReact(),
          signature,
          signal
        );
        if (signal.aborted) return;
        setReads((current) =>
          answer.state === 'failed' && current[signature]?.state === 'found'
            ? current
            : { ...current, [signature]: answer }
        );
      } finally {
        reading.delete(signature);
      }
    };

    const readChainHeight = async () => {
      readingHeight = true;
      try {
        const next = await readHeight(getBaseApiReact(), signal);
        if (!signal.aborted && next != null) setHeight(next);
      } finally {
        readingHeight = false;
      }
    };

    const round = () => {
      if (signal.aborted) return;
      if (!readingHeight) void readChainHeight();
      for (const signature of wanted) {
        if (reading.has(signature)) continue;
        if (inBlock(readsRef.current[signature])) continue;
        void readOne(signature);
      }
    };

    roundRef.current = round;
    round();
    const timer = window.setInterval(round, CHAIN_STATUS_INTERVAL_MS);
    return () => {
      controller.abort();
      window.clearInterval(timer);
      if (roundRef.current === round) roundRef.current = null;
    };
  }, [active, list]);

  useEffect(() => {
    if (active) return;
    setReads((current) => {
      const kept = Object.fromEntries(
        Object.entries(current).filter(([, read]) => inBlock(read))
      );
      return Object.keys(kept).length === Object.keys(current).length
        ? current
        : kept;
    });
  }, [active]);

  /** Asks again now (Retry). */
  const refresh = useCallback(() => {
    roundRef.current?.();
  }, []);

  return { reads, height, refresh };
}
