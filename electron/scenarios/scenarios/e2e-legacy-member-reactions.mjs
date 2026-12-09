/**
 * Members' reactions in a channel only admins write in, between Hubs of this
 * build and an older one (QCHAT_LEGACY_BUILD, e.g. 3.0.3), real SQLite
 * (docs/reticulum-chat-sync-architecture.md, "Members' Reactions Where Only
 * Admins Write").
 *
 * Alice, an admin, makes News, a channel only admins write in, and posts
 * there. Carol, a member on this build, reacts to the post: her Hub sends the
 * reaction and keeps it apart. Alice and Dave, on this build, get it from
 * her notice. Bob, a member on the older build, doesn't: Carol's Hub serves
 * it only to Hubs that said they take it (a `caps_v1` over their link), and
 * the older build's own page import shows why (it refuses the reaction and
 * counts it against the Hub that sent it). The group digest (by the digest
 * worker and on main's thread) and the channel heads are the same on all
 * four Hubs, so none asks another for history; the author tree still counts
 * the reaction, and differs only on Bob's. Once Alice lets everyone write in
 * News, the reaction is an ordinary one: Bob gets it from Carol's page and
 * all four agree again. Last, in Board, a busy channel only admins write in
 * where members' reactions are most of the newest events, the four still
 * agree.
 *
 * Without QCHAT_LEGACY_BUILD it is skipped.
 */

import { mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { ELECTRON_DIR } from '../builds.mjs';
import { Database } from '../manager.mjs';

const GROUP = 7413;
const CHANNEL = 'ch-news';
const WAIT_MS = 20_000;
const ALICE_STREAM = 'e'.repeat(32);
const BOB_STREAM = 'b'.repeat(32);
const CAROL_STREAM = 'c'.repeat(32);
const BOARD = 'ch-board';
const BOARD_STREAM = 'd'.repeat(32);

function dbPathFor(ctx, label) {
  const dir = join(ctx.workDir, label);
  mkdirSync(dir, { recursive: true });
  return join(dir, 'chat.db');
}

async function waitFor(ctx, test, ms = WAIT_MS) {
  const deadline = Date.now() + ms;
  while (!(await test()) && Date.now() < deadline) await ctx.settle(250);
  return test();
}

/** The stored row's `write_exempt`, or null when the Hub doesn't hold it. */
function writeExempt(dbPath, eventId) {
  const db = new Database(dbPath, { readonly: true });
  try {
    const row = db
      .prepare(
        'SELECT write_exempt FROM reticulum_chat_events WHERE event_id = ?'
      )
      .get(eventId);
    return row ? Number(row.write_exempt) : null;
  } finally {
    db.close();
  }
}

export default {
  name: 'e2e-legacy-member-reactions',
  delivery: 'resource',
  needsLegacyBuild: true,
  timeoutMs: 120_000,

  async run(ctx) {
    const { buildGroupDigestState } = createRequire(
      join(ELECTRON_DIR, 'package.json')
    )('./build/src/reticulum-chat.worker.js');
    const { buildGroupDigestState: buildLegacyDigestState } = createRequire(
      join(ctx.legacyBuild.dir, 'scenario-loader.js')
    )('./src/reticulum-chat.worker.js');
    const alice = ctx.makeIdentity({ label: 'alice-admin' });
    const bob = ctx.makeIdentity({
      label: 'bob-legacy-member',
      build: ctx.legacyBuild,
    });
    const carol = ctx.makeIdentity({ label: 'carol-member' });
    const dave = ctx.makeIdentity({ label: 'dave-member' });
    const validateGroupAdmin = async (_groupId, address) =>
      address === alice.address;
    const router = ctx.createRouter();
    const paths = {};
    const make = (identity, isAdmin, build) => {
      paths[identity.label] = dbPathFor(ctx, identity.label);
      const manager = ctx.makeManager({
        identity,
        bridge: router.register(identity),
        dbPath: paths[identity.label],
        canSign: true,
        validateGroupAdmin,
        ...(build ? { build } : {}),
      });
      router.attachManager(identity, manager);
      manager.setLocalGroupMemberships([
        {
          groupId: GROUP,
          localAddress: identity.address,
          isAdmin,
          adminStatusAuthoritative: true,
        },
      ]);
      manager.subscribeGroup(GROUP);
      return manager;
    };
    const aliceManager = make(alice, true);
    const bobManager = make(bob, false, ctx.legacyBuild);
    const carolManager = make(carol, false);
    const daveManager = make(dave, false);
    const hubs = [
      [alice, aliceManager],
      [bob, bobManager],
      [carol, carolManager],
      [dave, daveManager],
    ];
    ctx.onCleanup(() => {
      for (const [, manager] of hubs) {
        try {
          manager.close();
        } catch {}
      }
    });
    for (const [first, firstManager] of hubs) {
      for (const [second, secondManager] of hubs) {
        if (first === second) continue;
        if (first.label < second.label) {
          ctx.exchangeSubscriptions(firstManager, secondManager);
        }
        // Linked Hubs greet each other when the link comes up.
        router.deliverTo(second, firstManager.buildHelloWire(), first, {
          overLink: true,
        });
      }
    }
    await ctx.settle(300);

    const base = Date.now() - 10 * 60_000;
    const fromAlice = (seq, overrides, payload) =>
      ctx.signEvent(alice, ctx.chat, {
        groupId: GROUP,
        channelId: CHANNEL,
        authorStreamId: ALICE_STREAM,
        authorSeq: seq,
        encryptedPayload: JSON.stringify(payload),
        ...overrides,
      });
    const settings = {
      channelId: CHANNEL,
      name: 'News',
      position: 1,
      readMode: 'members',
      writeMode: 'admins',
    };
    const create = fromAlice(
      1,
      { eventId: 'news-create', eventType: 'channel_create', timestamp: base },
      settings
    );
    const post = fromAlice(
      2,
      { eventId: 'news-post', timestamp: base + 1_000 },
      { messageText: '<p>news for everyone</p>', version: 3 }
    );
    for (const [, manager] of hubs) {
      if (!(await ctx.deliverEventDirect(manager, create, alice))) {
        throw new Error('channel not created');
      }
    }
    // Bob gets the post later, from a page of Carol's.
    for (const manager of [aliceManager, carolManager, daveManager]) {
      if (!(await ctx.deliverEventDirect(manager, post, alice))) {
        throw new Error('post not stored');
      }
    }
    await ctx.settle(200);

    const reactionPayload = (state) =>
      JSON.stringify({ type: 'reaction', content: '+1', contentState: state });
    const reaction = ctx.signEvent(carol, ctx.chat, {
      eventId: 'news-reaction',
      groupId: GROUP,
      channelId: CHANNEL,
      eventType: 'reaction_add',
      targetEventId: post.eventId,
      authorStreamId: CAROL_STREAM,
      authorSeq: 1,
      encryptedPayload: reactionPayload(true),
    });

    await ctx.check(
      "a member's Hub of this build sends a reaction in News and keeps it apart",
      async () => {
        const result = await carolManager.publishEvent(reaction);
        if (result?.ok !== true) throw new Error(JSON.stringify(result));
        const mark = writeExempt(paths[carol.label], reaction.eventId);
        if (mark !== 1) throw new Error(`write_exempt ${mark}`);
        return 'sent, write_exempt 1';
      }
    );

    await ctx.check(
      'Hubs of this build get it from her notice and keep it apart, counting nothing against her',
      async () => {
        const got = await waitFor(ctx, () =>
          [alice, dave].every(
            (identity) =>
              writeExempt(paths[identity.label], reaction.eventId) === 1
          )
        );
        if (!got) {
          throw new Error(
            `alice ${writeExempt(paths[alice.label], reaction.eventId)}, dave ${writeExempt(paths[dave.label], reaction.eventId)}`
          );
        }
        for (const manager of [aliceManager, daveManager]) {
          const violations = [...manager.peerProtocolViolations.keys()];
          if (violations.length) throw new Error(violations.join(', '));
        }
        return 'alice and dave, write_exempt 1';
      }
    );

    await ctx.check(
      "the older Hub doesn't get it, and counts nothing against anyone",
      async () => {
        await ctx.settle(3_000);
        if (bobManager.db.hasEvent(reaction.eventId)) {
          throw new Error('the older Hub holds it');
        }
        const violations = [...bobManager.peerProtocolViolations.keys()];
        if (violations.length) throw new Error(violations.join(', '));
        return 'not held, no violation';
      }
    );

    // From the start of News (a page with no cursor is served oldest first).
    const askCarol = (manager, reason) =>
      manager.requestLinkedHistoryPage(
        carol.presence,
        GROUP,
        CHANNEL,
        null,
        'after',
        false,
        reason
      );
    await ctx.check(
      "a page of Carol's gives the older Hub the post without the reaction",
      async () => {
        await askCarol(bobManager, 'scenario-legacy-member');
        if (!(await waitFor(ctx, () => bobManager.db.hasEvent(post.eventId)))) {
          throw new Error(
            `no page (requests=${router.stats.historyPageRequests}, received=${router.stats.resourceReceived})`
          );
        }
        await ctx.settle(500);
        if (bobManager.db.hasEvent(reaction.eventId)) {
          throw new Error('the older Hub got the reaction');
        }
        const violations = [...bobManager.peerProtocolViolations.keys()];
        if (violations.length) throw new Error(violations.join(', '));
        return 'post only, no violation';
      }
    );

    await ctx.check(
      'why: the older Hub refuses a page holding it and counts it against the Hub that sent it',
      async () => {
        const page = carolManager.buildEventPageResourceBlob(
          GROUP,
          CHANNEL,
          [post, reaction].map((event) =>
            carolManager.db.getEvent(event.eventId)
          ),
          false,
          'after'
        );
        const filePath = join(ctx.workDir, 'page-with-reaction.json');
        const { writeFileSync } = await import('node:fs');
        const { createHash } = await import('node:crypto');
        writeFileSync(filePath, page.blob, 'utf8');
        const transferId = 'member-reaction-page';
        bobManager.eventPageOffers.set(transferId, {
          transferId,
          groupId: GROUP,
          channelId: CHANNEL,
          direction: 'after',
          pageHash: createHash('sha256')
            .update(page.blob, 'utf8')
            .digest('hex'),
          sizeBytes: Buffer.byteLength(page.blob, 'utf8'),
          eventCount: page.eventCount,
          sourcePeerHash: carol.presence,
        });
        await bobManager.importReceivedEventPageResource({
          status: 'received',
          path: filePath,
          transferId,
          peerPresenceHash: carol.presence,
        });
        await ctx.settle(200);
        if (bobManager.db.hasEvent(reaction.eventId)) {
          throw new Error('the older Hub took it');
        }
        // Kept per peer and scope (`<peer>:<scope>`).
        const counted = [...bobManager.peerProtocolViolations.keys()];
        if (!counted.some((key) => key.startsWith(`${carol.presence}:`))) {
          throw new Error(`counted: ${counted.join(', ') || 'nothing'}`);
        }
        // Cleared, so the checks below see only what they cause.
        bobManager.peerProtocolViolations.clear();
        return `refused, counted against carol (${counted.join(', ')})`;
      }
    );

    await ctx.check(
      "the older Hub's own member can't react there: its Hub refuses to send it",
      async () => {
        const own = ctx.signEvent(bob, bobManager.scenarioBuild.chat, {
          eventId: 'news-reaction-legacy',
          groupId: GROUP,
          channelId: CHANNEL,
          eventType: 'reaction_add',
          targetEventId: post.eventId,
          authorStreamId: BOB_STREAM,
          authorSeq: 1,
          encryptedPayload: reactionPayload(true),
        });
        const result = await bobManager.publishEvent(own);
        if (result?.ok !== false) throw new Error(JSON.stringify(result));
        return String(result.error ?? result.reason);
      }
    );

    const digestOf = (manager, dbPath, legacy) => {
      manager.invalidateGroupDigestSnapshot(GROUP);
      manager.stateHeadsCache.delete(GROUP);
      const worker = (legacy ? buildLegacyDigestState : buildGroupDigestState)(
        dbPath,
        GROUP
      );
      const main = manager.buildGroupDigestSnapshot(GROUP);
      return {
        'worker digest': worker.snapshot.digestHash,
        'worker heads': worker.channelHash,
        'main digest': main.digestHash,
        'main heads': manager.getStateHeadsCache(GROUP).channelHash,
      };
    };
    const sameEverywhere = () => {
      const states = hubs.map(([identity, manager]) => [
        identity.label,
        digestOf(manager, paths[identity.label], manager === bobManager),
      ]);
      const expected = JSON.stringify(states[0][1]);
      const differ = states.filter(
        ([, state]) => JSON.stringify(state) !== expected
      );
      if (differ.length) {
        throw new Error(
          states
            .map(
              ([label, state]) =>
                `${label}: ${Object.entries(state)
                  .map(([name, hash]) => `${name} ${String(hash).slice(0, 10)}`)
                  .join(', ')}`
            )
            .join('; ')
        );
      }
      const [, first] = states[0];
      return `digest ${first['main digest'].slice(0, 12)}, heads ${first['main heads'].slice(0, 12)}`;
    };

    await ctx.check(
      'the group digest and channel heads are the same on all four Hubs, by the worker and on main',
      () => sameEverywhere()
    );

    await ctx.check(
      "the author tree counts it: the same on this build's Hubs, Bob's differs",
      async () => {
        const roots = {};
        for (const [identity, manager] of hubs) {
          manager.authorTreeCache?.delete(GROUP);
          roots[identity.label] = (
            await manager.ensureAuthorTreeSnapshot(GROUP)
          )?.root;
        }
        const current = [alice, carol, dave].map(
          (identity) => roots[identity.label]
        );
        if (new Set(current).size !== 1 || !current[0]) {
          throw new Error(JSON.stringify(roots));
        }
        if (roots[bob.label] === current[0]) {
          throw new Error("Bob's tree counts the reaction");
        }
        return `${current[0].slice(0, 12)} vs ${String(roots[bob.label]).slice(0, 12)}`;
      }
    );

    const opened = fromAlice(
      3,
      {
        eventId: 'news-opened',
        eventType: 'channel_update',
        timestamp: Date.now(),
      },
      { ...settings, writeMode: 'members' }
    );
    for (const [, manager] of hubs) {
      if (!(await ctx.deliverEventDirect(manager, opened, alice))) {
        throw new Error('channel update not stored');
      }
    }
    await ctx.settle(200);

    await ctx.check(
      'once everyone writes in News, the reaction is an ordinary one on Hubs of this build',
      () => {
        const marks = [alice, carol, dave].map((identity) =>
          writeExempt(paths[identity.label], reaction.eventId)
        );
        if (marks.some((mark) => mark !== 0)) {
          throw new Error(`write_exempt ${marks.join(', ')}`);
        }
        return 'write_exempt 0 on all three';
      }
    );

    await ctx.check(
      'the older Hub then gets it from a page of Carol, and counts nothing against her',
      async () => {
        await askCarol(bobManager, 'scenario-legacy-member-opened');
        if (
          !(await waitFor(ctx, () => bobManager.db.hasEvent(reaction.eventId)))
        ) {
          throw new Error(
            `not held (requests=${router.stats.historyPageRequests}, received=${router.stats.resourceReceived})`
          );
        }
        const violations = [...bobManager.peerProtocolViolations.keys()];
        if (violations.length) throw new Error(violations.join(', '));
        return 'held, no violation';
      }
    );

    await ctx.check(
      'and all four agree on the digest and channel heads again',
      () => sameEverywhere()
    );

    // Board: 220 of Alice's posts, then 650 reactions of Carol's, most of
    // the newest 800 events. The older Hub never holds the reactions.
    const boardAt = Date.now() - 60_000;
    const board = fromAlice(
      4,
      {
        eventId: 'board-create',
        channelId: BOARD,
        eventType: 'channel_create',
        timestamp: boardAt,
      },
      { ...settings, channelId: BOARD, name: 'Board', position: 2 }
    );
    for (const [, manager] of hubs) {
      if (!(await ctx.deliverEventDirect(manager, board, alice))) {
        throw new Error('board not created');
      }
    }
    await ctx.settle(200);

    await ctx.check(
      "in a busy channel only admins write in, where members' reactions are most of the newest events, all four still agree",
      () => {
        const start = boardAt + 1_000;
        const posts = [];
        for (let i = 0; i < 220; i += 1) {
          posts.push(
            fromAlice(
              5 + i,
              {
                eventId: `board-post-${String(i).padStart(4, '0')}`,
                channelId: BOARD,
                timestamp: start + i * 10,
              },
              { messageText: `<p>board ${i}</p>`, version: 3 }
            )
          );
        }
        for (const [, manager] of hubs) {
          for (const post of posts) {
            if (!manager.db.insertEvent(post, false)) {
              throw new Error(`${post.eventId} not stored`);
            }
          }
        }
        for (let i = 0; i < 650; i += 1) {
          const boardReaction = ctx.signEvent(carol, ctx.chat, {
            eventId: `board-reaction-${String(i).padStart(4, '0')}`,
            groupId: GROUP,
            channelId: BOARD,
            eventType: 'reaction_add',
            targetEventId: posts[posts.length - 1 - (i % 20)].eventId,
            authorStreamId: BOARD_STREAM,
            authorSeq: i + 1,
            timestamp: start + 10_000 + i * 10,
            encryptedPayload: reactionPayload(true),
          });
          // As this build's Hubs store it: Core said Carol is a member.
          for (const manager of [aliceManager, carolManager, daveManager]) {
            if (!manager.db.insertEvent(boardReaction, false, 0, 1)) {
              throw new Error(`${boardReaction.eventId} not stored`);
            }
          }
        }
        return sameEverywhere();
      }
    );
  },
};
