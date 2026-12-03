/**
 * Encrypted channel settings: parked while their key is missing, applied
 * once it comes, and the admins-only flag decided by the newest admin
 * settings event's scope.
 *
 * - An admin's channel_create sealed with the admin key (scope `a`) reaches a
 *   member without that key: no channel row, but the channel is known to be
 *   admins-only, and the event is parked (not on the 30 s → 1 h ladder).
 * - The same settings for an admin who gets the key later: applied, read mode
 *   admins.
 * - A later channel_update with scope `g` clears the flag (members hold
 *   that key, whatever read mode its sealed settings name).
 * - A non-admin's scope-`a` settings never set it.
 * - An admin's own v3 snapshot leaves a channel with an envelope head out.
 * - Once the `a` settings that made a channel admins-only have left the cache,
 *   an older admin's plain save (its stale read mode) still keeps it so;
 *   newer settings under the group key still open it.
 */

import { join } from 'node:path';

const GROUP = 7203;

function key(fill) {
  const bytes = new Uint8Array(32).fill(fill);
  bytes[0] = 1;
  return bytes;
}

function settings(channelId, name, readMode) {
  return JSON.stringify({
    channelId,
    name,
    position: 2,
    readMode,
    writeMode: readMode,
  });
}

export default {
  name: 'e2e-channel-settings',
  delivery: 'direct',
  timeoutMs: 45_000,

  async run(ctx) {
    const alice = ctx.makeIdentity({ label: 'alice-admin' });
    const bob = ctx.makeIdentity({ label: 'bob-admin' });
    const carol = ctx.makeIdentity({ label: 'carol-member' });
    const admins = new Set([alice.address, bob.address]);
    const router = ctx.createRouter();
    router.register(alice);
    const bobBridge = router.register(bob);
    const carolBridge = router.register(carol);
    const validateGroupAdmin = async (_groupId, address) => admins.has(address);
    const groupKey = key(4);
    const adminKey = key(5);

    const bobManager = ctx.makeManager({
      identity: bob,
      bridge: bobBridge,
      dbPath: join(ctx.workDir, 'bob.db'),
      validateGroupAdmin,
      canSign: true,
    });
    const carolManager = ctx.makeManager({
      identity: carol,
      bridge: carolBridge,
      dbPath: join(ctx.workDir, 'carol.db'),
      validateGroupAdmin,
    });
    ctx.onCleanup(() => {
      for (const manager of [bobManager, carolManager]) {
        try {
          manager.close();
        } catch {}
      }
    });
    for (const [manager, identity, isAdmin] of [
      [bobManager, bob, true],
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
    ctx.giveE2eKeys(bobManager, {
      group: [{ groupId: GROUP, scope: 'g', keyNumber: 1, key: groupKey }],
    });

    const now = Date.now();
    const create = ctx.signEvent(alice, ctx.chat, {
      eventId: 'e2e-ch-create',
      groupId: GROUP,
      channelId: 'ch-admins',
      eventType: 'channel_create',
      timestamp: now - 3_000,
      authorSeq: 1,
      seal: {
        scope: 'a',
        key: adminKey,
        plaintext: settings('ch-admins', 'Admins', 'admins'),
        expiryDurationMs: 0,
      },
    });
    await ctx.deliverEventDirect(carolManager, create, alice);
    await ctx.deliverEventDirect(bobManager, create, alice);
    await ctx.settle(400);

    await ctx.check(
      'a member without the admin key: parked, flagged admins-only',
      () => {
        if (carolManager.db.getChannel(GROUP, 'ch-admins')) {
          throw new Error('a channel row without its settings');
        }
        if (!carolManager.isChannelAdminPrivate(GROUP, 'ch-admins')) {
          throw new Error('not known to be admins-only');
        }
        if (
          carolManager.channelMetadataProjectionRetryTimers.has(create.eventId)
        ) {
          throw new Error('on the retry ladder');
        }
        if (!carolManager.parkedChannelMetadataEventIds.has(create.eventId)) {
          throw new Error('not parked');
        }
        return 'flag from scope a';
      }
    );

    ctx.giveE2eKeys(bobManager, {
      group: [{ groupId: GROUP, scope: 'a', keyNumber: 1, key: adminKey }],
    });
    await bobManager.runE2eReprocess();
    await ctx.settle(400);

    await ctx.check(
      'an admin who gets the key: applied, read mode admins',
      () => {
        const channel = bobManager.db.getChannel(GROUP, 'ch-admins');
        if (channel?.name !== 'Admins' || channel.readMode !== 'admins') {
          throw new Error(`channel ${JSON.stringify(channel)}`);
        }
        return channel.name;
      }
    );

    await ctx.check(
      "the admin's own v3 snapshot leaves the encrypted channel out",
      async () => {
        // Real SQL; the "remote metadata without a snapshot" stop is lifted
        // so the builder runs on this two-event history.
        bobManager.db.hasRemoteChannelMetadataEvents = () => false;
        const snapshot = await bobManager.buildLocalMetadataSnapshot(GROUP);
        if (!snapshot) throw new Error('no snapshot built');
        const ids = snapshot.channels.map((channel) => channel.channelId);
        if (ids.includes('ch-admins')) throw new Error(`channels ${ids}`);
        if (
          snapshot.revisions.some(
            (revision) => revision.entityId === 'ch-admins'
          )
        ) {
          throw new Error('revision of an envelope head');
        }
        return `channels ${ids.join(', ')}`;
      }
    );

    const open = ctx.signEvent(alice, ctx.chat, {
      eventId: 'e2e-ch-open',
      groupId: GROUP,
      channelId: 'ch-admins',
      eventType: 'channel_update',
      timestamp: now - 2_000,
      authorSeq: 2,
      seal: {
        scope: 'g',
        key: groupKey,
        // The scope decides, not the sealed read mode: members hold this key.
        plaintext: settings('ch-admins', 'Everyone', 'admins'),
        expiryDurationMs: 0,
      },
    });
    await ctx.deliverEventDirect(carolManager, open, alice);
    await ctx.deliverEventDirect(bobManager, open, alice);
    await ctx.settle(400);

    await ctx.check(
      'a later scope-g update clears the flag, whatever its sealed read mode',
      () => {
        if (carolManager.isChannelAdminPrivate(GROUP, 'ch-admins')) {
          throw new Error('still admins-only for the member');
        }
        if (bobManager.isChannelAdminPrivate(GROUP, 'ch-admins')) {
          throw new Error('still admins-only for the admin');
        }
        return 'cleared';
      }
    );

    const forged = ctx.signEvent(carol, ctx.chat, {
      eventId: 'e2e-ch-forged',
      groupId: GROUP,
      channelId: 'ch-other',
      eventType: 'channel_create',
      timestamp: now - 1_000,
      authorSeq: 3,
      seal: {
        scope: 'a',
        key: adminKey,
        plaintext: settings('ch-other', 'Mine', 'admins'),
        expiryDurationMs: 0,
      },
    });
    await ctx.deliverEventDirect(bobManager, forged, carol);
    await ctx.settle(400);
    await ctx.check("a non-admin's scope-a settings never set the flag", () => {
      if (bobManager.isChannelAdminPrivate(GROUP, 'ch-other')) {
        throw new Error('flag set by a non-admin');
      }
      if (bobManager.db.getChannel(GROUP, 'ch-other')) {
        throw new Error('channel created by a non-admin');
      }
      return 'ignored';
    });

    // A channel made admins only by `a` settings that later leave the cache
    // (events this Hub didn't publish go first when it is full): an older
    // admin's plain save after that still keeps it so.
    const arrive = async (manager, event, from) => {
      await ctx.deliverEventDirect(manager, event, from);
      await manager.applyChannelMetadataEvent(event.eventId);
      await manager.flushChannelMetadataProjectionForGroup(GROUP);
    };
    const board = (eventId, offset, authorSeq, fields) =>
      ctx.signEvent(alice, ctx.chat, {
        eventId,
        groupId: GROUP,
        channelId: 'ch-board',
        eventType: authorSeq === 3 ? 'channel_create' : 'channel_update',
        timestamp: now - 1_000 + offset,
        authorSeq,
        ...fields,
      });
    const boardCreate = board('e2e-board-create', 100, 3, {
      encryptedPayload: settings('ch-board', 'Board', 'members'),
    });
    // Under the group key, older than the `a` settings: it stays cached.
    const boardRenamed = board('e2e-board-renamed', 200, 4, {
      seal: {
        scope: 'g',
        key: groupKey,
        plaintext: settings('ch-board', 'Team board', 'members'),
        expiryDurationMs: 0,
      },
    });
    const boardToAdmins = board('e2e-board-to-admins', 300, 5, {
      seal: {
        scope: 'a',
        key: adminKey,
        plaintext: settings('ch-board', 'Board only', 'admins'),
        expiryDurationMs: 0,
      },
    });
    for (const manager of [bobManager, carolManager]) {
      for (const event of [boardCreate, boardRenamed, boardToAdmins]) {
        await arrive(manager, event, alice);
      }
      manager.db.deleteCachedEvent(boardToAdmins.eventId);
    }
    await ctx.check('the `a` settings made it admins only, then left', () => {
      for (const [label, manager] of [
        ['admin', bobManager],
        ['member', carolManager],
      ]) {
        if (!manager.isChannelAdminPrivate(GROUP, 'ch-board')) {
          throw new Error(`not admins-only for the ${label}`);
        }
        if (manager.db.hasEvent(boardToAdmins.eventId)) {
          throw new Error(`still cached for the ${label}`);
        }
      }
      return 'admins-only, evicted';
    });

    // An admin whose Hub can't open `a` sends its stale read mode.
    const boardOlderSave = board('e2e-board-older-save', 400, 6, {
      encryptedPayload: settings('ch-board', 'Team board', 'members'),
    });
    for (const manager of [bobManager, carolManager]) {
      await arrive(manager, boardOlderSave, alice);
    }
    await ctx.check(
      "an older admin's plain save keeps it admins only after the `a` settings left",
      () => {
        for (const [label, manager] of [
          ['admin', bobManager],
          ['member', carolManager],
        ]) {
          if (!manager.isChannelAdminPrivate(GROUP, 'ch-board')) {
            throw new Error(`open to members on the ${label}'s Hub`);
          }
        }
        const channel = bobManager.db.getChannel(GROUP, 'ch-board');
        if (channel?.readMode !== 'admins') {
          throw new Error(`admin's row ${JSON.stringify(channel)}`);
        }
        if (
          carolManager
            .getChannels(GROUP)
            .some((item) => item.channelId === 'ch-board')
        ) {
          throw new Error("listed on the member's Hub");
        }
        return 'admins-only for both';
      }
    );

    const boardReopen = board('e2e-board-reopen', 500, 7, {
      seal: {
        scope: 'g',
        key: groupKey,
        plaintext: settings('ch-board', 'Team board', 'members'),
        expiryDurationMs: 0,
      },
    });
    for (const manager of [bobManager, carolManager]) {
      await arrive(manager, boardReopen, alice);
    }
    await ctx.check('newer settings under the group key still open it', () => {
      for (const [label, manager] of [
        ['admin', bobManager],
        ['member', carolManager],
      ]) {
        if (manager.isChannelAdminPrivate(GROUP, 'ch-board')) {
          throw new Error(`still admins-only for the ${label}`);
        }
      }
      return 'open again';
    });
  },
};
