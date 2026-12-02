/** One part of a send, as it goes to the message queue (addToQueue). */
export type QueuedMessagePart = {
  send: () => Promise<unknown>;
  /** For the queue: it gave up on this part and will not try it again. */
  onAbandoned?: () => void;
};

/**
 * Wraps the queue functions of one send's parts (utils/chat/splitLongMessage).
 * The message queue runs them in order and moves on when it gives up on one,
 * so the parts read as one message: once the queue gives up on a part, the
 * parts after it are not sent after the gap, and the index of that part, the
 * first unsent one, goes to `keepUnsent` once, so the rest of the text can be
 * sent again. This holds for the last part too.
 *
 * A part after the gap returns success rather than throwing, so the queue
 * neither retries it nor shows it as failed. Without `keepUnsent` (a message
 * that was not split) the sends go through unchanged.
 */
export const guardQueuedMessageParts = (
  sends: Array<() => Promise<unknown>>,
  keepUnsent: ((fromIndex: number) => void) | null
): QueuedMessagePart[] => {
  if (!keepUnsent) return sends.map((send) => ({ send }));
  let sent = 0;
  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    keepUnsent(sent);
  };
  return sends.map((send, index) => ({
    send: async () => {
      if (stopped || index > sent) {
        stop();
        return { success: true, clearQueueOnSuccess: true };
      }
      const result = await send();
      sent = index + 1;
      return result;
    },
    onAbandoned: stop,
  }));
};
