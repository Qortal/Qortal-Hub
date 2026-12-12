/**
 * The browser's `Image` for tests: every image asked for is kept with its
 * address, and the test says whether it loads or fails. jsdom never loads an
 * image, so without this one neither happens.
 */
import { act } from '@testing-library/react';
import { vi } from 'vitest';

export const installFakeImages = () => {
  const images: FakeImage[] = [];

  class FakeImage {
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    crossOrigin: string | null = null;
    referrerPolicy = '';
    srcset = '';
    settled = false;
    private address = '';

    get src() {
      return this.address;
    }

    set src(value: string) {
      this.address = value;
      images.push(this);
    }
  }

  vi.stubGlobal('Image', FakeImage);

  /** Settles every image of `src` not settled yet; how many there were. */
  const settle = (src: string, loads: boolean) => {
    const waiting = images.filter(
      (image) => image.src === src && !image.settled
    );
    act(() => {
      for (const image of waiting) {
        image.settled = true;
        (loads ? image.onload : image.onerror)?.();
      }
    });
    return waiting.length;
  };

  return {
    /** Every address asked for, in order, once per image. */
    asked: () => images.map((image) => image.src),
    load: (src: string) => settle(src, true),
    fail: (src: string) => settle(src, false),
  };
};
