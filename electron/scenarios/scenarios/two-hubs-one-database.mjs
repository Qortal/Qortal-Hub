/**
 * Two Hubs of one PC, one chat database: the other Hub writes, or holds the
 * write lock, while this one opens the database, sends and keeps its lists of
 * missing messages.
 *
 * Real better-sqlite3: who waits for whom can't be checked in Vitest. The other
 * Hub is a second connection; the one that writes all the time is a process of
 * its own, so that it also writes in the middle of this Hub's transactions.
 */

import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { ELECTRON_DIR } from '../builds.mjs';
import { Database, dbModule } from '../manager.mjs';

const GROUP = 7401;
const WRITER = `
  const Database = require(process.argv[1]);
  const db = new Database(process.argv[2], { timeout: 30000 });
  db.exec('CREATE TABLE IF NOT EXISTS other_hub (n INTEGER)');
  const add = db.prepare('INSERT INTO other_hub VALUES (1)');
  process.stdout.write('writing');
  const until = Date.now() + 120000;
  (function next() {
    for (let i = 0; i < 20; i += 1) add.run();
    if (Date.now() < until) setTimeout(next, 2);
  })();
`;

const req = createRequire(join(ELECTRON_DIR, 'package.json'));
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** The other Hub in the middle of a write. */
function holdWriteLock(dbPath, timeout = 5_000) {
  const other = new Database(dbPath, { timeout });
  try {
    other.exec('BEGIN IMMEDIATE');
  } catch (error) {
    other.close();
    throw error;
  }
  return () => {
    if (!other.open) return;
    other.exec('ROLLBACK');
    other.close();
  };
}

async function startWriting(dbPath) {
  const child = spawn(
    process.execPath,
    ['-e', WRITER, req.resolve('better-sqlite3'), dbPath],
    { stdio: ['ignore', 'pipe', 'inherit'] }
  );
  await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', () => reject(new Error('the writer ended')));
    child.stdout.once('data', resolve);
  });
  child.removeAllListeners('exit');
  return () => child.kill('SIGKILL');
}

export default {
  name: 'two-hubs-one-database',
  delivery: 'direct',
  timeoutMs: 90_000,

  async run(ctx) {
    const alice = ctx.makeIdentity({ label: 'alice' });
    const bob = ctx.makeIdentity({ label: 'bob' });
    const router = ctx.createRouter();
    const bridge = router.register(alice);
    router.register(bob);
    const dbPath = join(ctx.workDir, 'shared.db');
    const filesDbPath = join(ctx.workDir, 'files.db');
    const { ReticulumResourceStore } = req(
      './build/src/reticulum-resource-store.js'
    );
    const openFiles = () =>
      new ReticulumResourceStore({
        rootDir: join(ctx.workDir, 'files'),
        tempDir: ctx.workDir,
        dbPath: filesDbPath,
      });
    const releases = [];
    let manager = null;
    ctx.onCleanup(() => {
      for (const release of releases) release();
      manager?.close();
    });

    const startManager = () => {
      const started = ctx.makeManager({
        identity: alice,
        bridge,
        dbPath,
        canSign: true,
      });
      ctx.joinGroup(started, GROUP, alice.address);
      return started;
    };
    manager = startManager();
    for (let i = 1; i <= 5; i += 1) {
      const event = ctx.signEvent(bob, ctx.chat, {
        groupId: GROUP,
        authorSeq: i * 3,
        encryptedPayload: JSON.stringify({ messageText: `needle ${i}` }),
      });
      await ctx.deliverEventDirect(manager, event, bob);
    }
    await ctx.settle();
    manager.close();
    manager = null;
    // Once more, so that every step of the start is done.
    new dbModule.ReticulumChatDatabase(dbPath).close();
    openFiles().close();

    await ctx.check(
      'a finished chat database opens while another Hub writes',
      () => {
        const release = holdWriteLock(dbPath);
        releases.push(release);
        const startedAt = Date.now();
        try {
          const db = new dbModule.ReticulumChatDatabase(dbPath);
          const tookMs = Date.now() - startedAt;
          release();
          db.close();
          return `${tookMs} ms`;
        } finally {
          release();
        }
      }
    );

    await ctx.check(
      'a finished file database opens while another Hub writes',
      () => {
        const release = holdWriteLock(filesDbPath);
        releases.push(release);
        const startedAt = Date.now();
        try {
          openFiles().close();
        } finally {
          release();
        }
        return `${Date.now() - startedAt} ms`;
      }
    );

    manager = startManager();
    await ctx.check(
      'a message waits for a Hub that writes for longer than a statement waits',
      async () => {
        const event = ctx.signEvent(alice, ctx.chat, {
          groupId: GROUP,
          encryptedPayload: JSON.stringify({ messageText: 'patience' }),
        });
        const release = holdWriteLock(dbPath);
        releases.push(release);
        setTimeout(release, 7_000);
        const startedAt = Date.now();
        const result = await manager.publishEvent(event);
        const tookMs = Date.now() - startedAt;
        if (result?.ok !== true) throw new Error(JSON.stringify(result));
        const stored = ctx
          .historyIds(manager, GROUP)
          .filter((id) => id === event.eventId).length;
        if (stored !== 1) throw new Error(`stored ${stored} times`);
        if (tookMs < 5_000) throw new Error(`the lock held ${tookMs} ms only`);
        return `${tookMs} ms`;
      }
    );

    await ctx.check(
      'the number of your direct messages is known while another Hub writes',
      () => {
        const streamId = manager.getDirectAuthorStreamId(alice.address);
        const release = holdWriteLock(dbPath);
        releases.push(release);
        const startedAt = Date.now();
        try {
          if (manager.getDirectAuthorStreamId(alice.address) !== streamId) {
            throw new Error('another number');
          }
        } finally {
          release();
        }
        return `${Date.now() - startedAt} ms`;
      }
    );

    await ctx.check(
      'groups marked as read while another Hub writes reach your other devices',
      () => {
        const pending = () =>
          manager.db.db
            .prepare(
              'SELECT COUNT(*) AS n FROM rchat_pending_device_read_state'
            )
            .get().n;
        const before = pending();
        // The other Hub starts writing as soon as it can after the marks.
        const mark = manager.db.markChannelsRead.bind(manager.db);
        let release = () => {};
        manager.db.markChannelsRead = (...args) => {
          const marked = mark(...args);
          try {
            release = holdWriteLock(dbPath, 0);
            releases.push(release);
          } catch (error) {
            if (error.code !== 'SQLITE_BUSY') throw error;
          }
          return marked;
        };
        let result;
        try {
          result = manager.markGroupsRead([GROUP], alice.address);
        } catch (error) {
          if (error.code !== 'SQLITE_BUSY') throw error;
          release();
          delete manager.db.markChannelsRead;
          result = manager.markGroupsRead([GROUP], alice.address);
        } finally {
          release();
          delete manager.db.markChannelsRead;
        }
        if (pending() <= before) {
          throw new Error(`not queued: ${JSON.stringify(result)}`);
        }
        return `${result.channelsMarked} marked and queued`;
      }
    );

    await ctx.check(
      'a note to yourself that met another Hub halfway is stored whole',
      async () => {
        manager.setLocalDmAddresses([alice.address]);
        const note = ctx.signDirectEvent(alice, alice, ctx.chat);
        const markRead = manager.db.markDirectRead.bind(manager.db);
        let interrupted = 0;
        manager.db.markDirectRead = (...args) => {
          if (interrupted === 0) {
            interrupted += 1;
            if (!manager.db.hasDirectEvent(note.eventId)) {
              throw new Error('nothing was stored yet');
            }
            throw Object.assign(new Error('database is locked'), {
              code: 'SQLITE_BUSY',
            });
          }
          return markRead(...args);
        };
        const sent = await manager.publishDirectEvent(note);
        delete manager.db.markDirectRead;
        if (sent?.ok !== true) throw new Error(JSON.stringify(sent));
        const summary = manager
          .getDirectSummaries(alice.address)
          .find((entry) => entry.conversationId === note.conversationId);
        if (!summary) throw new Error('not stored');
        if (summary.unreadCount !== 0) {
          throw new Error(`${summary.unreadCount} unread`);
        }
        return 'stored and read';
      }
    );

    await ctx.check(
      'writes that read first go through while another Hub writes all the time',
      async () => {
        const stop = await startWriting(dbPath);
        releases.push(stop);
        const errors = [];
        const rounds = 400;
        // Bob's stored messages lie inside the range, so it is split around
        // them: read first, then written.
        for (let i = 1; i <= rounds; i += 1) {
          try {
            manager.db.scheduleMissingRange(
              GROUP,
              bob.address,
              'c'.repeat(32),
              1,
              20 + i,
              '',
              0
            );
          } catch (error) {
            errors.push(error.code);
          }
          if (i % 20 === 0) await pause(1);
        }
        stop();
        if (errors.length) {
          throw new Error(
            `${errors.length} of ${rounds}: ${[...new Set(errors)].join(', ')}`
          );
        }
        return `${rounds} writes`;
      }
    );

    const deleted = ctx.signEvent(bob, ctx.chat, {
      groupId: GROUP,
      authorSeq: 40,
      encryptedPayload: JSON.stringify({ messageText: 'takenback' }),
    });
    const holding = () => {
      const { db } = manager.db;
      return [
        ['reticulum_chat_events', 'encrypted_payload'],
        ['rchat_message_projection', 'encrypted_payload'],
        ['reticulum_chat_search_index', 'search_text'],
        ['reticulum_chat_search_fts', 'search_text'],
      ]
        .filter(
          ([table, column]) =>
            db
              .prepare(
                `SELECT COUNT(*) AS n FROM ${table} WHERE ${column} LIKE '%takenback%'`
              )
              .get().n > 0
        )
        .map(([table]) => table);
    };

    await ctx.check(
      'a deleted message that an older Hub removed halfway is removed at the next start',
      async () => {
        await ctx.deliverEventDirect(manager, deleted, bob);
        await ctx.settle();
        if (holding().length !== 4) throw new Error(`only in ${holding()}`);
        const { db } = manager.db;
        const copy = (table) =>
          db
            .prepare(
              `SELECT rowid AS rowid, * FROM ${table} WHERE group_id = ?`
            )
            .all(GROUP)
            .filter((row) => JSON.stringify(row).includes('takenback'));
        const kept = [
          'rchat_message_projection',
          'reticulum_chat_search_index',
          'reticulum_chat_search_fts',
          'reticulum_chat_events',
        ].map((table) => [table, copy(table)]);
        await ctx.deliverEventDirect(
          manager,
          ctx.signEvent(bob, ctx.chat, {
            groupId: GROUP,
            authorSeq: 41,
            eventType: 'delete',
            targetEventId: deleted.eventId,
            encryptedPayload: '{}',
          }),
          bob
        );
        await ctx.settle();
        if (holding().length) throw new Error(`still in ${holding()}`);
        // As an older Hub leaves it: the message is emptied, the rest isn't;
        // or it got no further than storing the delete.
        for (const count of [3, 4]) {
          for (const [table, rows] of kept.slice(0, count)) {
            for (const row of rows) {
              const names = Object.keys(row);
              manager.db.db
                .prepare(
                  `INSERT OR REPLACE INTO ${table} (${names.join(', ')})
                   VALUES (${names.map(() => '?').join(', ')})`
                )
                .run(...Object.values(row));
            }
          }
          if (holding().length !== count) {
            throw new Error(`put back in ${holding()}`);
          }
          manager.close();
          manager = startManager();
          if (holding().length) {
            throw new Error(`still in ${holding()}, of ${count}`);
          }
        }
        return 'gone from 3 and from 4 tables';
      }
    );

    await ctx.check(
      'a damaged search index does not cost a message',
      async () => {
        const event = ctx.signEvent(bob, ctx.chat, {
          groupId: GROUP,
          authorSeq: 42,
          encryptedPayload: JSON.stringify({ messageText: 'still here' }),
        });
        const index = manager.db.refreshMessageProjectionIndexes;
        let hits = 0;
        manager.db.refreshMessageProjectionIndexes = () => {
          hits += 1;
          throw Object.assign(new Error('database disk image is malformed'), {
            code: 'SQLITE_CORRUPT_VTAB',
          });
        };
        await Promise.resolve(
          ctx.deliverEventDirect(manager, event, bob)
        ).catch(() => undefined);
        manager.db.refreshMessageProjectionIndexes = index;
        if (hits === 0) throw new Error('the index was not asked');
        manager.close();
        manager = startManager();
        if (!ctx.historyIds(manager, GROUP).includes(event.eventId)) {
          throw new Error('lost');
        }
        return 'stored';
      }
    );
  },
};
