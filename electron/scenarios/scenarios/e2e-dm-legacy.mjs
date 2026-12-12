/**
 * Encrypted DMs and an older Hub (QCHAT_LEGACY_BUILD, e.g. 3.0.3).
 *
 * The older Hub takes a plain DM carrying `e2eReady` and a sealed DM as it
 * takes any DM: both verify (the signatures cover the envelope) and are
 * stored and listed; the sealed one has no text there. When the older Hub
 * stored a sealed DM in a database this Hub shares, while this Hub wasn't
 * running, this Hub still treats the conversation as encrypted at its next
 * start, before any marking pass, and also while it runs: an envelope the
 * older Hub stores after this Hub looked at the conversation is seen at the
 * next look.
 *
 * Without QCHAT_LEGACY_BUILD it is skipped.
 */

import { join } from 'node:path';
import { dbModule } from '../manager.mjs';

function conversationKey() {
  const bytes = new Uint8Array(32).fill(4);
  bytes[0] = 1;
  return bytes;
}

const STREAM = 'd'.repeat(32);

export default {
  name: 'e2e-dm-legacy',
  delivery: 'direct',
  needsLegacyBuild: true,
  timeoutMs: 60_000,

  async run(ctx) {
    const alice = ctx.makeIdentity({ label: 'alice' });
    const oldBob = ctx.makeIdentity({
      label: 'bob-old',
      build: ctx.legacyBuild,
    });
    const other = ctx.makeIdentity({ label: 'other-account' });
    const router = ctx.createRouter();
    router.register(alice);
    const oldBridge = router.register(oldBob);
    const otherBridge = router.register(other);
    const dbPath = join(ctx.workDir, 'shared.db');
    const managers = [];
    ctx.onCleanup(() => {
      for (const manager of managers) {
        try {
          manager.close();
        } catch {}
      }
    });
    const startNew = () => {
      // Another account of the same PC, on this checkout's Hub.
      const manager = ctx.makeManager({
        identity: other,
        bridge: otherBridge,
        dbPath,
      });
      managers.push(manager);
      manager.setLocalDmAddresses([oldBob.address]);
      return manager;
    };
    const startOld = () => {
      const manager = ctx.makeManager({
        identity: oldBob,
        bridge: oldBridge,
        dbPath,
        build: ctx.legacyBuild,
      });
      managers.push(manager);
      manager.setLocalDmAddresses([oldBob.address]);
      return manager;
    };
    const conversationId = dbModule.reticulumDmConversationId(
      alice.address,
      oldBob.address
    );

    // This Hub has run on the database before (its migrations are done).
    let newManager = startNew();
    await ctx.check('before anything, the conversation is plain', () => {
      const state = newManager.getDirectE2eState(oldBob.address, alice.address);
      if (state?.encrypted !== false) {
        throw new Error(`state ${JSON.stringify(state)}`);
      }
    });
    newManager.close();

    const oldManager = startOld();
    const now = Date.now();
    const ready = ctx.signDirectEvent(alice, oldBob, ctx.chat, {
      eventId: 'dm-legacy-ready-1',
      senderStreamId: STREAM,
      senderSeq: 1,
      timestamp: now - 2_000,
      payload: JSON.stringify({
        messageText: 'plain, from an updated Hub',
        expiryDurationMs: 0,
        e2eReady: 1,
      }),
    });
    const sealed = ctx.signDirectEvent(alice, oldBob, ctx.chat, {
      eventId: 'dm-legacy-sealed-1',
      senderStreamId: STREAM,
      senderSeq: 2,
      timestamp: now - 1_000,
      payload: JSON.stringify({
        messageText: 'sealed, from an updated Hub',
        expiryDurationMs: 0,
      }),
      seal: { key: conversationKey(), expiryDurationMs: 0 },
    });

    await ctx.check(
      'the older Hub takes the e2eReady DM and the sealed DM',
      () => {
        const tookReady = oldManager.acceptDirectEvent(ready, false);
        const tookSealed = oldManager.acceptDirectEvent(sealed, false);
        const history = oldManager.getDirectHistory(
          oldBob.address,
          alice.address,
          10
        );
        const stored = history.find(
          (event) => event.eventId === sealed.eventId
        );
        if (!tookReady || !tookSealed || stored?.payload !== sealed.payload) {
          throw new Error(
            `ready ${tookReady}, sealed ${tookSealed}, stored ${!!stored}`
          );
        }
        if (JSON.parse(stored.payload).messageText !== undefined) {
          throw new Error('the envelope reads as text');
        }
        return `${history.length} DMs listed; the sealed one has no text there`;
      }
    );
    oldManager.close();

    newManager = startNew();
    await ctx.check(
      "at its next start this Hub treats the older Hub's sealed DM as encrypting",
      () => {
        const state = newManager.getDirectE2eState(
          oldBob.address,
          alice.address
        );
        if (
          state?.conversationId !== conversationId ||
          state.encrypted !== true
        ) {
          throw new Error(`state ${JSON.stringify(state)}`);
        }
      }
    );

    // While this Hub runs: it looks at another conversation (plain), then the
    // older Hub, running beside it, stores a sealed DM there.
    const carol = ctx.makeIdentity({ label: 'carol' });
    router.register(carol);
    const runningConversationId = dbModule.reticulumDmConversationId(
      carol.address,
      oldBob.address
    );
    await ctx.check('while running, the other conversation is plain', () => {
      const state = newManager.getDirectE2eState(oldBob.address, carol.address);
      if (state?.encrypted !== false) {
        throw new Error(`state ${JSON.stringify(state)}`);
      }
    });
    const oldBeside = startOld();
    const sealedLater = ctx.signDirectEvent(carol, oldBob, ctx.chat, {
      eventId: 'dm-legacy-sealed-2',
      senderStreamId: 'e'.repeat(32),
      senderSeq: 1,
      timestamp: Date.now(),
      payload: JSON.stringify({
        messageText: 'sealed, stored by the older Hub',
        expiryDurationMs: 0,
      }),
      seal: { key: conversationKey(), expiryDurationMs: 0 },
    });
    await ctx.check(
      'an envelope the older Hub stores while this Hub runs is seen at the next look',
      () => {
        if (!oldBeside.acceptDirectEvent(sealedLater, false)) {
          throw new Error('the older Hub refused the sealed DM');
        }
        const state = newManager.getDirectE2eState(
          oldBob.address,
          carol.address
        );
        if (
          state?.conversationId !== runningConversationId ||
          state.encrypted !== true
        ) {
          throw new Error(`state ${JSON.stringify(state)}`);
        }
      }
    );
  },
};
