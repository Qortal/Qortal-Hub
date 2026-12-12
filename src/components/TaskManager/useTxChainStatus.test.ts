import { act, renderHook } from '@testing-library/react';
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
} from 'vitest';

vi.mock('../../utils/globalApi', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../utils/globalApi')>()),
  getBaseApiReact: () => 'http://node.test',
}));

import { ARRIVAL_MS } from './txTimer';
import {
  CHAIN_READ_TIMEOUT_MS,
  CHAIN_STATUS_INTERVAL_MS,
  TIP_POLL_MS,
  TIP_POLL_SLOW_AFTER_MS,
  TIP_POLL_SLOW_MS,
  TIP_POLL_STOP_AFTER_MS,
  useTxChainStatus,
  type ChainMode,
} from './useTxChainStatus';

/** The chain's clock, this far behind this PC's. */
const BEHIND = 30_000;
const INTERVAL = 73_000;

let height: number;
/** The time of the last block, by the chain's clock. */
let tipTime: number;
type Fetch = (input: string, init?: RequestInit) => Promise<Response>;
let fetchMock: Mock<Fetch>;

const heightReads = () =>
  fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/blocks/height'))
    .length;

/** A new block, made now by the chain's clock. */
const newBlock = (count = 1) => {
  height += count;
  tipTime = Date.now() - BEHIND;
};

beforeEach(() => {
  vi.useFakeTimers();
  height = 500;
  tipTime = Date.now() - BEHIND - 10_000;
  fetchMock = vi.fn<Fetch>(async (input) => {
    const url = new URL(String(input));
    if (url.pathname === '/blocks/height') return new Response(String(height));
    if (url.pathname === '/blocks/summaries') {
      const blocks = [];
      const end = Math.min(Number(url.searchParams.get('end')), height + 1);
      for (let at = Number(url.searchParams.get('start')); at < end; at++)
        blocks.push({
          height: at,
          timestamp: tipTime - (height - at) * INTERVAL,
        });
      return new Response(JSON.stringify(blocks));
    }
    return new Response('{}');
  });
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const watch = (mode: ChainMode = 'watch') =>
  renderHook(({ mode }) => useTxChainStatus([], mode), {
    initialProps: { mode },
  });

const pass = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });

describe('how late Hub sees a block', () => {
  it('is guessed until a new block is seen, then measured by this PC’s clock', async () => {
    const { result } = watch();
    await pass(0);
    expect(result.current.tip).toEqual({
      height: 500,
      timestamp: tipTime,
      interval: INTERVAL,
    });
    // The block already there when Hub looked says nothing of when it came.
    expect(result.current.offset).toBe(ARRIVAL_MS);

    await pass(40_000);
    newBlock();
    await pass(2_000);
    expect(result.current.tip?.height).toBe(501);
    // Seen 2 s after it was made, on a clock 30 s ahead.
    expect(result.current.offset).toBe(BEHIND + 2_000);
  });

  it('isn’t measured on a node catching up, a block every few seconds', async () => {
    // The node is 10 minutes behind the chain.
    tipTime = Date.now() - BEHIND - 600_000;
    const { result } = watch();
    await pass(40_000);
    for (let block = 0; block < 4; block++) {
      // Made a block's time apart, received seconds apart.
      height += 1;
      tipTime += INTERVAL;
      await pass(TIP_POLL_MS);
    }
    expect(result.current.tip?.height).toBe(504);
    expect(result.current.offset).toBe(ARRIVAL_MS);
  });

  it('isn’t measured from the slow looks after ten minutes', async () => {
    const { result } = watch();
    await pass(TIP_POLL_SLOW_AFTER_MS + TIP_POLL_SLOW_MS * 2);
    newBlock();
    await pass(TIP_POLL_SLOW_MS);
    expect(result.current.tip?.height).toBe(501);
    expect(result.current.offset).toBe(ARRIVAL_MS);
  });

  it('is at most how old the last block read is, before any is seen arriving', async () => {
    // This PC's clock is 5 min behind the chain's.
    tipTime = Date.now() + 300_000 - 10_000;
    const { result } = watch();
    await pass(0);
    expect(result.current.offset).toBe(-290_000);
  });

  it('isn’t measured on two blocks at once, nor after a long look away', async () => {
    const { result, rerender } = watch();
    await pass(40_000);
    newBlock(2);
    await pass(TIP_POLL_MS);
    expect(result.current.tip?.height).toBe(502);
    expect(result.current.offset).toBe(ARRIVAL_MS);

    // Nothing read for a while, then a block.
    rerender({ mode: 'off' });
    await pass(60_000);
    newBlock();
    rerender({ mode: 'watch' });
    await pass(0);
    expect(result.current.tip?.height).toBe(503);
    expect(result.current.offset).toBe(ARRIVAL_MS);
  });
});

describe('asking the height', () => {
  it('goes on every few seconds while watched, and stops when off', async () => {
    const { rerender } = watch();
    await pass(0);
    const first = heightReads();
    await pass(TIP_POLL_MS * 10);
    expect(heightReads()).toBe(first + 10);

    rerender({ mode: 'off' });
    const off = heightReads();
    await pass(TIP_POLL_MS * 10);
    expect(heightReads()).toBe(off);
  });

  it('stops after an hour with the same ones on their way and the window closed', async () => {
    watch();
    await pass(TIP_POLL_STOP_AFTER_MS + TIP_POLL_SLOW_MS);
    const stopped = heightReads();
    await pass(TIP_POLL_SLOW_MS * 10);
    expect(heightReads()).toBe(stopped);
  });

  it('isn’t held up by a block read the node doesn’t answer', async () => {
    const hang = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) =>
      String(input).includes('/blocks/summaries')
        ? new Promise<Response>((_resolve, reject) =>
            init?.signal?.addEventListener('abort', () =>
              reject(new DOMException('aborted', 'AbortError'))
            )
          )
        : hang(input, init)
    );
    const { result } = watch();
    await pass(0);
    const first = heightReads();
    newBlock();
    await pass(TIP_POLL_MS * 3);
    expect(heightReads()).toBe(first + 3);
    expect(result.current.height).toBe(501);
    expect(result.current.tip).toBeNull();
    // Given up after a while, and asked again on the next block.
    fetchMock.mockImplementation(hang);
    await pass(CHAIN_READ_TIMEOUT_MS);
    newBlock();
    await pass(TIP_POLL_MS);
    expect(result.current.tip?.height).toBe(502);
  });

  it('slows down when the same ones stay on their way for long, but not with the window open', async () => {
    const { rerender } = watch();
    await pass(TIP_POLL_SLOW_AFTER_MS + TIP_POLL_MS);
    const slow = heightReads();
    await pass(TIP_POLL_SLOW_MS * 3);
    expect(heightReads() - slow).toBe(3);

    rerender({ mode: 'open' });
    await pass(TIP_POLL_SLOW_MS);
    const open = heightReads();
    await pass(TIP_POLL_MS * 4);
    expect(heightReads() - open).toBe(4);
  });
});

describe('reading a transaction', () => {
  const SIG = '5'.repeat(88);
  /** The node's copy of it; null: the node never answers a read of it. */
  let tx: Record<string, unknown> | null;
  const txReads = () =>
    fetchMock.mock.calls.filter(([url]) =>
      String(url).includes('/transactions/signature/')
    ).length;

  beforeEach(() => {
    tx = null;
    const chain = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => {
      if (!String(input).includes('/transactions/signature/'))
        return chain(input, init);
      if (tx) return new Response(JSON.stringify(tx));
      return new Promise<Response>((_resolve, reject) =>
        init?.signal?.addEventListener('abort', () =>
          reject(new DOMException('aborted', 'AbortError'))
        )
      );
    });
  });

  const read = (mode: ChainMode) =>
    renderHook(() => useTxChainStatus([SIG], mode));

  it('drops a read the node doesn’t answer, and asks again on the next round', async () => {
    const { result } = read('open');
    await pass(0);
    expect(txReads()).toBe(1);
    // Still under way: the next round doesn't ask again.
    await pass(CHAIN_STATUS_INTERVAL_MS);
    expect(txReads()).toBe(1);
    expect(result.current.reads[SIG]).toBeUndefined();
    // Dropped, as a failed read…
    await pass(CHAIN_READ_TIMEOUT_MS - CHAIN_STATUS_INTERVAL_MS);
    expect(result.current.reads[SIG]).toEqual({ state: 'failed' });
    // …and asked again on the next round.
    tx = { signature: SIG, blockHeight: 499 };
    await pass(CHAIN_STATUS_INTERVAL_MS);
    expect(txReads()).toBe(2);
    expect(result.current.reads[SIG]).toEqual({ state: 'found', tx });
  });

  it('reads one again on a new block once a read the node doesn’t answer is dropped', async () => {
    // Waiting for a block.
    tx = { signature: SIG };
    const { result } = read('watch');
    await pass(0);
    expect(result.current.reads[SIG]).toEqual({ state: 'found', tx });
    // A new block: that read of it never gets an answer.
    tx = null;
    newBlock();
    await pass(TIP_POLL_MS);
    expect(txReads()).toBe(2);
    // In the block after: read, the stalled read having been dropped.
    tx = { signature: SIG, blockHeight: 502 };
    await pass(CHAIN_READ_TIMEOUT_MS);
    newBlock();
    await pass(TIP_POLL_MS);
    expect(txReads()).toBe(3);
    expect(result.current.reads[SIG]).toEqual({ state: 'found', tx });
  });

  it('cuts a read short once it is unmounted, leaving nothing to run later', async () => {
    const { unmount } = read('open');
    await pass(0);
    expect(txReads()).toBe(1);
    const [, init] = fetchMock.mock.calls.find(([url]) =>
      String(url).includes('/transactions/signature/')
    )!;
    unmount();
    await pass(0);
    expect(init?.signal?.aborted).toBe(true);
    // Not even the read's time limit.
    expect(vi.getTimerCount()).toBe(0);
    await pass(CHAIN_READ_TIMEOUT_MS * 2);
    expect(txReads()).toBe(1);
  });
});
