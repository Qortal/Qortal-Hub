/**
 * An older Hub (QCHAT_LEGACY_BUILD, e.g. 3.0.3) serves a history page that
 * holds an admins-only event to this checkout's Hub, signed in as a member
 * who isn't an admin.
 *
 * The older Hub can't see the envelope's scope, so it stores the admins-only
 * event and puts it in its pages, with its window hash over every event.
 * This checkout's Hub imports the rest of the page, drops that one event
 * quietly, notes no violation against the older Hub (a window it can't verify
 * is no violation), and writes no rejected-event marker (the account may
 * become an admin, or an admin may sign in on the same PC).
 *
 * The page is built by the older Hub's own code and imported through this
 * Hub's page import. Without QCHAT_LEGACY_BUILD it is skipped.
 */

import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';

const GROUP = 7206;

function key(fill) {
  const bytes = new Uint8Array(32).fill(fill);
  bytes[0] = 1;
  return bytes;
}

export default {
  name: 'e2e-legacy-history-page',
  delivery: 'direct',
  needsLegacyBuild: true,
  timeoutMs: 60_000,

  async run(ctx) {
    const alice = ctx.makeIdentity({ label: 'alice-admin' });
    const bob = ctx.makeIdentity({ label: 'bob-legacy' });
    const carol = ctx.makeIdentity({ label: 'carol-member' });
    const router = ctx.createRouter();
    router.register(alice);
    const bobBridge = router.register(bob);
    const carolBridge = router.register(carol);
    const validateGroupAdmin = async (_groupId, address) =>
      address === alice.address;

    const legacyManager = ctx.makeManager({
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
    ctx.onCleanup(() => {
      for (const manager of [legacyManager, carolManager]) {
        try {
          manager.close();
        } catch {}
      }
    });
    for (const [manager, identity] of [
      [legacyManager, bob],
      [carolManager, carol],
    ]) {
      manager.setLocalGroupMemberships([
        { groupId: GROUP, localAddress: identity.address, isAdmin: false },
      ]);
      manager.subscribeGroup(GROUP);
    }

    const now = Date.now();
    const plainBefore = ctx.signEvent(alice, ctx.chat, {
      eventId: 'e2e-legacy-page-1',
      groupId: GROUP,
      timestamp: now - 3_000,
      authorSeq: 1,
      encryptedPayload: '{"messageText":"before"}',
    });
    // On Alice's admin stream, apart from her shared one.
    const adminsOnly = ctx.signEvent(alice, ctx.chat, {
      eventId: 'e2e-legacy-page-2',
      groupId: GROUP,
      timestamp: now - 2_000,
      authorStreamId: 'a'.repeat(32),
      authorSeq: 1,
      seal: { scope: 'a', key: key(5), plaintext: '{"messageText":"hush"}' },
    });
    const plainAfter = ctx.signEvent(alice, ctx.chat, {
      eventId: 'e2e-legacy-page-3',
      groupId: GROUP,
      timestamp: now - 1_000,
      authorSeq: 2,
      encryptedPayload: '{"messageText":"after"}',
    });
    for (const event of [plainBefore, adminsOnly, plainAfter]) {
      await ctx.deliverEventDirect(legacyManager, event, alice);
    }
    await ctx.settle(200);

    await ctx.check('the older Hub stores the admins-only event', () => {
      for (const event of [plainBefore, adminsOnly, plainAfter]) {
        if (!legacyManager.db.hasEvent(event.eventId)) {
          throw new Error(`${event.eventId} not stored by the older Hub`);
        }
      }
      return 'all three';
    });

    const page = legacyManager.buildEventPageResourceBlob(
      GROUP,
      'general',
      [plainBefore, adminsOnly, plainAfter].map((event) =>
        legacyManager.db.getEvent(event.eventId)
      ),
      false,
      'after'
    );
    const transferId = 'e2e-legacy-page-transfer';
    const filePath = join(ctx.workDir, `${transferId}.json`);
    writeFileSync(filePath, page.blob, 'utf8');
    carolManager.eventPageOffers.set(transferId, {
      transferId,
      groupId: GROUP,
      channelId: 'general',
      direction: 'after',
      pageHash: createHash('sha256').update(page.blob, 'utf8').digest('hex'),
      sizeBytes: Buffer.byteLength(page.blob, 'utf8'),
      eventCount: page.eventCount,
      sourcePeerHash: bob.presence,
    });
    await carolManager.importReceivedEventPageResource({
      status: 'received',
      path: filePath,
      transferId,
      peerPresenceHash: bob.presence,
    });
    await ctx.settle(200);

    await ctx.check(
      "the rest of the page imports, the admins-only event doesn't",
      () => {
        if (page.eventCount !== 3) {
          throw new Error(`the older Hub's page holds ${page.eventCount}`);
        }
        for (const event of [plainBefore, plainAfter]) {
          if (!carolManager.db.hasEvent(event.eventId)) {
            throw new Error(`${event.eventId} not imported`);
          }
        }
        if (carolManager.db.hasEvent(adminsOnly.eventId)) {
          throw new Error('admins-only event stored for a member');
        }
        return 'two of three';
      }
    );

    await ctx.check('nothing counted against the older Hub', () => {
      const violations = [...carolManager.peerProtocolViolations.keys()];
      if (violations.length) throw new Error(violations.join(', '));
      if (carolManager.db.getRejectedEventMarker(GROUP, adminsOnly.eventId)) {
        throw new Error('rejected-event marker written for a reader refusal');
      }
      return 'no violation, no marker';
    });
  },
};
