/**
 * A member made an admin gets the admins-only events sent before, over the
 * transport.
 *
 * Alice and Dave are admins, Bob a member. Alice's newest event is an
 * admins-only message; Dave's Hub missed it (it was offline then), and
 * Bob's Hub, a member's, was never served it. Admins-only events are in no
 * group digest, so without a later event from Alice nothing shows Bob's Hub
 * the gap.
 *
 * Bob is made an admin (Core now lists him) and then gets the admin key list.
 * His Hub asks the admins' Hubs it knows (Dave's first: it follows the group)
 * for the group's newest history page, each with a request of its own. Dave's
 * page lacks the message; Alice's Hub, which now serves admins-only events to
 * Bob, sends it, and Bob's Hub stores and reads it. No later event from Alice
 * is made.
 */

import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

const GROUP = 7213;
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
  name: 'e2e-admin-catch-up',
  delivery: 'resource',
  timeoutMs: 60_000,

  async run(ctx) {
    const groupKey = key(51);
    const adminKey = key(52);
    const alice = ctx.makeIdentity({ label: 'alice-admin' });
    const dave = ctx.makeIdentity({ label: 'dave-admin' });
    const bob = ctx.makeIdentity({ label: 'bob-promoted' });
    const admins = new Set([alice.address, dave.address]);
    const validateGroupAdmin = async (_groupId, address) => admins.has(address);
    const router = ctx.createRouter();
    const hubs = [
      [alice, 'alice', true, undefined],
      [dave, 'dave', true, undefined],
      [bob, 'bob', false, [dave, alice]],
    ].map(([identity, label, isAdmin, leases]) => {
      const bridge = router.register(identity);
      const manager = ctx.makeManager({
        identity,
        bridge,
        dbPath: dbPathFor(ctx, label),
        canSign: true,
        validateGroupAdmin,
        ...(leases ? { leases } : {}),
      });
      router.attachManager(identity, manager);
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
      return manager;
    });
    const [aliceManager, daveManager, bobManager] = hubs;
    ctx.onCleanup(() => {
      for (const manager of hubs) {
        try {
          manager.close();
        } catch {}
      }
    });
    for (const manager of [aliceManager, daveManager]) {
      ctx.giveE2eKeys(manager, {
        group: [
          { groupId: GROUP, scope: 'g', keyNumber: 1, key: groupKey },
          { groupId: GROUP, scope: 'a', keyNumber: 1, key: adminKey },
        ],
      });
    }
    ctx.giveE2eKeys(bobManager, {
      group: [{ groupId: GROUP, scope: 'g', keyNumber: 1, key: groupKey }],
    });
    // Dave's Hub follows the group with Bob's; Alice's Hub is only known by
    // her account's lease. So Dave's Hub is the first one Bob's asks.
    ctx.exchangeSubscriptions(bobManager, daveManager);
    await ctx.settle(300);

    const now = Date.now();
    const streamId = 'c'.repeat(32);
    const forMembers = ctx.signEvent(alice, ctx.chat, {
      eventId: 'e2e-catch-up-members',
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
    const forAdmins = ctx.signEvent(alice, ctx.chat, {
      eventId: 'e2e-catch-up-admins',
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
      await ctx.deliverEventDirect(aliceManager, event, alice);
    }
    for (const manager of [daveManager, bobManager]) {
      await ctx.deliverEventDirect(manager, forMembers, alice);
    }
    await ctx.settle(300);

    await ctx.check(
      "before: only Alice's Hub holds the admins-only message",
      () => {
        if (!aliceManager.db.hasEvent(forAdmins.eventId)) {
          throw new Error("alice's Hub lacks it");
        }
        for (const [name, manager] of [
          ['dave', daveManager],
          ['bob', bobManager],
        ]) {
          if (!manager.db.hasEvent(forMembers.eventId)) {
            throw new Error(`${name} lacks the members' message`);
          }
          if (manager.db.hasEvent(forAdmins.eventId)) {
            throw new Error(`${name} holds the admins-only message`);
          }
        }
        return 'alice only';
      }
    );

    const pagesBefore = router.stats.historyPageRequests;
    await ctx.check(
      'made an admin, then given the admin key list: the message comes',
      async () => {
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
        if (!arrived) {
          throw new Error(`not stored (page requests ${asked})`);
        }
        if (asked < 2) throw new Error(`page requests ${asked}`);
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

    await ctx.check('no later event from Alice was needed', () => {
      const ids = aliceManager.db
        .getAuthorEventsRange(GROUP, alice.address, streamId, 1, 10, 10)
        .map((event) => event.eventId)
        .sort();
      if (ids.join() !== [forAdmins.eventId, forMembers.eventId].join()) {
        throw new Error(`alice's events ${ids}`);
      }
      return 'two events';
    });
  },
};
