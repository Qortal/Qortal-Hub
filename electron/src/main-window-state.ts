import type { App, BrowserWindow } from 'electron';

/**
 * How the main window opens, and when its size and place are saved.
 *
 * electron-window-state reads the saved file and checks it (a saved place
 * that no longer fits on any display is forgotten); this module decides the
 * rest. The window opens as it was left: full screen, maximized, or at its
 * size and place. When nothing is saved (a first start, a new Hub instance
 * folder, a forgotten place) it opens maximized.
 */

/**
 * How long the window must stay unchanged before its state is written: as
 * long as electron-window-state waited before reading it.
 */
export const MAIN_WINDOW_SAVE_DELAY_MS = 100;

/** The part of electron-window-state's keeper this module uses. */
export interface SavedMainWindowState {
  /** `undefined` while nothing is saved. */
  readonly isMaximized?: boolean;
  readonly isFullScreen?: boolean;
  saveState(window: BrowserWindow): void;
}

export type MainWindowStart = 'fullscreen' | 'maximized' | 'normal';

/**
 * How the main window starts. `maximizeWhenUnsaved: false` keeps the fixed
 * size when nothing is saved (test mode, whose profile starts empty).
 */
export function mainWindowStart(
  saved: Pick<SavedMainWindowState, 'isMaximized' | 'isFullScreen'>,
  maximizeWhenUnsaved = true
): MainWindowStart {
  if (saved.isFullScreen === true) return 'fullscreen';
  if (saved.isMaximized === true) return 'maximized';
  if (saved.isMaximized === false) return 'normal';
  return maximizeWhenUnsaved ? 'maximized' : 'normal';
}

/**
 * The function that shows the main window once its page is ready. The first
 * call opens it the way `start` says; later calls (the Hub page loaded again)
 * only show it, so they never maximize a window the user made smaller.
 */
export function mainWindowShower(
  win: Pick<
    BrowserWindow,
    'isDestroyed' | 'maximize' | 'setFullScreen' | 'show'
  >,
  start: MainWindowStart
): () => void {
  let first: MainWindowStart | null = start;
  return () => {
    if (win.isDestroyed()) return;
    // Before show(), so the window never appears small first.
    if (first === 'fullscreen') win.setFullScreen(true);
    else if (first === 'maximized') win.maximize();
    first = null;
    win.show();
  };
}

/**
 * Saves the main window's state a moment after each change, and at once when
 * the window is asked to close (before Hub may hide it to the tray) or Hub to
 * quit (Hub ends with app.exit(), which destroys the window without a close
 * event). Only a window on screen is read: a hidden or minimized window can
 * report itself as not maximized, and saving that would make the next start
 * small. Stops when the window is closed; returns the same stop.
 */
export function keepMainWindowState(
  win: BrowserWindow,
  saved: SavedMainWindowState,
  app: Pick<App, 'on' | 'removeListener'>,
  delayMs = MAIN_WINDOW_SAVE_DELAY_MS
): () => void {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const cancel = () => {
    if (timer === null) return;
    clearTimeout(timer);
    timer = null;
  };
  const saveNow = () => {
    cancel();
    if (win.isDestroyed() || !win.isVisible() || win.isMinimized()) return;
    saved.saveState(win);
  };
  const saveSoon = () => {
    cancel();
    timer = setTimeout(saveNow, delayMs);
  };
  const stop = () => {
    cancel();
    win.removeListener('resize', saveSoon);
    win.removeListener('move', saveSoon);
    win.removeListener('maximize', saveSoon);
    win.removeListener('unmaximize', saveSoon);
    win.removeListener('enter-full-screen', saveSoon);
    win.removeListener('leave-full-screen', saveSoon);
    win.removeListener('close', saveNow);
    win.removeListener('closed', stop);
    app.removeListener('before-quit', saveNow);
  };
  win.on('resize', saveSoon);
  win.on('move', saveSoon);
  win.on('maximize', saveSoon);
  win.on('unmaximize', saveSoon);
  win.on('enter-full-screen', saveSoon);
  win.on('leave-full-screen', saveSoon);
  win.on('close', saveNow);
  win.on('closed', stop);
  app.on('before-quit', saveNow);
  return stop;
}
