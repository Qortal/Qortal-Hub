/**
 * A member made an admin catches up on admins-only events from an older
 * admin's Hub (QCHAT_LEGACY_BUILD, e.g. 3.0.3).
 *
 * Alice runs the older Hub and is an admin. Dave, an admin on this
 * checkout's Hub (offline now), sent an admins-only message as his newest
 * event; the older Hub stored it as it is (it can't see the scope). Bob runs
 * this checkout's Hub and is made an admin, then gets the admin key list.
 * His Hub asks Alice's older Hub for the group's newest history page with a
 * point past now: the older Hub answers it without failing, and Bob's Hub
 * stores and reads the message.
 *
 * Without QCHAT_LEGACY_BUILD it is skipped.
 */

import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

const GROUP = 7214;
const PULL_WINDOW_MS = 16_000;

function key(fill) {
  const bytes = new Uint8Array(32).fill(fill);
  bytes[0] = 1;
  return bytes;
}

function dbPathFor(ctx, label) {
  const dir = join(ctx.workDir, label);
  mkdirSync(dir, { recursive: true });
  return join(dir, 'chat.db');
}

async function waitFor(ctx, test, ms = PULL_WINDOW_MS) {
  const deadline = Date.now() + ms;
  while (!test() && Date.now() < deadline) await ctx.settle(250);
  return test();
}

export default {
  name: 'e2e-legacy-admin-catch-up',
  delivery: 'resource',
  needsLegacyBuild: true,
  timeoutMs: 60_000,

  async run(ctx) {
    const groupKey = key(61);
    const adminKey = key(62);
    const alice = ctx.makeIdentity({
      label: 'alice-legacy-admin',
      build: ctx.legacyBuild,
    });
    const dave = ctx.makeIdentity({ label: 'dave-admin' });
    const bob = ctx.makeIdentity({ label: 'bob-promoted' });
    const admins = new Set([alice.address, dave.address]);
    const validateGroupAdmin = async (_groupId, address) => admins.has(address);
    const router = ctx.createRouter();
    const aliceBridge = router.register(alice);
    const bobBridge = router.register(bob);
    const aliceManager = ctx.makeManager({
      identity: alice,
      bridge: aliceBridge,
      dbPath: dbPathFor(ctx, 'alice'),
      canSign: true,
      validateGroupAdmin,
      build: ctx.legacyBuild,
    });
    const bobManager = ctx.makeManager({
      identity: bob,
      bridge: bobBridge,
      dbPath: dbPathFor(ctx, 'bob'),
      canSign: true,
      validateGroupAdmin,
      leases: [alice],
    });
    const hubs = [aliceManager, bobManager];
    ctx.onCleanup(() => {
      for (const manager of hubs) {
        try {
          manager.close();
        } catch {}
      }
    });
    router.attachManager(alice, aliceManager);
    router.attachManager(bob, bobManager);
    for (const [manager, identity, isAdmin] of [
      [aliceManager, alice, true],
      [bobManager, bob, false],
    ]) {
      // As Hub's window sends them: the admin flag comes from Core's list.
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
    ctx.giveE2eKeys(bobManager, {
      group: [{ groupId: GROUP, scope: 'g', keyNumber: 1, key: groupKey }],
    });
    await ctx.settle(300);

    const now = Date.now();
    const streamId = 'e'.repeat(32);
    const forMembers = ctx.signEvent(dave, ctx.chat, {
      eventId: 'e2e-legacy-catch-up-members',
      groupId: GROUP,
      authorStreamId: streamId,
      authorSeq: 1,
      timestamp: now - 2_000,
      seal: {
        scope: 'g',
        key: groupKey,
        keyNumber: 1,
        plaintext: '{"messageText":"hello members"}',
      },
    });
    const forAdmins = ctx.signEvent(dave, ctx.chat, {
      eventId: 'e2e-legacy-catch-up-admins',
      groupId: GROUP,
      authorStreamId: streamId,
      authorSeq: 2,
      timestamp: now - 1_000,
      seal: {
        scope: 'a',
        key: adminKey,
        keyNumber: 1,
        plaintext: '{"messageText":"for admins"}',
      },
    });
    for (const event of [forMembers, forAdmins]) {
      await ctx.deliverEventDirect(aliceManager, event, dave);
    }
    await ctx.deliverEventDirect(bobManager, forMembers, dave);
    await ctx.settle(300);

    await ctx.check("before: the older Hub holds it, Bob's doesn't", () => {
      if (!aliceManager.db.hasEvent(forAdmins.eventId)) {
        throw new Error('the older Hub lacks it');
      }
      if (bobManager.db.hasEvent(forAdmins.eventId)) {
        throw new Error('bob holds it');
      }
      return 'older Hub only';
    });

    await ctx.check(
      "made an admin and given the admin key list: the older Hub's page brings it",
      async () => {
        const pagesBefore = router.stats.historyPageRequests;
        admins.add(bob.address);
        bobManager.setLocalGroupMemberships([
          {
            groupId: GROUP,
            localAddress: bob.address,
            isAdmin: true,
            adminStatusAuthoritative: true,
          },
        ]);
        ctx.giveE2eKeys(bobManager, {
          group: [{ groupId: GROUP, scope: 'a', keyNumber: 1, key: adminKey }],
        });
        const arrived = await waitFor(ctx, () =>
          bobManager.db.hasEvent(forAdmins.eventId)
        );
        const asked = router.stats.historyPageRequests - pagesBefore;
        if (!arrived) throw new Error(`not stored (page requests ${asked})`);
        const stored = bobManager.db.getEvent(forAdmins.eventId);
        const shown = stored ? bobManager.eventForRenderer(stored) : null;
        if (
          shown?.payloadState !== 'opened' ||
          shown.openedPayload !== '{"messageText":"for admins"}'
        ) {
          throw new Error(`bob: ${shown?.payloadState}`);
        }
        return `stored and opened; page requests ${asked}`;
      }
    );
  },
};
