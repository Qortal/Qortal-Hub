/**
 * Channel heads between Hubs of this build and an older one. In a plain group
 * (no encryption, the switches as shipped), three member Hubs hold the same
 * 40 messages in general: Bob on an older build (QCHAT_LEGACY_BUILD, e.g.
 * 3.0.3), Carol and Dave on this checkout's build. Their channel heads (the
 * group digest's channelHeadsHash and each channel's hash in state_heads
 * pages) must agree,
 * however each Hub built them: by the digest worker (ensureGroupDigestState),
 * or on main's thread when a heads request or page comes while the heads
 * cache is cold (any new event clears it). Where they don't, a Hub that
 * handles the other's heads page asks it for general's history it already
 * holds ("state-heads-channel-mismatch"), at each comparison.
 *
 * Without QCHAT_LEGACY_BUILD it is skipped.
 */

import { join } from 'node:path';

const GROUP = 7291;

export default {
  name: 'e2e-legacy-channel-heads',
  delivery: 'direct',
  needsLegacyBuild: true,
  timeoutMs: 180_000,

  async run(ctx) {
    const alice = ctx.makeIdentity({ label: 'alice-author' });
    const bob = ctx.makeIdentity({ label: 'bob-legacy-member' });
    const carol = ctx.makeIdentity({ label: 'carol-member' });
    const dave = ctx.makeIdentity({ label: 'dave-member' });
    const router = ctx.createRouter();
    router.register(alice);
    const bobBridge = router.register(bob);
    const carolBridge = router.register(carol);
    const daveBridge = router.register(dave);
    const validateGroupAdmin = async (_groupId, address) =>
      address === alice.address;

    const bobManager = ctx.makeManager({
      identity: bob,
      bridge: bobBridge,
      dbPath: join(ctx.workDir, 'bob-legacy.db'),
      validateGroupAdmin,
      build: ctx.legacyBuild,
    });
    const carolManager = ctx.makeManager({
      identity: carol,
      bridge: carolBridge,
      dbPath: join(ctx.workDir, 'carol.db'),
      validateGroupAdmin,
    });
    const daveManager = ctx.makeManager({
      identity: dave,
      bridge: daveBridge,
      dbPath: join(ctx.workDir, 'dave.db'),
      validateGroupAdmin,
    });
    const managers = [bobManager, carolManager, daveManager];
    ctx.onCleanup(() => {
      for (const manager of managers) {
        try {
          manager.close();
        } catch {}
      }
    });
    for (const [manager, identity] of [
      [bobManager, bob],
      [carolManager, carol],
      [daveManager, dave],
    ]) {
      manager.setLocalGroupMemberships([
        { groupId: GROUP, localAddress: identity.address, isAdmin: false },
      ]);
      manager.subscribeGroup(GROUP);
    }

    const t0 = Date.now() - 10 * 60_000;
    const deliver = async (i) => {
      const event = ctx.signEvent(alice, ctx.chat, {
        eventId: `heads-${String(i).padStart(3, '0')}`,
        groupId: GROUP,
        channelId: 'general',
        eventType: 'message',
        timestamp: t0 + i * 1_000,
        authorSeq: i,
        encryptedPayload: JSON.stringify({
          messageText: `<p>plain ${i}</p>`,
          version: 3,
        }),
      });
      for (const manager of managers) {
        if (!(await ctx.deliverEventDirect(manager, event, alice))) {
          throw new Error(`event ${event.eventId} not stored`);
        }
      }
    };
    for (let i = 1; i <= 40; i += 1) await deliver(i);
    await ctx.settle(300);

    await ctx.check('the three Hubs hold the same 40 events in general', () => {
      const ids = (manager) =>
        manager.db
          .getRecentEvents(GROUP, 100, 'general')
          .map((event) => event.eventId)
          .join(',');
      if (
        ids(bobManager) !== ids(carolManager) ||
        ids(carolManager) !== ids(daveManager)
      ) {
        throw new Error('the Hubs hold different events');
      }
      return `${carolManager.db.getRecentEvents(GROUP, 100, 'general').length} events`;
    });

    const headsPage = (manager) => ({
      type: 'channels',
      more: false,
      heads: manager.getStateHeadsCache(GROUP).channelHeads.map((head) => ({
        c: head.channelId,
        latest: head.latest ? manager.cursorToWire(head.latest) : undefined,
        h: head.hash,
      })),
    });
    const generalHash = (manager) =>
      manager
        .getStateHeadsCache(GROUP)
        .channelHeads.find((head) => head.channelId === 'general')?.hash;
    // What a Hub does with a peer's heads page (its own handler), recording
    // the history pages it would ask that peer for.
    const historyAsks = (manager, from, page) => {
      const asked = [];
      const original = manager.requestLinkedHistoryPage;
      manager.requestLinkedHistoryPage = async (...args) => {
        asked.push(`${args[2]}:${args[6]}`);
      };
      manager.pendingStateHeadsRequests.set(
        manager.stateHeadsRequestKey(from.presence, GROUP),
        { cursor: '', expiresAt: Date.now() + 30_000 }
      );
      manager.handleStateHeadsPage(GROUP, page, from.presence);
      manager.requestLinkedHistoryPage = original;
      return asked;
    };

    // Dave builds his digest state the usual way (the digest worker).
    await daveManager.ensureGroupDigestState(GROUP, 'scenario');
    // Carol's heads cache is cold, as after any new event: she builds her
    // heads on main's thread when Dave's page comes.
    carolManager.stateHeadsCache.delete(GROUP);
    const carolAsksDave = historyAsks(
      carolManager,
      dave,
      headsPage(daveManager)
    );
    await ctx.check(
      "two Hubs of this build: the worker's heads and main's are the same",
      () => {
        const worker = generalHash(daveManager);
        const main = generalHash(carolManager);
        if (worker !== main) {
          throw new Error(
            `worker ${worker?.slice(0, 12)}, main ${main?.slice(0, 12)}`
          );
        }
        return worker.slice(0, 12);
      }
    );
    await ctx.check(
      "two Hubs of this build: a cold cache doesn't ask for history it holds",
      () => {
        if (carolAsksDave.length > 0)
          throw new Error(`asked: ${carolAsksDave.join(' ')}`);
        return 'none';
      }
    );

    // The older Hub and this one, each handling the other's heads page.
    bobManager.stateHeadsCache.delete(GROUP);
    carolManager.stateHeadsCache.delete(GROUP);
    const bobAsks = historyAsks(bobManager, carol, headsPage(carolManager));
    carolManager.stateHeadsCache.delete(GROUP);
    const carolAsks = historyAsks(carolManager, bob, headsPage(bobManager));
    await ctx.check(
      "general's head is the same on the older Hub and this one",
      () => {
        const older = generalHash(bobManager);
        const mine = generalHash(carolManager);
        if (older !== mine) {
          throw new Error(
            `older ${older?.slice(0, 12)}, this ${mine?.slice(0, 12)}`
          );
        }
        return older.slice(0, 12);
      }
    );
    await ctx.check(
      "the older Hub doesn't ask this Hub for history it already holds",
      () => {
        if (bobAsks.length > 0) throw new Error(`asked: ${bobAsks.join(' ')}`);
        return 'none';
      }
    );
    await ctx.check(
      "this Hub doesn't ask the older Hub for history it already holds",
      () => {
        if (carolAsks.length > 0)
          throw new Error(`asked: ${carolAsks.join(' ')}`);
        return 'none';
      }
    );

    // Main's heads, once in the cache, go out in this Hub's own group digest.
    carolManager.stateHeadsCache.delete(GROUP);
    carolManager.getStateHeadsCache(GROUP);
    await daveManager.ensureGroupDigestState(GROUP, 'scenario');
    await ctx.check(
      "the digest channelHeadsHash a Hub of this build sends is the same as another's",
      () => {
        const fromCarol = carolManager.getStateHeadsCache(GROUP).channelHash;
        const fromDave = daveManager.getStateHeadsCache(GROUP).channelHash;
        if (fromCarol !== fromDave) {
          throw new Error(
            `carol ${fromCarol.slice(0, 12)}, dave ${fromDave.slice(0, 12)}`
          );
        }
        return fromCarol.slice(0, 12);
      }
    );
  },
};
