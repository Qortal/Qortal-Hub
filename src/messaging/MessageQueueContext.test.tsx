import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MessageQueueProvider, useMessageQueue } from './MessageQueueContext';

const renderQueue = () =>
  renderHook(() => useMessageQueue(), { wrapper: MessageQueueProvider });

const queue = (
  result: ReturnType<typeof renderQueue>['result'],
  send: () => Promise<unknown>,
  specialId: string,
  groupDirectId = 'g1',
  onAbandoned?: () => void
) => {
  act(() => {
    result.current.addToQueue(
      send,
      { message: { specialId, text: specialId } },
      'chat',
      groupDirectId,
      onAbandoned
    );
  });
};

const rowsOf = (
  result: ReturnType<typeof renderQueue>['result'],
  groupDirectId = 'g1'
) =>
  Object.fromEntries(
    (result.current.queueChats[groupDirectId] || []).map((row) => [
      row.message.specialId,
      { status: row.status, retries: row.retries },
    ])
  );

// A send that fails as a network call does: some time after it was made.
const failingLater = () =>
  vi.fn(async () => {
    await new Promise((resolve) => setTimeout(resolve, 5));
    throw new Error('offline');
  });

describe('MessageQueueProvider retries', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('tries a failing message three times, then still sends the next one', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const failing = failingLater();
    const next = vi.fn(async () => ({ clearQueueOnSuccess: true }));
    const { result } = renderQueue();

    queue(result, failing, 'first');
    queue(result, next, 'second');

    await waitFor(() => expect(next).toHaveBeenCalledTimes(1), {
      timeout: 4000,
    });
    expect(failing).toHaveBeenCalledTimes(3);
    await waitFor(() =>
      expect(rowsOf(result)).toEqual({
        first: { status: 'failed-permanent', retries: 2 },
      })
    );
  });

  it('sends every message queued behind one that keeps failing', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const failing = failingLater();
    // Sends that take a while, as network calls do.
    const slowSend = () =>
      vi.fn(async () => {
        await new Promise((resolve) => setTimeout(resolve, 40));
        return { clearQueueOnSuccess: true };
      });
    const second = slowSend();
    const third = slowSend();
    const { result } = renderQueue();

    queue(result, failing, 'first');
    queue(result, second, 'second');
    queue(result, third, 'third');

    await waitFor(() => expect(third).toHaveBeenCalledTimes(1), {
      timeout: 4000,
    });
    expect(failing).toHaveBeenCalledTimes(3);
    expect(second).toHaveBeenCalledTimes(1);
  });

  it('gives up on a message that fails at once, without spinning', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const failing = vi.fn(async () => {
      throw new Error('refused');
    });
    const next = vi.fn(async () => ({ clearQueueOnSuccess: true }));
    const { result } = renderQueue();

    queue(result, failing, 'first');
    queue(result, next, 'second');

    await waitFor(() => expect(next).toHaveBeenCalledTimes(1), {
      timeout: 4000,
    });
    expect(failing).toHaveBeenCalledTimes(3);
  });

  it('waits between the attempts of one message', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const failing = vi.fn(async () => {
      throw new Error('refused');
    });
    const { result } = renderQueue();

    queue(result, failing, 'first');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(failing).toHaveBeenCalledTimes(1);
    expect(rowsOf(result)).toEqual({
      first: { status: 'failed', retries: 1 },
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(700);
    });
    expect(failing).toHaveBeenCalledTimes(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(failing).toHaveBeenCalledTimes(2);
  });

  it('sends a message that goes through on a retry, once', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    let failures = 1;
    const flaky = vi.fn(async () => {
      if (failures-- > 0) throw new Error('offline');
      return { clearQueueOnSuccess: true };
    });
    const { result } = renderQueue();

    queue(result, flaky, 'first');

    await waitFor(() => expect(result.current.queueChats.g1).toBeUndefined(), {
      timeout: 3000,
    });
    expect(flaky).toHaveBeenCalledTimes(2);
  });

  it('tells a message once it gives up on it', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const failing = failingLater();
    const failingAbandoned = vi.fn();
    const next = vi.fn(async () => ({ clearQueueOnSuccess: true }));
    const nextAbandoned = vi.fn();
    const { result } = renderQueue();

    queue(result, failing, 'first', 'g1', failingAbandoned);
    queue(result, next, 'second', 'g1', nextAbandoned);

    await waitFor(() => expect(next).toHaveBeenCalledTimes(1), {
      timeout: 4000,
    });
    expect(failing).toHaveBeenCalledTimes(3);
    expect(failingAbandoned).toHaveBeenCalledTimes(1);
    expect(failingAbandoned.mock.invocationCallOrder[0]).toBeLessThan(
      next.mock.invocationCallOrder[0]
    );
    expect(nextAbandoned).not.toHaveBeenCalled();
  });
});

// Group clears the queue at sign-out. A send that was already out finishes
// later, when the next account may have queued its own message.
describe('MessageQueueProvider after the queue is cleared', () => {
  const deferred = () => {
    let resolve!: (value: unknown) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<unknown>((done, fail) => {
      resolve = done;
      reject = fail;
    });
    return { promise, resolve, reject };
  };

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('sends a message queued after the clear when the send that was out goes through', async () => {
    const out = deferred();
    const first = vi.fn(() => out.promise);
    const next = vi.fn(async () => ({ clearQueueOnSuccess: true }));
    const { result } = renderQueue();

    queue(result, first, 'first', 'g-first');
    await waitFor(() => expect(first).toHaveBeenCalledTimes(1));
    act(() => {
      result.current.clearStatesMessageQueueProvider();
    });
    queue(result, next, 'next', 'g-next');
    await act(async () => {
      out.resolve({ clearQueueOnSuccess: true });
    });

    await waitFor(() => expect(next).toHaveBeenCalledTimes(1), {
      timeout: 3000,
    });
    expect(first).toHaveBeenCalledTimes(1);
  });

  it('sends a message queued after the clear when the send that was out is given up on', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const lastTry = deferred();
    let attempts = 0;
    const first = vi.fn(() => {
      attempts += 1;
      return attempts < 3
        ? new Promise((_, fail) =>
            setTimeout(() => fail(new Error('offline')), 5)
          )
        : lastTry.promise;
    });
    const next = vi.fn(async () => ({ clearQueueOnSuccess: true }));
    const { result } = renderQueue();

    queue(result, first, 'first', 'g-first');
    await waitFor(() => expect(first).toHaveBeenCalledTimes(3), {
      timeout: 4000,
    });
    act(() => {
      result.current.clearStatesMessageQueueProvider();
    });
    queue(result, next, 'next', 'g-next');
    await act(async () => {
      lastTry.reject(new Error('offline'));
    });

    await waitFor(() => expect(next).toHaveBeenCalledTimes(1), {
      timeout: 3000,
    });
    expect(first).toHaveBeenCalledTimes(3);
  });

  it('tells every message it drops, also the one still being sent', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const out = deferred();
    const first = vi.fn(() => out.promise);
    const second = vi.fn(async () => ({ clearQueueOnSuccess: true }));
    const dropped = [vi.fn(), vi.fn()];
    const { result } = renderQueue();

    queue(result, first, 'first', 'g1', dropped[0]);
    queue(result, second, 'second', 'g1', dropped[1]);
    await waitFor(() => expect(first).toHaveBeenCalledTimes(1));
    act(() => {
      result.current.clearStatesMessageQueueProvider();
    });

    expect(dropped[0]).toHaveBeenCalledTimes(1);
    expect(dropped[1]).toHaveBeenCalledTimes(1);
    await act(async () => {
      out.reject(new Error('offline'));
      await new Promise((done) => setTimeout(done, 1000));
    });
    // Neither is sent or tried again, nor told a second time.
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).not.toHaveBeenCalled();
    expect(dropped[0]).toHaveBeenCalledTimes(1);
  });

  it('starts a new session at each clear, and only then', async () => {
    const { result } = renderQueue();
    const started = result.current.queueSession();

    const send = vi.fn(async () => ({ clearQueueOnSuccess: true }));
    queue(result, send, 'm');
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(result.current.queueChats).toEqual({}));
    expect(result.current.queueSession()).toBe(started);

    act(() => {
      result.current.clearStatesMessageQueueProvider();
    });
    const afterClear = result.current.queueSession();
    expect(afterClear).not.toBe(started);

    act(() => {
      result.current.clearStatesMessageQueueProvider();
    });
    expect(result.current.queueSession()).not.toBe(afterClear);
  });
});
