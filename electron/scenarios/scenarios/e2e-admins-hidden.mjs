/**
 * Admins-only activity leaves nothing behind for members (real SQLite; the
 * SQL and the channel flag can't be checked in Vitest).
 *
 * - A members channel made admins-only: members' Hubs get an archive sealed
 *   with the group key and see the channel archived; admins' Hubs get a
 *   restore and the admins-only settings sealed with the admin key and see it
 *   open and admins-only. Both still build the same digest and channel heads.
 *   A members' event there is refused with a code, never a sentence. Opening
 *   it to members again (an update, then a restore, with the group key)
 *   brings it back for everyone.
 * - An admin's Hub still waiting for the admin key tells its window at once
 *   that the channel turned admins-only.
 * - A category only admins see, sealed with the admin key, is taken by
 *   admins' Hubs and refused by members'.
 * - A demoted admin's Hub forgets the search text, opened-text rows and the
 *   admin key list of admins-only events, keeps the sealed events, and opens
 *   them again if the account is made an admin again.
 * - On a PC shared by an admin and a member account, a mention the admin's
 *   account opened in an admins-only message never counts for the member.
 */

import { join } from 'node:path';
import { createRequire } from 'node:module';
import { ELECTRON_DIR, loadBuild } from '../builds.mjs';
import { Database } from '../manager.mjs';

const GROUP = 7231;
const req = createRequire(join(ELECTRON_DIR, 'package.json'));
const ALICE_SHARED = 'e'.repeat(32);
const ALICE_ADMIN = 'a'.repeat(32);
const CAROL_SHARED = 'd'.repeat(32);
const CHANNEL = 'ch-team';

function key(fill) {
  const bytes = new Uint8Array(32).fill(fill);
  bytes[0] = 1;
  return bytes;
}

function readRow(dbPath, sql, ...params) {
  const db = new Database(dbPath, { readonly: true });
  try {
    return db.prepare(sql).get(...params);
  } finally {
    db.close();
  }
}

function teamSettings(readMode, extra = {}) {
  return JSON.stringify({
    channelId: CHANNEL,
    name: 'Team',
    position: 2,
    readMode,
    writeMode: readMode,
    ...extra,
  });
}

export default {
  name: 'e2e-admins-hidden',
  delivery: 'direct',
  timeoutMs: 60_000,

  async run(ctx) {
    const { buildGroupDigestState } = req(
      './build/src/reticulum-chat.worker.js'
    );
    const e2e = loadBuild().e2e;
    const groupKey = key(31);
    const adminKey = key(32);
    const alice = ctx.makeIdentity({ label: 'alice-admin' });
    const bob = ctx.makeIdentity({ label: 'bob-admin' });
    const carol = ctx.makeIdentity({ label: 'carol-member' });
    const dave = ctx.makeIdentity({ label: 'dave-new-admin' });
    const admins = new Set([alice.address, bob.address, dave.address]);
    const validateGroupAdmin = async (_groupId, address) => admins.has(address);
    const router = ctx.createRouter();
    router.register(alice);
    const paths = {
      bob: join(ctx.workDir, 'bob.db'),
      carol: join(ctx.workDir, 'carol.db'),
      dave: join(ctx.workDir, 'dave.db'),
      pc: join(ctx.workDir, 'shared-pc.db'),
    };
    const make = (identity, dbPath) =>
      ctx.makeManager({
        identity,
        bridge: router.register(identity),
        dbPath,
        validateGroupAdmin,
      });
    const bobManager = make(bob, paths.bob);
    const carolManager = make(carol, paths.carol);
    const daveManager = make(dave, paths.dave);
    const hubs = [bobManager, carolManager, daveManager];
    ctx.onCleanup(() => {
      for (const manager of hubs) {
        try {
          manager.close();
        } catch {}
      }
    });
    const join_ = (manager, identity, isAdmin) => {
      manager.setLocalGroupMemberships([
        {
          groupId: GROUP,
          localAddress: identity.address,
          isAdmin,
          adminStatusAuthoritative: true,
        },
      ]);
      manager.subscribeGroup(GROUP);
    };
    join_(bobManager, bob, true);
    join_(carolManager, carol, false);
    join_(daveManager, dave, true);
    const groupKeyList = {
      groupId: GROUP,
      scope: 'g',
      keyNumber: 1,
      key: groupKey,
    };
    const adminKeyList = {
      groupId: GROUP,
      scope: 'a',
      keyNumber: 1,
      key: adminKey,
    };
    ctx.giveE2eKeys(bobManager, { group: [groupKeyList, adminKeyList] });
    ctx.giveE2eKeys(carolManager, { group: [groupKeyList] });
    // Dave was just made an admin: the admin key hasn't reached him yet.
    ctx.giveE2eKeys(daveManager, { group: [groupKeyList] });

    const base = Date.now() - 60_000;
    let aliceShared = 0;
    let aliceAdmin = 0;
    const byAlice = ({ plaintext, ...overrides }, scope) =>
      ctx.signEvent(alice, ctx.chat, {
        groupId: GROUP,
        authorStreamId: scope === 'a' ? ALICE_ADMIN : ALICE_SHARED,
        authorSeq: scope === 'a' ? ++aliceAdmin : ++aliceShared,
        ...overrides,
        seal: {
          scope,
          key: scope === 'a' ? adminKey : groupKey,
          keyNumber: 1,
          plaintext,
        },
      });
    const deliver = async (managers, events) => {
      for (const manager of managers) {
        for (const event of events) {
          await ctx.deliverEventDirect(manager, event, alice);
        }
        await manager.flushChannelMetadataProjectionForGroup(GROUP);
      }
      await ctx.settle(150);
    };
    const digestOf = (dbPath) => {
      const state = buildGroupDigestState(dbPath, GROUP);
      return {
        heads: state.channelHash,
        window: state.snapshot.digestHash,
        detail: JSON.stringify(state.channelHeads),
      };
    };
    // Main's own builders too (used where the worker can't run).
    const mainStateOf = (manager) =>
      JSON.stringify({
        heads: manager.buildChannelHeads(GROUP),
        window: manager
          .getGroupDigestEvents(GROUP)
          .map((event) => event.eventId),
      });
    const sameSharedState = (label) => {
      const reference = digestOf(paths.carol);
      const referenceMain = mainStateOf(carolManager);
      for (const [name, dbPath, manager] of [
        ['bob', paths.bob, bobManager],
        ['dave', paths.dave, daveManager],
      ]) {
        const other = digestOf(dbPath);
        if (other.heads !== reference.heads) {
          throw new Error(
            `${label}: ${name}'s heads ${other.detail} vs carol's ${reference.detail}`
          );
        }
        if (other.window !== reference.window) {
          throw new Error(`${label}: ${name}'s digest window differs`);
        }
        const otherMain = mainStateOf(manager);
        if (otherMain !== referenceMain) {
          throw new Error(
            `${label}: ${name}'s own builders ${otherMain} vs carol's ${referenceMain}`
          );
        }
      }
      return reference.heads.slice(0, 12);
    };

    // --- A members channel made admins-only -------------------------------
    const created = byAlice(
      {
        eventId: 'hidden-team-create',
        channelId: CHANNEL,
        eventType: 'channel_create',
        timestamp: base,
        plaintext: teamSettings('members'),
      },
      'g'
    );
    const carolSaid = ctx.signEvent(carol, ctx.chat, {
      eventId: 'hidden-team-carol',
      groupId: GROUP,
      channelId: CHANNEL,
      authorStreamId: CAROL_SHARED,
      authorSeq: 1,
      timestamp: base + 1_000,
      seal: {
        scope: 'g',
        key: groupKey,
        keyNumber: 1,
        plaintext: '{"messageText":"team notes"}',
      },
    });
    await deliver(hubs, [created, carolSaid]);
    const archived = byAlice(
      {
        eventId: 'hidden-team-archive',
        channelId: CHANNEL,
        eventType: 'channel_archive',
        timestamp: base + 2_000,
        plaintext: JSON.stringify({ channelId: CHANNEL }),
      },
      'g'
    );
    const restoredForAdmins = byAlice(
      {
        eventId: 'hidden-team-restore-a',
        channelId: CHANNEL,
        eventType: 'channel_restore',
        timestamp: base + 2_001,
        plaintext: JSON.stringify({ channelId: CHANNEL }),
      },
      'a'
    );
    const adminsOnlySettings = byAlice(
      {
        eventId: 'hidden-team-admins',
        channelId: CHANNEL,
        eventType: 'channel_update',
        timestamp: base + 2_002,
        plaintext: teamSettings('admins'),
      },
      'a'
    );
    await deliver([bobManager, carolManager, daveManager], [archived]);
    await deliver(
      [bobManager, daveManager],
      [restoredForAdmins, adminsOnlySettings]
    );
    // Dave holds another members channel only as a settings snapshot gave
    // it (no settings event of it here), and it is made admins-only while
    // the admin key still hasn't reached him: nothing can be applied, only
    // the admins-only mark changes.
    daveManager.db.upsertChannel({
      groupId: GROUP,
      channelId: 'ch-desk',
      name: 'Desk',
      position: 3,
      archived: false,
      writeMode: 'members',
      readMode: 'members',
      createdBy: alice.address,
      createdAt: base,
      updatedAt: base,
    });
    const daveSaw = [];
    daveManager.on('summaryChanged', (change) => {
      if (change?.groupId === GROUP && change.metadataChanged) {
        daveSaw.push(change);
      }
    });
    await deliver(
      [daveManager],
      [
        byAlice(
          {
            eventId: 'hidden-desk-admins',
            channelId: 'ch-desk',
            eventType: 'channel_update',
            timestamp: base + 2_100,
            plaintext: JSON.stringify({
              channelId: 'ch-desk',
              name: 'Desk',
              position: 3,
              readMode: 'admins',
              writeMode: 'admins',
            }),
          },
          'a'
        ),
      ]
    );

    await ctx.check(
      "members' Hubs see the channel archived and hold nothing admins-only",
      async () => {
        const channel = carolManager.db.getChannel(GROUP, CHANNEL);
        if (!channel?.archived || channel.readMode !== 'members') {
          throw new Error(`carol's channel ${JSON.stringify(channel)}`);
        }
        if (
          carolManager.getChannels(GROUP).some((c) => c.channelId === CHANNEL)
        ) {
          throw new Error('listed among open channels');
        }
        for (const event of [restoredForAdmins, adminsOnlySettings]) {
          const refusal = await carolManager.e2eOnlyRefusal(event);
          if (refusal !== 'refuse_reader') {
            throw new Error(`${event.eventId}: ${refusal}`);
          }
        }
        return 'archived, members; the admins-only restore and settings refused';
      }
    );

    await ctx.check("admins' Hubs see it open and admins-only", () => {
      const channel = bobManager.db.getChannel(GROUP, CHANNEL);
      if (channel?.archived || channel?.readMode !== 'admins') {
        throw new Error(`bob's channel ${JSON.stringify(channel)}`);
      }
      if (!bobManager.db.isE2eChannelAdminOnly(GROUP, CHANNEL)) {
        throw new Error('not flagged admins-only');
      }
      if (!bobManager.getChannels(GROUP).some((c) => c.channelId === CHANNEL)) {
        throw new Error("missing from the admin's channel list");
      }
      return 'open, admins';
    });

    await ctx.check(
      "an admin's Hub serves a member its old members' events, as of an archived channel",
      async () => {
        if (
          !(await bobManager.canRequesterReadChannel(
            GROUP,
            CHANNEL,
            carol.address
          ))
        ) {
          throw new Error('history of the channel refused');
        }
        if (
          !(await bobManager.canRequesterReadEvent(carolSaid, carol.address))
        ) {
          throw new Error("carol's old message refused");
        }
        const served = await bobManager.filterEventsForRequesterReadAccess(
          GROUP,
          [carolSaid, restoredForAdmins, adminsOnlySettings],
          carol.address,
          carol.presence
        );
        const ids = served.map((event) => event.eventId);
        if (JSON.stringify(ids) !== JSON.stringify([carolSaid.eventId])) {
          throw new Error(`served ${JSON.stringify(ids)}`);
        }
        return "members' message served, the admins' restore and settings not";
      }
    );

    await ctx.check(
      "an admin's Hub waiting for the admin key tells its window at once",
      () => {
        for (const channelId of [CHANNEL, 'ch-desk']) {
          if (!daveManager.db.isE2eChannelAdminOnly(GROUP, channelId)) {
            throw new Error(`${channelId} not flagged admins-only`);
          }
        }
        if (daveSaw.length === 0) throw new Error('no metadataChanged');
        return `${daveSaw.length} change ping(s)`;
      }
    );

    await ctx.check(
      "admins' and members' Hubs build the same digest and channel heads",
      () => sameSharedState('made admins-only')
    );

    await ctx.check(
      "a members' event there is refused with a code, not a sentence",
      async () => {
        const plain = ctx.signEvent(bob, ctx.chat, {
          eventId: 'hidden-team-bob-g',
          groupId: GROUP,
          channelId: CHANNEL,
          authorStreamId: 'b'.repeat(32),
          authorSeq: 1,
          timestamp: Date.now(),
          seal: {
            scope: 'g',
            key: groupKey,
            keyNumber: 1,
            plaintext: '{"messageText":"for everyone?"}',
          },
        });
        const result = await bobManager.publishEvent(plain);
        if (result?.ok !== false || result.error !== 'channel_admins_only') {
          throw new Error(JSON.stringify(result));
        }
        return result.error;
      }
    );

    const reopened = byAlice(
      {
        eventId: 'hidden-team-reopen',
        channelId: CHANNEL,
        eventType: 'channel_update',
        timestamp: base + 3_000,
        plaintext: teamSettings('members'),
      },
      'g'
    );
    const restoredForMembers = byAlice(
      {
        eventId: 'hidden-team-restore-g',
        channelId: CHANNEL,
        eventType: 'channel_restore',
        timestamp: base + 3_001,
        plaintext: JSON.stringify({ channelId: CHANNEL }),
      },
      'g'
    );
    await deliver(hubs, [reopened, restoredForMembers]);

    await ctx.check(
      'opened to members again with an update and a restore (group key)',
      () => {
        for (const [name, manager] of [
          ['carol', carolManager],
          ['bob', bobManager],
        ]) {
          const channel = manager.db.getChannel(GROUP, CHANNEL);
          if (channel?.archived || channel?.readMode !== 'members') {
            throw new Error(`${name}'s channel ${JSON.stringify(channel)}`);
          }
          if (manager.db.isE2eChannelAdminOnly(GROUP, CHANNEL)) {
            throw new Error(`${name}: still flagged`);
          }
        }
        return sameSharedState('reopened');
      }
    );

    // --- A category only admins see ---------------------------------------
    const adminsCategory = byAlice(
      {
        eventId: 'hidden-category-a',
        eventType: 'category_create',
        timestamp: base + 4_000,
        plaintext: JSON.stringify({
          categoryId: 'cat-board',
          name: 'Board room',
          position: 1,
        }),
      },
      'a'
    );
    await deliver([bobManager], [adminsCategory]);

    await ctx.check(
      "a category sealed with the admin key: admins' Hubs take it, members' refuse it",
      async () => {
        const category = bobManager.db.getCategory(GROUP, 'cat-board');
        if (category?.name !== 'Board room') {
          throw new Error(`bob's category ${JSON.stringify(category)}`);
        }
        const refusal = await carolManager.e2eOnlyRefusal(adminsCategory);
        if (refusal !== 'refuse_reader') throw new Error(`carol: ${refusal}`);
        if (carolManager.db.getCategory(GROUP, 'cat-board')) {
          throw new Error('carol holds it');
        }
        return sameSharedState('admins-only category');
      }
    );

    // --- A demoted admin's Hub ----------------------------------------------
    const adminsMessage = byAlice(
      {
        eventId: 'hidden-demote-a',
        timestamp: base + 5_000,
        plaintext: '{"messageText":"quarterly zebra plan"}',
      },
      'a'
    );
    const membersMessage = byAlice(
      {
        eventId: 'hidden-demote-g',
        timestamp: base + 5_001,
        plaintext: '{"messageText":"quarterly yak notes"}',
      },
      'g'
    );
    await deliver([bobManager], [adminsMessage, membersMessage]);
    const found = async (word) =>
      (await bobManager.searchEvents(word, { groupIds: [GROUP] })).map(
        (result) => result.event.eventId
      );

    await ctx.check('an admin finds what it opened', async () => {
      const zebra = await found('zebra');
      if (!zebra.includes(adminsMessage.eventId)) {
        throw new Error(`zebra: ${zebra}`);
      }
      const derived = readRow(
        paths.bob,
        'SELECT opened_scope FROM rchat_e2e_derived WHERE event_id = ?',
        adminsMessage.eventId
      );
      if (derived?.opened_scope !== 'a') throw new Error('no opened-text row');
      return 'search and opened-text rows';
    });

    // A members channel whose settings came sealed with the group key, and
    // the newest public snapshot, made after it: no snapshot carries sealed
    // settings, so it leaves the channel out (it holds the built-in
    // channels, as every snapshot does).
    const membersChannel = byAlice(
      {
        eventId: 'hidden-lobby-create',
        channelId: 'ch-lobby',
        eventType: 'channel_create',
        timestamp: base + 5_002,
        plaintext: JSON.stringify({
          channelId: 'ch-lobby',
          name: 'Lobby',
          position: 4,
          readMode: 'members',
          writeMode: 'members',
        }),
      },
      'g'
    );
    await deliver([bobManager, carolManager], [membersChannel]);
    // Stored as received from Alice's Hub.
    for (const manager of [bobManager, carolManager]) {
      manager.db.upsertMetadataSnapshot({
        groupId: GROUP,
        snapshotId: 'hidden-public-after-lobby',
        scope: 'public',
        parentSnapshotHash: '',
        version: 50,
        createdAt: Date.now(),
        latestEventId: '',
        latestFeedTimestamp: 0,
        snapshotHash: 'c'.repeat(64),
        adminAddress: alice.address,
        adminPublicKey: alice.publicKey,
        signature: 'not-checked-here',
        channels: ['general', 'qortal-land'].map((channelId) =>
          manager.db.getChannel(GROUP, channelId)
        ),
        categories: [],
        revisions: [],
      });
    }
    const lists = (manager) =>
      manager.getChannels(GROUP).some((c) => c.channelId === 'ch-lobby');

    await ctx.check(
      'a members channel with sealed settings is listed for admins and members, whatever the newest snapshot leaves out',
      () => {
        if (!lists(bobManager)) throw new Error('not listed for bob');
        if (!lists(carolManager)) throw new Error('not listed for carol');
        return 'listed';
      }
    );

    join_(bobManager, bob, false);
    await ctx.settle(150);

    await ctx.check(
      'demoted: a members channel with sealed settings stays listed',
      () => {
        if (!lists(bobManager)) throw new Error('gone from the list');
        const bundle = bobManager.getChannelMetadataBundle(GROUP);
        if (!bundle.channels.some((c) => c.channelId === 'ch-lobby')) {
          throw new Error('gone from the bundle the window reads');
        }
        return 'listed';
      }
    );

    await ctx.check(
      'demoted: the admin key list, search text and opened-text rows go; the sealed event stays',
      async () => {
        if (bobManager.e2eKeys.hasGroupKeys(GROUP, 'a')) {
          throw new Error('admin key list kept');
        }
        if (!bobManager.e2eKeys.hasGroupKeys(GROUP, 'g')) {
          throw new Error('group key list dropped too');
        }
        for (const [label, sql] of [
          [
            'opened-text',
            'SELECT 1 AS found FROM rchat_e2e_derived WHERE event_id = ?',
          ],
          [
            'search',
            'SELECT 1 AS found FROM reticulum_chat_search_index WHERE event_id = ?',
          ],
        ]) {
          if (readRow(paths.bob, sql, adminsMessage.eventId)) {
            throw new Error(`${label} row kept`);
          }
        }
        const stored = readRow(
          paths.bob,
          'SELECT encrypted_payload, e2e_scope FROM reticulum_chat_events WHERE event_id = ?',
          adminsMessage.eventId
        );
        if (
          stored?.encrypted_payload !== adminsMessage.encryptedPayload ||
          stored.e2e_scope !== 'a'
        ) {
          throw new Error('the sealed event changed or went');
        }
        const waiting = readRow(
          paths.bob,
          'SELECT scope FROM rchat_e2e_pending WHERE event_id = ?',
          adminsMessage.eventId
        );
        if (waiting?.scope !== 'a') throw new Error('not waiting for its key');
        if (
          bobManager.openEventPayload(adminsMessage).state !== 'waiting_key'
        ) {
          throw new Error('still opens');
        }
        const yak = await found('yak');
        if (!yak.includes(membersMessage.eventId)) {
          throw new Error("members' search text went too");
        }
        return 'sealed event kept, waiting for the admin key';
      }
    );

    join_(bobManager, bob, true);
    ctx.giveE2eKeys(bobManager, { group: [adminKeyList] });
    await bobManager.runE2eReprocess();
    await ctx.settle(200);

    await ctx.check('made an admin again: it opens again', async () => {
      const zebra = await found('zebra');
      if (!zebra.includes(adminsMessage.eventId)) {
        throw new Error(`zebra: ${zebra}`);
      }
      return 'found again';
    });

    // --- A PC shared by an admin and a member account ------------------------
    // One Hub on the PC; Bob's account signed in first, then Carol's.
    const pcHub = ctx.makeIdentity({ label: 'shared-pc' });
    const pcManager = make(pcHub, paths.pc);
    hubs.push(pcManager);
    pcManager.setLocalDmAddresses([bob.address]);
    join_(pcManager, bob, true);
    const pcKeys = pcManager.setE2eKeys({
      account: bob.address,
      group: [groupKeyList, adminKeyList],
    });
    if (!pcKeys?.ok) throw new Error(`keys refused: ${pcKeys?.reason}`);
    const mentionId = 'hidden-mention-a';
    const mentionsCarol = byAlice(
      {
        eventId: mentionId,
        timestamp: Date.now() - 2_000,
        plaintext: JSON.stringify({
          messageText: '@carol see the board plan',
          mentionedAddresses: [carol.address],
          version: 3,
        }),
        mentionAddressHashes: [
          e2e.keyedMentionHash(
            e2e.mentionKey(adminKey, { groupId: GROUP, eventId: mentionId }),
            carol.address
          ),
        ],
      },
      'a'
    );
    const visible = byAlice(
      {
        eventId: 'hidden-mention-g',
        timestamp: Date.now() - 1_000,
        plaintext: '{"messageText":"hello all"}',
      },
      'g'
    );
    await deliver([pcManager], [mentionsCarol, visible]);

    await ctx.check(
      "a member account on an admin's PC gets no mention from an admins-only message",
      () => {
        const resolved = readRow(
          paths.pc,
          'SELECT mentioned_address FROM reticulum_chat_mentions WHERE event_id = ?',
          mentionId
        );
        if (resolved?.mentioned_address !== carol.address) {
          throw new Error("the admin's Hub didn't open the mention");
        }
        pcManager.setLocalDmAddresses([carol.address]);
        join_(pcManager, carol, false);
        const general = pcManager
          .getChatSummaries(carol.address)
          .find((summary) => summary.groupId === GROUP);
        if (!general) throw new Error('no summary for the group');
        if (general.mentionCount !== 0) {
          throw new Error(`mention count ${general.mentionCount}`);
        }
        return 'mention count 0';
      }
    );
  },
};
