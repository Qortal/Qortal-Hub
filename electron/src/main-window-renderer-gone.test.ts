import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'events';
import {
  installMainShellRendererGoneHandler,
  type RendererGoneDetails,
} from './main-window-renderer-gone';

vi.mock('./logger', () => ({
  log: vi.fn(),
  error: vi.fn(),
  warn: vi.fn(),
  debug: vi.fn(),
  info: vi.fn(),
}));

import { error as loggerError, info as loggerInfo } from './logger';

const mockedLoggerError = vi.mocked(loggerError);
const mockedLoggerInfo = vi.mocked(loggerInfo);

type ScheduledCall = { fn: () => void; delayMs: number };

type Harness = {
  scheduled: ScheduledCall[];
  emitGone: (details: Partial<RendererGoneDetails>) => void;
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
      webContents: webContents as unknown as never,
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
    vi.restoreAllMocks();
  });

  it('logs every death with reason, exit code, and description', () => {
    const h = createHarness();
    h.emitGone({
      reason: 'crashed',
      exitCode: 1337,
      description: 'CHECK failed in the compositor',
    });
    expect(mockedLoggerError).toHaveBeenCalledTimes(1);
    const message = String(mockedLoggerError.mock.calls[0][0]);
    expect(message).toContain('reason=crashed');
    expect(message).toContain('exitCode=1337');
    expect(message).toContain('CHECK failed in the compositor');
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

  it('does not schedule recovery for a clean exit', () => {
    const h = createHarness();
    h.emitGone({ reason: 'clean-exit' });
    expect(h.scheduled).toHaveLength(0);
    expect(mockedLoggerError).toHaveBeenCalledTimes(1);
  });

  it('does not schedule recovery while the app is quitting', () => {
    const h = createHarness({ isQuitting: () => true });
    h.emitGone({ reason: 'crashed' });
    expect(h.scheduled).toHaveLength(0);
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

  it('skips a recovery whose window or contents died before the reload', () => {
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
});
