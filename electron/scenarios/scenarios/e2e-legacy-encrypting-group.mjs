/**
 * An older Hub (QCHAT_LEGACY_BUILD, e.g. 3.0.3) in a group that encrypts.
 *
 * Alice runs this checkout's Hub and is an admin; Bob runs the older Hub and
 * is an admin too; Carol runs this checkout's Hub and is a member.
 *
 * - Alice publishes a message sealed with the group key through the
 *   transport; the older Hub fetches and stores it as it is (it can't read
 *   it, the signature still holds).
 * - The older Hub serves it in a history page; Carol imports it and reads it
 *   with the group key.
 * - Alice's own v3 snapshot of the group (its `general` and a channel have
 *   sealed settings) is valid for the older Hub's code, and applying it there
 *   changes nothing it held.
 * - The older admin's snapshot, made after a sealed update of `general` it
 *   applied as a change keeping the old settings, doesn't revert Carol's.
 * - Nor does its snapshot after its own plain reorder of a channel renamed in
 *   a sealed update (it carries the old name on, under a plain head), nor
 *   one naming the sealed head once that event is gone from this Hub's cache.
 * - A channel made admins-only by a sealed `a` update stays admins-only after
 *   the older admin's reorder and snapshot: Hub's window reads it so, even
 *   over a row another version wrote, and main publishes no group-key event
 *   there.
 * - On one database shared with this Hub (which opened sealed category
 *   names), the older admin's Hub signs no snapshot carrying those names.
 *
 * Without QCHAT_LEGACY_BUILD it is skipped.
 */

import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const GROUP = 7212;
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

export default {
  name: 'e2e-legacy-encrypting-group',
  delivery: 'resource',
  needsLegacyBuild: true,
  timeoutMs: 90_000,

  async run(ctx) {
    const groupKey = key(41);
    const alice = ctx.makeIdentity({ label: 'alice-admin' });
    const bob = ctx.makeIdentity({
      label: 'bob-legacy-admin',
      build: ctx.legacyBuild,
    });
    const carol = ctx.makeIdentity({ label: 'carol-member' });
    const admins = new Set([alice.address, bob.address]);
    const validateGroupAdmin = async (_groupId, address) => admins.has(address);
    const router = ctx.createRouter();
    const aliceBridge = router.register(alice);
    const bobBridge = router.register(bob);
    const carolBridge = router.register(carol);

    const aliceManager = ctx.makeManager({
      identity: alice,
      bridge: aliceBridge,
      dbPath: dbPathFor(ctx, 'alice'),
      canSign: true,
      validateGroupAdmin,
    });
    const bobManager = ctx.makeManager({
      identity: bob,
      bridge: bobBridge,
      dbPath: dbPathFor(ctx, 'bob'),
      canSign: true,
      validateGroupAdmin,
      build: ctx.legacyBuild,
    });
    const carolManager = ctx.makeManager({
      identity: carol,
      bridge: carolBridge,
      dbPath: dbPathFor(ctx, 'carol'),
      canSign: true,
      validateGroupAdmin,
    });
    const hubs = [aliceManager, bobManager, carolManager];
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
      [bobManager, bob, true],
      [carolManager, carol, false],
    ]) {
      manager.setLocalGroupMemberships([
        { groupId: GROUP, localAddress: identity.address, isAdmin },
      ]);
      manager.subscribeGroup(GROUP);
    }
    for (const manager of [aliceManager, carolManager]) {
      ctx.giveE2eKeys(manager, {
        group: [{ groupId: GROUP, scope: 'g', keyNumber: 1, key: groupKey }],
      });
    }
    ctx.exchangeSubscriptions(aliceManager, bobManager);
    await ctx.settle(300);

    const now = Date.now();
    const sealedMessage = ctx.signEvent(alice, ctx.chat, {
      eventId: 'e2e-legacy-group-msg',
      groupId: GROUP,
      authorStreamId: 'e'.repeat(32),
      authorSeq: 1,
      timestamp: now,
      seal: {
        scope: 'g',
        key: groupKey,
        keyNumber: 1,
        plaintext: '{"messageText":"sealed for the group"}',
        expiresInMs: 30 * 24 * 60 * 60 * 1000,
      },
    });

    await ctx.check(
      'the older Hub fetches and stores the sealed message as it is',
      async () => {
        const result = await aliceManager.publishEvent(sealedMessage);
        if (result?.ok !== true) throw new Error(JSON.stringify(result));
        const deadline = Date.now() + PULL_WINDOW_MS;
        while (
          !bobManager.db.hasEvent(sealedMessage.eventId) &&
          Date.now() < deadline
        ) {
          await ctx.settle(250);
        }
        const stored = bobManager.db.getEvent(sealedMessage.eventId);
        if (!stored) {
          throw new Error(
            `not stored (offers=${router.stats.resourceOffers}, received=${router.stats.resourceReceived})`
          );
        }
        if (stored.encryptedPayload !== sealedMessage.encryptedPayload) {
          throw new Error('the payload changed');
        }
        return sealedMessage.eventId;
      }
    );

    await ctx.check(
      'it serves it, and a member with the key reads it',
      async () => {
        const page = bobManager.buildEventPageResourceBlob(
          GROUP,
          'general',
          [bobManager.db.getEvent(sealedMessage.eventId)],
          false,
          'after'
        );
        const transferId = 'e2e-legacy-group-page';
        const filePath = join(ctx.workDir, `${transferId}.json`);
        writeFileSync(filePath, page.blob, 'utf8');
        carolManager.eventPageOffers.set(transferId, {
          transferId,
          groupId: GROUP,
          channelId: 'general',
          direction: 'after',
          pageHash: createHash('sha256')
            .update(page.blob, 'utf8')
            .digest('hex'),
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
        const stored = carolManager.db.getEvent(sealedMessage.eventId);
        if (!stored) throw new Error('not imported');
        const shown = carolManager.eventForRenderer(stored);
        if (shown.openedPayload !== '{"messageText":"sealed for the group"}') {
          throw new Error(`carol sees ${shown.payloadState}`);
        }
        return 'opened';
      }
    );

    // Sealed settings: general's description, and a channel created sealed.
    const settingsEvents = [
      ctx.signEvent(alice, ctx.chat, {
        eventId: 'e2e-legacy-general-update',
        groupId: GROUP,
        channelId: 'general',
        eventType: 'channel_update',
        authorStreamId: 'e'.repeat(32),
        authorSeq: 2,
        timestamp: now + 1,
        seal: {
          scope: 'g',
          key: groupKey,
          keyNumber: 1,
          plaintext: JSON.stringify({
            channelId: 'general',
            description: 'Secret general text',
          }),
          expiryDurationMs: 0,
        },
      }),
      ctx.signEvent(alice, ctx.chat, {
        eventId: 'e2e-legacy-sealed-channel',
        groupId: GROUP,
        channelId: 'ch-sealed',
        eventType: 'channel_create',
        authorStreamId: 'e'.repeat(32),
        authorSeq: 3,
        timestamp: now + 2,
        seal: {
          scope: 'g',
          key: groupKey,
          keyNumber: 1,
          plaintext: JSON.stringify({
            channelId: 'ch-sealed',
            name: 'Secret channel',
            position: 2,
          }),
          expiryDurationMs: 0,
        },
      }),
    ];
    for (const manager of hubs) {
      // The older Hub can't place a sealed channel_create (it retries it,
      // and builds no snapshot meanwhile): it gets only general's update.
      const items =
        manager === bobManager ? settingsEvents.slice(0, 1) : settingsEvents;
      for (const item of items) {
        await ctx.deliverEventDirect(manager, item, alice);
      }
      await manager.flushChannelMetadataProjectionForGroup(GROUP);
    }
    await ctx.settle(400);

    await ctx.check(
      "this Hub's admin snapshot is valid for the older Hub, and changes nothing there",
      async () => {
        if (
          carolManager.db.getChannel(GROUP, 'general')?.description !==
          'Secret general text'
        ) {
          throw new Error('carol did not open the settings');
        }
        aliceManager.db.hasRemoteChannelMetadataEvents = () => false;
        const snapshot = await aliceManager.buildLocalMetadataSnapshot(GROUP);
        if (!snapshot) throw new Error('no snapshot');
        if (/Secret/.test(JSON.stringify(snapshot))) {
          throw new Error('sealed text in the snapshot');
        }
        const legacyCheck =
          ctx.legacyBuild.chat.metadataSnapshotHasConsistentRevisions;
        if (!legacyCheck(snapshot)) {
          throw new Error("the older Hub's check refuses it");
        }
        const generalBefore = JSON.stringify(
          bobManager.db.getChannel(GROUP, 'general')
        );
        bobManager.db.applyStoredMetadataSnapshotProjection(snapshot);
        const generalAfter = JSON.stringify(
          bobManager.db.getChannel(GROUP, 'general')
        );
        if (generalBefore !== generalAfter) {
          throw new Error(`general ${generalBefore} → ${generalAfter}`);
        }
        return `channels ${snapshot.channels.map((c) => c.channelId).join(', ')}`;
      }
    );

    await ctx.check(
      "the older admin's snapshot doesn't revert the member's opened settings",
      async () => {
        bobManager.db.hasRemoteChannelMetadataEvents = () => false;
        const snapshot = await bobManager.buildLocalMetadataSnapshot(GROUP);
        if (!snapshot) throw new Error('the older Hub built no snapshot');
        const generalRevision = snapshot.revisions.find(
          (revision) => revision.entityId === 'general'
        );
        if (generalRevision?.eventId !== settingsEvents[0].eventId) {
          throw new Error(
            "the older snapshot doesn't name general's sealed head"
          );
        }
        carolManager.db.applyStoredMetadataSnapshotProjection(snapshot);
        const general = carolManager.db.getChannel(GROUP, 'general');
        if (general?.description !== 'Secret general text') {
          throw new Error(`general ${JSON.stringify(general)}`);
        }
        return 'kept';
      }
    );

    // Fresh Hubs, one database each (one shared, last), for the older
    // admin's snapshots after changes it can't read.
    const adminKey = key(43);
    const base = Date.now() - 60_000;
    const fresh = (identity, label, options = {}) => {
      const manager = ctx.makeManager({
        identity,
        bridge: undefined,
        dbPath: options.dbPath ?? dbPathFor(ctx, label),
        canSign: true,
        validateGroupAdmin,
        ...(options.legacy ? { build: ctx.legacyBuild } : {}),
      });
      hubs.push(manager);
      manager.setLocalGroupMemberships([
        {
          groupId: GROUP,
          localAddress: identity.address,
          isAdmin: options.isAdmin ?? true,
        },
      ]);
      if (!options.legacy) {
        ctx.giveE2eKeys(manager, {
          group: [
            { groupId: GROUP, scope: 'g', keyNumber: 1, key: groupKey },
            ...(options.adminKey
              ? [{ groupId: GROUP, scope: 'a', keyNumber: 1, key: adminKey }]
              : []),
          ],
        });
      }
      return manager;
    };
    const feed = async (manager, events, legacy = false) => {
      for (const item of events) {
        await manager.acceptEvent(item, false);
        if (!legacy) await manager.tryApplyPublicChannelMetadata(item);
      }
      if (legacy) await manager.flushChannelMetadataProjectionForGroup(GROUP);
    };
    const olderSnapshot = async (manager) => {
      manager.db.hasRemoteChannelMetadataEvents = () => false;
      const snapshot = await manager.buildLocalMetadataSnapshot(GROUP);
      if (!snapshot) throw new Error('the older Hub built no snapshot');
      return snapshot;
    };
    let aliceSeq = 10;
    let bobSeq = 10;
    // Alice's admins-only events go on her admin stream, apart from her
    // shared one, as an updated Hub sends them.
    let aliceAdminSeq = 0;
    const byAlice = (fields) =>
      ctx.signEvent(alice, ctx.chat, {
        groupId: GROUP,
        ...(fields.seal?.scope === 'a'
          ? { authorStreamId: 'a'.repeat(32), authorSeq: ++aliceAdminSeq }
          : { authorStreamId: 'f'.repeat(32), authorSeq: ++aliceSeq }),
        ...fields,
      });
    const byBob = (fields) =>
      ctx.signEvent(bob, ctx.legacyBuild.chat, {
        groupId: GROUP,
        authorStreamId: 'b'.repeat(32),
        authorSeq: ++bobSeq,
        ...fields,
      });
    const renameEvents = () => {
      const create = byAlice({
        eventId: `rename-create-${aliceSeq}`,
        channelId: 'ch-y',
        eventType: 'channel_create',
        timestamp: base,
        encryptedPayload: JSON.stringify({
          channelId: 'ch-y',
          name: 'Old name',
          position: 3,
        }),
      });
      const rename = byAlice({
        eventId: `rename-sealed-${aliceSeq}`,
        channelId: 'ch-y',
        eventType: 'channel_update',
        timestamp: base + 1_000,
        seal: {
          scope: 'g',
          key: groupKey,
          keyNumber: 1,
          plaintext: JSON.stringify({
            channelId: 'ch-y',
            name: 'Secret new name',
          }),
          expiryDurationMs: 0,
        },
      });
      return { create, rename };
    };

    await ctx.check(
      "an older admin's plain reorder after a sealed rename doesn't bring the old name back",
      async () => {
        const updated = fresh(alice, 'c-alice');
        const older = fresh(bob, 'c-bob', { legacy: true });
        const { create, rename } = renameEvents();
        const reorder = byBob({
          eventId: 'c-plain-reorder',
          channelId: 'ch-y',
          eventType: 'channel_reorder',
          timestamp: base + 2_000,
          encryptedPayload: JSON.stringify({ channelId: 'ch-y', position: 4 }),
        });
        await feed(updated, [create, rename, reorder]);
        await feed(older, [create, rename, reorder], true);
        const snapshot = await olderSnapshot(older);
        const head = snapshot.revisions.find(
          (item) => item.entityId === 'ch-y'
        );
        const carried = snapshot.channels.find(
          (item) => item.channelId === 'ch-y'
        );
        if (head?.eventId !== reorder.eventId || carried?.name !== 'Old name') {
          throw new Error(
            `the older snapshot names ${head?.eventId} / ${carried?.name}`
          );
        }
        updated.db.applyMetadataSnapshot(snapshot);
        const afterSnapshot = updated.db.getChannel(GROUP, 'ch-y');
        await updated.rebuildChannelMetadataProjection(GROUP, 'ch-y');
        const afterRebuild = updated.db.getChannel(GROUP, 'ch-y');
        if (
          afterSnapshot?.name !== 'Secret new name' ||
          afterRebuild?.name !== 'Secret new name' ||
          afterRebuild?.position !== 4
        ) {
          throw new Error(
            `${afterSnapshot?.name} after the snapshot, ${afterRebuild?.name} after a rebuild`
          );
        }
        return 'kept';
      }
    );

    await ctx.check(
      "an older admin's snapshot naming the sealed head doesn't revert it once the event is gone",
      async () => {
        const updated = fresh(carol, 'd-carol', { isAdmin: false });
        const older = fresh(bob, 'd-bob', { legacy: true });
        const { create, rename } = renameEvents();
        await feed(updated, [create, rename]);
        await feed(older, [create, rename], true);
        const snapshot = await olderSnapshot(older);
        const head = snapshot.revisions.find(
          (item) => item.entityId === 'ch-y'
        );
        if (head?.eventId !== rename.eventId) {
          throw new Error(`the older snapshot names ${head?.eventId}`);
        }
        updated.db.applyMetadataSnapshot(snapshot);
        const whileHeld = updated.db.getChannel(GROUP, 'ch-y')?.name;
        updated.db.deleteCachedEvent(rename.eventId);
        if (updated.db.getEvent(rename.eventId)) {
          throw new Error('the sealed head is still held');
        }
        updated.db.applyMetadataSnapshot(snapshot);
        const afterEviction = updated.db.getChannel(GROUP, 'ch-y')?.name;
        if (
          whileHeld !== 'Secret new name' ||
          afterEviction !== 'Secret new name'
        ) {
          throw new Error(`${whileHeld} while held, ${afterEviction} after`);
        }
        return 'kept';
      }
    );

    await ctx.check(
      'a channel admins-only by a sealed update stays so, and takes no group-key event',
      async () => {
        const updated = fresh(alice, 'ao-alice', { adminKey: true });
        const older = fresh(bob, 'ao-bob', { legacy: true });
        const create = byAlice({
          eventId: 'ao-create',
          channelId: 'ch-z',
          eventType: 'channel_create',
          timestamp: base,
          encryptedPayload: JSON.stringify({
            channelId: 'ch-z',
            name: 'Team room',
            position: 5,
            readMode: 'members',
            writeMode: 'members',
          }),
        });
        const toAdmins = byAlice({
          eventId: 'ao-to-admins',
          channelId: 'ch-z',
          eventType: 'channel_update',
          timestamp: base + 1_000,
          seal: {
            scope: 'a',
            key: adminKey,
            keyNumber: 1,
            plaintext: JSON.stringify({
              channelId: 'ch-z',
              name: 'Board only',
              readMode: 'admins',
              writeMode: 'admins',
              expiryDurationMs: 0,
            }),
            expiryDurationMs: 0,
          },
        });
        const reorder = byBob({
          eventId: 'ao-plain-reorder',
          channelId: 'ch-z',
          eventType: 'channel_reorder',
          timestamp: base + 2_000,
          encryptedPayload: JSON.stringify({ channelId: 'ch-z', position: 6 }),
        });
        await feed(updated, [create, toAdmins, reorder]);
        await feed(older, [create, toAdmins, reorder], true);
        const olderView = older.db.getChannel(GROUP, 'ch-z');
        if (olderView?.readMode !== 'members') {
          throw new Error(`the older Hub reads ${olderView?.readMode}`);
        }
        updated.db.applyMetadataSnapshot(await olderSnapshot(older));
        const row = updated.db.getChannel(GROUP, 'ch-z');
        if (row?.name !== 'Board only' || row?.readMode !== 'admins') {
          throw new Error(`the row is ${row?.name} / ${row?.readMode}`);
        }
        if (!updated.db.isE2eChannelAdminOnly(GROUP, 'ch-z')) {
          throw new Error('the admins-only flag is gone');
        }
        // Another version's write on this database: members again.
        updated.db.upsertChannel({ ...row, readMode: 'members' });
        const shown = updated
          .getChannels(GROUP, true)
          .find((item) => item.channelId === 'ch-z');
        if (shown?.readMode !== 'admins') {
          throw new Error(`Hub's window reads ${shown?.readMode}`);
        }
        const groupKeyMessage = byAlice({
          eventId: 'ao-g-message',
          channelId: 'ch-z',
          timestamp: Date.now(),
          seal: {
            scope: 'g',
            key: groupKey,
            keyNumber: 1,
            plaintext: '{"messageText":"board talk"}',
          },
        });
        const refused = await updated.publishEvent(groupKeyMessage);
        if (refused?.ok !== false || updated.db.hasEvent('ao-g-message')) {
          throw new Error(`published: ${JSON.stringify(refused)}`);
        }
        // Published from Alice's own Hub: on the admin stream it hands out.
        const ownAdminSequence = updated.db.reserveAuthorSequence(
          GROUP,
          alice.address,
          'a'
        );
        const adminMessage = byAlice({
          eventId: 'ao-a-message',
          channelId: 'ch-z',
          authorStreamId: ownAdminSequence.authorStreamId,
          authorSeq: ownAdminSequence.authorSeq,
          timestamp: Date.now(),
          seal: {
            scope: 'a',
            key: adminKey,
            keyNumber: 1,
            plaintext: '{"messageText":"board talk"}',
          },
        });
        const sent = await updated.publishEvent(adminMessage);
        if (sent?.ok !== true) {
          throw new Error(`the admins-only message: ${JSON.stringify(sent)}`);
        }
        return 'admins only';
      }
    );

    await ctx.check(
      'on a shared database the older admin signs no snapshot with opened category names',
      async () => {
        const shared = dbPathFor(ctx, 'shared-pc');
        const updated = fresh(carol, 'shared-carol', {
          dbPath: shared,
          isAdmin: false,
        });
        const categoryEvents = [
          byAlice({
            eventId: 'shared-cat-create',
            eventType: 'category_create',
            timestamp: base,
            encryptedPayload: JSON.stringify({
              categoryId: 'cat-team',
              name: 'Team',
              position: 1,
            }),
          }),
          byAlice({
            eventId: 'shared-cat-rename',
            eventType: 'category_update',
            timestamp: base + 1_000,
            seal: {
              scope: 'g',
              key: groupKey,
              keyNumber: 1,
              plaintext: JSON.stringify({
                categoryId: 'cat-team',
                name: 'Secret category name',
                position: 1,
              }),
            },
          }),
          byAlice({
            eventId: 'shared-cat-sealed-create',
            eventType: 'category_create',
            timestamp: base + 2_000,
            seal: {
              scope: 'g',
              key: groupKey,
              keyNumber: 1,
              plaintext: JSON.stringify({
                categoryId: 'cat-hidden',
                name: 'Secret hidden category',
                position: 2,
              }),
            },
          }),
        ];
        await feed(updated, categoryEvents);
        const opened = updated.db
          .getCategories(GROUP)
          .map((item) => item.name)
          .sort();
        if (
          JSON.stringify(opened) !==
          JSON.stringify(['Secret category name', 'Secret hidden category'])
        ) {
          throw new Error(`this Hub opened ${JSON.stringify(opened)}`);
        }
        updated.close();
        const older = fresh(bob, 'shared-bob', {
          dbPath: shared,
          legacy: true,
        });
        older.db.hasRemoteChannelMetadataEvents = () => false;
        const snapshot = await older.buildLocalMetadataSnapshot(GROUP);
        const stored = [
          older.db.getLatestMetadataSnapshot(GROUP, 'full'),
          older.db.getLatestMetadataSnapshot(GROUP, 'public'),
        ];
        if (/Secret/.test(JSON.stringify([snapshot, stored]))) {
          throw new Error('the older Hub signed the opened names');
        }
        return snapshot ? 'a snapshot without them' : 'no snapshot';
      }
    );
  },
};
