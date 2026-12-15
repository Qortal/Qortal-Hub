import type { BrowserWindow, WebContents } from 'electron';
import {
  error as loggerError,
  info as loggerInfo,
  warn as loggerWarn,
} from './logger';

/**
 * Main-shell renderer death handling.
 *
 * Focused cleanup handlers elsewhere release per-session resources when any
 * webContents dies, but nobody logged the main window's death or tried to
 * bring it back — a crashed renderer (e.g. a SIGTRAP from a Chromium
 * ImmediateCrash in the Compositor thread) looked like a silent app death:
 * the window went blank, and no log line explained why. This handler logs
 * every death with the fields Electron provides (reason, exitCode —
 * Chromium's failure text would need crashReporter) and attempts a bounded
 * recovery by reloading the window, so a one-off renderer crash brings the
 * shell back without restarting the app.
 */

const DEFAULT_MAX_RECOVERIES = 2;
const DEFAULT_RELOAD_DELAY_MS = 1_000;
/**
 * Deaths older than this no longer count against the recovery budget: the
 * main window lives as long as the app (close hides to tray), so an
 * absolute cap would leave tray users permanently disarmed after two
 * unrelated crashes days apart. The window keeps the storm bound — at most
 * maxRecoveries reloads per window of time, forever.
 */
const DEFAULT_RECOVERY_WINDOW_MS = 10 * 60_000;

/** The real render-process-gone details shape (reason is a typed union). */
type RendererGoneDetails = Pick<
  Electron.RenderProcessGoneDetails,
  'reason' | 'exitCode'
>;

type MainShellWindowLike = Pick<BrowserWindow, 'isDestroyed'> & {
  webContents: Pick<WebContents, 'isDestroyed' | 'reload' | 'on'>;
};

export type MainShellRendererGoneOptions = {
  /** Attempted reloads per recovery window before giving up (default 2). */
  maxRecoveries?: number;
  /** Delay before a recovery reload, letting crash reporters flush (default 1s). */
  reloadDelayMs?: number;
  /** Deaths older than this leave the recovery budget (default 10 min). */
  recoveryWindowMs?: number;
  /** Whether the app is currently quitting; recovery is skipped while quitting. */
  isQuitting?: () => boolean;
  /**
   * Called when the recovery budget is exhausted. The window is frameless,
   * so "leave it for the user" alone strands them: the host wires a native
   * dialog (Reload / Quit) as the escape hatch. The module stays
   * electron-free for tests.
   */
  onExhausted?: () => void;
  /** Test seam: monotonic-ish clock for the recovery window. */
  now?: () => number;
  /** Test seam: schedules the delayed recovery reload. */
  schedule?: (fn: () => void, delayMs: number) => void;
};

export function installMainShellRendererGoneHandler(
  window: MainShellWindowLike,
  options: MainShellRendererGoneOptions = {}
): void {
  const maxRecoveries = options.maxRecoveries ?? DEFAULT_MAX_RECOVERIES;
  const reloadDelayMs = options.reloadDelayMs ?? DEFAULT_RELOAD_DELAY_MS;
  const recoveryWindowMs =
    options.recoveryWindowMs ?? DEFAULT_RECOVERY_WINDOW_MS;
  const isQuitting = options.isQuitting ?? (() => false);
  const now = options.now ?? (() => Date.now());
  const schedule =
    options.schedule ??
    ((fn: () => void, delayMs: number) => {
      const timer = setTimeout(fn, delayMs);
      // Never keep the process alive just for a recovery attempt.
      (timer as { unref?: () => void }).unref?.();
    });

  let recoveries = 0;
  let lastRecoveryAt = 0;
  // Set when the renderer dies, cleared when any navigation completes —
  // ours or one the app makes for other reasons. A pending reload whose
  // page already came back must not clobber fresh state.
  let rendererDead = false;

  window.webContents.on('did-finish-load', () => {
    rendererDead = false;
  });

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

      if (now() - lastRecoveryAt > recoveryWindowMs) {
        recoveries = 0;
      }
      if (recoveries >= maxRecoveries) {
        loggerError(
          `Main-shell renderer recovery exhausted (${recoveries}/${maxRecoveries} within ${Math.round(recoveryWindowMs / 60_000)} min)`
        );
        options.onExhausted?.();
        return;
      }

      rendererDead = true;
      schedule(() => {
        if (isQuitting()) return;
        if (window.isDestroyed()) return;
        if (window.webContents.isDestroyed()) return;
        if (!rendererDead) return; // something else revived the page
        // Only reloads that actually happen consume the budget.
        recoveries += 1;
        lastRecoveryAt = now();
        loggerWarn(
          `Main-shell renderer recovering (attempt ${recoveries}/${maxRecoveries})`
        );
        window.webContents.reload();
      }, reloadDelayMs);
    }
  );
}
