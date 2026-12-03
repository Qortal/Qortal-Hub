/**
 * v3 metadata snapshots carry channel and category settings in the clear, so
 * an admin's Hub leaves out every channel and category whose settings came
 * from an envelope (real SQLite; docs/qchat-encryption.md, "Snapshots").
 *
 * The admin's Hub opens and applies: a sealed update of `general`; a channel
 * renamed in a sealed update and then reordered plain (an older admin's Hub
 * can't seal, so its head is plain); a channel created sealed whose event is
 * then evicted from the cache; a category renamed sealed, with a plain
 * channel filed under it. Then the Hub restarts (the record of sealed
 * settings must be in the database, not only in memory) and builds its
 * snapshot without any key:
 *
 * - the snapshot is built and valid (a sealed built-in channel goes in as
 *   its default row, without a revision; a channel naming a left-out
 *   category isn't sent);
 * - it holds none of the sealed settings, and no revision of those entities;
 * - a member's Hub that opened the settings keeps them when it applies it;
 * - a channel whose newest settings event is an envelope, known only by its
 *   flag row (no record of sealed settings), is neither sent in a snapshot
 *   nor replaced by one.
 */

import { join } from 'node:path';

const GROUP = 7211;

function key(fill) {
  const bytes = new Uint8Array(32).fill(fill);
  bytes[0] = 1;
  return bytes;
}

export default {
  name: 'e2e-snapshot-sealed',
  delivery: 'direct',
  timeoutMs: 60_000,

  async run(ctx) {
    const alice = ctx.makeIdentity({ label: 'alice-admin' });
    const bob = ctx.makeIdentity({ label: 'bob-admin' });
    const carol = ctx.makeIdentity({ label: 'carol-member' });
    const admins = new Set([alice.address, bob.address]);
    const validateGroupAdmin = async (_groupId, address) => admins.has(address);
    const router = ctx.createRouter();
    router.register(alice);
    const bobBridge = router.register(bob);
    const carolBridge = router.register(carol);
    const groupKey = key(31);
    const bobDbPath = join(ctx.workDir, 'bob.db');

    const open = (identity, bridge, dbPath, isAdmin) => {
      const manager = ctx.makeManager({
        identity,
        bridge,
        dbPath,
        validateGroupAdmin,
        canSign: true,
      });
      manager.setLocalGroupMemberships([
        { groupId: GROUP, localAddress: identity.address, isAdmin },
      ]);
      manager.subscribeGroup(GROUP);
      return manager;
    };
    let bobManager = open(bob, bobBridge, bobDbPath, true);
    const carolManager = open(
      carol,
      carolBridge,
      join(ctx.workDir, 'carol.db'),
      false
    );
    const managers = new Set([bobManager, carolManager]);
    ctx.onCleanup(() => {
      for (const manager of managers) {
        try {
          manager.close();
        } catch {}
      }
    });
    for (const manager of [bobManager, carolManager]) {
      ctx.giveE2eKeys(manager, {
        group: [{ groupId: GROUP, scope: 'g', keyNumber: 1, key: groupKey }],
      });
    }

    const base = Date.now() - 60_000;
    let seq = 0;
    const event = (eventId, eventType, settings, options = {}) => {
      seq += 1;
      const channelId = options.channelId ?? 'general';
      const fields = {
        eventId,
        groupId: GROUP,
        channelId,
        eventType,
        timestamp: base + seq * 1_000,
        authorSeq: seq,
      };
      return options.sealed
        ? ctx.signEvent(alice, ctx.chat, {
            ...fields,
            seal: {
              scope: 'g',
              key: groupKey,
              keyNumber: 1,
              plaintext: JSON.stringify(settings),
              expiryDurationMs: 0,
            },
          })
        : ctx.signEvent(alice, ctx.chat, {
            ...fields,
            encryptedPayload: JSON.stringify(settings),
          });
    };
    const events = [
      event(
        'snap-sql-plain',
        'channel_create',
        { channelId: 'ch-plain', name: 'Plain', position: 2 },
        { channelId: 'ch-plain' }
      ),
      event(
        'snap-sql-general',
        'channel_update',
        { channelId: 'general', description: 'Secret general text' },
        { sealed: true }
      ),
      event(
        'snap-sql-renamed-create',
        'channel_create',
        { channelId: 'ch-renamed', name: 'Old', position: 3 },
        { channelId: 'ch-renamed' }
      ),
      event(
        'snap-sql-renamed-update',
        'channel_update',
        { channelId: 'ch-renamed', name: 'Secret new name' },
        { channelId: 'ch-renamed', sealed: true }
      ),
      event(
        'snap-sql-renamed-reorder',
        'channel_reorder',
        { channelId: 'ch-renamed', position: 4 },
        { channelId: 'ch-renamed' }
      ),
      event(
        'snap-sql-gone',
        'channel_create',
        { channelId: 'ch-gone', name: 'Secret gone name', position: 5 },
        { channelId: 'ch-gone', sealed: true }
      ),
      event('snap-sql-cat-create', 'category_create', {
        categoryId: 'cat-team',
        name: 'Team',
        position: 1,
      }),
      event(
        'snap-sql-cat-update',
        'category_update',
        { categoryId: 'cat-team', name: 'Secret category', position: 1 },
        { sealed: true }
      ),
      event(
        'snap-sql-filed',
        'channel_create',
        {
          channelId: 'ch-filed',
          name: 'Filed',
          position: 6,
          categoryId: 'cat-team',
        },
        { channelId: 'ch-filed' }
      ),
    ];
    for (const manager of [bobManager, carolManager]) {
      for (const item of events) {
        await ctx.deliverEventDirect(manager, item, alice);
      }
      await manager.flushChannelMetadataProjectionForGroup(GROUP);
    }
    await ctx.settle(400);

    await ctx.check('both Hubs opened and applied the sealed settings', () => {
      for (const manager of [bobManager, carolManager]) {
        const general = manager.db.getChannel(GROUP, 'general');
        const renamed = manager.db.getChannel(GROUP, 'ch-renamed');
        const team = manager.db.getCategory(GROUP, 'cat-team');
        if (
          general?.description !== 'Secret general text' ||
          renamed?.name !== 'Secret new name' ||
          renamed?.position !== 4 ||
          team?.name !== 'Secret category' ||
          manager.db.getChannel(GROUP, 'ch-gone')?.name !== 'Secret gone name'
        ) {
          throw new Error(
            `general ${general?.description}, renamed ${renamed?.name}/${renamed?.position}, team ${team?.name}`
          );
        }
      }
      return 'opened';
    });

    // Sealed events evicted from the cache (non-own events are), then a
    // restart: only the database remembers what was sealed.
    for (const eventId of ['snap-sql-gone', 'snap-sql-renamed-update']) {
      bobManager.db.deleteCachedEvent(eventId);
    }
    bobManager.close();
    managers.delete(bobManager);
    bobManager = open(bob, bobBridge, bobDbPath, true);
    managers.add(bobManager);

    let snapshot = null;
    await ctx.check(
      "the admin's snapshot is built and valid after a restart, without a key",
      async () => {
        if (bobManager.db.getEvent('snap-sql-gone')) {
          throw new Error('the evicted event is still stored');
        }
        if (bobManager.openEventPayload(events[1]).state !== 'waiting_key') {
          throw new Error('the restarted Hub holds a key');
        }
        bobManager.db.hasRemoteChannelMetadataEvents = () => false;
        snapshot = await bobManager.buildLocalMetadataSnapshot(GROUP);
        if (!snapshot) throw new Error('no snapshot (or it failed its check)');
        if (!ctx.chat.metadataSnapshotHasConsistentRevisions(snapshot)) {
          throw new Error('inconsistent');
        }
        const ids = snapshot.channels.map((channel) => channel.channelId);
        if (!ids.includes('ch-plain')) throw new Error(`channels ${ids}`);
        return `channels ${ids.join(', ')}`;
      }
    );

    await ctx.check('it holds none of the sealed settings', () => {
      const ids = [
        ...snapshot.channels.map((channel) => channel.channelId),
        ...snapshot.categories.map((category) => category.categoryId),
        ...snapshot.revisions.map((revision) => revision.entityId),
      ];
      const leftOut = ['ch-renamed', 'ch-gone', 'cat-team', 'ch-filed'].filter(
        (id) => ids.includes(id)
      );
      if (leftOut.length) throw new Error(`carries ${leftOut}`);
      // General: its default row only, with no revision.
      const general = snapshot.channels.find(
        (channel) => channel.channelId === 'general'
      );
      if (
        !general ||
        general.name !== 'general' ||
        general.createdBy !== '' ||
        general.updatedAt !== 0 ||
        general.description !== undefined ||
        snapshot.revisions.some((revision) => revision.entityId === 'general')
      ) {
        throw new Error(`general ${JSON.stringify(general)}`);
      }
      if (/Secret/.test(JSON.stringify(snapshot))) {
        throw new Error('sealed text in the snapshot');
      }
      return 'none';
    });

    await ctx.check("a member's Hub keeps the settings it opened", () => {
      carolManager.db.applyStoredMetadataSnapshotProjection(snapshot);
      const renamed = carolManager.db.getChannel(GROUP, 'ch-renamed');
      const general = carolManager.db.getChannel(GROUP, 'general');
      if (
        renamed?.name !== 'Secret new name' ||
        general?.description !== 'Secret general text'
      ) {
        throw new Error(
          `renamed ${renamed?.name}, general ${general?.description}`
        );
      }
      return 'kept';
    });

    await ctx.check(
      'a channel flagged by an envelope head alone is neither sent nor replaced',
      async () => {
        const flaggedCreate = event(
          'snap-sql-flagged',
          'channel_create',
          { channelId: 'ch-flagged', name: 'Flagged', position: 7 },
          { channelId: 'ch-flagged' }
        );
        await ctx.deliverEventDirect(bobManager, flaggedCreate, alice);
        await bobManager.flushChannelMetadataProjectionForGroup(GROUP);
        const row = bobManager.db.getChannel(GROUP, 'ch-flagged');
        if (row?.name !== 'Flagged') throw new Error('not projected');
        // As an instance of another build may have left it: the flag, and no
        // record of sealed settings.
        bobManager.db.setE2eChannelFlag(GROUP, 'ch-flagged', {
          adminOnly: false,
          headEventId: 'snap-sql-flagged-envelope',
          headScope: 'g',
        });
        if (
          bobManager.db
            .getE2eSealedMetadataKeys(GROUP)
            .has('channel:ch-flagged')
        ) {
          throw new Error('recorded as sealed');
        }
        const built = await bobManager.buildLocalMetadataSnapshot(GROUP);
        if (!built) throw new Error('no snapshot');
        if (JSON.stringify(built).includes('ch-flagged')) {
          throw new Error('the snapshot carries it');
        }
        const renaming = {
          ...built,
          channels: [
            ...built.channels,
            { ...row, name: 'Snapshot name', updatedAt: Date.now() },
          ],
          revisions: [
            ...built.revisions,
            {
              entityType: 'channel',
              entityId: 'ch-flagged',
              eventId: 'snap-sql-flagged-newer',
              eventType: 'channel_update',
              timestamp: Date.now(),
              deleted: false,
              stateHash: 'a'.repeat(64),
            },
          ],
        };
        bobManager.db.applyStoredMetadataSnapshotProjection(renaming);
        const after = bobManager.db.getChannel(GROUP, 'ch-flagged');
        if (after?.name !== 'Flagged') {
          throw new Error(`replaced by ${after?.name}`);
        }
        return 'kept out';
      }
    );
  },
};
