/**
 * An older Hub (QCHAT_LEGACY_BUILD, e.g. 3.0.3) and this checkout's Hub share
 * one chat database, as two Hub instances on one PC do.
 *
 * The older Hub stores an envelope without marking it or recording it as
 * waiting, and at its own start resets has_attachment from the raw payload
 * (its attachment migration has no guard). This checkout's Hub marks it at
 * start, opens it once the key comes, and puts back has_attachment and the
 * search row after the older Hub's next start.
 *
 * Without QCHAT_LEGACY_BUILD it is skipped.
 */

import { join } from 'node:path';
import { Database } from '../manager.mjs';

const GROUP = 7204;

function key(fill) {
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

export default {
  name: 'e2e-legacy-shared-db',
  delivery: 'direct',
  needsLegacyBuild: true,
  timeoutMs: 60_000,

  async run(ctx) {
    const alice = ctx.makeIdentity({ label: 'alice' });
    const bob = ctx.makeIdentity({ label: 'bob' });
    const oldBob = ctx.makeIdentity({
      label: 'bob-old',
      build: ctx.legacyBuild,
    });
    const router = ctx.createRouter();
    router.register(alice);
    const bobBridge = router.register(bob);
    const oldBridge = router.register(oldBob);
    const dbPath = join(ctx.workDir, 'shared.db');
    const groupKey = key(6);
    const managers = [];
    ctx.onCleanup(() => {
      for (const manager of managers) {
        try {
          manager.close();
        } catch {}
      }
    });
    const startOld = () => {
      const manager = ctx.makeManager({
        identity: oldBob,
        bridge: oldBridge,
        dbPath,
        build: ctx.legacyBuild,
      });
      managers.push(manager);
      manager.setLocalGroupMemberships([
        { groupId: GROUP, localAddress: oldBob.address, isAdmin: false },
      ]);
      return manager;
    };
    const startNew = () => {
      const manager = ctx.makeManager({
        identity: bob,
        bridge: bobBridge,
        dbPath,
      });
      managers.push(manager);
      manager.setLocalGroupMemberships([
        { groupId: GROUP, localAddress: bob.address, isAdmin: false },
      ]);
      return manager;
    };

    const eventId = 'e2e-legacy-shared-1';
    const event = ctx.signEvent(alice, ctx.chat, {
      eventId,
      groupId: GROUP,
      seal: {
        scope: 'g',
        key: groupKey,
        plaintext: JSON.stringify({
          messageText: 'shared needle',
          attachments: [{ fileName: 'notes.txt', fileHash: 'b'.repeat(64) }],
        }),
      },
    });

    let oldManager = startOld();
    const stored = await ctx.deliverEventDirect(oldManager, event, alice);
    oldManager.close();
    await ctx.check('the older Hub stores the envelope unmarked', () => {
      if (!stored) throw new Error('older Hub refused it');
      const row = readRow(
        dbPath,
        'SELECT event_id FROM reticulum_chat_events WHERE event_id = ?',
        eventId
      );
      if (!row) throw new Error('not in the shared database');
      const db = new Database(dbPath, { readonly: true });
      try {
        const columns = db
          .prepare('PRAGMA table_info(reticulum_chat_events)')
          .all()
          .map((column) => column.name);
        return columns.includes('e2e_scope')
          ? 'stored (column present)'
          : 'stored, no e2e_scope column yet';
      } finally {
        db.close();
      }
    });

    let newManager = startNew();
    await ctx.check('this Hub marks it at start and keeps it waiting', () => {
      const row = readRow(
        dbPath,
        'SELECT e2e_scope FROM reticulum_chat_events WHERE event_id = ?',
        eventId
      );
      const pending = readRow(
        dbPath,
        'SELECT scope FROM rchat_e2e_pending WHERE event_id = ?',
        eventId
      );
      if (row?.e2e_scope !== 'g' || pending?.scope !== 'g') {
        throw new Error(`scope ${row?.e2e_scope}, pending ${pending?.scope}`);
      }
      return 'marked';
    });

    ctx.giveE2eKeys(newManager, {
      group: [{ groupId: GROUP, scope: 'g', keyNumber: 1, key: groupKey }],
    });
    await newManager.runE2eReprocess();
    await ctx.settle(150);
    await ctx.check('opened once the key came', () => {
      const projection = readRow(
        dbPath,
        'SELECT has_attachment FROM rchat_message_projection WHERE root_event_id = ?',
        eventId
      );
      if (projection?.has_attachment !== 1) {
        throw new Error(`has_attachment ${projection?.has_attachment}`);
      }
      return 'has_attachment 1';
    });
    newManager.close();

    // The older Hub starts again: its migrations run over the shared rows.
    oldManager = startOld();
    oldManager.close();
    const afterOld = readRow(
      dbPath,
      'SELECT has_attachment FROM rchat_message_projection WHERE root_event_id = ?',
      eventId
    );

    newManager = startNew();
    await ctx.check(
      "this Hub puts back what the older Hub's start reset",
      () => {
        const projection = readRow(
          dbPath,
          'SELECT has_attachment FROM rchat_message_projection WHERE root_event_id = ?',
          eventId
        );
        const search = readRow(
          dbPath,
          'SELECT search_text FROM reticulum_chat_search_index WHERE event_id = ?',
          eventId
        );
        if (projection?.has_attachment !== 1 || !search?.search_text) {
          throw new Error(
            `has_attachment ${projection?.has_attachment}, search ${search?.search_text}`
          );
        }
        return `older Hub left has_attachment ${afterOld?.has_attachment}; restored`;
      }
    );
  },
};
