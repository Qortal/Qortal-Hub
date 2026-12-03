import type { TFunction } from 'i18next';

const cap = { postProcess: 'capitalizeFirstChar' } as const;

/** Reads a chat image from its URL (a resource, blob or data URL). */
export const readChatImageBlob = async (
  src: string,
  t: TFunction
): Promise<Blob> => {
  const response = await fetch(src);
  if (!response.ok)
    throw new Error(t('reticulum:image_viewer.read_failed', cap));
  return response.blob();
};

/**
 * The clipboard takes images as PNG only, so any other type is drawn on a
 * canvas and read back as PNG.
 */
export const toClipboardPng = async (
  blob: Blob,
  t: TFunction
): Promise<Blob> => {
  if (blob.type === 'image/png') return blob;
  const bitmap = await createImageBitmap(blob);
  try {
    const canvas = document.createElement('canvas');
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const context = canvas.getContext('2d');
    if (!context)
      throw new Error(t('reticulum:image_viewer.prepare_failed', cap));
    context.drawImage(bitmap, 0, 0);
    const pngBlob = await new Promise<Blob | null>((resolve) => {
      canvas.toBlob(resolve, 'image/png');
    });
    if (!pngBlob)
      throw new Error(t('reticulum:image_viewer.prepare_failed', cap));
    return pngBlob;
  } finally {
    bitmap.close();
  }
};

// Every copy takes the next number. An image copy takes a moment (the address,
// the read, the PNG), so it writes only while its number is still the latest:
// whatever the user copied meanwhile stays on the clipboard.
let latestClipboardCopy = 0;

const hasSelectedText = (target: EventTarget | null): boolean => {
  const field = target as Partial<HTMLInputElement> | null;
  if (
    typeof field?.selectionStart === 'number' &&
    typeof field.selectionEnd === 'number' &&
    field.selectionStart !== field.selectionEnd
  ) {
    return true;
  }
  return (window.getSelection?.()?.toString() ?? '') !== '';
};

/** Marks a copy made in Hub, so an image copy still being read gives way. */
export const noteClipboardCopy = (): number => {
  latestClipboardCopy += 1;
  return latestClipboardCopy;
};

/**
 * Puts the image at `src` on the clipboard as a PNG. Used by the image viewer
 * and by a chat message's right-click menu, so both copy the same way. `src`
 * may be a function that finds the image's address first. Resolves to true
 * once the image is on the clipboard, and to false, writing nothing, when
 * another copy was made meanwhile (another image, Copy Message, or a copy with
 * the keyboard or the Edit menu). Throws when the clipboard can't take images
 * or the image can't be read.
 */
export const copyChatImageToClipboard = async (
  src: string | (() => Promise<string | null>),
  t: TFunction
): Promise<boolean> => {
  if (!navigator.clipboard?.write || typeof ClipboardItem === 'undefined') {
    throw new Error(t('reticulum:image_viewer.clipboard_unavailable', cap));
  }
  const copy = noteClipboardCopy();
  const isLatestCopy = () => copy === latestClipboardCopy;
  // Only a copy that puts something on the clipboard counts: one with text
  // selected, or one a handler filled (it sets data or prevents the default).
  // An empty Ctrl+C leaves the clipboard as it was.
  const onCopyWithSelection = (event: Event) => {
    if (hasSelectedText(event.target)) noteClipboardCopy();
  };
  const onCopyHandled = (event: Event) => {
    const data = (event as ClipboardEvent).clipboardData;
    if (event.defaultPrevented || (data && data.types.length > 0)) {
      noteClipboardCopy();
    }
  };
  document.addEventListener('copy', onCopyWithSelection, true);
  document.addEventListener('cut', onCopyWithSelection, true);
  window.addEventListener('copy', onCopyHandled);
  window.addEventListener('cut', onCopyHandled);
  try {
    const imageSrc = typeof src === 'string' ? src : await src();
    if (!isLatestCopy()) return false;
    if (!imageSrc)
      throw new Error(t('reticulum:image_viewer.read_failed', cap));
    const blob = await readChatImageBlob(imageSrc, t);
    const imageBlob = await toClipboardPng(blob, t);
    if (!isLatestCopy()) return false;
    await navigator.clipboard.write([
      new ClipboardItem({
        'image/png': imageBlob,
      }),
    ]);
    return true;
  } finally {
    document.removeEventListener('copy', onCopyWithSelection, true);
    document.removeEventListener('cut', onCopyWithSelection, true);
    window.removeEventListener('copy', onCopyHandled);
    window.removeEventListener('cut', onCopyHandled);
  }
};
