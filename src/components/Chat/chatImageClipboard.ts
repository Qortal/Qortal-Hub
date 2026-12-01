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

/**
 * Puts the image at `src` on the clipboard as a PNG. Used by the image viewer
 * and by a chat message's right-click menu, so both copy the same way. Throws
 * when the clipboard can't take images or the image can't be read.
 */
export const copyChatImageToClipboard = async (
  src: string,
  t: TFunction
): Promise<void> => {
  if (!navigator.clipboard?.write || typeof ClipboardItem === 'undefined') {
    throw new Error(t('reticulum:image_viewer.clipboard_unavailable', cap));
  }
  const blob = await readChatImageBlob(src, t);
  const imageBlob = await toClipboardPng(blob, t);
  await navigator.clipboard.write([
    new ClipboardItem({
      'image/png': imageBlob,
    }),
  ]);
};
