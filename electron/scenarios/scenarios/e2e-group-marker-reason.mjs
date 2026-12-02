/**
 * With the group send switch off, a group encrypts only when sealed events of
 * it were stored on this PC. Main's record says so: storing a group
 * envelope makes the group's reason `envelope_stored`, even when the group
 * was recorded first for another reason (a key with recipients, a key
 * notice), and a Hub that starts (or hears from another instance) upgrades
 * groups that hold sealed rows written by a version that kept the first
 * reason. The renderer reads it with the marked groups
 * (`getE2eGroupRecords`).
 *
 * Real better-sqlite3 (the SQL can't be checked in Vitest).
 */

import { join } from 'node:path';
import { Database } from '../manager.mjs';

const RECORDED_FIRST = 7320;
const OLDER_WRITE = 7321;
const PLAIN_ONLY = 7322;
const NOTIFIED = 7323;

function key(fill) {
  const bytes = new Uint8Array(32).fill(fill);
  bytes[0] = 1;
  return bytes;
}

function withDb(dbPath, readonly, fn) {
  const db = new Database(dbPath, { readonly });
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

const reasonsOf = (dbPath) =>
  withDb(dbPath, true, (db) =>
    db
      .prepare(
        'SELECT group_id, reason, marked_at FROM rchat_e2e_groups ORDER BY group_id'
      )
      .all()
  );

const describe = (records) =>
  records
    .map((record) => `${record.groupId}:${record.envelopeStored ? 'E' : '-'}`)
    .join(',');

export default {
  name: 'e2e-group-marker-reason',
  delivery: 'direct',
  timeoutMs: 60_000,

  async run(ctx) {
    const alice = ctx.makeIdentity({ label: 'alice-admin' });
    const bob = ctx.makeIdentity({ label: 'bob' });
    const router = ctx.createRouter();
    router.register(alice);
    const bobBridge = router.register(bob);
    const dbPath = join(ctx.workDir, 'bob.db');
    const groups = [RECORDED_FIRST, OLDER_WRITE, PLAIN_ONLY, NOTIFIED];
    const groupKey = key(41);

    const open = () => {
      const manager = ctx.makeManager({
        identity: bob,
        bridge: bobBridge,
        dbPath,
        canSign: true,
      });
      manager.setLocalDmAddresses([bob.address]);
      manager.setLocalGroupMemberships(
        groups.map((groupId) => ({
          groupId,
          localAddress: bob.address,
          isAdmin: false,
        }))
      );
      for (const groupId of groups) manager.subscribeGroup(groupId);
      return manager;
    };
    let bobManager = open();
    const managers = new Set([bobManager]);
    ctx.onCleanup(() => {
      for (const manager of managers) {
        try {
          manager.close();
        } catch {}
      }
    });

    const base = Date.now() - 60_000;
    let seq = 0;
    const message = (groupId, sealed) => {
      seq += 1;
      const fields = {
        eventId: `marker-reason-${groupId}-${seq}`,
        groupId,
        channelId: 'general',
        eventType: 'message',
        timestamp: base + seq * 1_000,
        authorSeq: seq,
      };
      const text = JSON.stringify({ messageText: `<p>hello ${seq}</p>` });
      return sealed
        ? ctx.signEvent(alice, ctx.chat, {
            ...fields,
            seal: {
              scope: 'g',
              key: groupKey,
              keyNumber: 1,
              plaintext: text,
              expiryDurationMs: 0,
            },
          })
        : ctx.signEvent(alice, ctx.chat, {
            ...fields,
            encryptedPayload: text,
          });
    };

    await ctx.check(
      'a group recorded from a key is not marked as holding sealed events',
      () => {
        for (const [groupId, reason] of [
          [RECORDED_FIRST, 'recipients'],
          [PLAIN_ONLY, 'key_notice'],
          [NOTIFIED, 'recipients'],
        ]) {
          const result = bobManager.markE2eGroup(groupId, reason);
          if (!result.ok)
            throw new Error(`${groupId}: ${JSON.stringify(result)}`);
        }
        const records = bobManager.getE2eGroupRecords();
        const text = describe(records);
        if (text !== `${RECORDED_FIRST}:-,${PLAIN_ONLY}:-,${NOTIFIED}:-`) {
          throw new Error(`records ${text}`);
        }
        const ids = bobManager.getE2eGroupIds().join(',');
        if (ids !== `${RECORDED_FIRST},${PLAIN_ONLY},${NOTIFIED}`) {
          throw new Error(`ids ${ids}`);
        }
        return text;
      }
    );

    const markedAt = reasonsOf(dbPath).find(
      (row) => row.group_id === RECORDED_FIRST
    )?.marked_at;

    await ctx.check('storing a sealed event upgrades the reason', async () => {
      if (
        !(await ctx.deliverEventDirect(
          bobManager,
          message(RECORDED_FIRST, true),
          alice
        ))
      ) {
        throw new Error('sealed event not stored');
      }
      if (
        !(await ctx.deliverEventDirect(
          bobManager,
          message(PLAIN_ONLY, false),
          alice
        ))
      ) {
        throw new Error('plain event not stored');
      }
      await ctx.settle(200);
      const rows = reasonsOf(dbPath);
      const first = rows.find((row) => row.group_id === RECORDED_FIRST);
      const plain = rows.find((row) => row.group_id === PLAIN_ONLY);
      if (first?.reason !== 'envelope_stored') {
        throw new Error(`reason ${first?.reason}`);
      }
      if (first?.marked_at !== markedAt) {
        throw new Error('the first record time changed');
      }
      if (plain?.reason !== 'key_notice') {
        throw new Error(`a plain event changed the reason: ${plain?.reason}`);
      }
      const text = describe(bobManager.getE2eGroupRecords());
      if (text !== `${RECORDED_FIRST}:E,${PLAIN_ONLY}:-,${NOTIFIED}:-`) {
        throw new Error(`records ${text}`);
      }
      return text;
    });

    await ctx.check(
      'a later mark for another reason never takes it back',
      () => {
        bobManager.markE2eGroup(RECORDED_FIRST, 'key_notice');
        bobManager.markE2eGroup(RECORDED_FIRST, 'recipients');
        const row = reasonsOf(dbPath).find(
          (item) => item.group_id === RECORDED_FIRST
        );
        if (row?.reason !== 'envelope_stored') {
          throw new Error(`reason ${row?.reason}`);
        }
        return row.reason;
      }
    );

    // A version that kept the first reason (one with group keys but no
    // encrypted group chat yet) stored sealed rows of a group it had recorded
    // from a key: the row is marked as sealed, the reason isn't.
    await ctx.check(
      'an older write: sealed rows under another reason',
      async () => {
        if (
          !(await ctx.deliverEventDirect(
            bobManager,
            message(OLDER_WRITE, true),
            alice
          ))
        ) {
          throw new Error('sealed event not stored');
        }
        await ctx.settle(200);
        withDb(dbPath, false, (db) => {
          db.prepare(
            `UPDATE rchat_e2e_groups SET reason = 'recipients' WHERE group_id = ?`
          ).run(OLDER_WRITE);
        });
        const scopes = withDb(dbPath, true, (db) =>
          db
            .prepare(
              `SELECT e2e_scope FROM reticulum_chat_events WHERE group_id = ?`
            )
            .all(OLDER_WRITE)
            .map((row) => row.e2e_scope)
        );
        if (scopes.join(',') !== 'g') throw new Error(`scopes ${scopes}`);
        return 'recipients with a sealed row';
      }
    );

    bobManager.close();
    managers.delete(bobManager);
    bobManager = open();
    managers.add(bobManager);

    await ctx.check('a restart upgrades groups holding sealed rows', () => {
      const rows = reasonsOf(dbPath);
      const older = rows.find((row) => row.group_id === OLDER_WRITE);
      const plain = rows.find((row) => row.group_id === PLAIN_ONLY);
      if (older?.reason !== 'envelope_stored') {
        throw new Error(`older write ${older?.reason}`);
      }
      if (plain?.reason !== 'key_notice') {
        throw new Error(`plain-only group ${plain?.reason}`);
      }
      const text = describe(bobManager.getE2eGroupRecords());
      if (
        text !==
        `${RECORDED_FIRST}:E,${OLDER_WRITE}:E,${PLAIN_ONLY}:-,${NOTIFIED}:-`
      ) {
        throw new Error(`records ${text}`);
      }
      return text;
    });

    await ctx.check(
      "another instance's write is upgraded on its notification",
      async () => {
        // Another instance (an older version) stores a sealed row of a group
        // recorded from a key, keeping the first reason.
        if (
          !(await ctx.deliverEventDirect(
            bobManager,
            message(NOTIFIED, true),
            alice
          ))
        ) {
          throw new Error('sealed event not stored');
        }
        await ctx.settle(200);
        withDb(dbPath, false, (db) => {
          db.prepare(
            `UPDATE rchat_e2e_groups SET reason = 'recipients' WHERE group_id = ?`
          ).run(NOTIFIED);
        });
        const before = describe(bobManager.getE2eGroupRecords());
        bobManager.db.backfillE2eRows();
        const after = describe(bobManager.getE2eGroupRecords());
        if (
          !before.includes(`${NOTIFIED}:-`) ||
          !after.includes(`${NOTIFIED}:E`)
        ) {
          throw new Error(`before ${before}, after ${after}`);
        }
        return after;
      }
    );
  },
};
