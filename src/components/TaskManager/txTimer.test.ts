import { describe, expect, it } from 'vitest';
import {
  ARRIVAL_MS,
  arrivalOffsetOf,
  BLOCK_LEAD_MS,
  blockIntervalOf,
  blockSeenAt,
  expectedHeightOf,
  RING_AT_END,
  RING_MAX,
  ringProgressOf,
  timeLeftOf,
  timeLeftText,
  tipOf,
  type ChainTip,
} from './txTimer';

const tip: ChainTip = {
  height: 1_000,
  timestamp: 1_000_000_000,
  interval: 73_000,
};

describe('the pace between blocks', () => {
  it('is the middle gap of the last blocks, in any order', () => {
    expect(
      blockIntervalOf([0, 73_000, 140_000, 213_500, 286_000].reverse())
    ).toBe(72_750);
  });

  it('isn’t thrown by one slow block', () => {
    expect(blockIntervalOf([0, 73_000, 146_000, 400_000, 473_000])).toBe(
      73_000
    );
  });

  it('stays within bounds, and is unknown with fewer than two blocks', () => {
    expect(blockIntervalOf([0, 1_000, 2_000])).toBe(20_000);
    expect(blockIntervalOf([0, 3_600_000])).toBe(300_000);
    expect(blockIntervalOf([5])).toBeNull();
    expect(blockIntervalOf([5, 5])).toBeNull();
    expect(blockIntervalOf([NaN, 7])).toBeNull();
  });
});

describe('the last block', () => {
  it('is the highest of Core’s summaries, with the pace from all of them', () => {
    expect(
      tipOf([
        { height: 9, timestamp: 73_000 },
        { height: 10, timestamp: 146_000 },
        { height: 8, timestamp: 0 },
      ])
    ).toEqual({ height: 10, timestamp: 146_000, interval: 73_000 });
  });

  it('is unknown from anything else', () => {
    expect(tipOf({ error: 1 })).toBeNull();
    expect(tipOf([])).toBeNull();
    expect(tipOf([{ height: 10, timestamp: 146_000 }])).toBeNull();
    expect(
      tipOf([
        { height: 'x', timestamp: 0 },
        { height: 10, timestamp: 'y' },
      ])
    ).toBeNull();
  });
});

describe('the block a transaction is expected in', () => {
  const lead = BLOCK_LEAD_MS;
  const next = tip.timestamp + tip.interval;

  it('is the next one when the node had it early enough', () => {
    expect(expectedHeightOf(tip, next - lead, ARRIVAL_MS)).toBe(1_001);
    expect(expectedHeightOf(tip, tip.timestamp + 1, ARRIVAL_MS)).toBe(1_001);
  });

  it('is the one after when it came too close to the next', () => {
    expect(expectedHeightOf(tip, next - lead + 1, ARRIVAL_MS)).toBe(1_002);
    expect(expectedHeightOf(tip, next - 1, ARRIVAL_MS)).toBe(1_002);
  });

  it('is never the last block itself, nor one before it', () => {
    expect(expectedHeightOf(tip, tip.timestamp - 600_000, ARRIVAL_MS)).toBe(
      1_001
    );
  });

  it('goes by the chain’s clock when this PC’s is ahead of it', () => {
    // Blocks seen 30 s after their time: this PC's clock is 28 s ahead.
    const offset = 30_000;
    expect(expectedHeightOf(tip, next - lead + 20_000, offset)).toBe(1_001);
    expect(expectedHeightOf(tip, next - lead + 20_000, ARRIVAL_MS)).toBe(1_002);
  });

  it('is seen when due, plus how late blocks are seen', () => {
    expect(blockSeenAt(tip, 1_002, 2_000)).toBe(
      tip.timestamp + 2 * tip.interval + 2_000
    );
    // A block already passed is in the past.
    expect(blockSeenAt(tip, 999, 0)).toBe(tip.timestamp - tip.interval);
  });
});

describe('how late blocks are seen', () => {
  it('is the least of the arrivals seen, else a guess', () => {
    expect(arrivalOffsetOf([])).toBe(ARRIVAL_MS);
    expect(arrivalOffsetOf([1_000, 9_000, 2_000])).toBe(1_000);
    expect(arrivalOffsetOf([31_000, 400_000])).toBe(31_000);
    expect(arrivalOffsetOf([NaN])).toBe(ARRIVAL_MS);
  });
});

describe('the ring', () => {
  const run = { startAt: 0, endAt: 60_000, interval: 73_000 };

  it('fills evenly to near full when the last block is due', () => {
    expect(ringProgressOf(run, 0)).toBe(0);
    expect(ringProgressOf(run, 30_000)).toBeCloseTo(RING_AT_END / 2);
    expect(ringProgressOf(run, 60_000)).toBeCloseTo(RING_AT_END);
  });

  it('goes on slowly when late, never full and never back', () => {
    let last = ringProgressOf(run, 60_000);
    for (const late of [1_000, 30_000, 73_000, 600_000]) {
      const progress = ringProgressOf(run, 60_000 + late);
      expect(progress).toBeGreaterThan(last);
      expect(progress).toBeLessThan(RING_MAX);
      last = progress;
    }
    expect(ringProgressOf(run, 60_000 + 86_400_000)).toBeLessThanOrEqual(
      RING_MAX
    );
  });

  it('is never below empty, and late from the start when the block is past', () => {
    expect(ringProgressOf(run, -5_000)).toBe(0);
    expect(
      ringProgressOf(
        { startAt: 10_000, endAt: 5_000, interval: 73_000 },
        10_000
      )
    ).toBeGreaterThan(RING_AT_END);
  });
});

describe('the time left', () => {
  it('goes in 5 s steps under 100 s, whole minutes after, and is due at 0', () => {
    expect(timeLeftOf(65_000)).toEqual({ unit: 'second', value: 65 });
    expect(timeLeftOf(61_000)).toEqual({ unit: 'second', value: 65 });
    expect(timeLeftOf(1_000)).toEqual({ unit: 'second', value: 5 });
    expect(timeLeftOf(99_000)).toEqual({ unit: 'second', value: 100 });
    expect(timeLeftOf(100_000)).toEqual({ unit: 'minute', value: 2 });
    expect(timeLeftOf(146_000)).toEqual({ unit: 'minute', value: 2 });
    expect(timeLeftOf(0)).toBeNull();
    expect(timeLeftOf(-1)).toBeNull();
    expect(timeLeftOf(NaN)).toBeNull();
  });

  it('is said in the reader’s language', () => {
    expect(timeLeftText({ unit: 'second', value: 45 }, 'en')).toBe('45 sec');
    expect(timeLeftText({ unit: 'minute', value: 2 }, 'en')).toBe('2 min');
    expect(timeLeftText({ unit: 'second', value: 45 }, 'de')).toMatch(/^45/);
    expect(
      timeLeftText({ unit: 'second', value: 45 }, 'not a language')
    ).toMatch(/45/);
  });
});
