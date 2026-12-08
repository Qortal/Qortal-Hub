/**
 * The key notice (`gkey`) with a real older Hub on the route:
 *
 *     member — oldHub — admin
 *
 * `oldHub` runs the build `QCHAT_LEGACY_BUILD` names (Hub 3.0.3's): it is a
 * member's Hub and next on the admin's route to `member`. Without that
 * variable the scenario is skipped.
 *
 * What it proves: an older Hub takes the notice without throwing and without
 * passing it on, and the member behind it still gets the notice through its
 * account lease.
 */

import {
  connect,
  GROUP_ID,
  makeHubFactory,
  nextHops,
  noticeFor,
  sentBy,
  waitUntil,
} from './group-key-notice-support.mjs';

export default {
  name: 'group-key-notice-legacy-relay',
  delivery: 'direct',
  needsLegacyBuild: true,
  timeoutMs: 60_000,

  async run(ctx) {
    const failures = [];
    const onFailure = (error) => failures.push(String(error?.stack || error));
    process.on('uncaughtException', onFailure);
    process.on('unhandledRejection', onFailure);
    ctx.onCleanup(() => {
      process.off('uncaughtException', onFailure);
      process.off('unhandledRejection', onFailure);
    });

    const router = ctx.createRouter();
    const core = { members: new Set(), admins: new Set() };
    const makeHub = makeHubFactory(ctx, router, core);

    const adminIdentity = ctx.makeIdentity({ label: 'admin' });
    const memberIdentity = ctx.makeIdentity({ label: 'member' });
    const oldIdentity = ctx.makeIdentity({
      label: 'oldHub',
      build: ctx.legacyBuild,
    });
    for (const identity of [adminIdentity, memberIdentity, oldIdentity]) {
      core.members.add(identity.address);
    }
    core.admins.add(adminIdentity.address);
    router.link(memberIdentity, oldIdentity);
    router.link(oldIdentity, adminIdentity);

    let leases = [memberIdentity];
    const admin = makeHub('admin', {
      identity: adminIdentity,
      canSign: true,
      leases: () => leases,
    });
    const oldHub = makeHub('oldHub', {
      identity: oldIdentity,
      build: ctx.legacyBuild,
    });
    const member = makeHub('member', { identity: memberIdentity });
    /** Copies the admin's Hub sent straight to the member's Hub (by lease). */
    const sentStraightToMember = () =>
      router.received.filter(
        (entry) =>
          entry.from === adminIdentity.presence &&
          entry.to === memberIdentity.presence &&
          entry.kind === 'gkey'
      ).length;

    connect(ctx, member, oldHub);
    connect(ctx, oldHub, admin);
    await ctx.settle(400);

    await ctx.check('the older Hub runs the older build', () => {
      if (oldHub.manager.scenarioBuild !== ctx.legacyBuild) {
        throw new Error('oldHub was not made from QCHAT_LEGACY_BUILD');
      }
      if (typeof oldHub.manager.sendGroupKeyNotice === 'function') {
        throw new Error('QCHAT_LEGACY_BUILD already knows key notices');
      }
      return ctx.legacyBuild.dir;
    });

    await ctx.check("the admin's route to the group goes through it", () => {
      const hops = nextHops(admin);
      if (hops.join(',') !== oldIdentity.presence) {
        throw new Error(`next hops ${hops.join(',')}`);
      }
      return 'oldHub';
    });

    await ctx.check(
      'the older Hub takes the notice without throwing or passing it on',
      async () => {
        const result = await admin.manager.sendGroupKeyNotice(noticeFor(3));
        if (!result?.ok) throw new Error(JSON.stringify(result));
        const arrived = await waitUntil(() =>
          router.received.some(
            (entry) =>
              entry.to === oldIdentity.presence && entry.kind === 'gkey'
          )
        );
        if (!arrived) throw new Error('the route skipped the older Hub');
        await ctx.settle(500);
        // Handed straight to it too: a kind it doesn't know is dropped.
        const wire = {
          t: 'RCHAT',
          k: 'gkey',
          g: GROUP_ID,
          w: { s: 'g', kn: 3, kf: '0'.repeat(16), mc: 1, y: 'n', n: 1 },
        };
        oldHub.manager.handleWire(wire, adminIdentity.presence);
        await ctx.settle(200);
        if (failures.length) throw new Error(failures.join('\n'));
        if (sentBy(router, oldHub, 'gkey').length !== 0) {
          throw new Error('the older Hub passed it on');
        }
        return `direct ${result.direct}`;
      }
    );

    await ctx.check(
      'the member behind it gets the notice by its lease',
      async () => {
        const reached = await waitUntil(() => member.notices.length === 1);
        if (!reached) throw new Error('member not reached');
        if (member.notices[0].keyNumber !== 3) {
          throw new Error(JSON.stringify(member.notices[0]));
        }
        if (sentStraightToMember() === 0) throw new Error('not by its lease');
        return 'by lease';
      }
    );

    await ctx.check(
      'without the lease the notice stops at the older Hub',
      async () => {
        leases = [];
        const straightBefore = sentStraightToMember();
        const result = await admin.manager.sendGroupKeyNotice(noticeFor(4));
        if (!result?.ok) throw new Error(JSON.stringify(result));
        await ctx.settle(800);
        if (sentStraightToMember() !== straightBefore) {
          throw new Error('a copy went straight to the member');
        }
        if (member.notices.length !== 1) throw new Error('member reached');
        if (failures.length) throw new Error(failures.join('\n'));
        return 'stopped';
      }
    );
  },
};
