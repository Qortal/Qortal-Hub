import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'events';
import {
  installMainShellRendererGoneHandler,
  type MainShellWindowLike,
  type RendererGoneDetails,
} from './main-window-renderer-gone';

vi.mock('./logger', () => {
  const fns = {
    log: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
  };
  return { ...fns, default: fns };
});

import { error as loggerError, info as loggerInfo, warn as loggerWarn } from './logger';

const mockedLoggerError = vi.mocked(loggerError);
const mockedLoggerInfo = vi.mocked(loggerInfo);
const mockedLoggerWarn = vi.mocked(loggerWarn);

type ScheduledCall = { fn: () => void; delayMs: number };

type Harness = {
  scheduled: ScheduledCall[];
  exhausted: number;
  nowMs: number;
  emitGone: (details?: Partial<RendererGoneDetails>) => void;
  emitGoneRaw: (payload: unknown) => void;
  emitLoaded: () => void;
  setWindowDestroyed: (destroyed: boolean) => void;
  setContentsDestroyed: (destroyed: boolean) => void;
  reload: ReturnType<typeof vi.fn>;
  runScheduled: () => void;
};

function createHarness(
  options: Parameters<typeof installMainShellRendererGoneHandler>[1] = {}
): Harness {
  const webContents = Object.assign(new EventEmitter(), {
    isDestroyed: vi.fn(() => false),
    reload: vi.fn(),
  });
  const windowState = { destroyed: false };
  const scheduled: ScheduledCall[] = [];
  const state = { exhausted: 0, nowMs: 1_000_000 };
  installMainShellRendererGoneHandler(
    {
      isDestroyed: () => windowState.destroyed,
      webContents: webContents as unknown as MainShellWindowLike['webContents'],
    },
    {
      schedule: (fn, delayMs) => {
        scheduled.push({ fn, delayMs });
      },
      now: () => state.nowMs,
      onExhausted: () => {
        state.exhausted += 1;
      },
      ...options,
    }
  );
  return {
    scheduled,
    get exhausted() {
      return state.exhausted;
    },
    get nowMs() {
      return state.nowMs;
    },
    set nowMs(value: number) {
      state.nowMs = value;
    },
    reload: webContents.reload as ReturnType<typeof vi.fn>,
    emitGone: (details) =>
      webContents.emit(
        'render-process-gone',
        { preventDefault: () => undefined },
        { reason: 'crashed', exitCode: 1337, ...details }
      ),
    emitGoneRaw: (payload) =>
      webContents.emit(
        'render-process-gone',
        { preventDefault: () => undefined },
        payload
      ),
    emitLoaded: () => webContents.emit('did-finish-load'),
    setWindowDestroyed: (destroyed) => {
      windowState.destroyed = destroyed;
    },
    setContentsDestroyed: (destroyed) => {
      (webContents.isDestroyed as ReturnType<typeof vi.fn>).mockReturnValue(
        destroyed
      );
    },
    runScheduled: () => {
      const calls = scheduled.splice(0, scheduled.length);
      for (const { fn } of calls) fn();
    },
  };
}

describe('main-shell renderer gone handling', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('logs every crash at error level with reason and exit code', () => {
    const h = createHarness();
    h.emitGone({ reason: 'crashed', exitCode: 133 });
    expect(mockedLoggerError).toHaveBeenCalledTimes(1);
    const message = String(mockedLoggerError.mock.calls[0][0]);
    expect(message).toContain('reason=crashed');
    expect(message).toContain('exitCode=133');
  });

  it('treats clean-exit while quitting as normal: info level, never recovery', () => {
    const h = createHarness({ isQuitting: () => true });
    h.emitGone({ reason: 'clean-exit' });
    expect(mockedLoggerInfo).toHaveBeenCalledTimes(1);
    expect(String(mockedLoggerInfo.mock.calls[0][0])).toContain('clean-exit');
    expect(mockedLoggerError).not.toHaveBeenCalled();
    expect(mockedLoggerWarn).not.toHaveBeenCalled();
    expect(h.scheduled).toHaveLength(0);
  });

  it('logs an unexpected clean-exit on a live window at warn level', () => {
    const h = createHarness();
    h.emitGone({ reason: 'clean-exit' });
    expect(mockedLoggerWarn).toHaveBeenCalledTimes(1);
    const message = String(mockedLoggerWarn.mock.calls[0][0]);
    expect(message).toContain('clean-exit');
    expect(message).toContain('unexpected');
    expect(h.scheduled).toHaveLength(0);
  });

  it('schedules a bounded recovery reload and logs it at warn level', () => {
    const h = createHarness();
    h.emitGone({ reason: 'crashed' });
    expect(h.scheduled).toHaveLength(1);
    expect(h.scheduled[0].delayMs).toBe(1_000);
    h.runScheduled();
    expect(h.reload).toHaveBeenCalledTimes(1);
    expect(mockedLoggerWarn).toHaveBeenCalledTimes(1);
    const message = String(mockedLoggerWarn.mock.calls[0][0]);
    expect(message).toContain('attempt 1/2');
  });

  it('does not schedule recovery while the app is quitting', () => {
    const h = createHarness({ isQuitting: () => true });
    h.emitGone({ reason: 'crashed' });
    expect(h.scheduled).toHaveLength(0);
  });

  it('re-checks isQuitting at fire time, not just schedule time', () => {
    let quitting = false;
    const h = createHarness({ isQuitting: () => quitting });
    h.emitGone({ reason: 'crashed' });
    expect(h.scheduled).toHaveLength(1);
    quitting = true;
    h.runScheduled();
    expect(h.reload).not.toHaveBeenCalled();
  });

  it('does not schedule recovery when the window died before scheduling', () => {
    const h = createHarness();
    h.emitGone({ reason: 'crashed' });
    h.setWindowDestroyed(true);
    h.runScheduled();
    expect(h.reload).not.toHaveBeenCalled();
  });

  it('skips recovery when the webContents is already destroyed', () => {
    const h = createHarness();
    h.emitGone({ reason: 'crashed' });
    h.setContentsDestroyed(true);
    h.runScheduled();
    expect(h.reload).not.toHaveBeenCalled();
  });

  it('skips a pending reload whose page was revived by something else', () => {
    const h = createHarness();
    h.emitGone({ reason: 'crashed' });
    h.emitLoaded(); // dev watcher / allowed-domains reload got there first
    h.runScheduled();
    expect(h.reload).not.toHaveBeenCalled();
    // and the skipped attempt consumed no budget: two later deaths still recover
    h.emitGone({ reason: 'crashed' });
    h.runScheduled();
    expect(h.reload).toHaveBeenCalledTimes(1);
    h.emitGone({ reason: 'crashed' });
    h.runScheduled();
    expect(h.reload).toHaveBeenCalledTimes(2);
    expect(h.exhausted).toBe(0);
  });

  it('coalesces deaths that arrive while a recovery is already pending', () => {
    const h = createHarness({ maxRecoveries: 2 });
    h.emitGone({ reason: 'crashed' });
    h.emitGone({ reason: 'oom' });
    expect(h.scheduled).toHaveLength(1); // one pending reload, not two
    h.runScheduled();
    expect(h.reload).toHaveBeenCalledTimes(1);
    // the coalesced death consumed no extra budget
    h.emitGone({ reason: 'crashed' });
    h.runScheduled();
    expect(h.reload).toHaveBeenCalledTimes(2);
    h.emitGone({ reason: 'crashed' });
    expect(h.exhausted).toBe(1);
    expect(h.scheduled).toHaveLength(0);
  });

  it('caps recovery at the maximum across interleaved crash-reload cycles', () => {
    const h = createHarness({ maxRecoveries: 2 });
    h.emitGone({ reason: 'crashed' });
    h.runScheduled();
    h.emitGone({ reason: 'oom' });
    h.runScheduled();
    h.emitGone({ reason: 'crashed' });
    expect(h.scheduled).toHaveLength(0);
    expect(h.reload).toHaveBeenCalledTimes(2);
    const exhausted = mockedLoggerError.mock.calls
      .map((call) => String(call[0]))
      .find((message) => message.includes('recovery exhausted'));
    expect(exhausted).toBeTruthy();
    expect(h.exhausted).toBe(1);
  });

  it('re-arms the budget for deaths outside the recovery window', () => {
    const h = createHarness({ maxRecoveries: 2, recoveryWindowMs: 10 * 60_000 });
    h.emitGone({ reason: 'crashed' });
    h.runScheduled();
    h.emitGone({ reason: 'crashed' });
    h.runScheduled();
    h.emitGone({ reason: 'crashed' });
    expect(h.exhausted).toBe(1); // within the window: disarmed
    // days later (tray app, window never destroyed): budget is fresh again
    h.nowMs += 24 * 60 * 60_000;
    h.emitGone({ reason: 'crashed' });
    expect(h.scheduled).toHaveLength(1);
    h.runScheduled();
    expect(h.reload).toHaveBeenCalledTimes(3);
  });

  it('falls back to reason=unknown when details are missing', () => {
    const h = createHarness();
    h.emitGoneRaw(null);
    const message = String(mockedLoggerError.mock.calls[0][0]);
    expect(message).toContain('reason=unknown');
    expect(message).toContain('exitCode=-1');
    expect(h.scheduled).toHaveLength(1);
  });

  it('default schedule seam fires the reload after the delay and never blocks quit', () => {
    vi.useFakeTimers();
    const reload = vi.fn();
    const webContents = Object.assign(new EventEmitter(), {
      isDestroyed: () => false,
      reload,
    });
    installMainShellRendererGoneHandler({
      isDestroyed: () => false,
      webContents: webContents as unknown as MainShellWindowLike['webContents'],
    });
    webContents.emit(
      'render-process-gone',
      { preventDefault: () => undefined },
      { reason: 'crashed', exitCode: 133 }
    );
    vi.advanceTimersByTime(999);
    expect(reload).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(reload).toHaveBeenCalledTimes(1);
  });
});
