/**
 * Manager construction and event delivery for scenarios.
 *
 * `makeManager` builds a real `ReticulumChatManager` over the real compiled
 * output with an injected bridge, clock and validators. `deliverEventDirect`
 * hands an already-built event to a manager's receive path without the
 * transport — see design D7.
 */

import { createRequire } from 'node:module';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ELECTRON_DIR, loadBuild, resolveBuild } from './builds.mjs';

const req = createRequire(join(ELECTRON_DIR, 'package.json'));
const defaultBuild = loadBuild();

export const chat = defaultBuild.chat;
export const dbModule = defaultBuild.db;
export const Database = req('better-sqlite3');

export const { ReticulumChatManager } = chat;
export const { RETICULUM_CHAT_DEFAULT_CHANNEL_ID } = dbModule;
export const { hashReticulumChatMentionAddress } = dbModule;

/** A temp directory that the runner removes in teardown. */
export function makeWorkDir(label = 'qchat-scenario') {
  return mkdtempSync(join(tmpdir(), `${label}-`));
}

/**
 * @param {object} options
 * @param {object} options.identity
 * @param {object} options.bridge
 * @param {string} options.dbPath
 * @param {boolean} [options.canSign]
 * @param {(groupId: number, address: string) => Promise<boolean>} [options.validateGroupMember]
 * @param {(groupId: number, addresses: string[]) => Promise<Map<string, boolean> | null>} [options.validateGroupMembers]
 *   Core asked about many accounts at once, as Hub's setup gives it (key
 *   notices pick members' Hubs with it). Builds without it ignore it.
 * @param {(groupId: number, address: string) => Promise<boolean>} [options.validateGroupAdmin]
 * @param {() => number} [options.now]
 * @param {string | object} [options.build] the Hub code to run: a build folder
 *   laid out like `electron/build`, or what `loadBuild` returned (such as
 *   `ctx.legacyBuild`). Default: this checkout's `electron/build`.
 * @param {object} [options.e2eKeys] keys to hand the manager, as
 *   `setE2eKeys` takes them (`{ dm, group }`), for the identity's account. The
 *   identity's address becomes the signed-in account first. Only builds that
 *   open envelopes take keys.
 * @param {object} [options.resourceStore] a file store for the manager (none
 *   by default: such a Hub neither looks up nor serves files)
 * @param {Array<{ address: string, presence: string }> | (() => Array<{ address: string, presence: string }>)} [options.leases]
 *   the account endpoint leases the manager knows (other accounts' Hubs it
 *   can reach by address, as presence gives them): identities or
 *   `{ address, presence }`, or a function returning them. Without it the
 *   manager knows none, as before.
 */
export function makeManager(options) {
  const {
    identity,
    bridge,
    dbPath,
    canSign = false,
    validateGroupMember = async () => true,
    validateGroupMembers,
    validateGroupAdmin = async () => false,
    now = () => Date.now(),
    build,
    e2eKeys,
    leases,
    resourceStore,
  } = options;

  const managerBuild = resolveBuild(build);
  const manager = new managerBuild.ReticulumChatManager({
    dbPath,
    bridge,
    now,
    validateGroupMember,
    ...(validateGroupMembers ? { validateGroupMembers } : {}),
    validateGroupAdmin,
    hasGoodOverlayHealth: () => true,
    getVerifiedReticulumPeers: () => [
      { destinationHash: identity.presence, lastSeen: now() },
    ],
    ...(canSign ? { signLocalFields: identity.signLocalFields } : {}),
    ...(leases ? { getAccountEndpointLeases: leasesFrom(leases, now) } : {}),
    ...(resourceStore ? { resourceStore } : {}),
  });

  // The manager does not expose its identity, and scenarios constantly need to
  // know whose presence hash to announce to. Record it alongside.
  Object.defineProperty(manager, 'scenarioIdentity', {
    value: identity,
    enumerable: false,
    configurable: true,
  });
  Object.defineProperty(manager, 'scenarioBridge', {
    value: bridge,
    enumerable: false,
    configurable: true,
  });
  if (!(manager instanceof managerBuild.ReticulumChatManager)) {
    throw new Error(
      `manager was not made from the build in ${managerBuild.dir}`
    );
  }
  Object.defineProperty(manager, 'scenarioBuild', {
    value: managerBuild,
    enumerable: false,
    configurable: true,
  });
  if (e2eKeys) giveE2eKeys(manager, e2eKeys);

  return manager;
}

/**
 * Account endpoint leases as presence hands them to the manager: fresh,
 * bound to a session, for each `{ address, presence }`.
 */
function leasesFrom(leases, now) {
  return () =>
    (typeof leases === 'function' ? leases() : leases).map((lease) => ({
      address: lease.address,
      destinationHash: lease.presence,
      sessionId: `scenario-${lease.presence}`,
      lastSeen: now(),
      expiresAt: now() + 60_000,
      verification: 'direct-bound',
    }));
}

/**
 * Sign the manager's identity in (its DM address) and hand it keys, as Hub's
 * window does through `reticulumChat:setE2eKeys`. Throws when refused.
 */
export function giveE2eKeys(manager, keys) {
  if (typeof manager.setE2eKeys !== 'function') {
    throw new Error("this build doesn't open envelopes (no setE2eKeys)");
  }
  const address = manager.scenarioIdentity.address;
  if (!manager.localDmAddresses?.has?.(address)) {
    manager.setLocalDmAddresses([address]);
  }
  const result = manager.setE2eKeys({ account: address, ...keys });
  if (!result?.ok) {
    throw new Error(`setE2eKeys refused: ${result?.reason ?? 'unknown'}`);
  }
  return result;
}

/**
 * Join a group and subscribe, so the manager has a local interest route.
 *
 * `localAddress` is not optional in practice: `eventForRenderer` reads
 * `localGroupAddresses.get(groupId)` to decide whether a post mentions the local
 * user, and that map is only populated from memberships that carry an address.
 * Joining with a bare number leaves it empty, so `directMentionAuthorized` is
 * never set and every mention silently resolves to a generic message.
 */
export function joinGroup(manager, groupId, localAddress) {
  joinGroups(manager, [groupId], localAddress);
}

/**
 * Join several groups in one membership call.
 *
 * `setLocalGroupMemberships` **replaces** the membership set, so joining in a loop
 * leaves only the final group and publishes to the earlier ones fail with "Local
 * user is not a member of this group".
 */
export function joinGroups(manager, groupIds, localAddress) {
  manager.setLocalGroupMemberships(
    groupIds.map((groupId) =>
      localAddress
        ? { groupId, localAddress, isPrivate: false, isAdmin: false }
        : groupId
    )
  );
  for (const groupId of groupIds) manager.subscribeGroup(groupId);
}

/**
 * Make two managers aware of each other's group subscriptions. Without this the
 * publish path finds no next hop: it reports success while delivering nothing.
 */
export function exchangeSubscriptions(a, b) {
  a.announceSubscriptionsToPeer(b.scenarioIdentity.presence);
  b.announceSubscriptionsToPeer(a.scenarioIdentity.presence);
}

/** Resolve once `manager` emits an event matching `predicate`, or time out. */
export function waitForEvent(
  manager,
  predicate = () => true,
  timeoutMs = 4000
) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      manager.off('event', handler);
      resolve(null);
    }, timeoutMs);
    function handler(payload) {
      const event = payload?.event ?? payload;
      if (!predicate(event)) return;
      clearTimeout(timer);
      manager.off('event', handler);
      resolve(event);
    }
    manager.on('event', handler);
  });
}

/** Every event id the manager reports in local history for a channel. */
export function historyIds(
  manager,
  groupId,
  channelId = RETICULUM_CHAT_DEFAULT_CHANNEL_ID
) {
  const history = manager.getHistory(groupId, channelId);
  const list = Array.isArray(history) ? history : (history?.events ?? []);
  return list.map((event) => event.eventId);
}

/**
 * Deliver an event to `manager` as though it had already been fetched over the
 * network, skipping the transport.
 *
 * The event *body* never travels as a wire message: publishing sends an
 * `event_notice_v3`, and the body is fetched as a resource. So there is no wire
 * shape that means "here is an event", and emitting a fabricated one would test
 * nothing. This instead runs the same two steps the resource-accept path runs
 * once it has a verified body (`acceptEvent` then `emitGroupEventIfVisible`),
 * which is exactly the boundary the notification and read-state decisions sit
 * behind.
 *
 * Use this for scenarios that assert on what the reader does with an
 * already-received event. Do NOT use it for a scenario that claims to test
 * delivery; those go through the router so the send and receive paths both run.
 *
 * @returns {Promise<boolean>} whether the event was accepted and stored.
 */
export async function deliverEventDirect(manager, event, senderIdentity) {
  const sender = senderIdentity?.presence ?? '0'.repeat(32);
  const accepted = await manager.acceptEvent(event, false);
  if (accepted) {
    manager.noteEventSourcePeer(event.eventId, sender);
    manager.emitGroupEventIfVisible(event);
  }
  return accepted === true;
}

/**
 * Create a channel in a manager's database.
 *
 * `publishEvent` rejects a post to a non-`general` channel that does not exist
 * ("archived or unknown channel"), which is correct but easy to trip over: the
 * shipping app creates channels from signed metadata events before anyone posts
 * in them. Scenarios that publish to a named channel have to seed it the same way
 * a real group would have it.
 */
export function createChannel(manager, groupId, channelId, options = {}) {
  const db = manager.db;
  if (!db || typeof db.upsertChannel !== 'function') {
    throw new Error('createChannel needs a manager with an attached database');
  }
  const now = options.now ?? Date.now();
  db.upsertChannel({
    groupId,
    channelId,
    name: options.name ?? channelId,
    position: options.position ?? 1,
    archived: false,
    writeMode: 'members',
    readMode: 'members',
    writeModeUpdatedAt: now,
    expiryDurationMs: options.expiryDurationMs ?? 0,
    createdBy: options.createdBy ?? '',
    createdAt: now,
    updatedAt: now,
  });
}

/** Let queued microtasks, timers and event delivery settle. */
export function settle(ms = 150) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
