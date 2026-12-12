/**
 * Shared set-up for the key notice scenarios (`gkey`): Hubs, their accounts,
 * Core's answers, overlay links and group subscriptions.
 *
 * Core is modelled by two lists every Hub asks: the group's members and its
 * admins. A Hub may be given its own admin check instead (a modified Hub that
 * believes its account is an admin).
 */

export const GROUP_ID = 7400;

const NOTICE = {
  groupId: GROUP_ID,
  scope: 'g',
  fingerprint: '0123456789abcdef',
  memberCount: 4,
  kind: 'n',
};

/** A notice for key `keyNumber`, as Hub's window asks main to send it. */
export function noticeFor(keyNumber, overrides = {}) {
  return { ...NOTICE, keyNumber, ...overrides };
}

/**
 * @param {object} ctx the scenario context
 * @param {object} core `{ members: Set<string>, admins: Set<string> }`
 */
export function makeHubFactory(ctx, router, core) {
  const hubs = [];
  ctx.onCleanup(() => {
    for (const hub of hubs) {
      try {
        hub.manager.close();
      } catch {}
    }
  });
  return function makeHub(label, options = {}) {
    const identity =
      options.identity ??
      ctx.makeIdentity({
        label,
        ...(options.build ? { build: options.build } : {}),
      });
    router.register(identity, { dropsKinds: options.dropsKinds ?? [] });
    const notices = [];
    const manager = ctx.makeManager({
      identity,
      bridge: router.bridgeFor(identity),
      dbPath: `${ctx.workDir}/${label}.db`,
      canSign: options.canSign === true,
      build: options.build,
      validateGroupMember: async (_groupId, address) =>
        core.members.has(address),
      validateGroupMembers: async (_groupId, addresses) =>
        new Map(
          addresses.map((address) => [address, core.members.has(address)])
        ),
      validateGroupAdmin:
        options.validateGroupAdmin ??
        (async (_groupId, address) => core.admins.has(address)),
      ...(options.leases ? { leases: options.leases } : {}),
    });
    router.attachManager(identity, manager);
    manager.setLocalDmAddresses?.([identity.address]);
    if (options.member !== false) {
      manager.setLocalGroupMemberships([
        {
          groupId: GROUP_ID,
          isPrivate: true,
          isAdmin: core.admins.has(identity.address),
          adminStatusAuthoritative: true,
          localAddress: identity.address,
        },
      ]);
      manager.subscribeGroup(GROUP_ID);
    }
    manager.on('groupKeyNotice', (notice) => notices.push(notice));
    const hub = { label, identity, manager, notices };
    hubs.push(hub);
    return hub;
  };
}

/**
 * Lets two linked Hubs exchange subscriptions. Link their identities with
 * `router.link` before the Hubs are made: a Hub subscribing before any link
 * exists reaches every Hub.
 */
export function connect(ctx, a, b) {
  ctx.exchangeSubscriptions(a.manager, b.manager);
}

/** Waits until `predicate()` holds, up to `timeoutMs`; returns whether it did. */
export async function waitUntil(predicate, timeoutMs = 4_000) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return predicate();
}

/** The Hubs next on `hub`'s routes for the group (presence hashes). */
export function nextHops(hub) {
  return hub.manager.getGroupInterestNextHops(GROUP_ID, []);
}

/** Wires of `kind` a Hub sent on (by presence hash), from the router's log. */
export function sentBy(router, hub, kind) {
  return router.received.filter(
    (entry) => entry.from === hub.identity.presence && entry.kind === kind
  );
}
