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

import { error as loggerError, info as loggerInfo } from './logger';

const mockedLoggerError = vi.mocked(loggerError);
const mockedLoggerInfo = vi.mocked(loggerInfo);

type ScheduledCall = { fn: () => void; delayMs: number };

type Harness = {
  scheduled: ScheduledCall[];
  emitGone: (details?: Partial<RendererGoneDetails>) => void;
  emitGoneRaw: (payload: unknown) => void;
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
  installMainShellRendererGoneHandler(
    {
      isDestroyed: () => windowState.destroyed,
      webContents: webContents as unknown as MainShellWindowLike['webContents'],
    },
    {
      schedule: (fn, delayMs) => {
        scheduled.push({ fn, delayMs });
      },
      ...options,
    }
  );
  return {
    scheduled,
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

  it('treats clean-exit as normal: info level, never recovery', () => {
    const h = createHarness();
    h.emitGone({ reason: 'clean-exit' });
    expect(mockedLoggerInfo).toHaveBeenCalledTimes(1);
    expect(String(mockedLoggerInfo.mock.calls[0][0])).toContain('clean-exit');
    expect(mockedLoggerError).not.toHaveBeenCalled();
    expect(h.scheduled).toHaveLength(0);
  });

  it('schedules a bounded recovery reload for a crashed renderer', () => {
    const h = createHarness();
    h.emitGone({ reason: 'crashed' });
    expect(h.scheduled).toHaveLength(1);
    expect(h.scheduled[0].delayMs).toBe(1_000);
    h.runScheduled();
    expect(h.reload).toHaveBeenCalledTimes(1);
    expect(mockedLoggerInfo).toHaveBeenCalledTimes(1);
    const message = String(mockedLoggerInfo.mock.calls[0][0]);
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

  it('caps recovery attempts at the maximum', () => {
    const h = createHarness({ maxRecoveries: 2 });
    h.emitGone({ reason: 'crashed' });
    h.emitGone({ reason: 'oom' });
    h.emitGone({ reason: 'crashed' });
    expect(h.scheduled).toHaveLength(2);
    const exhausted = mockedLoggerError.mock.calls
      .map((call) => String(call[0]))
      .find((message) => message.includes('recovery exhausted'));
    expect(exhausted).toBeTruthy();
    h.runScheduled();
    expect(h.reload).toHaveBeenCalledTimes(2);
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
