/**
 * Admins' channels and members' Hubs, real SQLite, admin Bob's Hub and
 * member Carol's Hub.
 *
 * An admins channel made the old way (plain settings, readMode admins:
 * before the group encrypted, or by an admin on 3.0.x or GO) whose settings
 * an updated admin later changes in a group that encrypts (a rename, sealed
 * with the admin key, so admins' Hubs flag it admins-only). Members' Hubs
 * hold its plain settings and read it as an admins' channel. The admin's
 * Hub must still build the member's channel heads and digest window, by the
 * digest worker and on main's thread: the channel and its plain admins' talk
 * stay out of both.
 */

import { join } from 'node:path';
import { createRequire } from 'node:module';
import { ELECTRON_DIR } from '../builds.mjs';

const GROUP = 7337;
const req = createRequire(join(ELECTRON_DIR, 'package.json'));
const ALICE_SHARED = 'e'.repeat(32);
const ALICE_ADMIN = 'a'.repeat(32);

function key(fill) {
  const bytes = new Uint8Array(32).fill(fill);
  bytes[0] = 1;
  return bytes;
}

export default {
  name: 'e2e-admin-channel-old-way',
  delivery: 'direct',
  timeoutMs: 120_000,

  async run(ctx) {
    const { buildGroupDigestState } = req(
      './build/src/reticulum-chat.worker.js'
    );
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
    const stateOf = (dbPath, manager) => {
      manager.invalidateGroupDigestSnapshot(GROUP);
      manager.invalidateStateHeadsCache(GROUP);
      const state = buildGroupDigestState(dbPath, GROUP);
      return {
        heads: state.channelHash,
        headChannels: state.channelHeads.map((head) => head.channelId),
        window: state.snapshot.digestHash,
        latest: JSON.stringify(state.snapshot.latest),
        mainHeads: manager
          .buildChannelHeads(GROUP)
          .map((head) => head.channelId),
        mainWindow: manager
          .getGroupDigestEvents(GROUP)
          .map((event) => event.eventId),
      };
    };
    const sameAsMember = () => {
      const onAdmin = stateOf(paths.bob, bobManager);
      const onMember = stateOf(paths.carol, carolManager);
      const differ = Object.keys(onAdmin).filter(
        (field) =>
          JSON.stringify(onAdmin[field]) !== JSON.stringify(onMember[field])
      );
      if (differ.length) {
        throw new Error(
          `differ: ${differ
            .map(
              (field) =>
                `${field} admin=${JSON.stringify(onAdmin[field])} member=${JSON.stringify(onMember[field])}`
            )
            .join('; ')}`
        );
      }
      if (onAdmin.headChannels.includes('ch-old')) {
        throw new Error('ch-old is in the heads');
      }
      if (onAdmin.mainWindow.includes('old-admins-talk')) {
        throw new Error("its admins' talk is in the window");
      }
      return `heads ${onAdmin.heads.slice(0, 12)}, channels ${onAdmin.headChannels.join(',')}`;
    };

    const oldSettings = {
      channelId: 'ch-old',
      name: 'Admins',
      position: 1,
      readMode: 'admins',
      writeMode: 'admins',
    };
    const oldCreate = plain(
      {
        eventId: 'old-create',
        channelId: 'ch-old',
        eventType: 'channel_create',
        timestamp: base,
      },
      JSON.stringify(oldSettings)
    );
    const membersTalk = sealed(
      { eventId: 'members-general', timestamp: base + 1_000 },
      'g',
      '{"messageText":"hello all"}'
    );
    const adminsTalk = plain(
      {
        eventId: 'old-admins-talk',
        channelId: 'ch-old',
        timestamp: base + 2_000,
      },
      '{"messageText":"plain admins talk"}'
    );
    // Members' Hubs hold its plain settings (as on develop), never its talk.
    await deliver([bobManager, carolManager], [oldCreate, membersTalk]);
    await deliver([bobManager], [adminsTalk]);
    await ctx.check(
      'before the sealed rename: the same heads and digest window',
      () => sameAsMember()
    );
    const renamed = sealed(
      {
        eventId: 'old-renamed',
        channelId: 'ch-old',
        eventType: 'channel_update',
        timestamp: base + 3_000,
      },
      'a',
      JSON.stringify({ ...oldSettings, name: 'Board' })
    );
    await deliver([bobManager], [renamed]);
    await ctx.check(
      "an admin's sealed rename of it: the admin's Hub sees it admins-only",
      () => {
        if (!bobManager.db.isE2eChannelAdminOnly(GROUP, 'ch-old')) {
          throw new Error('not flagged');
        }
        return 'flagged';
      }
    );
    await ctx.check(
      "after it: the admin's Hub still builds the member's heads and digest window",
      () => sameAsMember()
    );
  },
};
