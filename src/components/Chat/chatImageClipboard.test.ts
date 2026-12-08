import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TFunction } from 'i18next';
import {
  copyChatImageToClipboard,
  noteClipboardCopy,
  readChatImageBlob,
  toClipboardPng,
} from './chatImageClipboard';

const t = ((key: string) => key) as unknown as TFunction;

class FakeClipboardItem {
  constructor(public items: Record<string, Blob>) {}
}

let written: FakeClipboardItem[][] = [];

beforeEach(() => {
  written = [];
  vi.stubGlobal('ClipboardItem', FakeClipboardItem);
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: {
      write: vi.fn(async (items: FakeClipboardItem[]) => {
        written.push(items);
      }),
    },
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const serve = (blob: Blob, ok = true) =>
  vi.spyOn(globalThis, 'fetch').mockResolvedValue({
    ok,
    blob: async () => blob,
  } as Response);

describe('copyChatImageToClipboard', () => {
  it('puts a PNG on the clipboard as it is', async () => {
    const png = new Blob(['png-bytes'], { type: 'image/png' });
    const fetchSpy = serve(png);

    await copyChatImageToClipboard('blob:chat-image', t);

    expect(fetchSpy).toHaveBeenCalledWith('blob:chat-image');
    expect(written).toHaveLength(1);
    expect(written[0][0].items['image/png']).toBe(png);
  });

  it('turns another image type into a PNG first', async () => {
    const webp = new Blob(['webp-bytes'], { type: 'image/webp' });
    const converted = new Blob(['converted'], { type: 'image/png' });
    serve(webp);
    const close = vi.fn();
    vi.stubGlobal(
      'createImageBitmap',
      vi.fn(async () => ({ width: 4, height: 3, close }))
    );
    const drawImage = vi.fn();
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      drawImage,
    } as unknown as CanvasRenderingContext2D);
    vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation(
      function (callback: BlobCallback, type?: string) {
        expect(type).toBe('image/png');
        expect(this.width).toBe(4);
        expect(this.height).toBe(3);
        callback(converted);
      }
    );

    await copyChatImageToClipboard('blob:chat-image', t);

    expect(drawImage).toHaveBeenCalledTimes(1);
    expect(written[0][0].items['image/png']).toBe(converted);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('refuses before reading anything when the clipboard takes no images', async () => {
    vi.stubGlobal('ClipboardItem', undefined);
    const fetchSpy = serve(new Blob(['x'], { type: 'image/png' }));

    await expect(
      copyChatImageToClipboard('blob:chat-image', t)
    ).rejects.toThrow('reticulum:image_viewer.clipboard_unavailable');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('writes nothing when the image cannot be read', async () => {
    serve(new Blob(['x'], { type: 'image/png' }), false);

    await expect(
      copyChatImageToClipboard('blob:chat-image', t)
    ).rejects.toThrow('reticulum:image_viewer.read_failed');
    expect(written).toHaveLength(0);
  });

  it('leaves a later image copy on the clipboard when the first one is still being read', async () => {
    const first = new Blob(['first'], { type: 'image/png' });
    const second = new Blob(['second'], { type: 'image/png' });
    let finishFirstRead: (value: Response) => void = () => {};
    vi.spyOn(globalThis, 'fetch')
      .mockImplementationOnce(
        () =>
          new Promise<Response>((resolve) => {
            finishFirstRead = resolve;
          })
      )
      .mockResolvedValueOnce({
        ok: true,
        blob: async () => second,
      } as Response);

    const firstCopy = copyChatImageToClipboard('blob:first-image', t);
    await expect(
      copyChatImageToClipboard('blob:second-image', t)
    ).resolves.toBe(true);
    finishFirstRead({ ok: true, blob: async () => first } as Response);

    await expect(firstCopy).resolves.toBe(false);
    expect(written).toHaveLength(1);
    expect(written[0][0].items['image/png']).toBe(second);
  });

  it('leaves text copied with the keyboard meanwhile on the clipboard', async () => {
    let finishRead: (value: Response) => void = () => {};
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          finishRead = resolve;
        })
    );

    const copy = copyChatImageToClipboard('blob:chat-image', t);
    const handle = (event: Event) => event.preventDefault();
    document.addEventListener('copy', handle);
    document.dispatchEvent(
      new Event('copy', { bubbles: true, cancelable: true })
    );
    document.removeEventListener('copy', handle);
    finishRead({
      ok: true,
      blob: async () => new Blob(['png'], { type: 'image/png' }),
    } as Response);

    await expect(copy).resolves.toBe(false);
    expect(written).toHaveLength(0);
  });

  it('leaves another copy made while the address is found on the clipboard', async () => {
    const fetchSpy = serve(new Blob(['png'], { type: 'image/png' }));
    let answerAddress: (value: string | null) => void = () => {};

    const copy = copyChatImageToClipboard(
      () =>
        new Promise<string | null>((resolve) => {
          answerAddress = resolve;
        }),
      t
    );
    noteClipboardCopy();
    answerAddress('blob:chat-image');

    await expect(copy).resolves.toBe(false);
    expect(written).toHaveLength(0);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('writes nothing when no address comes back', async () => {
    const fetchSpy = serve(new Blob(['png'], { type: 'image/png' }));

    await expect(copyChatImageToClipboard(async () => null, t)).rejects.toThrow(
      'reticulum:image_viewer.read_failed'
    );
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(written).toHaveLength(0);
  });
});

describe('toClipboardPng', () => {
  it('fails, and frees the bitmap, when the canvas gives no PNG', async () => {
    const close = vi.fn();
    vi.stubGlobal(
      'createImageBitmap',
      vi.fn(async () => ({ width: 2, height: 2, close }))
    );
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      drawImage: vi.fn(),
    } as unknown as CanvasRenderingContext2D);
    vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation(
      (callback: BlobCallback) => callback(null)
    );

    await expect(
      toClipboardPng(new Blob(['x'], { type: 'image/jpeg' }), t)
    ).rejects.toThrow('reticulum:image_viewer.prepare_failed');
    expect(close).toHaveBeenCalledTimes(1);
  });
});

describe('readChatImageBlob', () => {
  it('returns the image it read', async () => {
    const gif = new Blob(['gif'], { type: 'image/gif' });
    serve(gif);
    await expect(readChatImageBlob('blob:chat-image', t)).resolves.toBe(gif);
  });
});
