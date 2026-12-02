/**
 * A conversation's unsent attachments wait in that conversation while another
 * one is open, like its draft text (utils/chatDrafts): switching the composer
 * to another channel or DM parks what it holds under the draft key it was
 * picked for and brings back what was parked for the key opened. They live as
 * long as the open chat; only the text is saved across restarts.
 */
export type ComposerAttachments<File, Image> = {
  /** Files and pictures picked for a Reticulum chat. */
  files: File[];
  /** Pictures picked for a legacy group chat. */
  images: Image[];
};

/** The parking key of a composer's conversation, account included. */
export const attachmentParkingKey = (
  target: { account: string; key: string } | null
): string | null => (target ? `${target.account}\n${target.key}` : null);

export function hasComposerAttachments<File, Image>(
  attachments: ComposerAttachments<File, Image>
): boolean {
  return attachments.files.length > 0 || attachments.images.length > 0;
}

/**
 * The composer moves from `fromKey` to `toKey`: `current` is parked under
 * `fromKey` (when it holds anything) and the attachments for `toKey` come
 * out of `parked`. Returns what the composer holds next.
 */
export function swapParkedAttachments<File, Image>(
  parked: Map<string, ComposerAttachments<File, Image>>,
  fromKey: string | null,
  toKey: string,
  current: ComposerAttachments<File, Image>
): ComposerAttachments<File, Image> {
  if (fromKey !== null && hasComposerAttachments(current)) {
    parked.set(fromKey, current);
  }
  const next = parked.get(toKey) ?? { files: [], images: [] };
  parked.delete(toKey);
  return next;
}

/**
 * The composer's conversation is gone and `toKey` took its place: what it
 * holds stays, after anything parked for `toKey`. Returns what the composer
 * holds next.
 */
export function withParkedAttachments<File, Image>(
  parked: Map<string, ComposerAttachments<File, Image>>,
  toKey: string,
  current: ComposerAttachments<File, Image>
): ComposerAttachments<File, Image> {
  const waiting = parked.get(toKey);
  parked.delete(toKey);
  if (!waiting) return current;
  return {
    files: [...waiting.files, ...current.files],
    images: [...waiting.images, ...current.images],
  };
}
