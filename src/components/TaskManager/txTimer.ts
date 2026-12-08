/**
 * When the transactions on their way are likely to be in a block, for the
 * timer ring on the bar's button. Pure, so it is tested on its own; the
 * read of the chain's last blocks is here too.
 *
 * What the chain showed on 2026-12-04 (a node's last 500 blocks, and 1,011
 * transactions other than QDN publishes from its last 20,000 blocks):
 * - a block every 73 s or so (66 to 73.5 s), so the next one's time is known
 *   well from the last one's;
 * - a transaction gets into the next block when the node had it at least
 *   about 25 s before that block's time (30 to 40 s before: 78 % did; 10 to
 *   20 s before: 12 %), else into the one after;
 * - a block reaches a node within about 2 s of its time.
 *
 * So each transaction is expected in one block, picked once, and the ring
 * is full when the last of them is in its block.
 */

/** The node's last block, and how far apart blocks are lately. */
export interface ChainTip {
  height: number;
  /** The block's time, by the chain's clock. */
  timestamp: number;
  /** Milliseconds from one block to the next, lately. */
  interval: number;
}

/** A transaction gets into a block when the node had it this long before. */
export const BLOCK_LEAD_MS = 25_000;
/**
 * How long after its time Hub sees a block, until it has seen one arrive:
 * the chain's clock and this PC's taken as the same.
 */
export const ARRIVAL_MS = 2_000;
/** The ring when the last transaction's block is due. */
export const RING_AT_END = 0.92;
/** The ring never fills before the last transaction is done. */
export const RING_MAX = 0.98;
/** How many blocks back the pace between blocks is read from. */
export const PACE_BLOCKS = 10;

const MIN_INTERVAL_MS = 20_000;
const MAX_INTERVAL_MS = 300_000;

const median = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2
    ? sorted[middle]
    : (sorted[middle - 1] + sorted[middle]) / 2;
};

/** The time from one block to the next: the middle of the last gaps. */
export function blockIntervalOf(timestamps: number[]): number | null {
  const sorted = timestamps
    .filter((value) => Number.isFinite(value))
    .sort((a, b) => a - b);
  const gaps: number[] = [];
  for (let index = 1; index < sorted.length; index += 1) {
    const gap = sorted[index] - sorted[index - 1];
    if (gap > 0) gaps.push(gap);
  }
  if (gaps.length === 0) return null;
  return Math.min(MAX_INTERVAL_MS, Math.max(MIN_INTERVAL_MS, median(gaps)));
}

/** The last block and the pace, from Core's block summaries. */
export function tipOf(summaries: unknown): ChainTip | null {
  if (!Array.isArray(summaries)) return null;
  const blocks = summaries.filter(
    (block) =>
      Number.isInteger(block?.height) &&
      block.height > 0 &&
      Number.isFinite(block?.timestamp) &&
      block.timestamp > 0
  );
  if (blocks.length === 0) return null;
  const last = blocks.reduce((a, b) => (b.height > a.height ? b : a));
  const interval = blockIntervalOf(blocks.map((block) => block.timestamp));
  if (interval == null) return null;
  return { height: last.height, timestamp: last.timestamp, interval };
}

/** Reads the last blocks up to `height`, or null when the node doesn't say. */
export async function readChainTip(
  base: string,
  height: number,
  signal?: AbortSignal
) {
  try {
    const start = Math.max(1, height - PACE_BLOCKS);
    const response = await fetch(
      `${base}/blocks/summaries?start=${start}&end=${height + 1}`,
      { signal }
    );
    if (!response.ok) return null;
    return tipOf(await response.json());
  } catch {
    return null;
  }
}

/**
 * How far this PC's clock is ahead of the chain's when Hub sees a block
 * (how late it sees one, plus any clock difference): the least of the
 * arrivals seen, as a block can only come later than that, not sooner;
 * else ARRIVAL_MS.
 */
export function arrivalOffsetOf(samples: number[]) {
  const seen = samples.filter((value) => Number.isFinite(value));
  return seen.length ? Math.min(...seen) : ARRIVAL_MS;
}

/**
 * The block a transaction is expected in, the node having had it since
 * `since` (this PC's clock): the first one due at least BLOCK_LEAD_MS after.
 */
export function expectedHeightOf(tip: ChainTip, since: number, offset: number) {
  // The arrivals seen say how far this PC's clock is from the chain's.
  const sinceOnChain = since - (offset - ARRIVAL_MS);
  const ahead = Math.ceil(
    (sinceOnChain + BLOCK_LEAD_MS - tip.timestamp) / tip.interval
  );
  return tip.height + Math.max(1, ahead);
}

/** When Hub should see the block at `height`, on this PC's clock. */
export function blockSeenAt(tip: ChainTip, height: number, offset: number) {
  return tip.timestamp + (height - tip.height) * tip.interval + offset;
}

/** The ring's run: from the first one listed to the last one's block. */
export interface RingRun {
  startAt: number;
  endAt: number;
  interval: number;
}

/**
 * How full the ring is: RING_AT_END when the last block is due, then
 * slowly on towards RING_MAX while it is late. Full only once done.
 */
export function ringProgressOf(run: RingRun, now: number) {
  const span = run.endAt - run.startAt;
  if (now < run.endAt && span > 0)
    return Math.max(0, (RING_AT_END * (now - run.startAt)) / span);
  const late = Math.max(0, now - run.endAt);
  return (
    RING_AT_END +
    (RING_MAX - RING_AT_END) * (1 - Math.exp(-late / Math.max(1, run.interval)))
  );
}

/**
 * The time left, as shown: 5 s steps under 100 s, whole minutes after;
 * null once it is due.
 */
export function timeLeftOf(
  ms: number
): { unit: 'second' | 'minute'; value: number } | null {
  if (!Number.isFinite(ms) || ms <= 0) return null;
  const seconds = ms / 1000;
  if (seconds < 100)
    return { unit: 'second', value: Math.max(5, Math.ceil(seconds / 5) * 5) };
  return { unit: 'minute', value: Math.round(seconds / 60) };
}

/** The time left in the reader's language: "45 sec", "2 min". */
export function timeLeftText(
  left: { unit: 'second' | 'minute'; value: number },
  language?: string
) {
  const options = {
    style: 'unit',
    unit: left.unit,
    unitDisplay: 'short',
  } as const;
  try {
    return new Intl.NumberFormat(language, options).format(left.value);
  } catch {
    return new Intl.NumberFormat(undefined, options).format(left.value);
  }
}
