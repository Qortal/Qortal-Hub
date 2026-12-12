import { EventEmitter } from 'node:events';
import type { App, BrowserWindow } from 'electron';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MAIN_WINDOW_SAVE_DELAY_MS,
  keepMainWindowState,
  mainWindowShower,
  mainWindowStart,
  type SavedMainWindowState,
} from './main-window-state';

const SAVE_EVENTS = [
  'resize',
  'move',
  'maximize',
  'unmaximize',
  'enter-full-screen',
  'leave-full-screen',
] as const;

/** Throws like Electron once destroyed ("Object has been destroyed"). */
class FakeWindow extends EventEmitter {
  destroyed = false;
  visible = true;
  minimized = false;
  maximized = false;
  calls: string[] = [];
  private alive() {
    if (this.destroyed) throw new TypeError('Object has been destroyed');
  }
  isDestroyed() {
    return this.destroyed;
  }
  isVisible() {
    this.alive();
    return this.visible;
  }
  isMinimized() {
    this.alive();
    return this.minimized;
  }
  isMaximized() {
    this.alive();
    return this.maximized;
  }
  maximize() {
    this.alive();
    this.calls.push('maximize');
  }
  setFullScreen(flag: boolean) {
    this.alive();
    this.calls.push(`setFullScreen:${flag}`);
  }
  show() {
    this.alive();
    this.calls.push('show');
  }
  asWindow() {
    return this as unknown as BrowserWindow;
  }
}

/** A keeper that records what the window said each time it was saved. */
function recordingKeeper() {
  const saves: { maximized: boolean }[] = [];
  const keeper: SavedMainWindowState = {
    saveState: (window) =>
      saves.push({ maximized: (window as unknown as FakeWindow).maximized }),
  };
  return { keeper, saves };
}

/** A kept window, the app it listens to for a quit, and what was saved. */
function kept() {
  const win = new FakeWindow();
  const app = new EventEmitter();
  const { keeper, saves } = recordingKeeper();
  const stop = keepMainWindowState(
    win.asWindow(),
    keeper,
    app as unknown as Pick<App, 'on' | 'removeListener'>
  );
  return { win, app, saves, stop };
}

describe('mainWindowStart', () => {
  it('opens maximized when nothing is saved', () => {
    expect(mainWindowStart({})).toBe('maximized');
  });

  it('opens as it was left', () => {
    expect(mainWindowStart({ isMaximized: true })).toBe('maximized');
    expect(mainWindowStart({ isMaximized: false })).toBe('normal');
    expect(mainWindowStart({ isMaximized: false, isFullScreen: false })).toBe(
      'normal'
    );
    expect(mainWindowStart({ isMaximized: false, isFullScreen: true })).toBe(
      'fullscreen'
    );
    expect(mainWindowStart({ isMaximized: true, isFullScreen: true })).toBe(
      'fullscreen'
    );
  });

  it('keeps the fixed size when nothing is saved and maximizing is off', () => {
    expect(mainWindowStart({}, false)).toBe('normal');
    expect(mainWindowStart({ isMaximized: true }, false)).toBe('maximized');
  });
});

describe('mainWindowShower', () => {
  it('maximizes before showing, on the first show only', () => {
    const win = new FakeWindow();
    const show = mainWindowShower(win.asWindow(), 'maximized');
    show();
    expect(win.calls).toEqual(['maximize', 'show']);
    // The Hub page loaded again: a window made smaller stays as it is.
    show();
    expect(win.calls).toEqual(['maximize', 'show', 'show']);
  });

  it('goes full screen before showing', () => {
    const win = new FakeWindow();
    mainWindowShower(win.asWindow(), 'fullscreen')();
    expect(win.calls).toEqual(['setFullScreen:true', 'show']);
  });

  it('only shows a window saved at its own size', () => {
    const win = new FakeWindow();
    mainWindowShower(win.asWindow(), 'normal')();
    expect(win.calls).toEqual(['show']);
  });

  it('leaves a destroyed window alone', () => {
    const win = new FakeWindow();
    win.destroyed = true;
    mainWindowShower(win.asWindow(), 'maximized')();
    expect(win.calls).toEqual([]);
  });
});

describe('keepMainWindowState', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('saves once, a moment after the last of several changes', () => {
    const { win, saves } = kept();
    win.emit('resize');
    vi.advanceTimersByTime(MAIN_WINDOW_SAVE_DELAY_MS - 1);
    win.emit('move');
    vi.advanceTimersByTime(MAIN_WINDOW_SAVE_DELAY_MS - 1);
    expect(saves).toHaveLength(0);
    vi.advanceTimersByTime(1);
    expect(saves).toHaveLength(1);
  });

  it.each(SAVE_EVENTS)('saves after %s', (name) => {
    const { win, saves } = kept();
    win.emit(name);
    vi.advanceTimersByTime(MAIN_WINDOW_SAVE_DELAY_MS);
    expect(saves).toHaveLength(1);
  });

  it('saves at once when the window is asked to close', () => {
    const { win, saves } = kept();
    win.emit('resize');
    win.emit('close');
    expect(saves).toHaveLength(1);
    vi.advanceTimersByTime(MAIN_WINDOW_SAVE_DELAY_MS);
    expect(saves).toHaveLength(1);
  });

  it('saves at once when Hub quits, before the window is destroyed', () => {
    const { win, app, saves } = kept();
    win.maximized = true;
    win.emit('maximize');
    // Hub quits with app.exit(): no close event, only closed.
    app.emit('before-quit');
    expect(saves).toEqual([{ maximized: true }]);
    win.destroyed = true;
    win.emit('closed');
    vi.advanceTimersByTime(MAIN_WINDOW_SAVE_DELAY_MS);
    expect(saves).toEqual([{ maximized: true }]);
  });

  it('keeps maximized across a minimize that reports it as not maximized', () => {
    const { win, app, saves } = kept();
    win.maximized = true;
    win.emit('maximize');
    vi.advanceTimersByTime(MAIN_WINDOW_SAVE_DELAY_MS);
    // A minimized window reports itself as not maximized.
    win.minimized = true;
    win.maximized = false;
    win.emit('unmaximize');
    win.emit('move');
    vi.advanceTimersByTime(MAIN_WINDOW_SAVE_DELAY_MS);
    win.emit('close');
    app.emit('before-quit');
    expect(saves).toEqual([{ maximized: true }]);
    win.minimized = false;
    win.maximized = true;
    win.emit('resize');
    vi.advanceTimersByTime(MAIN_WINDOW_SAVE_DELAY_MS);
    expect(saves).toEqual([{ maximized: true }, { maximized: true }]);
  });

  it('keeps maximized when closed to the tray and quit from there', () => {
    const { win, app, saves } = kept();
    win.maximized = true;
    win.emit('maximize');
    vi.advanceTimersByTime(MAIN_WINDOW_SAVE_DELAY_MS);
    // Close button: saved while on screen, then Hub hides the window.
    win.emit('close');
    win.visible = false;
    win.maximized = false;
    win.emit('move');
    vi.advanceTimersByTime(MAIN_WINDOW_SAVE_DELAY_MS);
    // Quit from the tray.
    app.emit('before-quit');
    win.destroyed = true;
    win.emit('closed');
    expect(saves).toEqual([{ maximized: true }, { maximized: true }]);
  });

  it('never reads a window destroyed before its save', () => {
    const { win, saves } = kept();
    win.emit('resize');
    win.destroyed = true;
    expect(() =>
      vi.advanceTimersByTime(MAIN_WINDOW_SAVE_DELAY_MS)
    ).not.toThrow();
    expect(saves).toHaveLength(0);
  });

  it('stops when the window is closed', () => {
    const { win, app, saves } = kept();
    win.emit('resize');
    win.destroyed = true;
    win.emit('closed');
    vi.advanceTimersByTime(MAIN_WINDOW_SAVE_DELAY_MS);
    app.emit('before-quit');
    expect(saves).toHaveLength(0);
    for (const name of [...SAVE_EVENTS, 'close', 'closed']) {
      expect(win.listenerCount(name)).toBe(0);
    }
    expect(app.listenerCount('before-quit')).toBe(0);
  });

  it('returns the same stop', () => {
    const { win, app, saves, stop } = kept();
    win.emit('move');
    stop();
    vi.advanceTimersByTime(MAIN_WINDOW_SAVE_DELAY_MS);
    win.emit('close');
    app.emit('before-quit');
    expect(saves).toHaveLength(0);
    for (const name of [...SAVE_EVENTS, 'close', 'closed']) {
      expect(win.listenerCount(name)).toBe(0);
    }
    expect(app.listenerCount('before-quit')).toBe(0);
  });
});
