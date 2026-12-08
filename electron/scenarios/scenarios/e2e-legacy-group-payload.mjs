/**
 * An older private-group payload (the `encryptSingle` format Hub wrote before
 * 5673f3ca) opened in main.
 *
 * Bob's Hub holds the group key the payload names: the renderer copy carries
 * the opened text (never the raw base64) and the search row is made from it.
 * Carol's Hub holds no group key: the copy is waiting, and the raw base64 is
 * neither shown nor indexed. Dave's Hub holds only another key: the copy can't
 * be opened.
 *
 * Real better-sqlite3 (the SQL can't be checked in Vitest).
 */

import { createRequire } from 'node:module';
import { join } from 'node:path';
import { Database } from '../manager.mjs';
import { ELECTRON_DIR } from '../builds.mjs';

const req = createRequire(join(ELECTRON_DIR, 'package.json'));
const nacl = req('tweetnacl');

const GROUP = 7410;
const KEY_NUMBER = 3;
const PLAINTEXT = JSON.stringify({
  message: '<p>legacy walrus minutes</p>',
  version: 3,
});

function groupKey(fill) {
  const bytes = new Uint8Array(32).fill(fill);
  bytes[0] = 1;
  return bytes;
}

/** `encryptSingle`'s byte shape: key number, type number, nonce, box. */
function legacyPayload(keyNumber, key, plaintext) {
  const nonce = nacl.randomBytes(24);
  const box = nacl.secretbox(
    new Uint8Array(Buffer.from(plaintext, 'utf8')),
    nonce,
    key
  );
  const head = Buffer.from(
    String(keyNumber).padStart(10, '0') + '002',
    'ascii'
  );
  return Buffer.concat([head, Buffer.from(nonce), Buffer.from(box)]).toString(
    'base64'
  );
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
  name: 'e2e-legacy-group-payload',
  delivery: 'direct',

  async run(ctx) {
    const alice = ctx.makeIdentity({ label: 'alice' });
    const router = ctx.createRouter();
    router.register(alice);
    const key = groupKey(7);
    const payload = legacyPayload(KEY_NUMBER, key, PLAINTEXT);
    const event = ctx.signEvent(alice, ctx.chat, {
      eventId: 'e2e-legacy-group-payload-1',
      groupId: GROUP,
      encryptedPayload: payload,
    });

    async function readerWith(label, keys) {
      const identity = ctx.makeIdentity({ label });
      const dbPath = join(ctx.workDir, `${label}.db`);
      const manager = ctx.makeManager({
        identity,
        bridge: router.register(identity),
        dbPath,
      });
      ctx.onCleanup(() => {
        try {
          manager.close();
        } catch {}
      });
      ctx.joinGroup(manager, GROUP, identity.address);
      manager.setLocalDmAddresses([identity.address]);
      if (keys) ctx.giveE2eKeys(manager, { group: keys });
      const emitted = [];
      manager.on('event', (item) => emitted.push(item?.event ?? item));
      const stored = await ctx.deliverEventDirect(manager, event, alice);
      await ctx.settle(150);
      const copy = emitted.find((item) => item?.eventId === event.eventId);
      const search = readRow(
        dbPath,
        'SELECT search_text FROM reticulum_chat_search_index WHERE event_id = ?',
        event.eventId
      );
      return { stored, copy, search };
    }

    const bob = await readerWith('bob', [
      { groupId: GROUP, scope: 'g', keyNumber: KEY_NUMBER, key },
    ]);
    await ctx.check('opened with the group key it names', () => {
      if (!bob.stored) throw new Error('not stored');
      if (bob.copy?.payloadState !== 'opened') {
        throw new Error(`state ${bob.copy?.payloadState}`);
      }
      if (bob.copy.openedPayload !== PLAINTEXT) {
        throw new Error(`opened ${bob.copy.openedPayload}`);
      }
      if (bob.copy.encryptedPayload !== payload) {
        throw new Error('the stored payload changed');
      }
      return 'opened';
    });
    await ctx.check('searchable by its opened text', () => {
      if (!String(bob.search?.search_text ?? '').includes('walrus')) {
        throw new Error(`search row ${JSON.stringify(bob.search)}`);
      }
      return bob.search.search_text;
    });

    const carol = await readerWith('carol', null);
    await ctx.check(
      'without a group key it waits, and nothing is indexed',
      () => {
        if (!carol.stored) throw new Error('not stored');
        if (carol.copy?.payloadState !== 'waiting_key') {
          throw new Error(`state ${carol.copy?.payloadState}`);
        }
        if (carol.copy.openedPayload !== undefined) {
          throw new Error('opened text without a key');
        }
        if (carol.search && carol.search.search_text) {
          throw new Error(`search row ${carol.search.search_text}`);
        }
        return 'waiting_key';
      }
    );

    const dave = await readerWith('dave', [
      { groupId: GROUP, scope: 'g', keyNumber: KEY_NUMBER, key: groupKey(9) },
    ]);
    await ctx.check("with only another key it can't be opened", () => {
      if (dave.copy?.payloadState !== 'unreadable') {
        throw new Error(`state ${dave.copy?.payloadState}`);
      }
      if (dave.search && dave.search.search_text) {
        throw new Error(`search row ${dave.search.search_text}`);
      }
      return 'unreadable';
    });
  },
};
