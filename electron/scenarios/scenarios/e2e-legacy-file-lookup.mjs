/**
 * A file lookup with hop limit 0 on an older Hub (QCHAT_LEGACY_BUILD, e.g.
 * 3.0.3).
 *
 * The lookup for a file of a message only admins read goes straight to
 * admins' Hubs, signed with hop limit 0 (`m: 0`) so nobody passes it on.
 * Alice runs this checkout's Hub; Bob, an admin, runs the older one; Carol
 * is a member, an overlay neighbour of both. Alice's lookups are handed to
 * Bob's Hub through the fake bridge.
 *
 * What it proves: the older Hub takes the hop-limit-0 lookup as valid (it
 * keeps its answer route, which it does only after checking the signature)
 * and passes nothing on, while a lookup with the usual hop limit it passes
 * on to Carol. Without QCHAT_LEGACY_BUILD it is skipped.
 */

import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

const GROUP = 7251;
const WAIT_MS = 10_000;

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

function fileOf(text) {
  const bytes = Buffer.from(text);
  return {
    fileHash: createHash('sha256').update(bytes).digest('hex'),
    sizeBytes: bytes.length,
  };
}

export default {
  name: 'e2e-legacy-file-lookup',
  delivery: 'direct',
  needsLegacyBuild: true,
  timeoutMs: 60_000,

  async run(ctx) {
    const alice = ctx.makeIdentity({ label: 'alice-admin' });
    const bob = ctx.makeIdentity({
      label: 'bob-legacy-admin',
      build: ctx.legacyBuild,
    });
    const carol = ctx.makeIdentity({ label: 'carol-member' });
    const admins = new Set([alice.address, bob.address]);
    const router = ctx.createRouter();
    const make = (identity, build) => {
      const manager = ctx.makeManager({
        identity,
        bridge: router.register(identity),
        dbPath: dbPathFor(ctx, identity.label),
        canSign: true,
        validateGroupAdmin: async (_groupId, address) => admins.has(address),
        ...(build ? { build } : {}),
      });
      router.attachManager(identity, manager);
      manager.setLocalGroupMemberships([
        {
          groupId: GROUP,
          localAddress: identity.address,
          isAdmin: admins.has(identity.address),
        },
      ]);
      manager.subscribeGroup(GROUP);
      return manager;
    };
    const aliceManager = make(alice);
    const bobManager = make(bob, ctx.legacyBuild);
    const carolManager = make(carol);
    ctx.onCleanup(() => {
      for (const manager of [aliceManager, bobManager, carolManager]) {
        try {
          manager.close();
        } catch {}
      }
    });
    await ctx.settle(300);

    const passedOnByBob = (fileHash) =>
      router.received.filter(
        (item) =>
          item.kind === 'rf' &&
          item.from === bob.presence &&
          item.wire?.f === fileHash
      );

    await ctx.check(
      'the older Hub takes a lookup with hop limit 0 and passes nothing on',
      async () => {
        const file = fileOf('board minutes');
        const wire = await aliceManager.buildSignedResourceFindWire(
          GROUP,
          file,
          0
        );
        if (!wire || wire.m !== 0) {
          throw new Error(`no hop-limit-0 lookup: ${JSON.stringify(wire)}`);
        }
        router.deliverTo(bob, wire, alice);
        const taken = await waitFor(ctx, () =>
          Boolean(bobManager.resourceFindRoutes?.has(wire.q))
        );
        if (!taken) throw new Error('the older Hub refused the lookup');
        await ctx.settle(1_000);
        const passedOn = passedOnByBob(file.fileHash);
        if (passedOn.length > 0) {
          throw new Error(
            `passed on to ${passedOn.map((item) => item.to).join(', ')}`
          );
        }
        return 'taken, not passed on';
      }
    );

    await ctx.check(
      'a lookup with the usual hop limit it passes on to a member',
      async () => {
        const file = fileOf('lunch menu');
        const wire = await aliceManager.buildSignedResourceFindWire(
          GROUP,
          file
        );
        if (!wire || wire.m !== undefined) {
          throw new Error(`unexpected lookup: ${JSON.stringify(wire)}`);
        }
        router.deliverTo(bob, wire, alice);
        const passedOn = await waitFor(ctx, () =>
          passedOnByBob(file.fileHash).some(
            (item) => item.to === carol.presence && item.wire.h === 1
          )
        );
        if (!passedOn) throw new Error('not passed on to the member');
        return 'passed on';
      }
    );
  },
};
