/**
 * Encrypted group messages over the transport (publish, notice, request,
 * resource fetch through the fake bridge), as the group chat sends them.
 *
 * Alice and Dave are admins, Carol a member. Alice publishes a message sealed
 * with the group key, one sealed with the admin key ("Admins only") and
 * another group-key message.
 *
 * - The group-key message reaches every member's Hub; Dave (who holds the
 *   key) reads it, Carol (no key yet) stores it waiting, and reads it once
 *   the key comes. No stored row holds the text.
 * - The admins-only message and the second group-key message travel too:
 *   Dave's Hub gets both, Carol's Hub gets the group-key one and never the
 *   admins-only one. The admins-only message goes on Alice's admin stream
 *   (her shared stream has no gap for it) and its notice straight to admins'
 *   Hubs.
 * - Alice's Hub serves the admins-only message to Dave and never to Carol
 *   (the author-range page a gap repair asks for, and the event link);
 *   Carol's Hub refuses it quietly and won't publish one of her own.
 */

import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

const GROUP = 7210;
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

function rendered(manager, eventId) {
  const stored = manager.db.getEvent(eventId);
  return stored ? manager.eventForRenderer(stored) : null;
}

export default {
  name: 'e2e-group-send',
  delivery: 'resource',
  timeoutMs: 90_000,

  async run(ctx) {
    const groupKey = key(21);
    const adminKey = key(22);
    const alice = ctx.makeIdentity({ label: 'alice-admin' });
    const dave = ctx.makeIdentity({ label: 'dave-admin' });
    const carol = ctx.makeIdentity({ label: 'carol-member' });
    const admins = new Set([alice.address, dave.address]);
    const validateGroupAdmin = async (_groupId, address) => admins.has(address);
    const router = ctx.createRouter();
    const hubs = [
      [alice, 'alice', true],
      [dave, 'dave', true],
      [carol, 'carol', false],
    ].map(([identity, label, isAdmin]) => {
      const bridge = router.register(identity);
      const manager = ctx.makeManager({
        identity,
        bridge,
        dbPath: dbPathFor(ctx, label),
        canSign: true,
        validateGroupAdmin,
        // Admins' Hubs are found by their account leases.
        leases: [alice, dave, carol].filter((other) => other !== identity),
      });
      router.attachManager(identity, manager);
      manager.setLocalGroupMemberships([
        { groupId: GROUP, localAddress: identity.address, isAdmin },
      ]);
      manager.subscribeGroup(GROUP);
      return manager;
    });
    const [aliceManager, daveManager, carolManager] = hubs;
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
    ctx.exchangeSubscriptions(aliceManager, daveManager);
    ctx.exchangeSubscriptions(aliceManager, carolManager);
    ctx.exchangeSubscriptions(daveManager, carolManager);
    await ctx.settle(300);

    const now = Date.now();
    const streamId = 'd'.repeat(32);
    // Alice's admin stream for the group, as her Hub hands it out.
    const adminSequence = aliceManager.db.reserveAuthorSequence(
      GROUP,
      alice.address,
      'a'
    );
    const adminStreamId = adminSequence.authorStreamId;
    const forMembers = ctx.signEvent(alice, ctx.chat, {
      eventId: 'e2e-send-members',
      groupId: GROUP,
      authorStreamId: streamId,
      authorSeq: 1,
      timestamp: now,
      seal: {
        scope: 'g',
        key: groupKey,
        keyNumber: 1,
        plaintext: '{"messageText":"hello members"}',
        expiresInMs: 30 * 24 * 60 * 60 * 1000,
      },
    });
    const forAdmins = ctx.signEvent(alice, ctx.chat, {
      eventId: 'e2e-send-admins',
      groupId: GROUP,
      authorStreamId: adminStreamId,
      authorSeq: adminSequence.authorSeq,
      timestamp: now + 1,
      seal: {
        scope: 'a',
        key: adminKey,
        keyNumber: 1,
        plaintext: '{"messageText":"admins only here"}',
      },
    });
    const later = ctx.signEvent(alice, ctx.chat, {
      eventId: 'e2e-send-later',
      groupId: GROUP,
      authorStreamId: streamId,
      authorSeq: 2,
      timestamp: now + 2,
      seal: {
        scope: 'g',
        key: groupKey,
        keyNumber: 1,
        plaintext: '{"messageText":"later"}',
      },
    });

    const publish = async (event, readers) => {
      const result = await aliceManager.publishEvent(event);
      if (result?.ok !== true) {
        throw new Error(`${event.eventId}: ${JSON.stringify(result)}`);
      }
      const arrived = await waitFor(ctx, () =>
        readers.every((manager) => manager.db.hasEvent(event.eventId))
      );
      if (!arrived) {
        throw new Error(
          `${event.eventId}: ${readers.map((m) => m.db.hasEvent(event.eventId))} (offers=${router.stats.resourceOffers}, received=${router.stats.resourceReceived})`
        );
      }
    };

    await ctx.check('a group-key message reaches both other Hubs', async () => {
      await publish(forMembers, [daveManager, carolManager]);
      return 'dave and carol';
    });

    await ctx.check(
      'the key holder reads it, the member without the key waits',
      () => {
        const atDave = rendered(daveManager, forMembers.eventId);
        const atCarol = rendered(carolManager, forMembers.eventId);
        if (
          atDave?.payloadState !== 'opened' ||
          atDave.openedPayload !== '{"messageText":"hello members"}'
        ) {
          throw new Error(`dave: ${atDave?.payloadState}`);
        }
        if (atCarol?.payloadState !== 'waiting_key' || atCarol.openedPayload) {
          throw new Error(`carol: ${atCarol?.payloadState}`);
        }
        for (const manager of [daveManager, carolManager]) {
          const stored = manager.db.getEvent(forMembers.eventId);
          if (
            stored.encryptedPayload !== forMembers.encryptedPayload ||
            'openedPayload' in stored ||
            JSON.stringify(stored).includes('hello members')
          ) {
            throw new Error('a stored row holds more than the envelope');
          }
        }
        return 'opened at dave, waiting at carol';
      }
    );

    await ctx.check(
      'an admins-only message reaches the other admin, and a second message from the same author everyone',
      async () => {
        for (const event of [forAdmins, later]) {
          const result = await aliceManager.publishEvent(event);
          if (result?.ok !== true) {
            throw new Error(`${event.eventId}: ${JSON.stringify(result)}`);
          }
        }
        const arrived = await waitFor(
          ctx,
          () =>
            daveManager.db.hasEvent(forAdmins.eventId) &&
            daveManager.db.hasEvent(later.eventId) &&
            carolManager.db.hasEvent(later.eventId)
        );
        if (!arrived) {
          throw new Error(
            `dave ${daveManager.db.hasEvent(forAdmins.eventId)}/${daveManager.db.hasEvent(later.eventId)}, carol ${carolManager.db.hasEvent(later.eventId)}`
          );
        }
        const atDave = rendered(daveManager, forAdmins.eventId);
        if (
          atDave?.payloadState !== 'opened' ||
          atDave.openedPayload !== '{"messageText":"admins only here"}'
        ) {
          throw new Error(`dave: ${atDave?.payloadState}`);
        }
        return 'dave both, carol the second';
      }
    );

    await ctx.check(
      "the admins-only message never reaches the member's Hub",
      async () => {
        // Another pull window: nothing brings it to Carol.
        await ctx.settle(3_000);
        if (carolManager.db.hasEvent(forAdmins.eventId)) {
          throw new Error('carol stored it');
        }
        return `carol holds ${carolManager.db.hasEvent(later.eventId) ? 'only the second' : '?'}`;
      }
    );

    await ctx.check(
      "alice's Hub serves the admins-only message to admins only",
      async () => {
        const shared = aliceManager.db.getAuthorEventsRange(
          GROUP,
          alice.address,
          streamId,
          1,
          3,
          10
        );
        if (
          shared.length !== 2 ||
          shared.some((event) => event.eventId === forAdmins.eventId)
        ) {
          throw new Error(`shared stream ${shared.map((e) => e.eventId)}`);
        }
        const range = [
          ...shared,
          ...aliceManager.db.getAuthorEventsRange(
            GROUP,
            alice.address,
            adminStreamId,
            1,
            3,
            10
          ),
        ];
        if (range.length !== 3) throw new Error(`range ${range.length}`);
        const ids = async (requester) =>
          (
            await aliceManager.filterEventsForRequesterReadAccess(
              GROUP,
              range,
              requester
            )
          ).map((event) => event.eventId);
        const toDave = await ids(dave.address);
        const toCarol = await ids(carol.address);
        if (!toDave.includes(forAdmins.eventId)) {
          throw new Error(`dave gets ${toDave}`);
        }
        if (toCarol.includes(forAdmins.eventId) || toCarol.length !== 2) {
          throw new Error(`carol gets ${toCarol}`);
        }
        const linkToCarol = await aliceManager.canRequesterReadEvent(
          aliceManager.db.getEvent(forAdmins.eventId),
          carol.address
        );
        if (linkToCarol) throw new Error('the event link serves carol');
        return `dave ${toDave.length}, carol ${toCarol.length}`;
      }
    );

    await ctx.check(
      "a member's Hub refuses it quietly, and won't send one",
      async () => {
        const refusal = await carolManager.e2eOnlyRefusal(forAdmins);
        if (refusal !== 'refuse_reader') throw new Error(refusal);
        const byMember = ctx.signEvent(carol, ctx.chat, {
          eventId: 'e2e-send-member-admins',
          groupId: GROUP,
          authorSeq: 1,
          seal: {
            scope: 'a',
            key: adminKey,
            keyNumber: 1,
            plaintext: '{"messageText":"x"}',
          },
        });
        const result = await carolManager.publishEvent(byMember);
        if (result?.ok === true) throw new Error('published');
        if (carolManager.db.hasEvent(byMember.eventId)) {
          throw new Error('stored');
        }
        return `refuse_reader; publish ${result?.reason ?? result?.error}`;
      }
    );

    await ctx.check(
      'the key comes: the waiting message opens at the member',
      async () => {
        const opened = ctx.waitForEvent(
          carolManager,
          (event) =>
            event?.eventId === forMembers.eventId &&
            event.payloadState === 'opened',
          8_000
        );
        ctx.giveE2eKeys(carolManager, {
          group: [{ groupId: GROUP, scope: 'g', keyNumber: 1, key: groupKey }],
        });
        await carolManager.runE2eReprocess();
        const event = await opened;
        if (event?.openedPayload !== '{"messageText":"hello members"}') {
          throw new Error(`emitted ${event?.payloadState ?? 'nothing'}`);
        }
        return 'opened';
      }
    );
  },
};
