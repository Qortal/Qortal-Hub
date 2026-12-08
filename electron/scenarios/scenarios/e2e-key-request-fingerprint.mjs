/**
 * Main asks for a key it lacks under a number it holds, by fingerprint.
 *
 * Bob's Hub holds group key 1 (a current admin's) and key 10 (a former
 * admin's kept key). An envelope sealed with another key numbered 1 (a
 * current admin whose Hub never saw key 10 numbers like that) waits, and
 * main asks Hub's window for that key once, naming its fingerprint. Envelopes
 * naming more keys main doesn't hold, within 3 minutes, ask nothing more
 * (made-up keys can't make main ask without end); 3 minutes on it asks
 * again, also for a number in a gap below key 10. Once the key comes, the
 * waiting envelope opens. Whether a current admin's file holds a key, which
 * Hub's window tells main with each key, is never written anywhere.
 *
 * Real better-sqlite3 (the waiting list and the rows main writes can't be
 * checked in Vitest).
 */

import { join } from 'node:path';
import { Database } from '../manager.mjs';

const GROUP = 7202;
const THREE_MINUTES = 3 * 60_000;

function groupKey(fill) {
  const bytes = new Uint8Array(32).fill(fill);
  bytes[0] = 1;
  return bytes;
}

/** Every text in every row of every table, joined. */
function everythingStored(dbPath) {
  const db = new Database(dbPath, { readonly: true });
  try {
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all()
      .map((row) => row.name);
    const texts = [];
    for (const table of tables) {
      let rows = [];
      try {
        rows = db.prepare(`SELECT * FROM "${table}"`).all();
      } catch {
        continue;
      }
      for (const row of rows) {
        for (const value of Object.values(row)) {
          if (typeof value === 'string') texts.push(value);
          else if (Buffer.isBuffer(value)) texts.push(value.toString('utf8'));
        }
      }
    }
    return texts.join('\n');
  } finally {
    db.close();
  }
}

export default {
  name: 'e2e-key-request-fingerprint',
  delivery: 'direct',

  async run(ctx) {
    const alice = ctx.makeIdentity({ label: 'alice' });
    const bob = ctx.makeIdentity({ label: 'bob' });
    const router = ctx.createRouter();
    const bobBridge = router.register(bob);
    router.register(alice);
    // Everything Bob's Hub hands its bridge to send.
    const sentByBob = [];
    for (const name of Object.keys(bobBridge)) {
      const original = bobBridge[name];
      if (typeof original !== 'function' || !/^(send|fanout)/.test(name)) {
        continue;
      }
      bobBridge[name] = (...args) => {
        try {
          sentByBob.push(JSON.stringify(args));
        } catch {}
        return original.apply(bobBridge, args);
      };
    }
    const dbPath = join(ctx.workDir, 'bob.db');
    const e2e = (await import('../builds.mjs')).loadBuild().e2e;
    let clock = Date.now();

    const bobManager = ctx.makeManager({
      identity: bob,
      bridge: bobBridge,
      dbPath,
      now: () => clock,
    });
    ctx.onCleanup(() => {
      try {
        bobManager.close();
      } catch {}
    });
    ctx.joinGroup(bobManager, GROUP, bob.address);
    const keyFor = (keyNumber, fill, current) => ({
      groupId: GROUP,
      scope: 'g',
      keyNumber,
      fingerprint: e2e.keyFingerprint(groupKey(fill)),
      key: e2e.bytesToBase64(groupKey(fill)),
      ...(current ? { heldByCurrentAdmin: true } : {}),
    });
    ctx.giveE2eKeys(bobManager, {
      group: [keyFor(1, 7, true), keyFor(10, 70, false)],
    });

    const needed = [];
    bobManager.on('keysNeeded', (payload) => needed.push(payload));
    const emitted = [];
    bobManager.on('event', (payload) => emitted.push(payload?.event));

    let seq = 0;
    const deliver = async (keyNumber, fill, text) => {
      seq += 1;
      const event = ctx.signEvent(alice, ctx.chat, {
        eventId: `e2e-key-request-${seq}`,
        authorSeq: seq,
        groupId: GROUP,
        seal: {
          scope: 'g',
          key: groupKey(fill),
          keyNumber,
          plaintext: JSON.stringify({ messageText: text, version: 3 }),
        },
      });
      if (!(await ctx.deliverEventDirect(bobManager, event, alice))) {
        throw new Error(`event ${event.eventId} not stored`);
      }
      return event;
    };

    const first = await deliver(1, 8, 'sealed with the other key 1');
    await ctx.settle(50);
    await ctx.check(
      'an envelope under a number held, with another key, asks once by fingerprint',
      () => {
        const expected = {
          groupId: GROUP,
          scope: 'g',
          keyNumber: 1,
          fingerprint: e2e.keyFingerprint(groupKey(8)),
        };
        if (JSON.stringify(needed) !== JSON.stringify([expected])) {
          throw new Error(`asked ${JSON.stringify(needed)}`);
        }
        const state = emitted.find(
          (item) => item?.eventId === first.eventId
        )?.payloadState;
        if (state !== 'waiting_key') throw new Error(`state ${state}`);
        return `fingerprint ${expected.fingerprint}`;
      }
    );

    await deliver(1, 9, 'a made-up key 1');
    await deliver(6, 8, 'in a gap below key 10');
    await deliver(1, 8, 'the other key 1 again');
    clock += THREE_MINUTES - 1;
    await deliver(1, 9, 'a made-up key 1 again');
    await ctx.settle(50);
    await ctx.check('nothing more within 3 minutes, whatever key', () => {
      if (needed.length !== 1) throw new Error(`asked ${needed.length} times`);
      return 'one request';
    });

    clock += 1;
    await deliver(6, 9, 'in a gap, 3 minutes on');
    await ctx.settle(50);
    await ctx.check('3 minutes on, it asks again: a gap below key 10', () => {
      const last = needed[needed.length - 1];
      if (
        needed.length !== 2 ||
        last.keyNumber !== 6 ||
        last.fingerprint !== e2e.keyFingerprint(groupKey(9))
      ) {
        throw new Error(`asked ${JSON.stringify(needed)}`);
      }
      return 'key 6 by fingerprint';
    });

    // Hub's window found the other key 1 in a current admin's file.
    ctx.giveE2eKeys(bobManager, {
      group: [keyFor(1, 8, true), keyFor(1, 7, true), keyFor(10, 70, false)],
    });
    await bobManager.runE2eReprocess();
    await ctx.settle(200);
    await ctx.check(
      'the waiting envelope opens once its key comes, beside the other key 1',
      () => {
        const opened = emitted.find(
          (item) =>
            item?.eventId === first.eventId && item?.payloadState === 'opened'
        );
        if (!opened?.openedPayload?.includes('sealed with the other key 1')) {
          throw new Error('not opened');
        }
        const db = new Database(dbPath, { readonly: true });
        try {
          const pending = db
            .prepare(
              'SELECT 1 AS found FROM rchat_e2e_pending WHERE event_id = ?'
            )
            .get(first.eventId);
          if (pending) throw new Error('still in the waiting list');
        } finally {
          db.close();
        }
        return 'opened, out of the waiting list';
      }
    );

    await ctx.check(
      "whether a current admin's file holds a key is never written or sent",
      () => {
        const stored = everythingStored(dbPath);
        if (stored.includes('heldByCurrentAdmin')) {
          throw new Error('found in the database');
        }
        if (JSON.stringify([emitted, needed]).includes('heldByCurrentAdmin')) {
          throw new Error("found in what went to Hub's window");
        }
        if (sentByBob.join('\n').includes('heldByCurrentAdmin')) {
          throw new Error('found in what was sent');
        }
        return `${stored.length} characters stored, ${sentByBob.length} sends, none of it`;
      }
    );
  },
};
