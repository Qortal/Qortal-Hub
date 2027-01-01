import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const native = vi.hoisted(() => {
  const state = {
    calls: [] as string[],
    timeout: undefined as number | undefined,
    /** What a pragma, or a transaction begun this way, throws. */
    failing: new Map<string, unknown>(),
    onBegin: undefined as (() => void) | undefined,
  };
  class FakeDatabase {
    inTransaction = false;
    constructor(_path: string, options?: { timeout?: number }) {
      state.timeout = options?.timeout;
    }
    pragma(text: string) {
      state.calls.push(text);
      if (state.failing.has(text)) throw state.failing.get(text);
    }
    close() {
      state.calls.push('close');
    }
    transaction(run: (...args: unknown[]) => unknown) {
      const begin =
        (kind: string) =>
        (...args: unknown[]) => {
          state.calls.push(`BEGIN ${kind}`);
          state.onBegin?.();
          if (state.failing.has(kind)) throw state.failing.get(kind);
          const outer = this.inTransaction;
          this.inTransaction = true;
          try {
            return run(...args);
          } finally {
            this.inTransaction = outer;
          }
        };
      const withKinds = (kind: string) =>
        Object.assign(begin(kind), {
          deferred: begin('deferred'),
          immediate: begin('immediate'),
        });
      return Object.assign(withKinds('deferred'), {
        immediate: withKinds('immediate'),
      });
    }
  }
  return { state, FakeDatabase };
});

vi.mock('better-sqlite3', () => ({ default: native.FakeDatabase }));

const logged = vi.hoisted(() => ({ warn: vi.fn() }));
vi.mock('./logger', () => ({ warn: logged.warn }));

import {
  finishOpeningDatabase,
  isDatabaseBusy,
  keepBusyDatabaseOutOfErrorWindows,
  openSharedDatabase,
  retryWhileBusy,
  runSchemaStep,
  saveInOrder,
  whileOpeningDatabase,
} from './shared-database';

const busy = (code = 'SQLITE_BUSY') =>
  Object.assign(new Error('database is locked'), { code });

/** The transactions begun, without the waiting times set around them. */
const begun = () =>
  native.state.calls.filter((call) => call.startsWith('BEGIN'));

beforeEach(() => {
  native.state.calls = [];
  native.state.onBegin = undefined;
  native.state.failing.clear();
  logged.warn.mockClear();
});

describe('isDatabaseBusy', () => {
  it('knows the lock of another Hub from every other error', () => {
    expect(isDatabaseBusy(busy())).toBe(true);
    expect(isDatabaseBusy(busy('SQLITE_BUSY_SNAPSHOT'))).toBe(true);
    expect(isDatabaseBusy(busy('SQLITE_CORRUPT'))).toBe(false);
    expect(isDatabaseBusy(new Error('database is locked'))).toBe(false);
    expect(isDatabaseBusy(undefined)).toBe(false);
  });
});

describe('openSharedDatabase', () => {
  it('takes the write lock before a transaction reads anything', () => {
    const db = openSharedDatabase('/shared.db');
    native.state.calls = [];
    const add = db.transaction((a: number, b: number) => a + b);
    expect(add(2, 3)).toBe(5);
    expect(begun()).toEqual(['BEGIN immediate']);
  });

  it('leaves a transaction that only reads without the lock', () => {
    const db = openSharedDatabase('/shared.db');
    native.state.calls = [];
    expect(db.transaction(() => 'read').deferred()).toBe('read');
    expect(native.state.calls).toEqual(['BEGIN deferred']);
  });

  describe('while another Hub writes', () => {
    const waitOf = (call?: string) =>
      Number(/^busy_timeout = (\d+)$/.exec(call ?? '')?.[1]);
    const open = () => {
      const db = openSharedDatabase('/shared.db');
      finishOpeningDatabase(db);
      const usual = waitOf(native.state.calls.at(-1));
      native.state.calls = [];
      return { db, usual };
    };

    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    it('looks for the lock every moment, and waits as long as usual again afterwards', () => {
      const { db, usual } = open();
      native.state.failing.set('immediate', busy());
      native.state.onBegin = () => {
        if (begun().length === 5) native.state.failing.clear();
      };
      const save = vi.fn(() => 'saved');
      expect(db.transaction(save)()).toBe('saved');
      expect(save).toHaveBeenCalledTimes(1);
      expect(begun()).toHaveLength(5);
      // SQLite's own waiting would look again after up to 100 ms.
      expect(waitOf(native.state.calls[0])).toBeLessThan(10);
      expect(waitOf(native.state.calls.at(-1))).toBe(usual);
    });

    it('gives up after the usual time', () => {
      const { db, usual } = open();
      native.state.failing.set('immediate', busy());
      // As on Windows, where a short sleep takes longer.
      native.state.onBegin = () => vi.advanceTimersByTime(15);
      const from = Date.now();
      const save = vi.fn();
      expect(() => db.transaction(save)()).toThrow('database is locked');
      expect(save).not.toHaveBeenCalled();
      expect(Date.now() - from).toBeGreaterThanOrEqual(usual);
      expect(Date.now() - from).toBeLessThan(usual + 100);
      expect(waitOf(native.state.calls.at(-1))).toBe(usual);
    });

    it('gives up also when the clock of the PC is set back', () => {
      const { db, usual } = open();
      native.state.failing.set('immediate', busy());
      native.state.onBegin = () => vi.setSystemTime(Date.now() - 1_000);
      expect(() => db.transaction(() => 'saved')()).toThrow(
        'database is locked'
      );
      expect(begun().length).toBeLessThanOrEqual(usual);
    });

    it('never runs twice what ran already', () => {
      const { db } = open();
      const save = vi.fn(() => {
        throw busy();
      });
      expect(() => db.transaction(save)()).toThrow('database is locked');
      expect(save).toHaveBeenCalledTimes(1);
    });

    it('has the lock already inside another transaction', () => {
      const { db } = open();
      const inner = db.transaction(() => 'inner');
      expect(db.transaction(() => inner())()).toBe('inner');
      const waits = native.state.calls.filter((call) => waitOf(call) > 0);
      expect(waits).toHaveLength(2);
    });

    it('waits the shorter time while it opens', () => {
      const db = openSharedDatabase('/shared.db');
      native.state.calls = [];
      db.transaction(() => 'step')();
      expect(waitOf(native.state.calls.at(-1))).toBe(native.state.timeout);
    });
  });

  it('waits a shorter time while it opens than afterwards', () => {
    const db = openSharedDatabase('/shared.db');
    finishOpeningDatabase(db);
    const later = Number(
      /^busy_timeout = (\d+)$/.exec(native.state.calls.at(-1) ?? '')?.[1]
    );
    expect(native.state.timeout).toBeGreaterThan(0);
    expect(later).toBeGreaterThan(native.state.timeout ?? 0);
  });

  it('closes the connection when the database is busy, so it can be opened again', () => {
    native.state.failing.set('journal_mode = WAL', busy());
    expect(() => openSharedDatabase('/shared.db')).toThrow(
      'database is locked'
    );
    expect(native.state.calls).toEqual(['journal_mode = WAL', 'close']);

    native.state.failing.clear();
    const db = openSharedDatabase('/shared.db');
    native.state.calls = [];
    expect(() =>
      whileOpeningDatabase(db, () => {
        throw busy();
      })
    ).toThrow('database is locked');
    expect(native.state.calls).toEqual(['close']);
  });
});

describe('runSchemaStep', () => {
  it('only looks when the step is done already', () => {
    const db = openSharedDatabase('/shared.db');
    native.state.calls = [];
    const step = vi.fn();
    runSchemaStep(db, step);
    expect(step).toHaveBeenCalledTimes(1);
    expect(native.state.calls).toEqual(['BEGIN deferred']);
  });

  it('starts the step over under the lock when another Hub wrote in between', () => {
    const db = openSharedDatabase('/shared.db');
    native.state.calls = [];
    const step = vi.fn().mockImplementationOnce(() => {
      throw busy('SQLITE_BUSY_SNAPSHOT');
    });
    runSchemaStep(db, step);
    expect(step).toHaveBeenCalledTimes(2);
    expect(begun()).toEqual(['BEGIN deferred', 'BEGIN immediate']);
  });

  it('does not repeat a step that failed for another reason', () => {
    const db = openSharedDatabase('/shared.db');
    const step = vi.fn(() => {
      throw busy('SQLITE_CORRUPT');
    });
    expect(() => runSchemaStep(db, step)).toThrow();
    expect(step).toHaveBeenCalledTimes(1);
  });
});

describe('retryWhileBusy', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('tries again until the other Hub is done, and says so in the log', async () => {
    let freeAt = Date.now() + 120_000;
    const action = vi.fn(() => {
      if (Date.now() < freeAt) throw busy();
      return 'saved';
    });
    const result = retryWhileBusy('a message', action);
    await vi.advanceTimersByTimeAsync(119_000);
    const tries = action.mock.calls.length;
    // The pauses grow: a database that stays busy is asked now and then.
    expect(tries).toBeGreaterThan(5);
    expect(tries).toBeLessThan(20);
    expect(logged.warn).toHaveBeenCalledTimes(tries);
    freeAt = 0;
    await vi.advanceTimersByTimeAsync(15_000);
    await expect(result).resolves.toBe('saved');
  });

  it('gives up with the busy error, never with a result', async () => {
    const result = retryWhileBusy(
      'a message',
      () => {
        throw busy();
      },
      { giveUpAfterMs: 5_000 }
    );
    const outcome = expect(result).rejects.toMatchObject({
      code: 'SQLITE_BUSY',
    });
    await vi.advanceTimersByTimeAsync(5_000);
    await outcome;
  });

  it('says that it waits, and only then', async () => {
    const onBusy = vi.fn();
    await retryWhileBusy('a test', () => 'done', { onBusy });
    expect(onBusy).not.toHaveBeenCalled();

    let isFree = false;
    const saving = retryWhileBusy(
      'a test',
      () => {
        if (!isFree) throw busy();
        return 'done';
      },
      { onBusy }
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(onBusy).toHaveBeenCalledTimes(1);
    isFree = true;
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(saving).resolves.toBe('done');
  });

  it('stops when nobody wants it any more', async () => {
    let wanted = true;
    const action = vi.fn(() => {
      throw busy();
    });
    const result = retryWhileBusy('opening Q-Chat', action, {
      isWanted: () => wanted,
    });
    const outcome = expect(result).rejects.toThrow('database is locked');
    wanted = false;
    await vi.advanceTimersByTimeAsync(1_000);
    await outcome;
    expect(action).toHaveBeenCalledTimes(1);
  });

  it('does not repeat what failed for another reason', async () => {
    const action = vi.fn(async () => {
      throw new Error('no such table');
    });
    await expect(retryWhileBusy('a message', action)).rejects.toThrow(
      'no such table'
    );
    expect(action).toHaveBeenCalledTimes(1);
  });
});

describe('keepBusyDatabaseOutOfErrorWindows', () => {
  const events = ['uncaughtException', 'unhandledRejection'] as const;
  const others = new Map<string, NodeJS.UncaughtExceptionListener[]>();

  beforeEach(() => {
    for (const event of events) {
      others.set(
        event,
        process.rawListeners(event) as NodeJS.UncaughtExceptionListener[]
      );
      process.removeAllListeners(event);
    }
  });

  afterEach(() => {
    for (const event of events) {
      process.removeAllListeners(event);
      for (const listener of others.get(event) ?? [])
        process.on(event as 'uncaughtException', listener);
    }
  });

  it.each(events)('opens no window for a busy database (%s)', (event) => {
    const emit = process.emit.bind(process) as (
      name: string,
      ...args: unknown[]
    ) => boolean;
    const openWindow = vi.fn();
    const electronsOwn = vi.fn();
    process.on(event as 'uncaughtException', electronsOwn);
    process.on(event as 'uncaughtException', openWindow);
    keepBusyDatabaseOutOfErrorWindows();

    emit(event, busy('SQLITE_BUSY_SNAPSHOT'));
    expect(openWindow).not.toHaveBeenCalled();
    expect(electronsOwn).not.toHaveBeenCalled();
    expect(logged.warn).toHaveBeenCalledTimes(1);
    expect(String(logged.warn.mock.calls[0])).toContain('database is locked');

    // Everything else is shown as before.
    const broken = new Error('something else');
    emit(event, broken, 'origin');
    expect(openWindow).toHaveBeenCalledExactlyOnceWith(broken, 'origin');
    expect(electronsOwn).toHaveBeenCalledTimes(1);
    expect(logged.warn).toHaveBeenCalledTimes(1);
    // Electron opens its own window when it is the only one listening.
    expect(process.listenerCount(event)).toBeGreaterThan(1);
  });
});

describe('saves of the same thing', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('leaves the newest choice, also when an older one had to wait', async () => {
    let isBusy = true;
    let stored = '';
    const save = (value: string, thing = 'expiry') =>
      saveInOrder(thing, () =>
        retryWhileBusy('a test', () => {
          if (isBusy) throw busy();
          stored = value;
          return value;
        })
      );
    const first = save('1 day');
    await vi.advanceTimersByTimeAsync(300);
    isBusy = false;
    const second = save('1 week');
    // Something else doesn't wait for it.
    await expect(save('another', 'reminder')).resolves.toBe('another');
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(first).resolves.toBe('1 day');
    await expect(second).resolves.toBe('1 week');
    expect(stored).toBe('1 week');
  });

  it('goes on after one that was not saved', async () => {
    const first = saveInOrder('expiry', () => Promise.reject(busy()));
    const second = saveInOrder('expiry', async () => 'saved');
    await expect(first).rejects.toThrow('database is locked');
    await expect(second).resolves.toBe('saved');
  });
});
