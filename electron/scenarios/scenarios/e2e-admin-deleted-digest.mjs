/**
 * A deleted admins-only message and the group digest, real SQLite, admin
 * Alice's Hub and member Carol's Hub.
 *
 * Carol writes in General; then Alice writes an Admins-only message there
 * and deletes it (both sealed with the admin key, on admins' Hubs only).
 * The delete replaces the stored envelope with the delete marker, and the
 * row keeps its admins-only scope. Alice's Hub must still give members'
 * Hubs the group digest a member's Hub builds, by the digest worker and on
 * main's thread: the same newest event and window hash, and nothing in any
 * wire or history request to Carol's Hub names the deleted message.
 */

import { join } from 'node:path';
import { createRequire } from 'node:module';
import { ELECTRON_DIR } from '../builds.mjs';
import { Database } from '../manager.mjs';

const GROUP = 7352;
const req = createRequire(join(ELECTRON_DIR, 'package.json'));
const ALICE_SHARED = 'e'.repeat(32);
const ALICE_ADMIN = 'a'.repeat(32);
const CAROL_SHARED = 'c'.repeat(32);

function key(fill) {
  const bytes = new Uint8Array(32).fill(fill);
  bytes[0] = 1;
  return bytes;
}

/** A stored event row's admins-only scope and whether a delete scrubbed it. */
function storedRow(dbPath, eventId) {
  const db = new Database(dbPath, { readonly: true });
  try {
    return db
      .prepare(
        'SELECT e2e_scope, scrubbed_at, encrypted_payload FROM reticulum_chat_events WHERE event_id = ?'
      )
      .get(eventId);
  } finally {
    db.close();
  }
}

export default {
  name: 'e2e-admin-deleted-digest',
  delivery: 'direct',
  timeoutMs: 120_000,

  async run(ctx) {
    const { buildGroupDigestState } = req(
      './build/src/reticulum-chat.worker.js'
    );
    const groupKey = key(51);
    const adminKey = key(52);
    const alice = ctx.makeIdentity({ label: 'alice-admin' });
    const carol = ctx.makeIdentity({ label: 'carol-member' });
    const validateGroupAdmin = async (_groupId, address) =>
      address === alice.address;
    const router = ctx.createRouter();
    const paths = {
      alice: join(ctx.workDir, 'alice.db'),
      carol: join(ctx.workDir, 'carol.db'),
    };
    const make = (identity, dbPath) => {
      const manager = ctx.makeManager({
        identity,
        bridge: router.register(identity),
        dbPath,
        canSign: true,
        validateGroupAdmin,
      });
      router.attachManager(identity, manager);
      return manager;
    };
    const aliceManager = make(alice, paths.alice);
    const carolManager = make(carol, paths.carol);
    ctx.onCleanup(() => {
      for (const manager of [aliceManager, carolManager]) {
        try {
          manager.close();
        } catch {}
      }
    });
    for (const [manager, identity, isAdmin] of [
      [aliceManager, alice, true],
      [carolManager, carol, false],
    ]) {
      manager.setLocalGroupMemberships([
        {
          groupId: GROUP,
          localAddress: identity.address,
          isAdmin,
          adminStatusAuthoritative: true,
        },
      ]);
      manager.subscribeGroup(GROUP);
    }
    const g = { groupId: GROUP, scope: 'g', keyNumber: 1, key: groupKey };
    const a = { groupId: GROUP, scope: 'a', keyNumber: 1, key: adminKey };
    ctx.giveE2eKeys(aliceManager, { group: [g, a] });
    ctx.giveE2eKeys(carolManager, { group: [g] });
    ctx.exchangeSubscriptions(aliceManager, carolManager);
    await ctx.settle(300);

    const base = Date.now() - 30 * 60_000;
    const seqs = new Map();
    const sealed = (author, stream, overrides, scope, text) => {
      const seq = (seqs.get(stream) ?? 0) + 1;
      seqs.set(stream, seq);
      return ctx.signEvent(author, ctx.chat, {
        groupId: GROUP,
        authorStreamId: stream,
        authorSeq: seq,
        ...overrides,
        seal: {
          scope,
          key: scope === 'a' ? adminKey : groupKey,
          keyNumber: 1,
          plaintext: text,
        },
      });
    };
    const deliver = async (managers, events, from) => {
      for (const manager of managers) {
        for (const event of events) {
          if (!(await ctx.deliverEventDirect(manager, event, from))) {
            throw new Error(`not taken: ${event.eventId}`);
          }
        }
      }
      await ctx.settle(150);
    };

    const aliceHello = sealed(
      alice,
      ALICE_SHARED,
      { eventId: 'members-hello', timestamp: base },
      'g',
      '{"messageText":"hello all"}'
    );
    const carolSaid = sealed(
      carol,
      CAROL_SHARED,
      { eventId: 'members-carol', timestamp: base + 1_000 },
      'g',
      '{"messageText":"hello from carol"}'
    );
    await deliver([aliceManager, carolManager], [aliceHello], alice);
    await deliver([aliceManager, carolManager], [carolSaid], carol);
    const adminSaid = sealed(
      alice,
      ALICE_ADMIN,
      { eventId: 'admins-said', timestamp: base + 2_000 },
      'a',
      '{"messageText":"admins only, soon gone"}'
    );
    const adminDeleted = sealed(
      alice,
      ALICE_ADMIN,
      {
        eventId: 'admins-deleted',
        eventType: 'delete',
        targetEventId: adminSaid.eventId,
        timestamp: base + 3_000,
      },
      'a',
      '{}'
    );
    await deliver([aliceManager], [adminSaid, adminDeleted], alice);
    const hidden = [adminSaid, adminDeleted];
    const names = (value) => {
      const text = JSON.stringify(value);
      return hidden.filter(
        (event) =>
          text.includes(event.eventId) || text.includes(String(event.timestamp))
      );
    };

    await ctx.check(
      "the delete scrubbed the admins-only message on Alice's Hub, which keeps its scope",
      () => {
        const row = storedRow(paths.alice, adminSaid.eventId);
        if (!row) throw new Error('not held');
        if (row.e2e_scope !== 'a') throw new Error(`scope ${row.e2e_scope}`);
        if (row.scrubbed_at == null) throw new Error('not scrubbed');
        if (storedRow(paths.carol, adminSaid.eventId)) {
          throw new Error("Carol's Hub holds it");
        }
        return `scope a, payload ${row.encrypted_payload.slice(0, 16)}…`;
      }
    );

    const digestOf = (manager, dbPath) => {
      manager.invalidateGroupDigestSnapshot(GROUP);
      manager.invalidateStateHeadsCache(GROUP);
      const worker = buildGroupDigestState(dbPath, GROUP).snapshot;
      manager.invalidateGroupDigestSnapshot(GROUP);
      const main = manager.buildGroupDigestSnapshot(GROUP);
      return {
        worker: { latest: worker.latest, hash: worker.digestHash },
        main: { latest: main.latest, hash: main.digestHash },
        window: manager
          .getGroupDigestEvents(GROUP)
          .map((event) => event.eventId),
      };
    };
    const describe = (state) =>
      `${state.latest?.eventId ?? 'none'} ${state.hash.slice(0, 12)}`;
    const sameDigests = () => {
      const onAdmin = digestOf(aliceManager, paths.alice);
      const onMember = digestOf(carolManager, paths.carol);
      const all = {
        'admin main': onAdmin.main,
        'admin worker': onAdmin.worker,
        'member main': onMember.main,
        'member worker': onMember.worker,
      };
      const expected = JSON.stringify(onMember.worker);
      const differ = Object.entries(all).filter(
        ([, state]) => JSON.stringify(state) !== expected
      );
      if (differ.length) {
        throw new Error(
          Object.entries(all)
            .map(([label, state]) => `${label} ${describe(state)}`)
            .join('; ')
        );
      }
      if (onAdmin.window.join(',') !== onMember.window.join(',')) {
        throw new Error(
          `window admin=${onAdmin.window.join(',')} member=${onMember.window.join(',')}`
        );
      }
      return describe(onMember.worker);
    };
    await ctx.check(
      "Alice's Hub builds the member's digest, by the worker and on main's thread",
      () => sameDigests()
    );

    // What goes to Carol's Hub from here on: wires, and the history pages
    // Alice's Hub asks of it.
    const wiresBefore = router.received.length;
    const asked = [];
    const bridge = aliceManager.scenarioBridge;
    const accept = bridge.acceptReticulumChatResourceDetailed;
    bridge.acceptReticulumChatResourceDetailed = async (payload) => {
      if (
        String(payload?.peerPresenceHash || '').toLowerCase() === carol.presence
      ) {
        asked.push(payload.authMessage ?? payload);
      }
      return accept(payload);
    };
    ctx.onCleanup(() => {
      bridge.acceptReticulumChatResourceDetailed = accept;
    });
    const toCarol = () =>
      router.received
        .slice(wiresBefore)
        .filter((item) => item.to === carol.presence);

    await ctx.check(
      "the digest Alice's Hub sends from main's thread is the member's and names nothing admins-only",
      async () => {
        const wireOf = async (manager) => {
          manager.invalidateGroupDigestSnapshot(GROUP);
          manager.invalidateStateHeadsCache(GROUP);
          // As when the Hub has just handled a peer's digest or heads.
          manager.buildGroupDigestSnapshot(GROUP);
          manager.getStateHeadsCache(GROUP);
          return manager.buildGroupStateDigestWire(GROUP);
        };
        const fromAlice = await wireOf(aliceManager);
        const fromCarol = await wireOf(carolManager);
        if (!fromAlice?.d || !fromCarol?.d) throw new Error('no digest');
        const named = names(fromAlice);
        if (named.length) {
          throw new Error(
            `names ${named.map((event) => event.eventId).join(',')}`
          );
        }
        for (const field of ['latest', 'eventHash', 'channelHeadsHash']) {
          if (
            JSON.stringify(fromAlice.d[field]) !==
            JSON.stringify(fromCarol.d[field])
          ) {
            throw new Error(
              `${field} alice=${JSON.stringify(fromAlice.d[field])} carol=${JSON.stringify(fromCarol.d[field])}`
            );
          }
        }
        return `latest ${fromAlice.d.latest?.id ?? JSON.stringify(fromAlice.d.latest)}`;
      }
    );

    await ctx.check(
      "Carol's digest on Alice's Hub: nothing to Carol's Hub names the deleted message",
      async () => {
        carolManager.invalidateGroupDigestSnapshot(GROUP);
        carolManager.invalidateStateHeadsCache(GROUP);
        const wire = await carolManager.buildGroupStateDigestWire(GROUP);
        if (!wire) throw new Error("Carol's Hub built no digest");
        // Alice's Hub builds its own on main's thread as it handles Carol's.
        aliceManager.invalidateGroupDigestSnapshot(GROUP);
        aliceManager.invalidateStateHeadsCache(GROUP);
        router.deliverTo(alice, wire, carol);
        await ctx.settle(3_000);
        const named = [...toCarol(), ...asked].filter(
          (item) => names(item).length > 0
        );
        if (named.length) {
          throw new Error(
            named.map((item) => item.kind ?? item.type ?? 'request').join(', ')
          );
        }
        return `${toCarol().length} wires (${[
          ...new Set(toCarol().map((item) => item.kind)),
        ].join(', ')}), ${asked.length} history requests`;
      }
    );

    await ctx.check(
      "a history request from the deleted message to Carol's Hub names neither it nor its time",
      async () => {
        const before = asked.length;
        await aliceManager.requestLinkedHistoryPage(
          carol.presence,
          GROUP,
          'general',
          {
            eventId: adminSaid.eventId,
            feedTimestamp: adminSaid.timestamp,
          },
          'after',
          false,
          'scenario-window-read',
          carol.presence
        );
        await ctx.settle(300);
        const requests = asked.slice(before);
        if (requests.length === 0) throw new Error('no request went out');
        const named = requests.filter((item) => names(item).length > 0);
        if (named.length) {
          throw new Error(
            `cursor ${named.map((item) => JSON.stringify(item.after ?? item.before ?? null)).join(' ')}`
          );
        }
        return `${requests.length} request(s), cursor ${requests
          .map((item) => JSON.stringify(item.after ?? item.before ?? null))
          .join(' ')}`;
      }
    );
  },
};
