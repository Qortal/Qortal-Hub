/**
 * Encrypted messages follow their channel's expiry, and leave nothing behind.
 *
 * - An envelope's `expiresInMs` is the channel's expiry when it was sent, for
 *   Hubs that can't read the channel's settings. It stands in only while the
 *   channel isn't known here: when the channel's expiry is set or changed,
 *   the envelope follows it, as a plain message does (never frozen at its
 *   `expiresInMs`, nor kept forever for `expiresInMs: 0`), also when an
 *   older version on the same database stored `expiresInMs` as its own.
 * - What was worked out from an opened message (`rchat_e2e_derived`: its
 *   search text and mentioned addresses) goes when the message expires, and
 *   when an older version on the same database pruned it.
 * - The marking pass after another instance's notification looks only at
 *   rows nobody marked yet (plain rows are marked `-` once), and still finds
 *   an envelope an older version wrote since, with its projection. The
 *   re-apply in the same pass looks only at opened messages where an older
 *   version reset something, and puts that back.
 *
 * Real better-sqlite3 (the SQL can't be checked in Vitest).
 */

import { join } from 'node:path';
import { Database } from '../manager.mjs';

const GROUP = 7205;
const DAY = 24 * 60 * 60 * 1000;

function groupKey(fill) {
  const bytes = new Uint8Array(32).fill(fill);
  bytes[0] = 1;
  return bytes;
}

function readRow(dbPath, sql, ...params) {
  const db = new Database(dbPath, { readonly: true });
  try {
    return db.prepare(sql).get(...params);
  } finally {
    db.close();
  }
}

function expiryOf(dbPath, eventId) {
  const row = readRow(
    dbPath,
    `SELECT timestamp, expires_at, message_expiry_duration_ms
     FROM reticulum_chat_events WHERE event_id = ?`,
    eventId
  );
  if (!row) throw new Error(`${eventId} not stored`);
  return {
    lifetime:
      row.expires_at == null ? null : Number(row.expires_at) - row.timestamp,
    own: row.message_expiry_duration_ms,
  };
}

export default {
  name: 'e2e-expiry-cleanup',
  delivery: 'direct',
  timeoutMs: 45_000,

  async run(ctx) {
    const alice = ctx.makeIdentity({ label: 'alice' });
    const bob = ctx.makeIdentity({ label: 'bob' });
    const router = ctx.createRouter();
    const bobBridge = router.register(bob);
    router.register(alice);
    const dbPath = join(ctx.workDir, 'bob.db');
    const key = groupKey(9);

    const bobManager = ctx.makeManager({
      identity: bob,
      bridge: bobBridge,
      dbPath,
    });
    ctx.onCleanup(() => {
      try {
        bobManager.close();
      } catch {}
    });
    ctx.joinGroup(bobManager, GROUP, bob.address);
    bobManager.setLocalDmAddresses([bob.address]);
    ctx.giveE2eKeys(bobManager, {
      group: [{ groupId: GROUP, scope: 'g', keyNumber: 1, key }],
    });

    const now = Date.now();
    const sealed = (eventId, authorSeq, expiresInMs, text) =>
      ctx.signEvent(alice, ctx.chat, {
        eventId,
        groupId: GROUP,
        channelId: 'ch-x',
        timestamp: now - 10_000 + authorSeq,
        authorSeq,
        seal: {
          scope: 'g',
          key,
          keyNumber: 1,
          plaintext: JSON.stringify({ messageText: text, version: 3 }),
          expiresInMs,
        },
      });
    const sevenDays = sealed('e2e-exp-seven', 1, 7 * DAY, 'seven needle');
    const never = sealed('e2e-exp-zero', 2, 0, 'zero needle');
    const plain = ctx.signEvent(alice, ctx.chat, {
      eventId: 'e2e-exp-plain',
      groupId: GROUP,
      channelId: 'ch-x',
      timestamp: now - 10_000 + 3,
      authorSeq: 3,
      encryptedPayload: JSON.stringify({ messageText: 'plain', version: 3 }),
    });
    for (const event of [sevenDays, never, plain]) {
      await ctx.deliverEventDirect(bobManager, event, alice);
    }
    await ctx.settle(200);

    const db = bobManager.db;
    const channel = {
      groupId: GROUP,
      channelId: 'ch-x',
      name: 'X',
      position: 1,
      archived: false,
      writeMode: 'members',
      readMode: 'members',
      writeModeUpdatedAt: now - 20_000,
      createdBy: alice.address,
      createdAt: now - 20_000,
    };
    const setChannelExpiry = (expiryDurationMs, updatedAt) => {
      db.upsertChannel({ ...channel, expiryDurationMs, updatedAt });
      for (let i = 0; i < 20; i += 1) {
        if (!db.reconcileChannelMessageExpiries(GROUP, 'ch-x').hasMore) break;
      }
    };

    setChannelExpiry(30 * DAY, now - 19_000);
    await ctx.check(
      'the channel becomes known: envelopes take its expiry',
      () => {
        const results = [sevenDays, never, plain].map((event) => ({
          id: event.eventId,
          ...expiryOf(dbPath, event.eventId),
        }));
        for (const result of results) {
          if (result.lifetime !== 30 * DAY) {
            throw new Error(`${result.id}: ${JSON.stringify(result)}`);
          }
          if (result.own != null) {
            throw new Error(`${result.id} own expiry ${result.own}`);
          }
        }
        return '30 days for all three, no own expiry';
      }
    );

    // An older version on this database stores an envelope's `expiresInMs`
    // as the message's own expiry (it reads expiryDurationMs ?? expiresInMs).
    const older = new Database(dbPath);
    older
      .prepare(
        'UPDATE reticulum_chat_events SET message_expiry_duration_ms = ? WHERE event_id = ?'
      )
      .run(7 * DAY, sevenDays.eventId);
    older.close();
    setChannelExpiry(DAY, now - 18_000);
    await ctx.check(
      'a later channel expiry change reaches envelopes too',
      () => {
        for (const event of [sevenDays, never, plain]) {
          const result = expiryOf(dbPath, event.eventId);
          if (result.lifetime !== DAY || result.own != null) {
            throw new Error(`${event.eventId}: ${JSON.stringify(result)}`);
          }
        }
        return '1 day for all three';
      }
    );

    await ctx.check('opened text is derived while the message lives', () => {
      const derived = readRow(
        dbPath,
        'SELECT search_text FROM rchat_e2e_derived WHERE event_id = ?',
        sevenDays.eventId
      );
      if (!String(derived?.search_text ?? '').includes('needle')) {
        throw new Error(`derived ${JSON.stringify(derived)}`);
      }
      return 'derived row present';
    });

    db.pruneExpiredMessages(now + 2 * DAY);
    await ctx.check(
      'an expired message leaves no derived or waiting row',
      () => {
        const event = readRow(
          dbPath,
          'SELECT 1 AS found FROM reticulum_chat_events WHERE event_id = ?',
          sevenDays.eventId
        );
        if (event) throw new Error('not pruned');
        const derived = readRow(
          dbPath,
          'SELECT COUNT(*) AS n FROM rchat_e2e_derived WHERE event_id IN (?, ?)',
          sevenDays.eventId,
          never.eventId
        );
        if (derived.n !== 0) throw new Error(`${derived.n} derived rows left`);
        return 'gone with the message';
      }
    );

    // An older version prunes without knowing the derived table: a row
    // whose event is gone is dropped at the next backfill.
    const writable = new Database(dbPath);
    writable
      .prepare(
        `INSERT INTO rchat_e2e_derived
           (event_id, has_attachment, search_text, mentioned_addresses, opened_scope, updated_at)
         VALUES ('e2e-exp-orphan', 0, 'orphan needle', NULL, 'g', ?)`
      )
      .run(now);
    writable.close();
    db.backfillE2eRows();
    await ctx.check('a derived row whose event is gone is dropped', () => {
      const orphan = readRow(
        dbPath,
        'SELECT 1 AS found FROM rchat_e2e_derived WHERE event_id = ?',
        'e2e-exp-orphan'
      );
      if (orphan) throw new Error('orphan derived row kept');
      return 'dropped';
    });

    // The pass after another instance's notification looks only at rows
    // nobody marked yet: plain rows are marked `-` once.
    const plainLater = ctx.signEvent(alice, ctx.chat, {
      eventId: 'e2e-exp-plain-later',
      groupId: GROUP,
      channelId: 'ch-x',
      timestamp: now - 1_000,
      authorSeq: 10,
      encryptedPayload: JSON.stringify({ messageText: 'later', version: 3 }),
    });
    const sealedLater = ctx.signEvent(alice, ctx.chat, {
      eventId: 'e2e-exp-sealed-later',
      groupId: GROUP,
      channelId: 'ch-x',
      timestamp: now - 900,
      authorSeq: 11,
      seal: {
        scope: 'g',
        key,
        keyNumber: 1,
        plaintext: JSON.stringify({ messageText: 'later needle', version: 3 }),
      },
    });
    await ctx.deliverEventDirect(bobManager, plainLater, alice);
    await ctx.deliverEventDirect(bobManager, sealedLater, alice);
    await ctx.settle(200);
    const unmarkedCount = () =>
      readRow(
        dbPath,
        'SELECT COUNT(*) AS n FROM reticulum_chat_events WHERE e2e_scope IS NULL'
      ).n;
    db.backfillE2eRows();
    await ctx.check('every row is looked at once, plain ones too', () => {
      const left = unmarkedCount();
      if (left !== 0) throw new Error(`${left} rows left unmarked`);
      const plainRow = readRow(
        dbPath,
        'SELECT e2e_scope FROM reticulum_chat_events WHERE event_id = ?',
        plainLater.eventId
      );
      if (plainRow?.e2e_scope !== '-') {
        throw new Error(`plain row ${plainRow?.e2e_scope}`);
      }
      return 'none left';
    });

    // An older version writes an envelope (and its projection) unmarked.
    const legacy = new Database(dbPath);
    legacy
      .prepare(
        'UPDATE reticulum_chat_events SET e2e_scope = NULL WHERE event_id = ?'
      )
      .run(sealedLater.eventId);
    legacy
      .prepare(
        'UPDATE rchat_message_projection SET e2e_scope = NULL WHERE root_event_id = ?'
      )
      .run(sealedLater.eventId);
    legacy.close();
    db.backfillE2eRows();
    await ctx.check(
      'a row an older version wrote since is marked, with its projection',
      () => {
        const event = readRow(
          dbPath,
          'SELECT e2e_scope FROM reticulum_chat_events WHERE event_id = ?',
          sealedLater.eventId
        );
        const projection = readRow(
          dbPath,
          'SELECT e2e_scope FROM rchat_message_projection WHERE root_event_id = ?',
          sealedLater.eventId
        );
        if (event?.e2e_scope !== 'g' || projection?.e2e_scope !== 'g') {
          throw new Error(
            `event ${event?.e2e_scope}, projection ${projection?.e2e_scope}`
          );
        }
        return 'g and g';
      }
    );

    // The re-apply in that pass: only opened messages where an older version
    // reset something are looked at, not every one kept.
    const visited = [];
    const reapplyRow = db.reapplyE2eDerivedRow.bind(db);
    db.reapplyE2eDerivedRow = (row) => {
      visited.push(row.root_event_id);
      return reapplyRow(row);
    };
    db.backfillE2eRows();
    await ctx.check(
      'the re-apply skips opened messages left as they were',
      () => {
        if (visited.length !== 0) throw new Error(`visited ${visited}`);
        return 'none looked at';
      }
    );
    // What an older version's reset does: the full-text row (by the mirror
    // row's rowid) first, then the mirror row.
    const resetting = new Database(dbPath);
    const mirror = resetting
      .prepare(
        'SELECT rowid FROM reticulum_chat_search_index WHERE event_id = ?'
      )
      .get(sealedLater.eventId);
    if (!mirror) throw new Error('no search row to reset');
    resetting
      .prepare(
        'DELETE FROM reticulum_chat_search_fts WHERE rowid = ? AND event_id = ?'
      )
      .run(mirror.rowid, sealedLater.eventId);
    resetting
      .prepare('DELETE FROM reticulum_chat_search_index WHERE event_id = ?')
      .run(sealedLater.eventId);
    resetting.close();
    const { reapplied } = db.backfillE2eRows();
    await ctx.check(
      'and puts back the search row an older version removed',
      () => {
        const search = readRow(
          dbPath,
          'SELECT search_text FROM reticulum_chat_search_index WHERE event_id = ?',
          sealedLater.eventId
        );
        if (
          visited.join(',') !== sealedLater.eventId ||
          reapplied !== 1 ||
          !String(search?.search_text ?? '').includes('needle')
        ) {
          throw new Error(
            `visited ${visited}, reapplied ${reapplied}, search ${search?.search_text}`
          );
        }
        return 'that message only, search row back';
      }
    );
  },
};
