import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MessageQueueProvider,
  useMessageQueue,
} from '../../messaging/MessageQueueContext';
import { guardQueuedMessageParts } from './queuedMessageParts';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('guardQueuedMessageParts', () => {
  // Runs the parts through the real message queue, as ChatDirect does.
  const queueParts = (
    sends: Array<() => Promise<unknown>>,
    keepUnsent: ((fromIndex: number) => void) | null
  ) => {
    const { result } = renderHook(() => useMessageQueue(), {
      wrapper: MessageQueueProvider,
    });
    const guarded = guardQueuedMessageParts(sends, keepUnsent);
    act(() => {
      guarded.forEach(({ send, onAbandoned }, index) =>
        result.current.addToQueue(
          send,
          { message: { specialId: `part-${index}`, text: `part ${index}` } },
          'chat-direct',
          'peer',
          onAbandoned
        )
      );
    });
    return result;
  };
  const rowStatuses = (queueChats: Record<string, any[]>) =>
    Object.fromEntries(
      (queueChats.peer || []).map((row) => [row.message.specialId, row.status])
    );

  it('sends every part in order when each goes through', async () => {
    const order: number[] = [];
    const sends = [0, 1, 2].map((index) =>
      vi.fn(async () => {
        order.push(index);
        return { clearQueueOnSuccess: true };
      })
    );
    const keepUnsent = vi.fn();

    const queue = queueParts(sends, keepUnsent);

    await waitFor(() => expect(order).toEqual([0, 1, 2]));
    await waitFor(() => expect(queue.current.queueChats.peer).toBeUndefined());
    expect(keepUnsent).not.toHaveBeenCalled();
  });

  it('keeps sending after a part that went through on a retry', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    let failures = 1;
    const sends = [0, 1, 2].map((index) =>
      vi.fn(async () => {
        if (index === 1 && failures-- > 0) throw new Error('offline');
        return { clearQueueOnSuccess: true };
      })
    );
    const keepUnsent = vi.fn();

    queueParts(sends, keepUnsent);

    await waitFor(() => expect(sends[2]).toHaveBeenCalledTimes(1), {
      timeout: 3000,
    });
    expect(sends[1]).toHaveBeenCalledTimes(2);
    expect(keepUnsent).not.toHaveBeenCalled();
  });

  it('leaves no gap: after a part the queue gave up on, the rest is kept, not sent', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const sends = [0, 1, 2, 3].map((index) =>
      vi.fn(async () => {
        if (index === 1) throw new Error('offline');
        return {};
      })
    );
    const keepUnsent = vi.fn();

    const queue = queueParts(sends, keepUnsent);

    await waitFor(() => expect(keepUnsent).toHaveBeenCalled(), {
      timeout: 4000,
    });
    await waitFor(() =>
      expect(rowStatuses(queue.current.queueChats)).toEqual({
        'part-0': 'sending',
        'part-1': 'failed-permanent',
      })
    );
    expect(keepUnsent).toHaveBeenCalledExactlyOnceWith(1);
    // The queue tried the failed part three times, then dropped the rest.
    expect(sends.map((send) => send.mock.calls.length)).toEqual([1, 3, 0, 0]);
  });

  it('keeps the last part once the queue gives up on it', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const sends = [0, 1].map((index) =>
      vi.fn(async () => {
        if (index === 1) throw new Error('offline');
        return {};
      })
    );
    const keepUnsent = vi.fn();

    const queue = queueParts(sends, keepUnsent);

    await waitFor(() => expect(keepUnsent).toHaveBeenCalled(), {
      timeout: 4000,
    });
    expect(keepUnsent).toHaveBeenCalledExactlyOnceWith(1);
    expect(sends.map((send) => send.mock.calls.length)).toEqual([1, 3]);
    await waitFor(() =>
      expect(rowStatuses(queue.current.queueChats)).toEqual({
        'part-0': 'sending',
        'part-1': 'failed-permanent',
      })
    );
  });

  describe('when the queue is cleared (sign-out)', () => {
    it('keeps what did not go out once the part still out went through', async () => {
      let release!: () => void;
      const held = new Promise<void>((done) => {
        release = done;
      });
      const sends = [0, 1, 2].map((index) =>
        vi.fn(async () => {
          if (index === 0) await held;
          return {};
        })
      );
      const keepUnsent = vi.fn();
      const queue = queueParts(sends, keepUnsent);
      await waitFor(() => expect(sends[0]).toHaveBeenCalledTimes(1));

      act(() => {
        queue.current.clearStatesMessageQueueProvider();
      });
      expect(keepUnsent).not.toHaveBeenCalled();
      await act(async () => {
        release();
      });

      await waitFor(() =>
        expect(keepUnsent).toHaveBeenCalledExactlyOnceWith(1)
      );
      expect(sends.map((send) => send.mock.calls.length)).toEqual([1, 0, 0]);
    });

    it('keeps the part that was waiting to be tried again, and the rest', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const sends = [0, 1].map((index) =>
        vi.fn(async () => {
          if (index === 0) throw new Error('offline');
          return {};
        })
      );
      const keepUnsent = vi.fn();
      const queue = queueParts(sends, keepUnsent);
      await waitFor(() =>
        expect(rowStatuses(queue.current.queueChats)).toEqual({
          'part-0': 'failed',
          'part-1': 'pending',
        })
      );

      act(() => {
        queue.current.clearStatesMessageQueueProvider();
      });

      expect(keepUnsent).toHaveBeenCalledExactlyOnceWith(0);
      // Not tried again once the wait between attempts is over.
      await act(async () => {
        await new Promise((done) => setTimeout(done, 1000));
      });
      expect(sends.map((send) => send.mock.calls.length)).toEqual([1, 0]);
      expect(keepUnsent).toHaveBeenCalledTimes(1);
    });
  });

  it('leaves a message that was not split as it is', () => {
    const send = vi.fn(async () => ({}));
    expect(guardQueuedMessageParts([send], null)).toEqual([{ send }]);
  });
});
