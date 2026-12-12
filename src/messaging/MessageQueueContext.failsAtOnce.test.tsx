import { renderHook, waitFor } from '@testing-library/react';
import * as React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MessageQueueProvider, useMessageQueue } from './MessageQueueContext';

/** Where the test stops a send that would otherwise be tried without end. */
const CAP = 50;

const renderQueue = () =>
  renderHook(() => useMessageQueue(), {
    wrapper: ({ children }) =>
      React.createElement(MessageQueueProvider, null, children),
  });

/**
 * A send that fails without leaving the microtask queue (as one that is
 * refused before any IPC), counting its tries, and those made before a 0 ms
 * timer set before it was queued could run.
 */
const failingAtOnce = () => {
  const watch = { calls: 0, callsBeforeTimer: 0, timerRan: false };
  setTimeout(() => {
    watch.timerRan = true;
  }, 0);
  const send = async () => {
    watch.calls += 1;
    if (!watch.timerRan) watch.callsBeforeTimer += 1;
    if (watch.calls > CAP) return { clearQueueOnSuccess: true };
    throw new Error('refused');
  };
  return { watch, send };
};

const message = (text: string) => ({ message: { text, specialId: text } });

afterEach(() => {
  vi.restoreAllMocks();
});

describe('MessageQueueProvider', () => {
  it('tries a send that fails at once three times, letting the window run between tries, then marks it failed', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const queue = renderQueue();
    const { watch, send } = failingAtOnce();
    queue.result.current.addToQueue(send, message('one'), 'chat', 'g:1');
    await waitFor(
      () =>
        expect(queue.result.current.queueChats['g:1']?.[0]?.status).toBe(
          'failed-permanent'
        ),
      { timeout: 5000 }
    );
    expect(watch.callsBeforeTimer).toBe(1);
    expect(watch.calls).toBe(3);
    expect(queue.result.current.queueChats['g:1'][0].retries).toBe(2);
  });

  it('sends the next message once the one before it gave up, and only once', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const queue = renderQueue();
    const { watch, send } = failingAtOnce();
    const next = vi.fn(async () => ({ clearQueueOnSuccess: true }));
    queue.result.current.addToQueue(send, message('one'), 'chat', 'g:1');
    queue.result.current.addToQueue(next, message('two'), 'chat', 'g:1');
    await waitFor(() => expect(next).toHaveBeenCalledTimes(1), {
      timeout: 5000,
    });
    await waitFor(() =>
      expect(
        queue.result.current.queueChats['g:1']?.map((chat) => chat.status)
      ).toEqual(['failed-permanent'])
    );
    expect(watch.calls).toBe(3);
    expect(next).toHaveBeenCalledTimes(1);
  });
});
