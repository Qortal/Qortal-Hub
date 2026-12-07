/**
 * Shared by `group-message-both-ways` and `legacy-hub-group-message`: two Hubs
 * in one group each publish a message, and each must store the other's. The
 * notice, the request and the resource fetch all go through the fake bridge,
 * as in `transport-roundtrip`.
 *
 * Not a scenario: the runner skips files ending in `-support`.
 */

import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

const GROUP = 716;

// The reader waits for a linked event request before it pulls; see
// `transport-roundtrip` for why this window is 16 s.
const PULL_WINDOW_MS = 16_000;

// Longer than one pass of the manager's 2 s local-notify scan, so a second
// emit of the same message would have happened by then.
const NOTIFY_SCAN_MS = 2_500;

async function waitForHistory(ctx, manager, eventId) {
  const deadline = Date.now() + PULL_WINDOW_MS;
  let ids = ctx.historyIds(manager, GROUP);
  while (!ids.includes(eventId) && Date.now() < deadline) {
    await ctx.settle(250);
    ids = ctx.historyIds(manager, GROUP);
  }
  return ids;
}

/** How often `manager` emitted each event id to the renderer. */
function countEmits(ctx, manager) {
  const counts = new Map();
  const onEvent = (payload) => {
    const eventId = payload?.event?.eventId;
    if (eventId) counts.set(eventId, (counts.get(eventId) ?? 0) + 1);
  };
  manager.on('event', onEvent);
  ctx.onCleanup(() => manager.off('event', onEvent));
  return counts;
}

/**
 * Each Hub keeps its database in a folder of its own, as two real Hubs do.
 * The manager keeps its local-notify and temp-blob folders beside the
 * database, and the notify folder wakes a second manager sharing that
 * database: in one folder, each Hub would take the other's notify files as
 * its own and show the other's message a second time.
 */
function dbPathFor(ctx, label) {
  const dir = join(ctx.workDir, label);
  mkdirSync(dir, { recursive: true });
  return join(dir, 'chat.db');
}

/**
 * @param {object} ctx the runner's context
 * @param {object} [options]
 * @param {object} [options.bobBuild] the build Bob runs and signs with (what
 *   `loadBuild` returned); default this checkout's
 * @param {(hubs: { alice: object, bob: object, aliceManager: object,
 *   bobManager: object }) => Promise<void>} [options.checkManagers] extra
 *   checks once both managers exist
 */
export async function runGroupMessageBothWays(ctx, options = {}) {
  const { bobBuild, checkManagers } = options;

  const alice = ctx.makeIdentity({ label: 'alice' });
  const bob = ctx.makeIdentity({ label: 'bob', build: bobBuild });
  const router = ctx.createRouter();

  const aliceBridge = router.register(alice);
  const bobBridge = router.register(bob);
  ctx.checkBridgeContract(aliceBridge);
  ctx.checkBridgeContract(bobBridge);

  const aliceManager = ctx.makeManager({
    identity: alice,
    bridge: aliceBridge,
    dbPath: dbPathFor(ctx, 'alice'),
    canSign: true,
  });
  const bobManager = ctx.makeManager({
    identity: bob,
    bridge: bobBridge,
    dbPath: dbPathFor(ctx, 'bob'),
    canSign: true,
    build: bobBuild,
  });
  ctx.onCleanup(() => {
    try {
      aliceManager.close();
    } catch {}
    try {
      bobManager.close();
    } catch {}
  });

  if (checkManagers) {
    await checkManagers({ alice, bob, aliceManager, bobManager });
  }
  const aliceEmits = countEmits(ctx, aliceManager);
  const bobEmits = countEmits(ctx, bobManager);

  router.attachManager(alice, aliceManager);
  router.attachManager(bob, bobManager);

  ctx.joinGroup(aliceManager, GROUP);
  ctx.joinGroup(bobManager, GROUP);
  ctx.exchangeSubscriptions(aliceManager, bobManager);
  await ctx.settle(300);

  const fromAlice = ctx.signEvent(alice, ctx.chat, { groupId: GROUP });
  // Bob's event is hashed and signed with his own build's helpers.
  const fromBob = ctx.signEvent(bob, bobManager.scenarioBuild.chat, {
    groupId: GROUP,
  });

  await ctx.check('alice publishes, and bob stores it', async () => {
    const result = await aliceManager.publishEvent(fromAlice);
    if (result?.ok !== true) throw new Error(JSON.stringify(result));
    const ids = await waitForHistory(ctx, bobManager, fromAlice.eventId);
    if (!ids.includes(fromAlice.eventId)) {
      throw new Error(
        `bob stored: ${ids.join(',') || 'none'} (offers=${router.stats.resourceOffers}, received=${router.stats.resourceReceived})`
      );
    }
    return fromAlice.eventId;
  });

  await ctx.check('bob publishes, and alice stores it', async () => {
    const result = await bobManager.publishEvent(fromBob);
    if (result?.ok !== true) throw new Error(JSON.stringify(result));
    const ids = await waitForHistory(ctx, aliceManager, fromBob.eventId);
    if (!ids.includes(fromBob.eventId)) {
      throw new Error(
        `alice stored: ${ids.join(',') || 'none'} (offers=${router.stats.resourceOffers}, received=${router.stats.resourceReceived})`
      );
    }
    return fromBob.eventId;
  });

  await ctx.settle(NOTIFY_SCAN_MS);

  // Only this checkout's Hubs are held to "once": Hub 3.0.3 shows a message it
  // fetched a second time through its own notify file, which later Hubs mark
  // as seen when they write it.
  const bobIsCurrent = bobManager.scenarioBuild === aliceManager.scenarioBuild;
  await ctx.check(
    bobIsCurrent
      ? "each shows the other's message once"
      : "alice shows bob's message once",
    () => {
      const aliceShows = aliceEmits.get(fromBob.eventId) ?? 0;
      const bobShows = bobEmits.get(fromAlice.eventId) ?? 0;
      if (aliceShows !== 1 || (bobIsCurrent && bobShows !== 1)) {
        throw new Error(
          `alice showed bob's message ${aliceShows} times, bob showed alice's ${bobShows} times`
        );
      }
    }
  );
}
