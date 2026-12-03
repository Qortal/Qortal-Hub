/**
 * Admins-only events (envelope scope `a`) stay with admins.
 *
 * - The group digest (built by the real chat worker over real SQLite) leaves
 *   a scope-`a` message out, as it leaves out admin-only channels' messages,
 *   and so are admins-only settings (members' Hubs never get them).
 * - Admins-only events travel on the author's admin stream: the group's
 *   shared author tree and channel heads are the same on an admin's database
 *   and on one that holds members' events only.
 * - A member's Hub refuses admins-only settings as any admins-only event.
 * - An admin's Hub serves a scope-`a` event only to an admin requester.
 * - A non-admin's Hub refuses one quietly (an older Hub serves it because it
 *   can't see the scope), and an admins-only target's reply must be one too.
 * - A non-admin account on a PC whose shared database holds them (an admin
 *   account's Hub stored them) never sees them: not in its history, nor in
 *   its unread, reply or discussion counts, nor as the last event.
 * - A plain edit, reaction or reply of one is refused with the rejected-event
 *   marker whether it comes after its target or before it.
 */

import { join } from 'node:path';
import { createRequire } from 'node:module';
import { ELECTRON_DIR } from '../builds.mjs';

const GROUP = 7202;
const req = createRequire(join(ELECTRON_DIR, 'package.json'));

function key(fill) {
  const bytes = new Uint8Array(32).fill(fill);
  bytes[0] = 1;
  return bytes;
}

export default {
  name: 'e2e-admin-scope',
  delivery: 'direct',

  async run(ctx) {
    const { buildGroupDigestState, readSharedAuthorTreeHeads } = req(
      './build/src/reticulum-chat.worker.js'
    );
    const alice = ctx.makeIdentity({ label: 'alice-admin' });
    const bob = ctx.makeIdentity({ label: 'bob-admin' });
    const carol = ctx.makeIdentity({ label: 'carol-member' });
    const admins = new Set([alice.address, bob.address]);
    const router = ctx.createRouter();
    router.register(alice);
    const bobBridge = router.register(bob);
    const carolBridge = router.register(carol);
    const validateGroupAdmin = async (_groupId, address) => admins.has(address);

    const plainDbPath = join(ctx.workDir, 'plain.db');
    const adminDbPath = join(ctx.workDir, 'bob.db');
    const plainManager = ctx.makeManager({
      identity: bob,
      bridge: bobBridge,
      dbPath: plainDbPath,
      validateGroupAdmin,
    });
    const bobManager = ctx.makeManager({
      identity: bob,
      bridge: bobBridge,
      dbPath: adminDbPath,
      validateGroupAdmin,
    });
    const carolManager = ctx.makeManager({
      identity: carol,
      bridge: carolBridge,
      dbPath: join(ctx.workDir, 'carol.db'),
      validateGroupAdmin,
    });
    ctx.onCleanup(() => {
      for (const manager of [plainManager, bobManager, carolManager]) {
        try {
          manager.close();
        } catch {}
      }
    });
    for (const [manager, identity, isAdmin] of [
      [plainManager, bob, true],
      [bobManager, bob, true],
      [carolManager, carol, false],
    ]) {
      manager.setLocalGroupMemberships([
        { groupId: GROUP, localAddress: identity.address, isAdmin },
      ]);
      manager.subscribeGroup(GROUP);
    }

    const now = Date.now();
    const members = ctx.signEvent(alice, ctx.chat, {
      eventId: 'e2e-scope-g',
      groupId: GROUP,
      timestamp: now - 2_000,
      authorSeq: 1,
      seal: { scope: 'g', key: key(4), plaintext: '{"messageText":"all"}' },
    });
    // Alice's admins-only events go on her admin stream.
    const adminStream = 'a'.repeat(32);
    const adminsOnly = ctx.signEvent(alice, ctx.chat, {
      eventId: 'e2e-scope-a',
      groupId: GROUP,
      timestamp: now - 1_000,
      authorStreamId: adminStream,
      authorSeq: 1,
      seal: { scope: 'a', key: key(5), plaintext: '{"messageText":"admins"}' },
    });
    const adminsChannel = ctx.signEvent(alice, ctx.chat, {
      eventId: 'e2e-scope-a-channel',
      groupId: GROUP,
      channelId: 'ch-board',
      eventType: 'channel_create',
      timestamp: now - 900,
      authorStreamId: adminStream,
      authorSeq: 2,
      seal: {
        scope: 'a',
        key: key(5),
        plaintext: JSON.stringify({
          channelId: 'ch-board',
          name: 'Board',
          position: 3,
          readMode: 'admins',
          writeMode: 'admins',
        }),
      },
    });
    await ctx.deliverEventDirect(plainManager, members, alice);
    await ctx.deliverEventDirect(bobManager, members, alice);
    await ctx.deliverEventDirect(bobManager, adminsOnly, alice);
    await ctx.deliverEventDirect(bobManager, adminsChannel, alice);
    await ctx.settle(100);

    await ctx.check('the digest leaves a scope-a message out', () => {
      const withAdminOnly = buildGroupDigestState(adminDbPath, GROUP);
      const without = buildGroupDigestState(plainDbPath, GROUP);
      if (withAdminOnly.snapshot.latest?.eventId !== members.eventId) {
        throw new Error(
          `latest ${withAdminOnly.snapshot.latest?.eventId} (scope a counted)`
        );
      }
      if (withAdminOnly.snapshot.digestHash !== without.snapshot.digestHash) {
        throw new Error('digest hash differs from the members-only database');
      }
      return withAdminOnly.snapshot.digestHash.slice(0, 12);
    });

    await ctx.check(
      'the shared author tree and channel heads match a members-only database',
      () => {
        if (!bobManager.db.hasEvent(adminsChannel.eventId)) {
          throw new Error(
            "the admin's database lacks the admins-only settings"
          );
        }
        const withAdminOnly = JSON.stringify(
          readSharedAuthorTreeHeads(adminDbPath, GROUP)
        );
        const without = JSON.stringify(
          readSharedAuthorTreeHeads(plainDbPath, GROUP)
        );
        if (withAdminOnly !== without) {
          throw new Error(`tree ${withAdminOnly} vs ${without}`);
        }
        const headsWith = buildGroupDigestState(adminDbPath, GROUP);
        const headsWithout = buildGroupDigestState(plainDbPath, GROUP);
        if (headsWith.channelHash !== headsWithout.channelHash) {
          throw new Error(
            `heads ${JSON.stringify(headsWith.channelHeads)} vs ${JSON.stringify(headsWithout.channelHeads)}`
          );
        }
        const admin = bobManager.db.getAuthorSequenceHeadsFor(GROUP, 'admin');
        if (
          admin.length !== 1 ||
          admin[0].authorStreamId !== adminStream ||
          admin[0].maxSeq !== 2
        ) {
          throw new Error(`admin streams ${JSON.stringify(admin)}`);
        }
        return `${JSON.parse(without).length} shared stream(s), 1 admin stream`;
      }
    );

    await ctx.check('served only to admin requesters', async () => {
      const toAdmin = await bobManager.canRequesterReadEvent(
        adminsOnly,
        alice.address
      );
      const toMember = await bobManager.canRequesterReadEvent(
        adminsOnly,
        carol.address
      );
      const filtered = await bobManager.filterEventsForRequesterReadAccess(
        GROUP,
        [members, adminsOnly],
        carol.address
      );
      if (!toAdmin || toMember) {
        throw new Error(`admin ${toAdmin}, member ${toMember}`);
      }
      if (filtered.map((event) => event.eventId).join() !== members.eventId) {
        throw new Error(`member gets ${filtered.map((e) => e.eventId)}`);
      }
      return 'admin yes, member no';
    });

    await ctx.check("a member's Hub refuses it quietly", async () => {
      const decision = await carolManager.e2eOnlyRefusal(adminsOnly);
      if (decision !== 'refuse_reader') throw new Error(decision);
      const settings = await carolManager.e2eOnlyRefusal(adminsChannel);
      if (settings !== 'refuse_reader') throw new Error(`settings ${settings}`);
      const forgedByMember = ctx.signEvent(carol, ctx.chat, {
        eventId: 'e2e-scope-a-by-member',
        groupId: GROUP,
        authorSeq: 3,
        seal: { scope: 'a', key: key(5), plaintext: '{"messageText":"x"}' },
      });
      const byMember = await bobManager.e2eOnlyRefusal(forgedByMember);
      if (byMember !== 'refuse_author') {
        throw new Error(`member author: ${byMember}`);
      }
      const reply = ctx.signEvent(bob, ctx.chat, {
        eventId: 'e2e-scope-g-reply',
        groupId: GROUP,
        authorSeq: 4,
        replyToEventId: adminsOnly.eventId,
        seal: { scope: 'g', key: key(4), plaintext: '{"messageText":"r"}' },
      });
      const replyDecision = await bobManager.e2eOnlyRefusal(reply);
      if (replyDecision !== 'refuse_author') {
        throw new Error(`reply ${replyDecision}`);
      }
      return 'member reader (settings too), member author, members reply: refused';
    });

    await ctx.check('a quiet refusal is never a peer violation', async () => {
      const before = carolManager.peerProtocolViolations?.size ?? 0;
      let refusal = null;
      const accepted = await carolManager.acceptableInboundEventResource(
        adminsOnly,
        bob.presence,
        (event, kind) => {
          refusal = { event, kind };
        }
      );
      const after = carolManager.peerProtocolViolations?.size ?? 0;
      if (accepted || !refusal || refusal.kind !== 'refuse_reader') {
        throw new Error(`accepted ${!!accepted}, refusal ${!!refusal}`);
      }
      if (after !== before) throw new Error('violation noted');
      return 'refused, no violation';
    });

    // Carol's own message, and an admins-only reply to it, stored by Bob's
    // (admin) Hub in the database a non-admin account on that PC shares.
    const carolMessage = ctx.signEvent(carol, ctx.chat, {
      eventId: 'e2e-scope-carol-msg',
      groupId: GROUP,
      timestamp: now - 1_500,
      authorSeq: 1,
      encryptedPayload: '{"messageText":"carol asks"}',
    });
    const adminsReply = ctx.signEvent(alice, ctx.chat, {
      eventId: 'e2e-scope-a-reply',
      groupId: GROUP,
      timestamp: now - 500,
      authorStreamId: adminStream,
      authorSeq: 3,
      replyToEventId: carolMessage.eventId,
      seal: { scope: 'a', key: key(5), plaintext: '{"messageText":"hush"}' },
    });
    await ctx.deliverEventDirect(bobManager, carolMessage, carol);
    await ctx.deliverEventDirect(bobManager, adminsReply, alice);
    await ctx.settle(100);
    const carolShared = ctx.makeManager({
      identity: carol,
      bridge: carolBridge,
      dbPath: adminDbPath,
      validateGroupAdmin,
    });
    ctx.onCleanup(() => {
      try {
        carolShared.close();
      } catch {}
    });
    carolShared.setLocalGroupMemberships([
      { groupId: GROUP, localAddress: carol.address, isAdmin: false },
    ]);

    await ctx.check("a non-admin sharing the database doesn't see them", () => {
      const history = carolShared
        .getHistory(GROUP, 'general', 50)
        .map((event) => event.eventId);
      if (history.some((id) => id.startsWith('e2e-scope-a'))) {
        throw new Error(`history ${history}`);
      }
      if (!history.includes(members.eventId)) {
        throw new Error(`history misses the members' message: ${history}`);
      }
      const [summary] = carolShared.getChatSummaries(carol.address);
      if (!summary) throw new Error('no summary');
      if (summary.lastEvent?.eventId?.startsWith('e2e-scope-a')) {
        throw new Error(`last event ${summary.lastEvent.eventId}`);
      }
      if (summary.unreadCount !== 1 || summary.replyCount !== 0) {
        throw new Error(
          `unread ${summary.unreadCount}, replies ${summary.replyCount}`
        );
      }
      const discussion = carolShared.getDiscussionIndex(GROUP, 'general');
      if (discussion.replyCounts[carolMessage.eventId]) {
        throw new Error('the admins-only reply is counted');
      }
      return `history ${history.length}, unread 1, replies 0`;
    });

    await ctx.check('an admin sharing the database sees them', () => {
      const history = bobManager
        .getHistory(GROUP, 'general', 50)
        .map((event) => event.eventId);
      if (!history.includes(adminsReply.eventId)) {
        throw new Error(`history ${history}`);
      }
      const discussion = bobManager.getDiscussionIndex(GROUP, 'general');
      if (discussion.replyCounts[carolMessage.eventId] !== 1) {
        throw new Error(
          `replies ${discussion.replyCounts[carolMessage.eventId]}`
        );
      }
      return 'reply counted for the admin';
    });

    // Plain edits, reactions and replies of an admins-only message (GO and
    // older Hubs can't seal) end the same on two admins' Hubs, one that gets
    // the message first and one that gets them first.
    const [targetFirst, plainFirst] = ['target-first', 'plain-first'].map(
      (name) => {
        const manager = ctx.makeManager({
          identity: bob,
          bridge: bobBridge,
          dbPath: join(ctx.workDir, `${name}.db`),
          validateGroupAdmin,
        });
        ctx.onCleanup(() => {
          try {
            manager.close();
          } catch {}
        });
        manager.setLocalGroupMemberships([
          { groupId: GROUP, localAddress: bob.address, isAdmin: true },
        ]);
        manager.subscribeGroup(GROUP);
        return manager;
      }
    );
    const target = ctx.signEvent(alice, ctx.chat, {
      eventId: 'e2e-scope-a-target',
      groupId: GROUP,
      timestamp: now - 400,
      authorStreamId: adminStream,
      authorSeq: 4,
      seal: { scope: 'a', key: key(5), plaintext: '{"messageText":"board"}' },
    });
    const plainOn = (eventId, authorSeq, fields) =>
      ctx.signEvent(alice, ctx.chat, {
        eventId,
        groupId: GROUP,
        timestamp: now - 400 + authorSeq,
        authorSeq,
        ...fields,
      });
    const plain = [
      plainOn('e2e-scope-plain-edit', 7, {
        eventType: 'edit',
        targetEventId: target.eventId,
        encryptedPayload: '{"messageText":"edited in the clear"}',
      }),
      plainOn('e2e-scope-plain-reaction', 8, {
        eventType: 'reaction_add',
        targetEventId: target.eventId,
        encryptedPayload: '{"content":"+1"}',
      }),
      plainOn('e2e-scope-plain-reply', 9, {
        replyToEventId: target.eventId,
        encryptedPayload: '{"messageText":"replied in the clear"}',
      }),
    ];
    // Through the import a peer's page goes through, one event a page.
    const importPage = (manager, event) =>
      manager.handleEventBatch(
        GROUP,
        {
          c: 'general',
          batch: {
            dir: 'after',
            more: false,
            start: { id: event.eventId, ts: event.timestamp },
            end: { id: event.eventId, ts: event.timestamp },
            wh: manager.db.computeWindowHash([event]),
            events: [event],
          },
        },
        alice.presence
      );
    for (const event of [target, ...plain]) {
      await importPage(targetFirst, event);
    }
    for (const event of plain) await importPage(plainFirst, event);
    const heldFirst = plain.filter((event) =>
      plainFirst.db.hasEvent(event.eventId)
    ).length;
    await importPage(plainFirst, target);

    await ctx.check(
      'a plain edit, reaction or reply of an admins-only message ends the same in either order',
      () => {
        if (heldFirst !== plain.length) {
          throw new Error(`only ${heldFirst} taken before their target`);
        }
        for (const [label, manager] of [
          ['target first', targetFirst],
          ['plain first', plainFirst],
        ]) {
          if (!manager.db.hasEvent(target.eventId)) {
            throw new Error(`${label}: target not held`);
          }
          for (const event of plain) {
            if (manager.db.hasEvent(event.eventId)) {
              throw new Error(`${label}: ${event.eventId} held`);
            }
            if (!manager.db.getRejectedEventMarker(GROUP, event.eventId)) {
              throw new Error(`${label}: ${event.eventId} has no marker`);
            }
          }
          const projection = manager.db.stmtGetMessageProjection.get(
            target.eventId
          );
          if (projection?.current_event_id !== target.eventId) {
            throw new Error(
              `${label}: message shows ${projection?.current_event_id}`
            );
          }
          const history = manager
            .getHistory(GROUP, 'general', 50)
            .map((event) => event.eventId);
          if (history.some((id) => id.startsWith('e2e-scope-plain'))) {
            throw new Error(`${label}: history ${history}`);
          }
          if (manager.peerProtocolViolations?.size) {
            throw new Error(`${label}: violation noted`);
          }
        }
        return 'refused with a marker on both';
      }
    );
  },
};
