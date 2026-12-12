/**
 * The key notice (`gkey`) across a small overlay:
 *
 *     member1 — oldRelay — admin — relay — member2
 *
 * `oldRelay` is a member's Hub that drops kinds it doesn't know, as Hubs on
 * 3.0.x do; `relay` is a Hub whose account isn't in the group. The admin's Hub
 * sends the notice along the group's routes and straight to members' Hubs by
 * their account leases.
 *
 * What it proves: a notice reaches members through a relay that checks it
 * with Core, stops at an older Hub on the route, still reaches the member
 * behind that Hub by its lease, and a notice from someone Core doesn't list as
 * an admin is neither acted on nor passed on.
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
  name: 'group-key-notice',
  delivery: 'direct',
  timeoutMs: 60_000,

  async run(ctx) {
    const router = ctx.createRouter();
    const core = { members: new Set(), admins: new Set() };
    const makeHub = makeHubFactory(ctx, router, core);

    const adminIdentity = ctx.makeIdentity({ label: 'admin' });
    const member1Identity = ctx.makeIdentity({ label: 'member1' });
    const member2Identity = ctx.makeIdentity({ label: 'member2' });
    const oldRelayIdentity = ctx.makeIdentity({ label: 'oldRelay' });
    for (const identity of [
      adminIdentity,
      member1Identity,
      member2Identity,
      oldRelayIdentity,
    ]) {
      core.members.add(identity.address);
    }
    core.admins.add(adminIdentity.address);

    const relayIdentity = ctx.makeIdentity({ label: 'relay' });
    for (const [a, b] of [
      [member1Identity, oldRelayIdentity],
      [oldRelayIdentity, adminIdentity],
      [member2Identity, relayIdentity],
      [relayIdentity, adminIdentity],
    ]) {
      router.link(a, b);
    }

    let adminLeases = [member1Identity, member2Identity];
    const admin = makeHub('admin', {
      identity: adminIdentity,
      canSign: true,
      leases: () => adminLeases,
    });
    const oldRelay = makeHub('oldRelay', {
      identity: oldRelayIdentity,
      dropsKinds: ['gkey'],
    });
    const member1 = makeHub('member1', { identity: member1Identity });
    const relay = makeHub('relay', { identity: relayIdentity, member: false });
    // member2's own Hub believes its account is an admin (a modified Hub);
    // everyone else asks Core.
    const member2 = makeHub('member2', {
      identity: member2Identity,
      canSign: true,
      validateGroupAdmin: async () => true,
      leases: [adminIdentity, member1Identity],
    });

    /** Copies the admin's Hub sent straight to members' Hubs (by lease). */
    const sentStraightToMembers = () =>
      router.received.filter(
        (entry) =>
          entry.from === adminIdentity.presence &&
          entry.kind === 'gkey' &&
          [member1Identity.presence, member2Identity.presence].includes(
            entry.to
          )
      ).length;

    connect(ctx, member1, oldRelay);
    connect(ctx, oldRelay, admin);
    connect(ctx, member2, relay);
    connect(ctx, relay, admin);
    await ctx.settle(400);

    await ctx.check('the admin has routes through both relays only', () => {
      const hops = [...nextHops(admin)].sort();
      const expected = [oldRelay, relay]
        .map((hub) => hub.identity.presence)
        .sort();
      if (hops.join(',') !== expected.join(',')) {
        throw new Error(`next hops ${hops.join(',')}`);
      }
      return 'oldRelay, relay';
    });

    await ctx.check(
      'a notice reaches both members, the one behind the older Hub by its lease',
      async () => {
        const result = await admin.manager.sendGroupKeyNotice(noticeFor(5));
        if (!result?.ok) throw new Error(JSON.stringify(result));
        const reached = await waitUntil(
          () => member1.notices.length === 1 && member2.notices.length === 1
        );
        if (!reached) {
          throw new Error(
            `member1 ${member1.notices.length}, member2 ${member2.notices.length}`
          );
        }
        for (const hub of [member1, member2]) {
          const notice = hub.notices[0];
          if (
            notice.groupId !== GROUP_ID ||
            notice.keyNumber !== 5 ||
            notice.signer !== adminIdentity.address
          ) {
            throw new Error(`${hub.label} got ${JSON.stringify(notice)}`);
          }
        }
        await ctx.settle(300);
        if (member1.notices.length !== 1 || member2.notices.length !== 1) {
          throw new Error('a member was told twice');
        }
        const straight = sentStraightToMembers();
        if (straight === 0) throw new Error('nothing went by lease');
        return `${straight} by lease, routed ${result.routed}`;
      }
    );

    await ctx.check('the older Hub dropped it and passed nothing on', () => {
      const atOldRelay = router.received.filter(
        (entry) =>
          entry.to === oldRelay.identity.presence && entry.kind === 'gkey'
      );
      if (atOldRelay.length === 0) throw new Error('the route skipped it');
      if (atOldRelay.some((entry) => !entry.dropped)) {
        throw new Error('the older Hub handled it');
      }
      if (sentBy(router, oldRelay, 'gkey').length !== 0) {
        throw new Error('the older Hub passed it on');
      }
      return `${atOldRelay.length} dropped`;
    });

    await ctx.check(
      'without leases it stops at the older Hub and goes on through the checking relay',
      async () => {
        adminLeases = [];
        const straightBefore = sentStraightToMembers();
        const result = await admin.manager.sendGroupKeyNotice(noticeFor(6));
        if (!result?.ok) throw new Error(JSON.stringify(result));
        const reached = await waitUntil(() => member2.notices.length === 2);
        if (!reached) throw new Error('member2 not reached through the relay');
        await ctx.settle(500);
        if (sentStraightToMembers() !== straightBefore) {
          throw new Error('a copy went straight to a member');
        }
        if (member1.notices.length !== 1) {
          throw new Error('member1 reached through the older Hub');
        }
        if (sentBy(router, relay, 'gkey').length === 0) {
          throw new Error("the relay didn't pass it on");
        }
        if (relay.notices.length !== 0) {
          throw new Error("the relay's own window was told");
        }
        return 'member2 only';
      }
    );

    await ctx.check(
      "a notice from someone Core doesn't list as an admin is ignored and not passed on",
      async () => {
        const relayForwardsBefore = sentBy(router, relay, 'gkey').length;
        const result = await member2.manager.sendGroupKeyNotice(
          noticeFor(9, { fingerprint: 'fedcba9876543210' })
        );
        if (!result?.ok) throw new Error(JSON.stringify(result));
        const arrived = await waitUntil(
          () =>
            router.received.filter(
              (entry) =>
                entry.from === member2.identity.presence &&
                entry.kind === 'gkey'
            ).length >= 2
        );
        if (!arrived) throw new Error("member2's notice didn't go out");
        await ctx.settle(800);
        for (const hub of [admin, member1, relay]) {
          if (hub.notices.some((notice) => notice.keyNumber === 9)) {
            throw new Error(`${hub.label} acted on it`);
          }
        }
        if (sentBy(router, relay, 'gkey').length !== relayForwardsBefore) {
          throw new Error('the relay passed it on');
        }
        return 'ignored everywhere';
      }
    );
  },
};
