import type { BrowserWindow, WebContents } from 'electron';
import { error as loggerError, info as loggerInfo } from './logger';

/**
 * Main-shell renderer death handling.
 *
 * Focused cleanup handlers elsewhere release per-session resources when any
 * webContents dies, but nobody logged the main window's death or tried to
 * bring it back — a crashed renderer (e.g. a SIGTRAP from a Chromium
 * ImmediateCrash in the Compositor thread) looked like a silent app death:
 * the window vanished, the main process lingered, and no log line explained
 * why. This handler logs every death with the fields Electron provides
 * (reason, exitCode — Chromium's failure text would need crashReporter) and
 * attempts a bounded recovery by reloading the window, so a one-off renderer
 * crash no longer costs the user their session.
 */

const DEFAULT_MAX_RECOVERIES = 2;
const DEFAULT_RELOAD_DELAY_MS = 1_000;

/** The real render-process-gone details shape (reason is a typed union). */
type RendererGoneDetails = Pick<
  Electron.RenderProcessGoneDetails,
  'reason' | 'exitCode'
>;

type MainShellWindowLike = Pick<BrowserWindow, 'isDestroyed'> & {
  webContents: Pick<WebContents, 'isDestroyed' | 'reload' | 'on'>;
};

export type MainShellRendererGoneOptions = {
  /** Attempted reloads per window before giving up (default 2). */
  maxRecoveries?: number;
  /** Delay before a recovery reload, letting crash reporters flush (default 1s). */
  reloadDelayMs?: number;
  /** Whether the app is currently quitting; recovery is skipped while quitting. */
  isQuitting?: () => boolean;
  /** Test seam: schedules the delayed recovery reload. */
  schedule?: (fn: () => void, delayMs: number) => void;
};

export function installMainShellRendererGoneHandler(
  window: MainShellWindowLike,
  options: MainShellRendererGoneOptions = {}
): void {
  const maxRecoveries = options.maxRecoveries ?? DEFAULT_MAX_RECOVERIES;
  const reloadDelayMs = options.reloadDelayMs ?? DEFAULT_RELOAD_DELAY_MS;
  const isQuitting = options.isQuitting ?? (() => false);
  const schedule =
    options.schedule ??
    ((fn: () => void, delayMs: number) => {
      const timer = setTimeout(fn, delayMs);
      // Never keep the process alive just for a recovery attempt.
      (timer as { unref?: () => void }).unref?.();
    });

  let recoveries = 0;

  window.webContents.on(
    'render-process-gone',
    (_event, details: RendererGoneDetails) => {
      const reason = details?.reason ?? 'unknown';
      const exitCode = details?.exitCode ?? -1;

      // An orderly renderer exit is not a crash: log it quietly so the
      // ERROR level keeps meaning "something actually died".
      if (reason === 'clean-exit') {
        loggerInfo(
          'Main-shell renderer gone: reason=clean-exit (normal close)'
        );
        return;
      }

      loggerError(
        `Main-shell renderer gone: reason=${reason} exitCode=${exitCode}`
      );

      if (isQuitting()) return;
      if (window.isDestroyed()) return;
      if (window.webContents.isDestroyed()) return;
      if (recoveries >= maxRecoveries) {
        loggerError(
          `Main-shell renderer recovery exhausted (${recoveries}/${maxRecoveries}); leaving the window for the user`
        );
        return;
      }

      recoveries += 1;
      const attempt = recoveries;
      schedule(() => {
        if (isQuitting()) return;
        if (window.isDestroyed()) return;
        if (window.webContents.isDestroyed()) return;
        loggerInfo(
          `Main-shell renderer recovering (attempt ${attempt}/${maxRecoveries})`
        );
        window.webContents.reload();
      }, reloadDelayMs);
    }
  );
}
