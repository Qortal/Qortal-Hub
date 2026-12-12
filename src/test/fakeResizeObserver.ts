import { act } from '@testing-library/react';
import { vi } from 'vitest';

/**
 * Puts a ResizeObserver tests can drive in place of jsdom's missing one.
 * `resize(within)` tells every observer watching a box inside `within` (or
 * `within` itself) that its size changed. Unlike Chromium's, it doesn't call
 * back as watching starts, and its callback gets no entries: for code that
 * reads neither. Undo it with `vi.unstubAllGlobals()`.
 */
export const stubResizeObserver = () => {
  const watched = new Set<{
    box: Element;
    callback: ResizeObserverCallback;
    observer: ResizeObserver;
  }>();
  class FakeResizeObserver {
    constructor(private callback: ResizeObserverCallback) {}
    observe(box: Element) {
      watched.add({
        box,
        callback: this.callback,
        observer: this as unknown as ResizeObserver,
      });
    }
    unobserve(box: Element) {
      watched.forEach((entry) => {
        if (entry.observer === (this as unknown) && entry.box === box) {
          watched.delete(entry);
        }
      });
    }
    disconnect() {
      watched.forEach((entry) => {
        if (entry.observer === (this as unknown)) watched.delete(entry);
      });
    }
  }
  vi.stubGlobal('ResizeObserver', FakeResizeObserver);
  return {
    resize: (within: Element) => {
      act(() => {
        [...watched].forEach(({ box, callback, observer }) => {
          if (within.contains(box)) callback([], observer);
        });
      });
    },
    watching: () => watched.size,
  };
};
