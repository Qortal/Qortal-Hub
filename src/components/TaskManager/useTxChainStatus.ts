import { useCallback, useEffect, useRef, useState } from 'react';
import { getBaseApiReact } from '../../utils/globalApi';
import { readHeight, readTransaction, type ChainRead } from './txWindowData';
import { arrivalOffsetOf, readChainTip, type ChainTip } from './txTimer';

/** How often the window asks again while it is open. */
export const CHAIN_STATUS_INTERVAL_MS = 10_000;
/** How often the chain's height is asked, to see a new block soon. */
export const TIP_POLL_MS = 3_000;
/** With the window closed and the same ones on their way this long… */
export const TIP_POLL_SLOW_AFTER_MS = 10 * 60_000;
/** …the height is asked this often… */
export const TIP_POLL_SLOW_MS = 20_000;
/** …and after this long, no more: Hub's own task of each stands. */
export const TIP_POLL_STOP_AFTER_MS = 60 * 60_000;
/**
 * A read the node doesn't answer in this long is dropped: a transaction's,
 * the height or a block.
 */
export const CHAIN_READ_TIMEOUT_MS = 15_000;
/** How many block arrivals the clock offset is taken from. */
const OFFSET_SAMPLES = 5;

/**
 * - `open`: the window is open; every transaction not yet in a block is
 *   read each round.
 * - `watch`: closed, with one on its way; they are read when a new block
 *   comes, so the bar's button turns as soon as they are in it.
 * - `off`: nothing is read.
 */
export type ChainMode = 'open' | 'watch' | 'off';

/** A read that can't change any more: the transaction is in a block. */
const inBlock = (read: ChainRead | undefined) =>
  read?.state === 'found' && Boolean(read.tx.blockHeight);

/** A signal that aborts with `signal`, when there is one, or after `ms`. */
export function timedSignal(signal: AbortSignal | undefined, ms: number) {
  const controller = new AbortController();
  const stop = () => controller.abort();
  const timer = window.setTimeout(stop, ms);
  signal?.addEventListener('abort', stop, { once: true });
  return {
    signal: controller.signal,
    done: () => {
      window.clearTimeout(timer);
      signal?.removeEventListener('abort', stop);
    },
  };
}

/**
 * Where each transaction stands, read from the node while the window is
 * open or one is on its way (`mode`), and the chain's last block with the
 * pace between blocks, for the bar's timer. A transaction in a block isn't
 * read again.
 *
 * Each read stands on its own: one the node is slow to answer doesn't hold
 * up the others or the height, and isn't asked again until it answers or is
 * dropped (`CHAIN_READ_TIMEOUT_MS`), which makes it a failed read. A failed
 * read keeps what an earlier read found, and is tried again on the next
 * round or on `refresh`. Answers that come after reading stopped or the list
 * changed are dropped.
 *
 * With nothing read any more (`off`), only the reads of transactions in a
 * block stay, and the last block is forgotten: the others would go stale, so
 * Hub's own task stands for them until they are read again.
 */
export function useTxChainStatus(signatures: string[], mode: ChainMode) {
  const [reads, setReads] = useState<Record<string, ChainRead>>({});
  const [height, setHeight] = useState<number | null>(null);
  // The last block, and when Hub read it (this PC's clock).
  const [tipRead, setTipRead] = useState<{
    tip: ChainTip;
    at: number;
  } | null>(null);
  // How late each block was seen, with its height.
  const [offsetSamples, setOffsetSamples] = useState<
    { height: number; offset: number }[]
  >([]);
  const readsRef = useRef(reads);
  readsRef.current = reads;
  const tipRef = useRef(tipRead);
  tipRef.current = tipRead;
  // When each transaction was last read, so a change of mode doesn't read
  // again what was just read.
  const readAt = useRef(new Map<string, number>());
  // The height last seen: when it was first seen, and last asked.
  const seenHeight = useRef<{
    height: number;
    since: number;
    at: number;
  } | null>(null);
  const roundRef = useRef<(() => void) | null>(null);
  // What the open window's rounds use of the reading below.
  const readAllRef = useRef<((recentToo: boolean) => void) | null>(null);
  const modeRef = useRef(mode);
  modeRef.current = mode;
  const list = signatures.join(',');
  const active = mode !== 'off';
  const open = mode === 'open';

  // Reading, while the window is open or one is on its way. Opening or
  // closing the window doesn't start it again: reads under way go on.
  useEffect(() => {
    if (!active) {
      roundRef.current = null;
      readAllRef.current = null;
      return;
    }
    const wanted = list ? list.split(',') : [];
    for (const signature of [...readAt.current.keys()])
      if (!wanted.includes(signature)) readAt.current.delete(signature);
    const controller = new AbortController();
    const { signal } = controller;
    const reading = new Set<string>();
    const startedAt = Date.now();
    let pollTimer: number | undefined;
    let polling = false;
    let readingTip = false;

    const readOne = async (signature: string) => {
      reading.add(signature);
      const timed = timedSignal(signal, CHAIN_READ_TIMEOUT_MS);
      try {
        const answer = await readTransaction(
          getBaseApiReact(),
          signature,
          timed.signal
        );
        if (signal.aborted) return;
        readAt.current.set(signature, Date.now());
        setReads((current) =>
          answer.state === 'failed' && current[signature]?.state === 'found'
            ? current
            : { ...current, [signature]: answer }
        );
      } finally {
        timed.done();
        reading.delete(signature);
      }
    };

    /**
     * Reads each one not in a block; `recentToo` also one read a moment
     * ago, which is otherwise left as it was read.
     */
    const readAll = (recentToo: boolean) => {
      if (signal.aborted) return;
      for (const signature of wanted) {
        if (reading.has(signature)) continue;
        if (inBlock(readsRef.current[signature])) continue;
        const last = readAt.current.get(signature);
        if (
          !recentToo &&
          readsRef.current[signature] &&
          last != null &&
          Date.now() - last < CHAIN_STATUS_INTERVAL_MS
        )
          continue;
        void readOne(signature);
      }
    };

    /** The last block's time and the pace, read on its own. */
    const readTip = async (at: number, sample: boolean) => {
      if (readingTip) return;
      readingTip = true;
      const timed = timedSignal(signal, CHAIN_READ_TIMEOUT_MS);
      try {
        const next = await readChainTip(getBaseApiReact(), at, timed.signal);
        if (signal.aborted || !next || next.height !== at) return;
        const seen = seenHeight.current;
        setTipRead({ tip: next, at: Date.now() });
        // How late Hub sees a block, by this PC's clock: from a block seen
        // the poll after it came, the last one having been there a while
        // (a node catching up gets several blocks a few seconds apart).
        if (sample && seen?.height === at)
          setOffsetSamples((current) =>
            [
              ...current,
              { height: at, offset: seen.since - next.timestamp },
            ].slice(-OFFSET_SAMPLES)
          );
      } finally {
        timed.done();
        readingTip = false;
      }
    };

    const pollHeight = async () => {
      if (polling) return;
      polling = true;
      const timed = timedSignal(signal, CHAIN_READ_TIMEOUT_MS);
      try {
        const next = await readHeight(getBaseApiReact(), timed.signal);
        if (signal.aborted || next == null) return;
        const before = seenHeight.current;
        const seenAt = Date.now();
        const changed = before?.height !== next;
        seenHeight.current = {
          height: next,
          since: changed ? seenAt : before.since,
          at: seenAt,
        };
        if (changed) setHeight(next);
        // A new block: read again each one on its way.
        if (before != null && next > before.height) readAll(true);
        if (!changed && tipRef.current?.tip.height === next) return;
        const pace = tipRef.current?.tip.interval;
        // A block right after the last: the node was catching up, so the
        // last one wasn't seen as it came either.
        const quick =
          before != null &&
          next > before.height &&
          pace != null &&
          seenAt - before.since < pace / 2;
        if (quick)
          setOffsetSamples((current) =>
            current.filter((entry) => entry.height !== before.height)
          );
        const sample =
          before != null &&
          next === before.height + 1 &&
          seenAt - before.at <= TIP_POLL_MS * 2 &&
          pace != null &&
          !quick;
        void readTip(next, sample);
      } finally {
        timed.done();
        polling = false;
      }
    };

    const schedulePoll = () => {
      const watched = Date.now() - startedAt;
      const watching = modeRef.current === 'watch';
      if (watching && watched > TIP_POLL_STOP_AFTER_MS) return;
      pollTimer = window.setTimeout(
        () => {
          void pollHeight();
          schedulePoll();
        },
        watching && watched > TIP_POLL_SLOW_AFTER_MS
          ? TIP_POLL_SLOW_MS
          : TIP_POLL_MS
      );
    };

    const round = () => {
      if (signal.aborted) return;
      void pollHeight();
      readAll(true);
    };

    roundRef.current = round;
    readAllRef.current = readAll;
    void pollHeight();
    readAll(false);
    schedulePoll();
    return () => {
      controller.abort();
      window.clearTimeout(pollTimer);
      if (roundRef.current === round) roundRef.current = null;
      if (readAllRef.current === readAll) readAllRef.current = null;
    };
  }, [active, list]);

  // The open window reads each one not in a block every round, and at once
  // what wasn't read a moment ago.
  useEffect(() => {
    if (!open) return;
    readAllRef.current?.(false);
    const timer = window.setInterval(
      () => readAllRef.current?.(true),
      CHAIN_STATUS_INTERVAL_MS
    );
    return () => window.clearInterval(timer);
  }, [open, list]);

  useEffect(() => {
    if (mode !== 'off') return;
    // The next one on its way is timed from a block read then, not now.
    setTipRead(null);
    seenHeight.current = null;
    setReads((current) => {
      const kept = Object.fromEntries(
        Object.entries(current).filter(([, read]) => inBlock(read))
      );
      return Object.keys(kept).length === Object.keys(current).length
        ? current
        : kept;
    });
  }, [mode]);

  /** Asks again now (Retry, or a task Hub has just called done). */
  const refresh = useCallback(() => {
    roundRef.current?.();
  }, []);

  // A block read is no older than when it was read: how late Hub sees
  // blocks is at most that, whatever the arrivals seen say (this PC's clock
  // behind the chain's shows here first).
  const sampled = arrivalOffsetOf(offsetSamples.map((entry) => entry.offset));
  const offset = tipRead
    ? Math.min(sampled, tipRead.at - tipRead.tip.timestamp)
    : sampled;

  return {
    reads,
    height,
    tip: tipRead?.tip ?? null,
    offset,
    refresh,
  };
}
