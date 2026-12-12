/**
 * An older admin's (QCHAT_LEGACY_BUILD, e.g. 3.0.3) v3 snapshot never
 * replaces a channel whose head this checkout's Hub holds as an envelope.
 *
 * The older Hub applies an encrypted channel_update of a channel it knows as
 * a change that keeps the old name and settings, and signs a snapshot of that
 * stale state. This checkout's Hub opened the update (new name); applying the
 * older admin's snapshot must leave its channel as it is.
 *
 * The snapshot is built by the older Hub's own code. Without
 * QCHAT_LEGACY_BUILD it is skipped.
 */

import { join } from 'node:path';

const GROUP = 7207;

function key(fill) {
  const bytes = new Uint8Array(32).fill(fill);
  bytes[0] = 1;
  return bytes;
}

export default {
  name: 'e2e-legacy-snapshot',
  delivery: 'direct',
  needsLegacyBuild: true,
  timeoutMs: 60_000,

  async run(ctx) {
    const alice = ctx.makeIdentity({ label: 'alice-admin' });
    const bob = ctx.makeIdentity({ label: 'bob-legacy-admin' });
    const carol = ctx.makeIdentity({ label: 'carol-member' });
    const admins = new Set([alice.address, bob.address]);
    const router = ctx.createRouter();
    router.register(alice);
    const bobBridge = router.register(bob);
    const carolBridge = router.register(carol);
    const validateGroupAdmin = async (_groupId, address) => admins.has(address);
    const groupKey = key(4);

    const legacyManager = ctx.makeManager({
      identity: bob,
      bridge: bobBridge,
      dbPath: join(ctx.workDir, 'bob-legacy.db'),
      validateGroupAdmin,
      canSign: true,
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
    for (const [manager, identity, isAdmin] of [
      [legacyManager, bob, true],
      [carolManager, carol, false],
    ]) {
      manager.setLocalGroupMemberships([
        { groupId: GROUP, localAddress: identity.address, isAdmin },
      ]);
      manager.subscribeGroup(GROUP);
    }
    ctx.giveE2eKeys(carolManager, {
      group: [{ groupId: GROUP, scope: 'g', keyNumber: 1, key: groupKey }],
    });

    const now = Date.now();
    const create = ctx.signEvent(alice, ctx.chat, {
      eventId: 'e2e-legacy-snap-create',
      groupId: GROUP,
      channelId: 'ch-x',
      eventType: 'channel_create',
      timestamp: now - 3_000,
      authorSeq: 1,
      encryptedPayload: JSON.stringify({
        channelId: 'ch-x',
        name: 'Old',
        position: 2,
        readMode: 'members',
        writeMode: 'members',
      }),
    });
    const update = ctx.signEvent(alice, ctx.chat, {
      eventId: 'e2e-legacy-snap-update',
      groupId: GROUP,
      channelId: 'ch-x',
      eventType: 'channel_update',
      timestamp: now - 2_000,
      authorSeq: 2,
      seal: {
        scope: 'g',
        key: groupKey,
        plaintext: JSON.stringify({
          channelId: 'ch-x',
          name: 'New',
          position: 2,
          readMode: 'members',
          writeMode: 'members',
        }),
        expiryDurationMs: 0,
      },
    });
    for (const manager of [legacyManager, carolManager]) {
      await ctx.deliverEventDirect(manager, create, alice);
      await ctx.deliverEventDirect(manager, update, alice);
      await manager.flushChannelMetadataProjectionForGroup(GROUP);
    }
    await ctx.settle(400);

    await ctx.check(
      'the older admin keeps the old name, this Hub opens the new one',
      () => {
        const legacyName = legacyManager.db.getChannel(GROUP, 'ch-x')?.name;
        const name = carolManager.db.getChannel(GROUP, 'ch-x')?.name;
        if (legacyName !== 'Old' || name !== 'New') {
          throw new Error(`older ${legacyName}, this ${name}`);
        }
        return `older ${legacyName}, this ${name}`;
      }
    );

    // The "remote metadata without a snapshot" stop is lifted so the older
    // builder runs on this two-event history.
    legacyManager.db.hasRemoteChannelMetadataEvents = () => false;
    const snapshot = await legacyManager.buildLocalMetadataSnapshot(GROUP);
    await ctx.check(
      "the older admin's snapshot names the stale channel",
      () => {
        if (!snapshot) throw new Error('no snapshot built');
        const channel = snapshot.channels.find(
          (item) => item.channelId === 'ch-x'
        );
        if (channel?.name !== 'Old') {
          throw new Error(`snapshot channel ${JSON.stringify(channel)}`);
        }
        return `revisions ${snapshot.revisions.length}`;
      }
    );

    carolManager.db.applyStoredMetadataSnapshotProjection(snapshot);
    await ctx.check("it doesn't replace the channel this Hub opened", () => {
      const name = carolManager.db.getChannel(GROUP, 'ch-x')?.name;
      if (name !== 'New') throw new Error(`name ${name}`);
      return name;
    });
  },
};
