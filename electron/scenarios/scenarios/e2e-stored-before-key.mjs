/**
 * An encrypted message stored before its key, opened after it.
 *
 * Bob's Hub stores Alice's envelope while it has no group key: nothing is
 * worked out from it (no search row, no mention, no "has files"), and it is
 * kept as waiting. When the key comes, it is processed again: the search row,
 * the mention and has_attachment appear and the waiting row goes. They then
 * survive a restart, and an older version resetting them (as 3.0.3's start-up
 * migration and projection refresh do) is undone at the next start.
 *
 * Real better-sqlite3 (the SQL can't be checked in Vitest).
 */

import { join } from 'node:path';
import { Database } from '../manager.mjs';

const GROUP = 7201;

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

export default {
  name: 'e2e-stored-before-key',
  delivery: 'direct',

  async run(ctx) {
    const alice = ctx.makeIdentity({ label: 'alice' });
    const bob = ctx.makeIdentity({ label: 'bob' });
    const router = ctx.createRouter();
    const bobBridge = router.register(bob);
    router.register(alice);
    const dbPath = join(ctx.workDir, 'bob.db');
    const e2e = ctx.chat && (await import('../builds.mjs')).loadBuild().e2e;
    const key = groupKey(7);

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
    ctx.joinGroup(bobManager, GROUP, bob.address);
    bobManager.setLocalDmAddresses([bob.address]);

    const eventId = 'e2e-stored-before-key-1';
    const mentionHash = e2e.keyedMentionHash(
      e2e.mentionKey(key, { groupId: GROUP, eventId }),
      bob.address
    );
    const event = ctx.signEvent(alice, ctx.chat, {
      eventId,
      groupId: GROUP,
      seal: {
        scope: 'g',
        key,
        keyNumber: 1,
        plaintext: JSON.stringify({
          messageText: 'quarterly needle report',
          attachments: [{ fileName: 'report.pdf', fileHash: 'a'.repeat(64) }],
          mentionedAddresses: [bob.address],
          version: 3,
        }),
      },
      mentionAddressHashes: [mentionHash],
    });

    const emitted = [];
    bobManager.on('event', (payload) => emitted.push(payload?.event));
    const stored = await ctx.deliverEventDirect(bobManager, event, alice);
    await ctx.settle(100);

    await ctx.check('stored without its key, marked and waiting', () => {
      if (!stored) throw new Error('not stored');
      const row = readRow(
        dbPath,
        'SELECT e2e_scope FROM reticulum_chat_events WHERE event_id = ?',
        eventId
      );
      if (row?.e2e_scope !== 'g') throw new Error(`scope ${row?.e2e_scope}`);
      const pending = readRow(
        dbPath,
        'SELECT scope, key_number, key_fp FROM rchat_e2e_pending WHERE event_id = ?',
        eventId
      );
      if (pending?.scope !== 'g' || pending?.key_number !== 1) {
        throw new Error(`pending ${JSON.stringify(pending)}`);
      }
      const marked = readRow(
        dbPath,
        'SELECT reason FROM rchat_e2e_groups WHERE group_id = ?',
        GROUP
      );
      if (!marked) throw new Error('group not marked as encrypting');
      return `key_fp ${pending.key_fp}`;
    });

    await ctx.check('nothing worked out from the envelope', () => {
      const projection = readRow(
        dbPath,
        'SELECT has_attachment FROM rchat_message_projection WHERE root_event_id = ?',
        eventId
      );
      if (projection?.has_attachment !== 0) {
        throw new Error(`has_attachment ${projection?.has_attachment}`);
      }
      const search = readRow(
        dbPath,
        'SELECT search_text FROM reticulum_chat_search_index WHERE event_id = ?',
        eventId
      );
      if (search) throw new Error(`search row ${search.search_text}`);
      const mention = readRow(
        dbPath,
        'SELECT 1 AS found FROM reticulum_chat_mentions WHERE event_id = ?',
        eventId
      );
      if (mention) throw new Error('mention row before the key');
      const first = emitted.find((item) => item?.eventId === eventId);
      if (first?.payloadState !== 'waiting_key' || first.openedPayload) {
        throw new Error(`emitted ${first?.payloadState}`);
      }
      return 'emitted as waiting_key';
    });

    ctx.giveE2eKeys(bobManager, {
      group: [{ groupId: GROUP, scope: 'g', keyNumber: 1, key }],
    });
    await bobManager.runE2eReprocess();
    await ctx.settle(200);

    await ctx.check(
      'opened once the key came: search, mention, files',
      async () => {
        const projection = readRow(
          dbPath,
          'SELECT has_attachment FROM rchat_message_projection WHERE root_event_id = ?',
          eventId
        );
        if (projection?.has_attachment !== 1) {
          throw new Error(`has_attachment ${projection?.has_attachment}`);
        }
        const results = await bobManager.searchEvents('needle', {
          groupIds: [GROUP],
        });
        if (!results.some((result) => result.event.eventId === eventId)) {
          throw new Error('search found nothing');
        }
        const mention = readRow(
          dbPath,
          'SELECT mentioned_address FROM reticulum_chat_mentions WHERE event_id = ?',
          eventId
        );
        if (mention?.mentioned_address !== bob.address) {
          throw new Error('mention not resolved');
        }
        const pending = readRow(
          dbPath,
          'SELECT 1 AS found FROM rchat_e2e_pending WHERE event_id = ?',
          eventId
        );
        if (pending) throw new Error('still waiting');
        const derived = readRow(
          dbPath,
          'SELECT has_attachment, search_text, opened_scope FROM rchat_e2e_derived WHERE event_id = ?',
          eventId
        );
        if (derived?.has_attachment !== 1 || derived.opened_scope !== 'g') {
          throw new Error(`derived ${JSON.stringify(derived)}`);
        }
        const reopened = emitted.find(
          (item) => item?.eventId === eventId && item?.payloadState === 'opened'
        );
        if (!reopened?.openedPayload?.includes('needle')) {
          throw new Error('opened event not emitted again');
        }
        return 'search, mention, has_attachment and a re-emit';
      }
    );

    await ctx.check('the stored event never holds the opened text', () => {
      const row = readRow(
        dbPath,
        'SELECT encrypted_payload FROM reticulum_chat_events WHERE event_id = ?',
        eventId
      );
      if (String(row?.encrypted_payload).includes('needle')) {
        throw new Error('plaintext stored');
      }
      const served = bobManager.db.getEvent(eventId);
      if ('openedPayload' in served || 'payloadState' in served) {
        throw new Error('local field on the stored object');
      }
      return 'envelope only';
    });

    bobManager.close();
    bobManager = ctx.makeManager({ identity: bob, bridge: bobBridge, dbPath });
    await ctx.check(
      'has_attachment, search and mention survive a restart',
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
        return search.search_text;
      }
    );

    // What an older version sharing the database does to these rows.
    bobManager.close();
    const writable = new Database(dbPath);
    writable
      .prepare(
        'UPDATE rchat_message_projection SET has_attachment = 0 WHERE root_event_id = ?'
      )
      .run(eventId);
    // As an older version's projection refresh does: the search row goes
    // (its full-text row and its mirror).
    writable
      .prepare('DELETE FROM reticulum_chat_search_fts WHERE event_id = ?')
      .run(eventId);
    writable
      .prepare('DELETE FROM reticulum_chat_search_index WHERE event_id = ?')
      .run(eventId);
    writable
      .prepare('DELETE FROM reticulum_chat_mentions WHERE event_id = ?')
      .run(eventId);
    writable.close();
    bobManager = ctx.makeManager({ identity: bob, bridge: bobBridge, dbPath });
    await ctx.check(
      'an older version resetting them is undone at start',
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
        const mention = readRow(
          dbPath,
          'SELECT mentioned_address FROM reticulum_chat_mentions WHERE event_id = ?',
          eventId
        );
        if (
          projection?.has_attachment !== 1 ||
          !search?.search_text ||
          mention?.mentioned_address !== bob.address
        ) {
          throw new Error(
            `has_attachment ${projection?.has_attachment}, search ${search?.search_text}, mention ${mention?.mentioned_address}`
          );
        }
        return 'restored from rchat_e2e_derived';
      }
    );
  },
};
