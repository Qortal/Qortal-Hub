/**
 * An admin on an older Hub (QCHAT_LEGACY_BUILD, e.g. 3.0.3) gets no
 * admins-only events.
 *
 * Alice runs this checkout's Hub and holds, in General, a message sealed with
 * the group key, an admins-only one and a reply aimed at that one. Bob is an
 * admin too, on the older Hub: it can't open envelopes and would serve them
 * to anyone, so its hello (no `e2`) means it never gets them. Dave, another
 * admin on this checkout's Hub, gets everything from the same page.
 *
 * Each asks Alice's Hub for a page of General over a link of its own, through
 * the fake bridge. Without QCHAT_LEGACY_BUILD it is skipped.
 */

import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

const GROUP = 7232;
const WAIT_MS = 20_000;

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

async function waitFor(ctx, test, ms = WAIT_MS) {
  const deadline = Date.now() + ms;
  while (!test() && Date.now() < deadline) await ctx.settle(250);
  return test();
}

export default {
  name: 'e2e-legacy-admin-hub',
  delivery: 'resource',
  needsLegacyBuild: true,
  timeoutMs: 90_000,

  async run(ctx) {
    const groupKey = key(51);
    const adminKey = key(52);
    const alice = ctx.makeIdentity({ label: 'alice-admin' });
    const bob = ctx.makeIdentity({
      label: 'bob-legacy-admin',
      build: ctx.legacyBuild,
    });
    const dave = ctx.makeIdentity({ label: 'dave-admin' });
    const admins = new Set([alice.address, bob.address, dave.address]);
    const validateGroupAdmin = async (_groupId, address) => admins.has(address);
    const router = ctx.createRouter();
    const make = (identity, build) => {
      const manager = ctx.makeManager({
        identity,
        bridge: router.register(identity),
        dbPath: dbPathFor(ctx, identity.label),
        canSign: true,
        validateGroupAdmin,
        ...(build ? { build } : {}),
      });
      router.attachManager(identity, manager);
      manager.setLocalGroupMemberships([
        { groupId: GROUP, localAddress: identity.address, isAdmin: true },
      ]);
      manager.subscribeGroup(GROUP);
      return manager;
    };
    const aliceManager = make(alice);
    const bobManager = make(bob, ctx.legacyBuild);
    const daveManager = make(dave);
    const hubs = [aliceManager, bobManager, daveManager];
    ctx.onCleanup(() => {
      for (const manager of hubs) {
        try {
          manager.close();
        } catch {}
      }
    });
    const keys = {
      group: [
        { groupId: GROUP, scope: 'g', keyNumber: 1, key: groupKey },
        { groupId: GROUP, scope: 'a', keyNumber: 1, key: adminKey },
      ],
    };
    ctx.giveE2eKeys(aliceManager, keys);
    ctx.giveE2eKeys(daveManager, keys);
    ctx.exchangeSubscriptions(aliceManager, bobManager);
    ctx.exchangeSubscriptions(aliceManager, daveManager);
    await ctx.settle(300);

    const now = Date.now();
    const members = ctx.signEvent(alice, ctx.chat, {
      eventId: 'legacy-admin-hub-g',
      groupId: GROUP,
      authorStreamId: 'e'.repeat(32),
      authorSeq: 1,
      timestamp: now - 3_000,
      seal: {
        scope: 'g',
        key: groupKey,
        keyNumber: 1,
        plaintext: '{"messageText":"for everyone"}',
      },
    });
    const adminsOnly = ctx.signEvent(alice, ctx.chat, {
      eventId: 'legacy-admin-hub-a',
      groupId: GROUP,
      authorStreamId: 'a'.repeat(32),
      authorSeq: 1,
      timestamp: now - 2_000,
      seal: {
        scope: 'a',
        key: adminKey,
        keyNumber: 1,
        plaintext: '{"messageText":"for admins"}',
      },
    });
    const reply = ctx.signEvent(alice, ctx.chat, {
      eventId: 'legacy-admin-hub-reply',
      groupId: GROUP,
      authorStreamId: 'a'.repeat(32),
      authorSeq: 2,
      timestamp: now - 1_000,
      replyToEventId: adminsOnly.eventId,
      seal: {
        scope: 'a',
        key: adminKey,
        keyNumber: 1,
        plaintext: '{"messageText":"agreed"}',
      },
    });
    for (const event of [members, adminsOnly, reply]) {
      await ctx.deliverEventDirect(aliceManager, event, alice);
    }
    await ctx.settle(200);

    // From the start of General (a page with no cursor is served oldest
    // first).
    const ask = (manager, reason) =>
      manager.requestLinkedHistoryPage(
        alice.presence,
        GROUP,
        'general',
        null,
        'after',
        false,
        reason
      );

    await ctx.check(
      "an admin on the older Hub gets the members' message and nothing admins-only",
      async () => {
        await ask(bobManager, 'scenario-legacy-admin');
        if (
          !(await waitFor(ctx, () => bobManager.db.hasEvent(members.eventId)))
        ) {
          throw new Error(
            `no page (requests=${router.stats.historyPageRequests}, received=${router.stats.resourceReceived})`
          );
        }
        await ctx.settle(500);
        for (const event of [adminsOnly, reply]) {
          if (bobManager.db.hasEvent(event.eventId)) {
            throw new Error(`the older Hub got ${event.eventId}`);
          }
        }
        return 'members only';
      }
    );

    await ctx.check(
      'an admin on an updated Hub gets them from the same page',
      async () => {
        await ask(daveManager, 'scenario-updated-admin');
        const got = await waitFor(ctx, () =>
          [members, adminsOnly, reply].every((event) =>
            daveManager.db.hasEvent(event.eventId)
          )
        );
        if (!got) {
          throw new Error(
            `dave holds ${[members, adminsOnly, reply]
              .filter((event) => daveManager.db.hasEvent(event.eventId))
              .map((event) => event.eventId)}`
          );
        }
        return 'all three';
      }
    );
  },
};
