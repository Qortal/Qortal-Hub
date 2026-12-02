/**
 * Wraps the queue functions of one send's parts (utils/chat/splitLongMessage).
 * The message queue runs them in order and moves on when it gives up on one,
 * so a part that finds an earlier part unsent drops itself (and the rows of
 * the rest) instead of leaving a hole in the text, and the first to do so
 * hands the index of the first unsent part to `keepUnsent`. The single part
 * of a message that was not split goes through unchanged.
 *
 * A part after the gap returns success rather than throwing, so the queue
 * neither retries it nor shows it as failed.
 */
export const guardQueuedMessageParts = (
  sends: Array<() => Promise<unknown>>,
  keepUnsent: (fromIndex: number) => void
): Array<() => Promise<unknown>> => {
  let sent = 0;
  let stopped = false;
  return sends.map((send, index) => async () => {
    if (index > sent) {
      if (!stopped) {
        stopped = true;
        keepUnsent(sent);
      }
      return { success: true, clearQueueOnSuccess: true };
    }
    const result = await send();
    sent = index + 1;
    return result;
  });
};
