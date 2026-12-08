/**
 * Encrypted DMs between two Hubs (docs/qchat-encryption.md, "Encrypted DMs").
 *
 * Bob's plain DMs carry `e2eReady` from one of his Hub installations and not
 * from another: Alice's Hub reads both streams from its database, one ready,
 * one not. Alice then seals a DM the way her composer does and publishes it;
 * both Hubs open it with the conversation key, and both mark the
 * conversation as encrypted for good: after a restart, after the envelope
 * itself is gone, and in a database written before the mark existed (the
 * migration finds the envelope). A DM carrying a group envelope is refused.
 *
 * Delivery is direct (each Hub's accept path): the fake bridge serves group
 * history pages only. Real better-sqlite3 (the SQL can't be checked in
 * Vitest).
 */

import { join } from 'node:path';
import { Database, dbModule } from '../manager.mjs';

function conversationKey() {
  const bytes = new Uint8Array(32).fill(3);
  bytes[0] = 1;
  return bytes;
}

const STREAM_READY = 'a'.repeat(32);
const STREAM_OLD = 'b'.repeat(32);
const STREAM_ALICE = 'c'.repeat(32);

export default {
  name: 'e2e-dm-seal-open',
  delivery: 'direct',

  async run(ctx) {
    const alice = ctx.makeIdentity({ label: 'alice' });
    const bob = ctx.makeIdentity({ label: 'bob' });
    const router = ctx.createRouter();
    const aliceBridge = router.register(alice);
    const bobBridge = router.register(bob);
    const aliceDb = join(ctx.workDir, 'alice.db');
    const bobDb = join(ctx.workDir, 'bob.db');
    const conversationId = dbModule.reticulumDmConversationId(
      alice.address,
      bob.address
    );
    const e2eKeys = { dm: [{ conversationId, key: conversationKey() }] };
    const managers = [];
    const open = (identity, bridge, dbPath) => {
      const manager = ctx.makeManager({ identity, bridge, dbPath, e2eKeys });
      manager.setLocalDmAddresses([identity.address]);
      managers.push(manager);
      return manager;
    };
    ctx.onCleanup(() => {
      for (const manager of managers) {
        try {
          manager.close();
        } catch {}
      }
    });
    let aliceManager = open(alice, aliceBridge, aliceDb);
    let bobManager = open(bob, bobBridge, bobDb);
    const now = Date.now();

    // Bob writes from two installations: the newer one's newest DM says
    // e2eReady (its earlier one, from before its update, doesn't).
    const bobReadyEarlier = ctx.signDirectEvent(bob, alice, ctx.chat, {
      eventId: 'dm-bob-ready-0',
      senderStreamId: STREAM_READY,
      senderSeq: 1,
      timestamp: now - 6_000,
      payload: JSON.stringify({
        messageText: 'before the update',
        expiryDurationMs: 0,
      }),
    });
    const bobReady = ctx.signDirectEvent(bob, alice, ctx.chat, {
      eventId: 'dm-bob-ready-1',
      senderStreamId: STREAM_READY,
      senderSeq: 2,
      timestamp: now - 5_000,
      payload: JSON.stringify({
        messageText: 'from the new Hub',
        expiryDurationMs: 0,
        e2eReady: 1,
      }),
    });
    const bobOld = ctx.signDirectEvent(bob, alice, ctx.chat, {
      eventId: 'dm-bob-old-1',
      senderStreamId: STREAM_OLD,
      senderSeq: 1,
      timestamp: now - 4_000,
      payload: JSON.stringify({
        messageText: 'from the old Hub',
        expiryDurationMs: 0,
      }),
    });
    for (const event of [bobReadyEarlier, bobReady, bobOld]) {
      aliceManager.acceptDirectEvent(event, false);
    }

    await ctx.check(
      "Alice's Hub reads Bob's two streams: one ready, one not",
      () => {
        const state = aliceManager.getDirectE2eState(
          alice.address,
          bob.address
        );
        const byStream = Object.fromEntries(
          (state?.streams ?? []).map((stream) => [
            stream.streamId,
            stream.ready,
          ])
        );
        if (
          state?.encrypted !== false ||
          byStream[STREAM_READY] !== true ||
          byStream[STREAM_OLD] !== false ||
          state.peerPublicKey !== bob.publicKey
        ) {
          throw new Error(`state ${JSON.stringify(state)}`);
        }
      }
    );

    // Alice seals a DM as her composer does, and publishes it.
    const plaintext = JSON.stringify({
      messageText: 'sealed for Bob',
      expiryDurationMs: 0,
    });
    const sealed = ctx.signDirectEvent(alice, bob, ctx.chat, {
      eventId: 'dm-alice-sealed-1',
      senderStreamId: STREAM_ALICE,
      senderSeq: 1,
      timestamp: now - 3_000,
      payload: plaintext,
      seal: { key: conversationKey(), expiryDurationMs: 0 },
    });
    const published = await aliceManager.publishDirectEvent(sealed);

    await ctx.check(
      "Alice's own copy is stored sealed and opens on her Hub",
      () => {
        if (!published?.ok) {
          throw new Error(`publish ${JSON.stringify(published)}`);
        }
        const copy = aliceManager
          .getDirectHistory(alice.address, bob.address, 10)
          .find((event) => event.eventId === sealed.eventId);
        if (
          !copy ||
          copy.payload !== sealed.payload ||
          copy.payloadState !== 'opened' ||
          copy.openedPayload !== plaintext
        ) {
          throw new Error(`copy ${JSON.stringify(copy)}`);
        }
      }
    );

    await ctx.check(
      "the conversation is encrypted for good on Alice's Hub",
      () => {
        const state = aliceManager.getDirectE2eState(
          alice.address,
          bob.address
        );
        if (state?.encrypted !== true) {
          throw new Error(`state ${JSON.stringify(state)}`);
        }
      }
    );

    bobManager.acceptDirectEvent(sealed, false);
    // Bob's Hub also holds his own DM from his old installation.
    bobManager.acceptDirectEvent(bobOld, false);

    await ctx.check("Bob's Hub opens it and marks the conversation", () => {
      const copy = bobManager
        .getDirectHistory(bob.address, alice.address, 10)
        .find((event) => event.eventId === sealed.eventId);
      if (copy?.payloadState !== 'opened' || copy.openedPayload !== plaintext) {
        throw new Error(`copy ${JSON.stringify(copy)}`);
      }
      const state = bobManager.getDirectE2eState(bob.address, alice.address);
      const aliceStream = state?.streams?.find(
        (stream) => stream.streamId === STREAM_ALICE
      );
      // Only Alice's streams count, not Bob's own.
      if (
        state?.encrypted !== true ||
        aliceStream?.ready !== true ||
        state.streams.length !== 1
      ) {
        throw new Error(`state ${JSON.stringify(state)}`);
      }
    });

    await ctx.check('a DM carrying a group envelope is refused', () => {
      const e2e = bobManager.scenarioBuild.e2e;
      const groupEnvelope = e2e.sealPayload({
        plaintext: '{"messageText":"group text"}',
        scope: 'g',
        key: conversationKey(),
        keyNumber: 1,
        info: {
          groupId: 77,
          channelId: 'general',
          eventId: 'dm-alice-group-1',
          authorAddress: alice.address,
          eventType: 'message',
        },
        expiryDurationMs: 0,
      });
      const event = ctx.signDirectEvent(alice, bob, ctx.chat, {
        eventId: 'dm-alice-group-1',
        senderStreamId: STREAM_ALICE,
        senderSeq: 2,
        payload: groupEnvelope,
      });
      if (bobManager.acceptDirectEvent(event, false)) {
        throw new Error('accepted');
      }
      const stored = bobManager
        .getDirectHistory(bob.address, alice.address, 10)
        .some((item) => item.eventId === event.eventId);
      if (stored) throw new Error('stored');
    });

    // Bob's Hub restarts, then the envelope goes (as expiry would prune it).
    bobManager.close();
    {
      const db = new Database(bobDb);
      try {
        db.prepare('DELETE FROM rchat_dm_events WHERE event_id = ?').run(
          sealed.eventId
        );
      } finally {
        db.close();
      }
    }
    bobManager = open(bob, bobBridge, bobDb);

    await ctx.check(
      'after a restart, with the envelope gone, it stays encrypted',
      () => {
        const gone = !bobManager
          .getDirectHistory(bob.address, alice.address, 10)
          .some((event) => event.eventId === sealed.eventId);
        const state = bobManager.getDirectE2eState(bob.address, alice.address);
        if (!gone || state?.encrypted !== true) {
          throw new Error(`gone ${gone}, state ${JSON.stringify(state)}`);
        }
      }
    );

    // A database written before the mark existed: the migration finds the
    // envelope and marks the conversation.
    aliceManager.close();
    {
      const db = new Database(aliceDb);
      try {
        db.exec('DROP TABLE rchat_e2e_dm_conversations');
        db.prepare('DELETE FROM rchat_schema_migrations WHERE name = ?').run(
          'qchat-e2e-dm-conversations'
        );
      } finally {
        db.close();
      }
    }
    aliceManager = open(alice, aliceBridge, aliceDb);

    await ctx.check(
      'a database from before the mark gets it from the stored envelope',
      () => {
        const state = aliceManager.getDirectE2eState(
          alice.address,
          bob.address
        );
        if (state?.encrypted !== true) {
          throw new Error(`state ${JSON.stringify(state)}`);
        }
      }
    );

    await ctx.check(
      'Saved Messages reads your own streams: an older one keeps it plain',
      () => {
        const selfOld = ctx.signDirectEvent(alice, alice, ctx.chat, {
          eventId: 'dm-alice-self-old',
          senderStreamId: STREAM_OLD,
          senderSeq: 1,
          timestamp: now - 2_000,
          payload: JSON.stringify({ messageText: 'note', expiryDurationMs: 0 }),
        });
        const selfNew = ctx.signDirectEvent(alice, alice, ctx.chat, {
          eventId: 'dm-alice-self-new',
          senderStreamId: STREAM_ALICE,
          senderSeq: 1,
          timestamp: now - 1_000,
          payload: JSON.stringify({
            messageText: 'note 2',
            expiryDurationMs: 0,
            e2eReady: 1,
          }),
        });
        aliceManager.acceptDirectEvent(selfOld, false);
        aliceManager.acceptDirectEvent(selfNew, false);
        const state = aliceManager.getDirectE2eState(
          alice.address,
          alice.address
        );
        const byStream = Object.fromEntries(
          (state?.streams ?? []).map((stream) => [
            stream.streamId,
            stream.ready,
          ])
        );
        if (
          state?.encrypted !== false ||
          byStream[STREAM_OLD] !== false ||
          byStream[STREAM_ALICE] !== true ||
          state.peerPublicKey !== alice.publicKey
        ) {
          throw new Error(`state ${JSON.stringify(state)}`);
        }
      }
    );
  },
};
