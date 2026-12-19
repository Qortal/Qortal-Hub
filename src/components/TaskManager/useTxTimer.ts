import { useRef } from 'react';
import {
  blockSeenAt,
  expectedHeightOf,
  type ChainTip,
  type RingRun,
} from './txTimer';
import { recordKey, type TaskRecord, type TxStatus } from './txWindowData';

/** A record's own time of sending is taken when it is this close. */
const OWN_TIME_WITHIN_MS = 5 * 60_000;

/**
 * Since when the node has had it: the transaction's own time when it is a
 * time this PC's clock gave shortly before Hub listed it, else when Hub
 * listed it. A QDN publish's own time is from before its proof of work and
 * upload, so it is never taken.
 */
function sinceOf(record: TaskRecord, listedAt: number) {
  const own = Number(record?.timestamp);
  const publish =
    record?.txType === 'ARBITRARY' ||
    record?.type === 'ARBITRARY' ||
    record?.type === 'created-common-secret';
  if (
    publish ||
    !Number.isFinite(own) ||
    own > listedAt ||
    own < listedAt - OWN_TIME_WITHIN_MS
  )
    return listedAt;
  return own;
}

/**
 * The timer's run for the ones on their way: from when the first of them
 * was sent to when Hub should see the block of the last. Each one's block
 * is picked once, from the first last block read since it went on its way,
 * and kept: one that misses it makes the ring wait near full rather than
 * run back. The run's start stays while any is on its way, so one landing
 * doesn't move the ring back either; a new one with a later block does, as
 * there is longer to wait.
 *
 * Null when there is no time to go by: none on its way, the chain not read
 * yet, or one the node doesn't hold (still being sent, unknown to the node,
 * or not readable) — no block can be promised for it.
 */
export function useTxTimer(
  pending: { record: TaskRecord; status: TxStatus }[],
  tip: ChainTip | null,
  offset: number
): RingRun | null {
  const plans = useRef(
    new Map<string, { since: number; height: number | null }>()
  );
  const runStart = useRef<number | null>(null);
  const keys = new Set(pending.map(({ record }) => recordKey(record)));
  for (const key of [...plans.current.keys()])
    if (!keys.has(key)) plans.current.delete(key);
  if (keys.size === 0) {
    runStart.current = null;
    return null;
  }
  const now = Date.now();
  for (const { record } of pending) {
    const key = recordKey(record);
    let plan = plans.current.get(key);
    if (!plan) {
      plan = { since: sinceOf(record, now), height: null };
      plans.current.set(key, plan);
    }
    if (plan.height == null && tip)
      plan.height = expectedHeightOf(tip, plan.since, offset);
  }
  if (runStart.current == null)
    runStart.current = Math.min(
      ...[...keys].map((key) => plans.current.get(key)!.since)
    );
  const promised = pending.every(
    ({ status }) => status.kind === 'waiting' || status.kind === 'checking'
  );
  if (!tip || !promised) return null;
  let endAt = -Infinity;
  for (const key of keys)
    endAt = Math.max(
      endAt,
      blockSeenAt(tip, plans.current.get(key)!.height!, offset)
    );
  return { startAt: runStart.current, endAt, interval: tip.interval };
}
