/**
 * The SQLite files in `qortal-shared` are open in every Hub of this PC at
 * once, so another Hub can be writing at any moment. Everything here is about
 * waiting for it.
 */

import Database, { type Database as DB } from 'better-sqlite3';
import { warn as loggerWarn } from './logger';

/**
 * How long one statement waits for another Hub's write. The main thread stands
 * still that long, and the desktop calls a program that doesn't answer for
 * about 5 seconds "not responding". Two Hubs that store 80 messages a second
 * each wait 0.2 seconds at most on a busy PC, so this is plenty; what may take
 * longer waits with `retryWhileBusy`.
 */
const BUSY_TIMEOUT_MS = 2_000;
/** While a database is opened: whoever opens it tries again later. */
const OPENING_BUSY_TIMEOUT_MS = 1_000;
/**
 * How often a transaction looks whether the lock is free. SQLite itself looks
 * less and less often, up to 100 ms apart, and so misses the short breaks of a
 * Hub that writes a lot.
 */
const LOOK_FOR_LOCK_MS = 1;

const RETRY_FIRST_PAUSE_MS = 250;
const RETRY_LONGEST_PAUSE_MS = 15_000;

/** Another Hub holds the write lock; nothing of the statement was written. */
export function isDatabaseBusy(error: unknown): boolean {
  const code = (error as { code?: unknown } | null | undefined)?.code;
  return typeof code === 'string' && code.startsWith('SQLITE_BUSY');
}

/** How long a statement of this database waits now. */
const waitsMs = new WeakMap<DB, number>();

/** A transaction that waits until it has the write lock, and then runs. */
function lockFirst(
  db: DB,
  transaction: DB['transaction'],
  run: (...args: unknown[]) => unknown
) {
  let ran = false;
  const { deferred, immediate } = transaction((...args: unknown[]) => {
    ran = true;
    return run(...args);
  });
  const start = (...args: unknown[]): unknown => {
    // Inside another transaction: that one has the lock.
    if (db.inTransaction) return immediate(...args);
    const waitMs = waitsMs.get(db) ?? BUSY_TIMEOUT_MS;
    const giveUpAt = Date.now() + waitMs;
    ran = false;
    db.pragma(`busy_timeout = ${LOOK_FOR_LOCK_MS}`);
    try {
      for (let look = 1; ; look += 1) {
        try {
          return immediate(...args);
        } catch (error) {
          if (ran || !isDatabaseBusy(error)) throw error;
          if (look * LOOK_FOR_LOCK_MS >= waitMs || Date.now() >= giveUpAt) {
            throw error;
          }
        }
      }
    } finally {
      db.pragma(`busy_timeout = ${waitMs}`);
    }
  };
  return Object.assign(start, { deferred, immediate: start });
}

/**
 * Opens a database other Hubs share. Its `transaction()` takes the write lock
 * before it reads: one that reads first and writes later fails at once, without
 * waiting, when another Hub wrote in between. A transaction that only reads is
 * called with `.deferred()` and takes no lock.
 */
export function openSharedDatabase(dbPath: string): DB {
  const db = new Database(dbPath, { timeout: OPENING_BUSY_TIMEOUT_MS });
  waitsMs.set(db, OPENING_BUSY_TIMEOUT_MS);
  try {
    db.pragma('journal_mode = WAL');
    db.pragma('synchronous = NORMAL');
  } catch (error) {
    db.close();
    throw error;
  }
  const transaction = db.transaction.bind(db) as DB['transaction'];
  db.transaction = ((run: (...args: unknown[]) => unknown) =>
    lockFirst(db, transaction, run)) as unknown as DB['transaction'];
  return db;
}

/**
 * Something the database needs before it can be used. When it fails the
 * connection is closed, so the file can be opened again later.
 */
export function whileOpeningDatabase(db: DB, prepare: () => void): void {
  try {
    prepare();
  } catch (error) {
    db.close();
    throw error;
  }
}

/** The database is open: from now on a statement waits as long as usual. */
export function finishOpeningDatabase(db: DB): void {
  waitsMs.set(db, BUSY_TIMEOUT_MS);
  db.pragma(`busy_timeout = ${BUSY_TIMEOUT_MS}`);
}

/**
 * One step of a database's schema: all of it or nothing. A step that is done
 * only looks, and looking needs no lock. When another Hub wrote after this one
 * looked, the step starts over under the lock.
 */
export function runSchemaStep(db: DB, step: () => void): void {
  const run = db.transaction(step);
  try {
    run.deferred();
  } catch (error) {
    if (!isDatabaseBusy(error)) throw error;
    run();
  }
}

/**
 * Runs `action`, and again after a pause as long as another Hub keeps the
 * database busy. The pauses grow, and main is free in them. Gives up with the
 * busy error after `giveUpAfterMs`, or when `isWanted` says no.
 */
export async function retryWhileBusy<T>(
  label: string,
  action: () => T | Promise<T>,
  options: {
    giveUpAfterMs?: number;
    isWanted?: () => boolean;
    onBusy?: () => void;
  } = {}
): Promise<T> {
  const giveUpAt = Date.now() + (options.giveUpAfterMs ?? Infinity);
  let pauseMs = RETRY_FIRST_PAUSE_MS;
  for (;;) {
    try {
      return await action();
    } catch (error) {
      if (!isDatabaseBusy(error)) throw error;
      if (Date.now() + pauseMs > giveUpAt) throw error;
      logDatabaseBusy(`${label}, trying again in ${pauseMs} ms`, error);
      options.onBusy?.();
      await new Promise<void>((resolve) => setTimeout(resolve, pauseMs));
      if (options.isWanted && !options.isWanted()) throw error;
      pauseMs = Math.min(RETRY_LONGEST_PAUSE_MS, pauseMs * 2);
    }
  }
}

const lastSaves = new Map<string, Promise<unknown>>();

/**
 * Runs saves of the same thing one after another, so an older choice that had
 * to wait for another Hub never ends up over a newer one.
 */
export function saveInOrder<T>(
  thing: string,
  save: () => Promise<T>
): Promise<T> {
  const before = lastSaves.get(thing);
  const saving = before ? before.then(save, save) : save();
  lastSaves.set(thing, saving);
  const forget = () => {
    if (lastSaves.get(thing) === saving) lastSaves.delete(thing);
  };
  saving.then(forget, forget);
  return saving;
}

export function logDatabaseBusy(label: string, error: unknown): void {
  loggerWarn(
    `[SharedDatabase] Another Hub keeps the database busy: ${label}:`,
    error instanceof Error ? error.message : error
  );
}

/**
 * A busy database that nothing caught gets a line in the log, not a window:
 * it is over a moment later, and nobody can do anything about it. Called after
 * whatever shows windows for uncaught errors has started listening.
 */
export function keepBusyDatabaseOutOfErrorWindows(): void {
  for (const event of ['uncaughtException', 'unhandledRejection'] as const) {
    const listeners = process.rawListeners(event) as Array<
      (...args: unknown[]) => void
    >;
    process.removeAllListeners(event);
    const listen = process.on.bind(process) as (
      name: string,
      listener: (...args: unknown[]) => void
    ) => void;
    listen(event, (error) => {
      if (isDatabaseBusy(error)) {
        logDatabaseBusy(
          'uncaught',
          error instanceof Error ? (error.stack ?? error) : error
        );
      }
    });
    // One by one, as before: Electron's own window stays away as long as
    // somebody else listens too.
    for (const listener of listeners) {
      listen(event, (error, ...rest) => {
        if (!isDatabaseBusy(error)) listener.call(process, error, ...rest);
      });
    }
  }
}
