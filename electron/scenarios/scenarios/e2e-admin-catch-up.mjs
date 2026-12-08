/**
 * A member made an admin gets the admins-only events sent before, over the
 * transport, through admins' own sync, as it goes between real Hubs.
 *
 * Alice and Dave are admins, Bob a member. Alice's newest event is an
 * admins-only message on her admin stream; Dave's Hub missed it (it was
 * offline then), and Bob's Hub, a member's, was never served it.
 * Admins-only events are in no group digest, so without a later event from
 * Alice nothing shows Bob's Hub the gap.
 *
 * What real Hubs do around a promotion (live test, 2026-12-02), modelled
 * here:
 * - each Hub knows the others by bound account leases, and Bob's account
 *   also has a Hub elsewhere that doesn't answer (another PC, or an older
 *   Hub signed in as him);
 * - Alice's Hub asked Core about Bob just before (a group digest from his Hub
 *   makes it), so its kept answer says he isn't an admin; so does Bob's own
 *   Hub's about his account;
 * - Core lists Bob as an admin; once Alice's kept answer has expired, the next
 *   group digest from Bob's Hub makes hers send him her admin digest. Bob's
 *   window hasn't read his admin list again yet, so his Hub doesn't act on
 *   it: it keeps it and asks the window to read the list again;
 * - Bob's window then tells his Hub he is an admin, without the flag that
 *   says its list is confirmed, so his Hub asks Core about him itself.
 *
 * His Hub acts on Alice's kept digest and sends its own to the admins' Hubs
 * it knows; Dave's holds no admin stream (the same tree), Alice's answers
 * with a different one, although it sent him one a moment before (once the
 * minimum interval has passed), and Bob's Hub fetches her admin stream's
 * manifest and events, before it holds the admin key. The key list, handed over later, then opens
 * the message. No later event from Alice is made, and no history page is
 * needed.
 *
 * (The admins-hidden change replaced the window's page request to admins'
 * Hubs on a promotion or key hand-over with this sync.)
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
    // Bob's account signed in on a Hub that isn't on this network now.
    const bobElsewhere = {
      address: bob.address,
      presence: ctx.makeIdentity({ label: 'bob-elsewhere' }).presence,
    };
    const admins = new Set([alice.address, dave.address]);
    const validateGroupAdmin = async (_groupId, address) => admins.has(address);
    const router = ctx.createRouter();
    const hubs = [
      [alice, 'alice', true],
      [dave, 'dave', true],
      [bob, 'bob', false],
    ].map(([identity, label, isAdmin]) => {
      const bridge = router.register(identity);
      const manager = ctx.makeManager({
        identity,
        bridge,
        dbPath: dbPathFor(ctx, label),
        canSign: true,
        validateGroupAdmin,
        // Every Hub knows the others' accounts by bound leases, as presence
        // binds them: admins' own sync goes only to Hubs a bound lease ties to
        // an admin. Bob's account is also on a Hub that doesn't answer.
        leases: [alice, dave, bob, bobElsewhere].filter(
          (other) => other.presence !== identity.presence
        ),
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
    // her account's lease.
    ctx.exchangeSubscriptions(bobManager, daveManager);
    await ctx.settle(300);

    const now = Date.now();
    const streamId = 'c'.repeat(32);
    // An admins-only event goes on its author's admin stream.
    const adminSequence = aliceManager.db.reserveAuthorSequence(
      GROUP,
      alice.address,
      'a'
    );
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
      authorStreamId: adminSequence.authorStreamId,
      authorSeq: adminSequence.authorSeq,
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
    const wiresBefore = router.received.length;
    const digests = () =>
      router.received
        .slice(wiresBefore)
        .filter((item) => item.kind === 'admin_digest_v1');
    const adminSyncsAt = (manager) =>
      [...manager.authorManifestSyncs.values()].filter(
        (session) => session.audience === 'admin'
      );
    await ctx.check(
      "Core makes Bob an admin: Alice's Hub tells his before his window knows, and his keeps it unread",
      async () => {
        // Asked just before the promotion: kept answers say he isn't one.
        await aliceManager.maybeSendAdminDigestToHub(GROUP, bob.presence);
        const kept = aliceManager.groupAdminValidationCache.get(
          `${GROUP}:${bob.address}`
        );
        if (kept?.isAdmin !== false) {
          throw new Error("alice's Hub kept no answer about Bob");
        }
        if (
          (await bobManager.getCoreGroupAdminStatus(GROUP, bob.address)) !==
          'not_admin'
        ) {
          throw new Error("bob's Hub kept no answer about him");
        }
        admins.add(bob.address);
        const asked = [];
        bobManager.on('adminGroupsStale', (ask) => asked.push(ask));
        // Alice's kept answer has expired (Core's answers are kept 30 s);
        // the next group digest from Bob's Hub.
        kept.expiresAt = Date.now() - 1;
        await aliceManager.maybeSendAdminDigestToHub(GROUP, bob.presence);
        await ctx.settle(300);
        if (
          asked.length !== 1 ||
          asked[0].groupId !== GROUP ||
          asked[0].account !== bob.address
        ) {
          throw new Error(
            `his window asked to read his admin groups: ${asked.length}`
          );
        }
        const toBob = digests().filter(
          (item) => item.from === alice.presence && item.to === bob.presence
        );
        if (toBob.length !== 1) {
          throw new Error(`admin digests from Alice to Bob: ${toBob.length}`);
        }
        if (adminSyncsAt(bobManager).length > 0) {
          throw new Error("bob's Hub acted on it");
        }
        return 'sent, kept unread, his window asked to read his admin groups';
      }
    );

    await ctx.check(
      'his window then says he is an admin: the message comes, before the admin key list',
      async () => {
        // The flag that says the window's admin list is confirmed isn't set,
        // so Bob's Hub asks Core about his account itself.
        bobManager.setLocalGroupMemberships([
          {
            groupId: GROUP,
            localAddress: bob.address,
            isAdmin: true,
          },
        ]);
        // Fetched before the key list is handed over: it waits, sealed.
        const arrived = await waitFor(ctx, () =>
          bobManager.db.hasEvent(forAdmins.eventId)
        );
        const asked = router.stats.historyPageRequests - pagesBefore;
        if (!arrived) {
          throw new Error(
            `not stored (admin digests ${digests().length}, page requests ${asked})`
          );
        }
        // Alice's Hub still answers his (once the minimum interval passed).
        const fromAlice = () =>
          digests().filter(
            (item) => item.from === alice.presence && item.to === bob.presence
          );
        if (!(await waitFor(ctx, () => fromAlice().length >= 2))) {
          throw new Error(
            `admin digests from Alice's: ${fromAlice().length} (no answer)`
          );
        }
        return `stored; admin digests ${digests().length}, page requests ${asked}`;
      }
    );

    await ctx.check(
      'the admin key list, handed over later, opens it',
      async () => {
        ctx.giveE2eKeys(bobManager, {
          group: [{ groupId: GROUP, scope: 'a', keyNumber: 1, key: adminKey }],
        });
        const opened = await waitFor(
          ctx,
          () =>
            bobManager.eventForRenderer(
              bobManager.db.getEvent(forAdmins.eventId)
            )?.payloadState === 'opened'
        );
        if (!opened) throw new Error('not opened after the key list');
        const stored = bobManager.db.getEvent(forAdmins.eventId);
        const shown = stored ? bobManager.eventForRenderer(stored) : null;
        if (
          shown?.payloadState !== 'opened' ||
          shown.openedPayload !== '{"messageText":"for admins"}'
        ) {
          throw new Error(`bob: ${shown?.payloadState}`);
        }
        return 'opened';
      }
    );

    await ctx.check('no later event from Alice was needed', () => {
      const ids = [streamId, adminSequence.authorStreamId]
        .flatMap((stream) =>
          aliceManager.db.getAuthorEventsRange(
            GROUP,
            alice.address,
            stream,
            1,
            10,
            10
          )
        )
        .map((event) => event.eventId)
        .sort();
      if (ids.join() !== [forAdmins.eventId, forMembers.eventId].join()) {
        throw new Error(`alice's events ${ids}`);
      }
      return 'two events';
    });
  },
};
