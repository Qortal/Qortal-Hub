/**
 * Admins' own sync over the transport (publish, notice, request, resource
 * fetch through the fake bridge).
 *
 * Alice is an admin, Carol a member, Dave a member whose Hub sits between
 * them. Alice publishes an admins-only message:
 *
 * - it goes on Alice's admin stream, with a notice straight to admins' Hubs
 *   only: no wire handed to Carol's or Dave's Hub names the message or that
 *   stream, no notice reaches them, and every group digest they get from
 *   Alice says what it said before (no new author tree, latest or heads);
 * - Carol becomes an admin: her Hub catches up on that earlier message
 *   through the admins' digest, manifest and range, without a newer event;
 * - Carol is an admin no more: a later admins-only message never reaches
 *   her Hub, and her Hub no longer takes part.
 */

import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

const GROUP = 7214;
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

/** Wires handed to `identity`'s Hub since `mark` that mention `needle`. */
function wiresTo(router, identity, mark, needle) {
  return router.received
    .slice(mark)
    .filter(
      (item) =>
        item.to === identity.presence &&
        (!needle || JSON.stringify(item.wire ?? null).includes(needle))
    );
}

export default {
  name: 'e2e-admin-sync',
  delivery: 'resource',
  timeoutMs: 120_000,

  async run(ctx) {
    const groupKey = key(31);
    const adminKey = key(32);
    const alice = ctx.makeIdentity({ label: 'alice-admin' });
    const carol = ctx.makeIdentity({ label: 'carol-member' });
    const dave = ctx.makeIdentity({ label: 'dave-member' });
    const admins = new Set([alice.address]);
    const validateGroupAdmin = async (_groupId, address) => admins.has(address);
    const router = ctx.createRouter();
    const everyone = [alice, carol, dave];
    const [aliceManager, carolManager, daveManager] = everyone.map(
      (identity) => {
        const bridge = router.register(identity);
        const manager = ctx.makeManager({
          identity,
          bridge,
          dbPath: dbPathFor(ctx, identity.label),
          canSign: true,
          validateGroupAdmin,
          leases: everyone.filter((other) => other !== identity),
        });
        router.attachManager(identity, manager);
        manager.setLocalGroupMemberships([
          {
            groupId: GROUP,
            localAddress: identity.address,
            isAdmin: admins.has(identity.address),
            // As Hub's window gives it: its own Core read of the account.
            adminStatusAuthoritative: true,
          },
        ]);
        manager.subscribeGroup(GROUP);
        return manager;
      }
    );
    const hubs = [aliceManager, carolManager, daveManager];
    ctx.onCleanup(() => {
      for (const manager of hubs) {
        try {
          manager.close();
        } catch {}
      }
    });
    ctx.giveE2eKeys(aliceManager, {
      group: [
        { groupId: GROUP, scope: 'g', keyNumber: 1, key: groupKey },
        { groupId: GROUP, scope: 'a', keyNumber: 1, key: adminKey },
      ],
    });
    for (const manager of [carolManager, daveManager]) {
      ctx.giveE2eKeys(manager, {
        group: [{ groupId: GROUP, scope: 'g', keyNumber: 1, key: groupKey }],
      });
    }
    ctx.exchangeSubscriptions(aliceManager, carolManager);
    ctx.exchangeSubscriptions(aliceManager, daveManager);
    ctx.exchangeSubscriptions(carolManager, daveManager);
    await ctx.settle(500);

    const adminsOnly = (eventId, text) => {
      const sequence = aliceManager.db.reserveAuthorSequence(
        GROUP,
        alice.address,
        'a'
      );
      return ctx.signEvent(alice, ctx.chat, {
        eventId,
        groupId: GROUP,
        authorStreamId: sequence.authorStreamId,
        authorSeq: sequence.authorSeq,
        timestamp: Date.now(),
        seal: {
          scope: 'a',
          key: adminKey,
          keyNumber: 1,
          plaintext: JSON.stringify({ messageText: text }),
        },
      });
    };

    const first = adminsOnly('admin-sync-1', 'before the promotion');
    const adminStream = first.authorStreamId;
    const sharedState = (digest) =>
      JSON.stringify([
        digest?.authorTreeRoot,
        digest?.authorTreeCount,
        digest?.eventHash,
        digest?.latest,
        digest?.channelHeadsHash,
        digest?.metadataSnapshotHash,
      ]);
    const baseline = sharedState(
      (await aliceManager.buildGroupStateDigestWire(GROUP))?.d
    );
    const beforeFirst = router.received.length;

    await ctx.check(
      "an admins-only message sends nothing to members' Hubs",
      async () => {
        const result = await aliceManager.publishEvent(first);
        if (result?.ok !== true) throw new Error(JSON.stringify(result));
        await ctx.settle(3_000);
        for (const [identity, manager] of [
          [carol, carolManager],
          [dave, daveManager],
        ]) {
          if (manager.db.hasEvent(first.eventId)) {
            throw new Error(`${identity.label} stored it`);
          }
          const named = [
            ...wiresTo(router, identity, beforeFirst, first.eventId),
            ...wiresTo(router, identity, beforeFirst, adminStream),
          ];
          if (named.length) {
            throw new Error(
              `${identity.label} got ${named.map((item) => item.kind)}`
            );
          }
          const fromAlice = wiresTo(router, identity, beforeFirst).filter(
            (item) => item.from === alice.presence
          );
          const notices = fromAlice.filter((item) =>
            ['event_notice_v3', 'admin_notice_v1', 'admin_digest_v1'].includes(
              item.kind
            )
          );
          if (notices.length) {
            throw new Error(
              `${identity.label} got ${notices.map((item) => item.kind)}`
            );
          }
          const changed = fromAlice.filter(
            (item) =>
              item.kind === 'group_state_digest_v3' &&
              sharedState(item.wire?.d) !== baseline
          );
          if (changed.length) {
            throw new Error(
              `${identity.label} got a changed digest ${sharedState(changed[0].wire?.d)} vs ${baseline}`
            );
          }
        }
        const after = sharedState(
          (await aliceManager.buildGroupStateDigestWire(GROUP))?.d
        );
        if (after !== baseline) {
          throw new Error(`alice's digest moved: ${after} vs ${baseline}`);
        }
        const shared = JSON.stringify(
          aliceManager.db.getAuthorSequenceHeadsFor(GROUP, 'shared')
        );
        if (shared.includes(adminStream)) {
          throw new Error('the admin stream is in the shared tree');
        }
        return 'no wire names it; no digest after it';
      }
    );

    await ctx.check(
      'a member made an admin catches up on the earlier admins-only message',
      async () => {
        admins.add(carol.address);
        // Core's earlier answer has expired on Alice's Hub.
        aliceManager.groupAdminValidationCache.clear();
        ctx.giveE2eKeys(carolManager, {
          group: [
            { groupId: GROUP, scope: 'g', keyNumber: 1, key: groupKey },
            { groupId: GROUP, scope: 'a', keyNumber: 1, key: adminKey },
          ],
        });
        carolManager.setLocalGroupMemberships([
          {
            groupId: GROUP,
            localAddress: carol.address,
            isAdmin: true,
            adminStatusAuthoritative: true,
          },
        ]);
        const arrived = await waitFor(ctx, () =>
          carolManager.db.hasEvent(first.eventId)
        );
        if (!arrived) {
          throw new Error(
            `not arrived (admin digests ${router.received.filter((item) => item.kind === 'admin_digest_v1').length})`
          );
        }
        const shown = carolManager.eventForRenderer(
          carolManager.db.getEvent(first.eventId)
        );
        if (
          shown?.payloadState !== 'opened' ||
          shown.openedPayload !== '{"messageText":"before the promotion"}'
        ) {
          throw new Error(`carol: ${shown?.payloadState}`);
        }
        if (daveManager.db.hasEvent(first.eventId)) {
          throw new Error('dave stored it');
        }
        return 'opened at carol, nothing at dave';
      }
    );

    await ctx.check(
      'an admin no more gets no later admins-only message',
      async () => {
        admins.delete(carol.address);
        aliceManager.groupAdminValidationCache.clear();
        carolManager.groupAdminValidationCache.clear();
        carolManager.setLocalGroupMemberships([
          {
            groupId: GROUP,
            localAddress: carol.address,
            isAdmin: false,
            adminStatusAuthoritative: true,
          },
        ]);
        await ctx.settle(500);
        const mark = router.received.length;
        const second = adminsOnly('admin-sync-2', 'after the demotion');
        const result = await aliceManager.publishEvent(second);
        if (result?.ok !== true) throw new Error(JSON.stringify(result));
        // A group digest exchange, as the Hubs keep up with each other.
        ctx.exchangeSubscriptions(aliceManager, carolManager);
        await ctx.settle(4_000);
        if (carolManager.db.hasEvent(second.eventId)) {
          throw new Error('carol stored it');
        }
        const named = wiresTo(router, carol, mark, second.eventId);
        if (named.length) {
          throw new Error(`carol got ${named.map((item) => item.kind)}`);
        }
        const fromCarol = router.received
          .slice(mark)
          .filter(
            (item) =>
              item.from === carol.presence && item.kind === 'admin_digest_v1'
          );
        if (fromCarol.length) throw new Error('carol still sends digests');
        return 'nothing reached carol';
      }
    );
  },
};
