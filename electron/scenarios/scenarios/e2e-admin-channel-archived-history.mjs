/**
 * A members channel made admins-only, real SQLite, admin Bob's Hub and
 * member Carol's Hub.
 *
 * Two members channels hold the same history: a plain message from before
 * the group encrypted and one sealed with the group key, then an archive
 * sealed with the group key. ch-made was then made admins-only as the
 * window does it (a restore and the admins-only settings, sealed with the
 * admin key, on admins' Hubs only); ch-arch stays archived. Members see
 * both archived, and their own Hubs serve both messages of each. Asked as
 * the member, the admin's Hub serves the channel made admins-only as it
 * serves the archived one, so the two can't be told apart.
 */

import { join } from 'node:path';

const GROUP = 7338;
const ALICE_SHARED = 'e'.repeat(32);
const ALICE_ADMIN = 'a'.repeat(32);

function key(fill) {
  const bytes = new Uint8Array(32).fill(fill);
  bytes[0] = 1;
  return bytes;
}

export default {
  name: 'e2e-admin-channel-archived-history',
  delivery: 'direct',
  timeoutMs: 120_000,

  async run(ctx) {
    const groupKey = key(41);
    const adminKey = key(42);
    const alice = ctx.makeIdentity({ label: 'alice-admin' });
    const bob = ctx.makeIdentity({ label: 'bob-admin' });
    const carol = ctx.makeIdentity({ label: 'carol-member' });
    const admins = new Set([alice.address, bob.address]);
    const validateGroupAdmin = async (_groupId, address) => admins.has(address);
    const router = ctx.createRouter();
    router.register(alice);
    const paths = {
      bob: join(ctx.workDir, 'bob.db'),
      carol: join(ctx.workDir, 'carol.db'),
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
    ctx.onCleanup(() => {
      for (const manager of [bobManager, carolManager]) {
        try {
          manager.close();
        } catch {}
      }
    });
    for (const [manager, identity, isAdmin] of [
      [bobManager, bob, true],
      [carolManager, carol, false],
    ]) {
      manager.setLocalGroupMemberships([
        {
          groupId: GROUP,
          localAddress: identity.address,
          isAdmin,
          adminStatusAuthoritative: true,
        },
      ]);
      manager.subscribeGroup(GROUP);
    }
    const g = { groupId: GROUP, scope: 'g', keyNumber: 1, key: groupKey };
    const a = { groupId: GROUP, scope: 'a', keyNumber: 1, key: adminKey };
    ctx.giveE2eKeys(bobManager, { group: [g, a] });
    ctx.giveE2eKeys(carolManager, { group: [g] });

    const base = Date.now() - 60 * 60_000;
    let shared = 0;
    let adminSeq = 0;
    const plain = (overrides, text) =>
      ctx.signEvent(alice, ctx.chat, {
        groupId: GROUP,
        authorStreamId: ALICE_SHARED,
        authorSeq: ++shared,
        encryptedPayload: text,
        ...overrides,
      });
    const sealed = (overrides, scope, text) =>
      ctx.signEvent(alice, ctx.chat, {
        groupId: GROUP,
        authorStreamId: scope === 'a' ? ALICE_ADMIN : ALICE_SHARED,
        authorSeq: scope === 'a' ? ++adminSeq : ++shared,
        ...overrides,
        seal: {
          scope,
          key: scope === 'a' ? adminKey : groupKey,
          keyNumber: 1,
          plaintext: text,
        },
      });
    const deliver = async (managers, events) => {
      for (const manager of managers) {
        for (const event of events) {
          if (!(await ctx.deliverEventDirect(manager, event, alice))) {
            throw new Error(`not taken: ${event.eventId}`);
          }
        }
        await manager.flushChannelMetadataProjectionForGroup(GROUP);
      }
      await ctx.settle(150);
    };
    const membersSettings = (channelId) =>
      JSON.stringify({
        channelId,
        name: channelId,
        position: 2,
        readMode: 'members',
        writeMode: 'members',
      });
    const history = {};
    let at = base;
    for (const channelId of ['ch-made', 'ch-arch']) {
      history[channelId] = {
        create: plain(
          {
            eventId: `${channelId}-create`,
            channelId,
            eventType: 'channel_create',
            timestamp: (at += 1_000),
          },
          membersSettings(channelId)
        ),
        plain: plain(
          {
            eventId: `${channelId}-plain`,
            channelId,
            timestamp: (at += 1_000),
          },
          '{"messageText":"before the group encrypted"}'
        ),
        sealed: sealed(
          {
            eventId: `${channelId}-sealed`,
            channelId,
            timestamp: (at += 1_000),
          },
          'g',
          '{"messageText":"after"}'
        ),
        archive: sealed(
          {
            eventId: `${channelId}-archive`,
            channelId,
            eventType: 'channel_archive',
            timestamp: (at += 1_000),
          },
          'g',
          JSON.stringify({ channelId })
        ),
      };
      const h = history[channelId];
      await deliver(
        [bobManager, carolManager],
        [h.create, h.plain, h.sealed, h.archive]
      );
    }
    const restore = sealed(
      {
        eventId: 'ch-made-restore',
        channelId: 'ch-made',
        eventType: 'channel_restore',
        timestamp: (at += 1),
      },
      'a',
      JSON.stringify({ channelId: 'ch-made' })
    );
    const adminsOnlySettings = sealed(
      {
        eventId: 'ch-made-admins',
        channelId: 'ch-made',
        eventType: 'channel_update',
        timestamp: (at += 1),
      },
      'a',
      JSON.stringify({
        ...JSON.parse(membersSettings('ch-made')),
        readMode: 'admins',
        writeMode: 'admins',
      })
    );
    await deliver([bobManager], [restore, adminsOnlySettings]);
    const served = async (manager, channelId) =>
      (
        await manager.filterEventsForRequesterReadAccess(
          GROUP,
          [history[channelId].plain, history[channelId].sealed],
          carol.address,
          carol.presence
        )
      ).map((event) => event.eventId);
    await ctx.check(
      'the member sees both channels archived on its own Hub, and its Hub serves both messages of each',
      async () => {
        for (const channelId of ['ch-made', 'ch-arch']) {
          const channel = carolManager.db.getChannel(GROUP, channelId);
          if (!channel?.archived) {
            throw new Error(
              `${channelId} on carol: ${JSON.stringify(channel)}`
            );
          }
          const got = await served(carolManager, channelId);
          if (got.length !== 2) throw new Error(`${channelId}: ${got}`);
        }
        if (!bobManager.db.isE2eChannelAdminOnly(GROUP, 'ch-made')) {
          throw new Error('ch-made not admins-only on bob');
        }
        return 'archived; 2 + 2 served by carol';
      }
    );
    await ctx.check(
      "the admin's Hub serves the member the channel made admins-only as it serves the archived one",
      async () => {
        const archived = await served(bobManager, 'ch-arch');
        const made = await served(bobManager, 'ch-made');
        if (made.length !== archived.length || made.length !== 2) {
          throw new Error(
            `archived channel: ${JSON.stringify(archived)}; channel made admins-only: ${JSON.stringify(made)}`
          );
        }
        return `${made.length} and ${archived.length}`;
      }
    );
  },
};
