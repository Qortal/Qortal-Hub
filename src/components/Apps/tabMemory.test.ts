import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  memoryOfAnswer,
  readTabMemory,
  TAB_MEMORY_ANSWER_MS,
} from './tabMemory';

type Answer = (request: { requestId: number }) => unknown;

/**
 * A tab's webview, as Hub's page sees it: messages go to its page with
 * send(), and its page's preload answers with an ipc-message event.
 */
const fakeView = (answer: Answer | null = null) => {
  const view = new EventTarget() as EventTarget & {
    isConnected: boolean;
    send: ReturnType<typeof vi.fn>;
    listeners: () => number;
  };
  let listeners = 0;
  const add = view.addEventListener.bind(view);
  const remove = view.removeEventListener.bind(view);
  view.addEventListener = (...args: Parameters<typeof add>) => {
    listeners += 1;
    add(...args);
  };
  view.removeEventListener = (...args: Parameters<typeof remove>) => {
    listeners -= 1;
    remove(...args);
  };
  view.listeners = () => listeners;
  view.isConnected = true;
  view.send = vi.fn(async (channel: string, request) => {
    if (!answer) return;
    setTimeout(() => {
      const event = new Event('ipc-message');
      Object.assign(event, { channel, args: [answer(request)] });
      view.dispatchEvent(event);
    }, 10);
  });
  return view;
};

const figures = (request: { requestId: number }) => ({
  requestId: request.requestId,
  footprintKB: 164_044,
  heapUsedKB: 41_250,
});

describe('readTabMemory', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("gives the page's figures, asked on the memory channel", async () => {
    const view = fakeView(figures);

    const reading = readTabMemory(view);
    await vi.advanceTimersByTimeAsync(10);

    await expect(reading).resolves.toEqual({
      kind: 'measured',
      memory: { footprintKB: 164_044, heapUsedKB: 41_250 },
    });
    expect(view.send).toHaveBeenCalledWith('qapp:memory', {
      requestId: expect.any(Number),
    });
    expect(view.listeners()).toBe(0);
  });

  it('takes only the answer to its own request, on the memory channel', async () => {
    const view = fakeView((request) => ({
      ...figures(request),
      requestId: request.requestId + 1,
    }));

    const reading = readTabMemory(view);
    const { requestId } = view.send.mock.calls[0][1];
    const otherChannel = new Event('ipc-message');
    Object.assign(otherChannel, {
      channel: 'qapp:request',
      args: [figures({ requestId })],
    });
    view.dispatchEvent(otherChannel);
    await vi.advanceTimersByTimeAsync(TAB_MEMORY_ANSWER_MS);

    await expect(reading).resolves.toEqual({ kind: 'no-answer' });
    expect(view.listeners()).toBe(0);
  });

  it('says a page that does not answer in time is not answering', async () => {
    const view = fakeView(null);

    const reading = readTabMemory(view);
    await vi.advanceTimersByTimeAsync(TAB_MEMORY_ANSWER_MS - 1);
    let settled = false;
    void reading.then(() => (settled = true));
    await Promise.resolve();
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);

    await expect(reading).resolves.toEqual({ kind: 'no-answer' });
  });

  it('takes a page taken away before it answered as not loaded', async () => {
    const view = fakeView(null);

    const reading = readTabMemory(view);
    await vi.advanceTimersByTimeAsync(100);
    view.isConnected = false;
    await vi.advanceTimersByTimeAsync(TAB_MEMORY_ANSWER_MS);

    await expect(reading).resolves.toEqual({ kind: 'not-loaded' });
    expect(view.listeners()).toBe(0);
  });

  it('says there is no loaded page without one ready to ask', async () => {
    const detached = fakeView(figures);
    detached.isConnected = false;
    const loading = fakeView(figures);
    loading.send.mockImplementation(() => {
      throw new Error('The WebView must be attached to the DOM');
    });
    const failing = fakeView(figures);
    failing.send.mockRejectedValue(new Error('gone'));

    for (const view of [null, undefined, {}, detached, loading, failing]) {
      await expect(readTabMemory(view)).resolves.toEqual({
        kind: 'not-loaded',
      });
    }
    expect(loading.listeners()).toBe(0);
    expect(failing.listeners()).toBe(0);
  });

  it('has nothing to show for an answer without figures', async () => {
    const view = fakeView((request) => ({ requestId: request.requestId }));

    const reading = readTabMemory(view);
    await vi.advanceTimersByTimeAsync(10);

    await expect(reading).resolves.toEqual({ kind: 'unavailable' });
  });
});

describe('memoryOfAnswer', () => {
  it('keeps only figures a process can have', () => {
    expect(memoryOfAnswer({ footprintKB: 0, heapUsedKB: 0 })).toEqual({
      footprintKB: 0,
      heapUsedKB: 0,
    });
    for (const answer of [
      null,
      {},
      { footprintKB: 10 },
      { footprintKB: '10', heapUsedKB: 1 },
      { footprintKB: Number.NaN, heapUsedKB: 1 },
      { footprintKB: Number.POSITIVE_INFINITY, heapUsedKB: 1 },
      { footprintKB: -1, heapUsedKB: 1 },
      { footprintKB: 1024 ** 3 + 1, heapUsedKB: 1 },
    ]) {
      expect(memoryOfAnswer(answer)).toBeNull();
    }
  });
});
