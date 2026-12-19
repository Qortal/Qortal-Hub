/**
 * The record that a group encrypts, as Hub's window reads and sets it.
 *
 * `markE2eGroup` stores it in the shared database (never removed, first
 * reason kept) only while an account is signed in and Hub isn't locked;
 * `getE2eGroupIds` lists every marked group. Another manager on the same
 * database, as another Hub instance on the PC, sees the same list.
 *
 * Real better-sqlite3 (the SQL can't be checked in Vitest).
 */

import { join } from 'node:path';
import { Database } from '../manager.mjs';

const FIRST = 7300;
const SECOND = 7301;
const REFUSED = 7302;

function readRows(dbPath, sql, ...params) {
  const db = new Database(dbPath, { readonly: true });
  try {
    return db.prepare(sql).all(...params);
  } finally {
    db.close();
  }
}

export default {
  name: 'e2e-group-marker',
  delivery: 'direct',

  async run(ctx) {
    const bob = ctx.makeIdentity({ label: 'bob' });
    const router = ctx.createRouter();
    const bobBridge = router.register(bob);
    const dbPath = join(ctx.workDir, 'bob.db');

    let bobManager = ctx.makeManager({
      identity: bob,
      bridge: bobBridge,
      dbPath,
    });
    ctx.onCleanup(() => {
      try {
        bobManager.close();
      } catch {}
    });
    bobManager.setLocalDmAddresses([bob.address]);

    await ctx.check('no group is marked at first', () => {
      const ids = bobManager.getE2eGroupIds();
      if (ids.length !== 0) throw new Error(`marked ${ids.join(',')}`);
      return 'empty';
    });

    await ctx.check('marks are stored and listed, lowest ID first', () => {
      const second = bobManager.markE2eGroup(SECOND, 'recipients');
      const first = bobManager.markE2eGroup(FIRST, 'key_notice');
      if (!second.ok || !first.ok) {
        throw new Error(`${JSON.stringify(second)} ${JSON.stringify(first)}`);
      }
      const again = bobManager.markE2eGroup(SECOND, 'key_notice');
      if (!again.ok) throw new Error('a second mark refused');
      const ids = bobManager.getE2eGroupIds();
      if (ids.join(',') !== `${FIRST},${SECOND}`) {
        throw new Error(`listed ${ids.join(',')}`);
      }
      const rows = readRows(
        dbPath,
        'SELECT group_id, reason FROM rchat_e2e_groups ORDER BY group_id'
      );
      const reasons = rows.map((row) => `${row.group_id}:${row.reason}`);
      if (reasons.join(',') !== `${FIRST}:key_notice,${SECOND}:recipients`) {
        throw new Error(`rows ${reasons.join(',')}`);
      }
      return reasons.join(', ');
    });

    await ctx.check('nothing is marked while locked or signed out', () => {
      bobManager.setLocked(true);
      const locked = bobManager.markE2eGroup(REFUSED, 'recipients');
      bobManager.setLocked(false);
      bobManager.setLocalDmAddresses([]);
      const signedOut = bobManager.markE2eGroup(REFUSED, 'recipients');
      bobManager.setLocalDmAddresses([bob.address]);
      if (locked.ok || signedOut.ok) {
        throw new Error(
          `${JSON.stringify(locked)} ${JSON.stringify(signedOut)}`
        );
      }
      const rows = readRows(
        dbPath,
        'SELECT group_id FROM rchat_e2e_groups WHERE group_id = ?',
        REFUSED
      );
      if (rows.length !== 0) throw new Error('refused mark stored');
      return `${locked.reason}, ${signedOut.reason}`;
    });

    await ctx.check('another instance on the same database sees them', () => {
      const other = ctx.makeManager({
        identity: bob,
        bridge: bobBridge,
        dbPath,
      });
      try {
        const ids = other.getE2eGroupIds();
        if (ids.join(',') !== `${FIRST},${SECOND}`) {
          throw new Error(`listed ${ids.join(',')}`);
        }
        return ids.join(',');
      } finally {
        other.close();
      }
    });

    bobManager.close();
    bobManager = ctx.makeManager({ identity: bob, bridge: bobBridge, dbPath });
    await ctx.check('the marks survive a restart', () => {
      const ids = bobManager.getE2eGroupIds();
      if (ids.join(',') !== `${FIRST},${SECOND}`) {
        throw new Error(`listed ${ids.join(',')}`);
      }
      return ids.join(',');
    });
  },
};
