/**
 * Shared run of the "admins-only activity is invisible" scenarios
 * (`e2e-admin-invisible`, and `e2e-legacy-admin-invisible` with Hub 3.0.3
 * Hubs added). Every event travels through the fake bridge: notices, pulls,
 * pages and manifests as the shipping app sends them.
 *
 * The cast: Alice and Bob are admins, Carol a member, and Dave a Hub that only
 * relays (no account in the group), linked between Carol and the admins:
 *
 *     Carol — Dave — Alice
 *               \     |
 *                 — Bob
 *
 * (and with an older build: an older member's and an older admin's Hub,
 * linked to Alice).
 *
 * First a baseline of what Carol's Hub holds and says. Then the admins do
 * everything admins-only: a category and a channel only admins see, messages,
 * a reply, a reaction, an edit and a delete there, an Admins-only message with
 * a file in General and its lookup, a rename, archive, restore and reorder of
 * the channel, an admin key notice, typing. Bob gets all of it; Carol's Hub,
 * Dave's relay (and the older Hubs) learn nothing: every baseline value is the
 * same, and no wire or file handed to them names any of it.
 *
 * Then a members channel made admins-only (Carol sees an archive), Carol made
 * an admin (she catches up without a newer event), and an admin no more (she
 * gets nothing new).
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { ELECTRON_DIR } from '../builds.mjs';
import { Database } from '../manager.mjs';

const req = createRequire(join(ELECTRON_DIR, 'package.json'));
const WAIT_MS = 25_000;

function key(fill) {
  const bytes = new Uint8Array(32).fill(fill);
  bytes[0] = 1;
  return bytes;
}

async function waitFor(ctx, test, ms = WAIT_MS) {
  const deadline = Date.now() + ms;
  while (!test() && Date.now() < deadline) await ctx.settle(250);
  return test();
}

/** Every table's row count in a SQLite file, by name. */
function rowCounts(dbPath) {
  const db = new Database(dbPath, { readonly: true });
  try {
    const tables = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
      )
      .all()
      .map((row) => row.name);
    return Object.fromEntries(
      tables.map((table) => [
        table,
        db.prepare(`SELECT COUNT(*) AS n FROM "${table}"`).get().n,
      ])
    );
  } finally {
    db.close();
  }
}

/** Whether a SQLite file holds an event with this ID (any build's schema). */
function holdsEvent(dbPath, eventId) {
  const db = new Database(dbPath, { readonly: true });
  try {
    return (
      db
        .prepare('SELECT 1 FROM reticulum_chat_events WHERE event_id = ?')
        .get(eventId) !== undefined
    );
  } finally {
    db.close();
  }
}

/**
 * @param {object} ctx the scenario context
 * @param {{ group: number, legacyBuild?: object | null }} options
 */
export async function runAdminInvisible(ctx, { group, legacyBuild = null }) {
  const GROUP = group;
  const groupKey = key(61);
  const adminKey = key(62);
  const { ReticulumResourceStore } = req(
    './build/src/reticulum-resource-store.js'
  );

  const alice = ctx.makeIdentity({ label: 'alice-admin' });
  const bob = ctx.makeIdentity({ label: 'bob-admin' });
  const carol = ctx.makeIdentity({ label: 'carol-member' });
  const dave = ctx.makeIdentity({ label: 'dave-relay' });
  const older = legacyBuild
    ? {
        member: ctx.makeIdentity({
          label: 'erin-older-member',
          build: legacyBuild,
        }),
        admin: ctx.makeIdentity({
          label: 'frank-older-admin',
          build: legacyBuild,
        }),
      }
    : null;
  const admins = new Set([alice.address, bob.address]);
  const members = new Set([alice.address, bob.address, carol.address]);
  if (older) {
    admins.add(older.admin.address);
    members.add(older.admin.address);
    members.add(older.member.address);
  }
  const everyone = [alice, bob, carol, dave];
  if (older) everyone.push(older.member, older.admin);

  const router = ctx.createRouter();
  router.link(carol, dave);
  router.link(dave, alice);
  router.link(dave, bob);
  router.link(alice, bob);
  if (older) {
    router.link(older.member, alice);
    router.link(older.admin, alice);
  }

  const paths = new Map();
  const make = (
    identity,
    { build = null, store = true, member = true } = {}
  ) => {
    const dir = join(ctx.workDir, identity.label);
    mkdirSync(dir, { recursive: true });
    const dbPath = join(dir, 'chat.db');
    const resourceStore = store
      ? new ReticulumResourceStore({
          dbPath: join(dir, 'resources.db'),
          rootDir: join(dir, 'resources'),
          tempDir: join(dir, 'tmp'),
        })
      : null;
    paths.set(identity.address, {
      chat: dbPath,
      resources: resourceStore ? join(dir, 'resources.db') : null,
    });
    const manager = ctx.makeManager({
      identity,
      bridge: router.register(identity),
      dbPath,
      canSign: true,
      validateGroupMember: async (_groupId, address) => members.has(address),
      validateGroupAdmin: async (_groupId, address) => admins.has(address),
      leases: () => everyone.filter((other) => other !== identity),
      ...(build ? { build } : {}),
      ...(resourceStore ? { resourceStore } : {}),
    });
    router.attachManager(identity, manager);
    ctx.onCleanup(() => {
      try {
        manager.close();
      } catch {}
      try {
        resourceStore?.close();
      } catch {}
    });
    if (member) {
      manager.setLocalGroupMemberships([
        {
          groupId: GROUP,
          localAddress: identity.address,
          isAdmin: admins.has(identity.address),
          adminStatusAuthoritative: true,
        },
      ]);
      manager.subscribeGroup(GROUP);
    }
    return manager;
  };
  const aliceManager = make(alice);
  const bobManager = make(bob);
  const carolManager = make(carol);
  const daveManager = make(dave, { member: false });
  const olderManagers = older
    ? {
        member: make(older.member, { build: legacyBuild, store: false }),
        admin: make(older.admin, { build: legacyBuild, store: false }),
      }
    : null;
  const groupKeys = [
    { groupId: GROUP, scope: 'g', keyNumber: 1, key: groupKey },
  ];
  const adminKeys = [
    ...groupKeys,
    { groupId: GROUP, scope: 'a', keyNumber: 1, key: adminKey },
  ];
  ctx.giveE2eKeys(aliceManager, { group: adminKeys });
  ctx.giveE2eKeys(bobManager, { group: adminKeys });
  ctx.giveE2eKeys(carolManager, { group: groupKeys });
  ctx.exchangeSubscriptions(aliceManager, bobManager);
  ctx.exchangeSubscriptions(aliceManager, daveManager);
  ctx.exchangeSubscriptions(bobManager, daveManager);
  ctx.exchangeSubscriptions(carolManager, daveManager);
  if (olderManagers) {
    ctx.exchangeSubscriptions(aliceManager, olderManagers.member);
    ctx.exchangeSubscriptions(aliceManager, olderManagers.admin);
  }
  await ctx.settle(500);

  // --- Publishing as Hub's window does --------------------------------------
  const managerOf = new Map([
    [alice.address, aliceManager],
    [bob.address, bobManager],
    [carol.address, carolManager],
  ]);
  // Times as Hub's window gives them: now, each after the one before.
  let clock = 0;
  const tick = () => (clock = Math.max(clock + 1, Date.now()));
  const publish = async (
    author,
    { scope, plaintext, apply = false, timestamp, ...fields }
  ) => {
    const manager = managerOf.get(author.address);
    const sequence = manager.db.reserveAuthorSequence(
      GROUP,
      author.address,
      scope === 'a' ? 'a' : undefined
    );
    const event = ctx.signEvent(author, ctx.chat, {
      groupId: GROUP,
      channelId: 'general',
      ...fields,
      authorStreamId: sequence.authorStreamId,
      authorSeq: sequence.authorSeq,
      timestamp: timestamp ?? tick(),
      seal: {
        scope,
        key: scope === 'a' ? adminKey : groupKey,
        keyNumber: 1,
        plaintext,
      },
    });
    const result = await manager.publishEvent(event);
    if (result?.ok !== true) {
      throw new Error(
        `${author.label}'s ${fields.eventType ?? 'message'}: ${JSON.stringify(result)}`
      );
    }
    if (apply) await manager.applyChannelMetadataEvent(event.eventId);
    return event;
  };
  const channelSettings = (channelId, readMode, extra = {}) =>
    JSON.stringify({
      channelId,
      name: channelId,
      position: 1,
      readMode,
      writeMode: readMode,
      expiryDurationMs: 0,
      ...extra,
    });

  // --- Members' activity that every Hub shares -----------------------------
  const membersEvents = [];
  membersEvents.push(
    await publish(alice, {
      scope: 'g',
      eventType: 'channel_create',
      channelId: 'ch-team',
      plaintext: channelSettings('ch-team', 'members'),
      apply: true,
    })
  );
  membersEvents.push(
    await publish(alice, {
      scope: 'g',
      plaintext: '{"messageText":"hello everyone"}',
    })
  );
  // Carol writes in the members channel once her Hub knows it.
  await waitFor(ctx, () =>
    carolManager.getChannels(GROUP).some((c) => c.channelId === 'ch-team')
  );
  membersEvents.push(
    await publish(carol, {
      scope: 'g',
      channelId: 'ch-team',
      plaintext: '{"messageText":"team notes"}',
    })
  );

  await ctx.check(
    "Carol's Hub gets the members' events (so a check can fail)",
    async () => {
      const holds = (manager) => () =>
        membersEvents.every((event) => manager.db.hasEvent(event.eventId));
      for (const [label, manager] of [
        ['carol', carolManager],
        ['bob', bobManager],
        ['alice', aliceManager],
      ]) {
        if (!(await waitFor(ctx, holds(manager)))) {
          throw new Error(`${label} lacks some of the members' events`);
        }
      }
      if (
        !(await waitFor(ctx, () =>
          carolManager.getChannels(GROUP).some((c) => c.channelId === 'ch-team')
        ))
      ) {
        throw new Error(
          `carol doesn't list ch-team: ${JSON.stringify(carolManager.db.getChannel(GROUP, 'ch-team'))} listed ${carolManager
            .getChannels(GROUP, true)
            .map(
              (c) => c.channelId
            )} flag ${carolManager.db.isE2eChannelAdminOnly(GROUP, 'ch-team')}`
        );
      }
      return `${membersEvents.length} events at carol, bob and alice`;
    }
  );
  await ctx.settle(3_000);

  // --- Carol's baseline -----------------------------------------------------
  const digestOf = async (manager) => {
    const wire = await manager.buildGroupStateDigestWire(GROUP);
    const d = wire?.d ?? {};
    return {
      latest: JSON.stringify(d.latest ?? null),
      eventHash: d.eventHash ?? null,
      authorTreeRoot: d.authorTreeRoot ?? null,
      authorTreeCount: d.authorTreeCount ?? null,
      channelHeadsHash: d.channelHeadsHash ?? null,
      metadataVersion: d.metadataVersion ?? null,
      metadataSnapshotHash: d.metadataSnapshotHash ?? null,
    };
  };
  const activityOf = (manager) => {
    const summary = manager
      .getPublicGroupActivitySummaries()
      .find((item) => item.groupId === GROUP);
    return summary
      ? {
          messages24h: summary.messages24h,
          messages7d: summary.messages7d,
          activeAuthors7d: summary.activeAuthors7d,
        }
      : null;
  };
  const stateOf = async (manager, identity) => {
    const channels = manager.getChannels(GROUP, true);
    const history = Object.fromEntries(
      ['general', ...channels.map((channel) => channel.channelId)].map(
        (channelId) => [channelId, ctx.historyIds(manager, GROUP, channelId)]
      )
    );
    const summary = manager
      .getChatSummaries(identity.address)
      .find((item) => item.groupId === GROUP);
    const where = paths.get(identity.address);
    return {
      digest: await digestOf(manager),
      channels: JSON.stringify(channels),
      categories: JSON.stringify(manager.getCategories(GROUP)),
      counts: JSON.stringify(
        summary
          ? {
              unread: summary.unreadCount,
              mentions: summary.mentionCount,
              replies: summary.replyCount,
              channels: summary.channels.map((channel) => [
                channel.channelId,
                channel.unreadCount,
                channel.mentionCount,
                channel.replyCount,
              ]),
            }
          : null
      ),
      syncState: JSON.stringify(manager.getSyncState(GROUP)),
      activity: JSON.stringify(activityOf(manager)),
      history: JSON.stringify(history),
      chatTables: JSON.stringify(rowCounts(where.chat)),
      fileTables: JSON.stringify(rowCounts(where.resources)),
    };
  };
  const relayStateOf = () => ({
    chatTables: JSON.stringify(rowCounts(paths.get(dave.address).chat)),
    fileTables: JSON.stringify(rowCounts(paths.get(dave.address).resources)),
  });
  const carolBefore = await stateOf(carolManager, carol);
  const daveBefore = relayStateOf();
  const aliceActivityBefore = JSON.stringify(activityOf(aliceManager));
  const markBefore = router.received.length;
  const offeredBefore = new Set(router.resources.keys());
  const carolWindow = [];
  const realEmit = carolManager.emit.bind(carolManager);
  carolManager.emit = (name, ...args) => {
    carolWindow.push({ name, args });
    return realEmit(name, ...args);
  };

  // --- Everything admins-only ----------------------------------------------
  const hidden = [];
  const hide = (event) => {
    hidden.push(event);
    return event;
  };
  hide(
    await publish(alice, {
      scope: 'a',
      eventType: 'category_create',
      channelId: 'general',
      plaintext: JSON.stringify({
        categoryId: 'cat-admin-room',
        name: 'Admin room',
        position: 1,
      }),
      apply: true,
    })
  );
  const roomCreate = hide(
    await publish(alice, {
      scope: 'a',
      eventType: 'channel_create',
      channelId: 'ch-board',
      plaintext: channelSettings('ch-board', 'admins', {
        categoryId: 'cat-admin-room',
      }),
      apply: true,
    })
  );
  await waitFor(ctx, () =>
    bobManager.getChannels(GROUP).some((c) => c.channelId === 'ch-board')
  );
  const bobSaid = hide(
    await publish(bob, {
      scope: 'a',
      channelId: 'ch-board',
      plaintext: '{"messageText":"budget draft"}',
    })
  );
  await waitFor(ctx, () => aliceManager.db.hasEvent(bobSaid.eventId));
  const aliceReplied = hide(
    await publish(alice, {
      scope: 'a',
      channelId: 'ch-board',
      replyToEventId: bobSaid.eventId,
      plaintext: '{"messageText":"looks good"}',
    })
  );
  await waitFor(ctx, () => bobManager.db.hasEvent(aliceReplied.eventId));
  hide(
    await publish(bob, {
      scope: 'a',
      channelId: 'ch-board',
      eventType: 'reaction_add',
      targetEventId: aliceReplied.eventId,
      plaintext: '{"emoji":"+1"}',
    })
  );
  hide(
    await publish(alice, {
      scope: 'a',
      channelId: 'ch-board',
      eventType: 'edit',
      targetEventId: aliceReplied.eventId,
      plaintext: '{"messageText":"looks good to me"}',
    })
  );
  const bobSecond = hide(
    await publish(bob, {
      scope: 'a',
      channelId: 'ch-board',
      plaintext: '{"messageText":"wrong room"}',
    })
  );
  hide(
    await publish(bob, {
      scope: 'a',
      channelId: 'ch-board',
      eventType: 'delete',
      targetEventId: bobSecond.eventId,
      plaintext: '{}',
    })
  );
  const generalNote = hide(
    await publish(alice, {
      scope: 'a',
      plaintext: '{"messageText":"admins: see the file"}',
    })
  );
  for (const [eventType, extra] of [
    ['channel_update', { name: 'Board' }],
    ['channel_archive', null],
    ['channel_restore', null],
    ['channel_reorder', { position: 0 }],
  ]) {
    hide(
      await publish(alice, {
        scope: 'a',
        eventType,
        channelId: 'ch-board',
        plaintext: extra
          ? channelSettings('ch-board', 'admins', {
              categoryId: 'cat-admin-room',
              ...extra,
            })
          : JSON.stringify({ channelId: 'ch-board' }),
        apply: true,
      })
    );
  }
  // The file of the Admins-only message in General, and Bob's Hub looking it
  // up as it opens the message.
  const fileSource = join(ctx.workDir, 'board-minutes.pdf');
  writeFileSync(fileSource, Buffer.alloc(4_096, 7));
  const aliceStore = aliceManager.resourceStore;
  const manifest = aliceStore.importLocalFile({
    sourcePath: fileSource,
    namespace: 'reticulum-group-resource',
    ownerId: `${GROUP}:${alice.address}`,
    fileName: 'board-minutes.pdf',
    mimeType: 'application/pdf',
    encrypted: false,
    metadata: { groupId: GROUP },
  });
  aliceStore.recordGroupReference({
    fileHash: manifest.fileHash,
    groupId: GROUP,
    eventId: generalNote.eventId,
    ownerId: manifest.ownerId,
  });
  await waitFor(ctx, () => bobManager.db.hasEvent(generalNote.eventId));
  const lookupMark = router.received.length;
  const lookup = await bobManager.requestResource(
    GROUP,
    manifest,
    generalNote.eventId
  );
  const keyNotice = await aliceManager.sendGroupKeyNotice({
    groupId: GROUP,
    scope: 'a',
    keyNumber: 2,
    fingerprint: '0123456789abcdef',
    memberCount: 2,
    kind: 'n',
  });
  aliceManager.sendTyping(GROUP, 'ch-board', alice.address, true);
  bobManager.sendTyping(GROUP, 'ch-board', bob.address, true);
  // The Hubs keep up with each other as they do all day.
  ctx.exchangeSubscriptions(aliceManager, daveManager);
  ctx.exchangeSubscriptions(carolManager, daveManager);
  await ctx.settle(6_000);

  const names = [
    ...hidden.map((event) => event.eventId),
    'ch-board',
    'cat-admin-room',
    manifest.fileHash,
    hidden[0].authorStreamId,
    bobSaid.authorStreamId,
  ];
  const outsiders = [
    [carol, 'carol'],
    [dave, 'dave'],
    ...(older
      ? [
          [older.member, 'the older member'],
          [older.admin, 'the older admin'],
        ]
      : []),
  ];
  const adminKinds = new Set([
    'admin_notice_v1',
    'admin_digest_v1',
    'gkey',
    'typing',
    'rf',
    'resource_have',
  ]);

  await ctx.check(
    'Bob gets everything the admins did (so a check can fail)',
    async () => {
      const all = hidden.filter((event) => event !== bobSecond);
      const arrived = await waitFor(ctx, () =>
        all.every((event) => bobManager.db.hasEvent(event.eventId))
      );
      if (!arrived) {
        throw new Error(
          `bob lacks ${all
            .filter((event) => !bobManager.db.hasEvent(event.eventId))
            .map((event) => event.eventType)}`
        );
      }
      const shown = bobManager.eventForRenderer(
        bobManager.db.getEvent(generalNote.eventId)
      );
      if (shown?.payloadState !== 'opened') {
        throw new Error(`bob's General note: ${shown?.payloadState}`);
      }
      const board = bobManager
        .getChannels(GROUP)
        .find((channel) => channel.channelId === 'ch-board');
      if (!board || board.name !== 'Board' || board.readMode !== 'admins') {
        throw new Error(`bob's board: ${JSON.stringify(board)}`);
      }
      if (lookup?.ok !== true)
        throw new Error(`lookup ${JSON.stringify(lookup)}`);
      const answered = router.received
        .slice(lookupMark)
        .some(
          (item) => item.to === bob.presence && item.kind === 'resource_have'
        );
      if (!answered) throw new Error("alice's Hub didn't answer bob's lookup");
      if (keyNotice?.ok !== true) {
        throw new Error(`key notice ${JSON.stringify(keyNotice)}`);
      }
      const noticeAtBob = router.received
        .slice(markBefore)
        .some((item) => item.to === bob.presence && item.kind === 'gkey');
      if (!noticeAtBob) throw new Error('no key notice at bob');
      return `${all.length} events, the board, the file's holder, the key notice`;
    }
  );

  await ctx.check(
    "Carol's Hub holds and says exactly what it did before",
    async () => {
      const after = await stateOf(carolManager, carol);
      const changed = Object.keys(carolBefore).filter(
        (field) =>
          JSON.stringify(carolBefore[field]) !== JSON.stringify(after[field])
      );
      if (changed.length) {
        throw new Error(
          changed
            .map(
              (field) =>
                `${field}: ${JSON.stringify(carolBefore[field])} -> ${JSON.stringify(after[field])}`
            )
            .join('\n')
        );
      }
      const relayAfter = relayStateOf();
      if (JSON.stringify(relayAfter) !== JSON.stringify(daveBefore)) {
        throw new Error(
          `dave's tables ${JSON.stringify(daveBefore)} -> ${JSON.stringify(relayAfter)}`
        );
      }
      const aliceActivity = JSON.stringify(activityOf(aliceManager));
      if (aliceActivity !== aliceActivityBefore) {
        throw new Error(
          `alice answers activity ${aliceActivityBefore} -> ${aliceActivity}`
        );
      }
      return `${Object.keys(carolBefore).length} values, dave's tables, alice's activity`;
    }
  );

  await ctx.check(
    'no wire or file handed to Carol, Dave or an older Hub names any of it',
    async () => {
      const problems = [];
      for (const [identity, label] of outsiders) {
        const wires = router.received
          .slice(markBefore)
          .filter((item) => item.to === identity.presence);
        for (const item of wires) {
          // An older admin's Hub hasn't said whether it opens envelopes (it
          // never answers a hello from a Hub it isn't linked with), so it is
          // sent what an admin's Hub not heard from yet is: the admins'
          // notice, the admin key notice and the file lookup with hop limit
          // 0, all straight. It is an admin's Hub; it drops the first two
          // (kinds it doesn't know) and stops the lookup. Below: it stores
          // none of it and passes nothing on.
          if (
            older &&
            identity === older.admin &&
            (['admin_notice_v1', 'gkey'].includes(item.kind) ||
              (item.kind === 'rf' && item.wire?.m === 0)) &&
            [alice.presence, bob.presence].includes(item.from)
          ) {
            continue;
          }
          const text = JSON.stringify(item.wire ?? null);
          const named = names.filter((name) => text.includes(name));
          if (named.length) {
            problems.push(`${label} got ${item.kind} naming ${named}`);
          }
          if (adminKinds.has(item.kind)) {
            problems.push(`${label} got ${item.kind}`);
          }
        }
        const passedOn = router.received
          .slice(markBefore)
          .filter(
            (item) =>
              item.from === identity.presence &&
              names.some((name) =>
                JSON.stringify(item.wire ?? null).includes(name)
              )
          );
        if (passedOn.length) {
          problems.push(
            `${label} passed on ${passedOn.map((item) => item.kind)}`
          );
        }
        for (const [transferId, resource] of router.resources) {
          if (offeredBefore.has(transferId)) continue;
          if (resource.to !== identity.presence) continue;
          const text = JSON.stringify(resource.metadata ?? null);
          const named = names.filter((name) => text.includes(name));
          if (named.length) {
            problems.push(`${label} was offered a file naming ${named}`);
          }
        }
        for (const event of hidden) {
          if (holdsEvent(paths.get(identity.address).chat, event.eventId)) {
            problems.push(`${label} holds ${event.eventType}`);
          }
        }
      }
      if (problems.length) throw new Error(problems.join('\n'));
      const kindsTo = (identity) =>
        router.received
          .slice(markBefore)
          .filter((item) => item.to === identity.presence)
          .map((item) => item.kind);
      return `to carol ${kindsTo(carol).join(' ') || 'nothing'}; to dave ${kindsTo(dave).join(' ') || 'nothing'}; none naming it`;
    }
  );

  await ctx.check("Carol's window was told nothing", () => {
    const told = carolWindow.filter(
      ({ name, args }) =>
        ['event', 'typing', 'groupKeyNotice', 'keysNeeded'].includes(name) ||
        (name === 'summaryChanged' &&
          (args[0]?.groupId === GROUP || args[0]?.groupId === undefined))
    );
    if (told.length) {
      throw new Error(
        told
          .map(({ name, args }) => `${name} ${JSON.stringify(args[0])}`)
          .join('\n')
      );
    }
    return `${carolWindow.length} window messages, none for the group`;
  });

  await ctx.check(
    "Carol's digest is Alice's, as Alice sends it to members",
    async () => {
      const [aliceDigest, carolDigest] = await Promise.all([
        digestOf(aliceManager),
        digestOf(carolManager),
      ]);
      if (JSON.stringify(aliceDigest) !== JSON.stringify(carolDigest)) {
        throw new Error(
          `alice ${JSON.stringify(aliceDigest)} vs carol ${JSON.stringify(carolDigest)}`
        );
      }
      return 'equal';
    }
  );
  carolManager.emit = realEmit;

  // --- A members channel made admins-only (as Hub's window does it) ---------
  await ctx.check(
    'a members channel made admins-only looks archived to Carol, and stays open for admins',
    async () => {
      const mark = router.received.length;
      const t = Date.now();
      const archive = await publish(alice, {
        scope: 'g',
        eventType: 'channel_archive',
        channelId: 'ch-team',
        timestamp: t,
        plaintext: JSON.stringify({ channelId: 'ch-team' }),
        apply: true,
      });
      const restore = await publish(alice, {
        scope: 'a',
        eventType: 'channel_restore',
        channelId: 'ch-team',
        timestamp: t + 1,
        plaintext: JSON.stringify({ channelId: 'ch-team' }),
        apply: true,
      });
      const update = await publish(alice, {
        scope: 'a',
        eventType: 'channel_update',
        channelId: 'ch-team',
        timestamp: t + 2,
        plaintext: channelSettings('ch-team', 'admins'),
        apply: true,
      });
      const archivedAtCarol = await waitFor(
        ctx,
        () =>
          carolManager.db.hasEvent(archive.eventId) &&
          !carolManager
            .getChannels(GROUP)
            .some((c) => c.channelId === 'ch-team')
      );
      if (!archivedAtCarol) throw new Error('carol still lists ch-team');
      const openForAdmins = await waitFor(ctx, () =>
        [aliceManager, bobManager].every((manager) =>
          manager
            .getChannels(GROUP)
            .some(
              (channel) =>
                channel.channelId === 'ch-team' && channel.readMode === 'admins'
            )
        )
      );
      if (!openForAdmins) throw new Error('not open admins-only for admins');
      for (const [identity, label] of outsiders) {
        const named = router.received
          .slice(mark)
          .filter(
            (item) =>
              item.to === identity.presence &&
              [restore.eventId, update.eventId, restore.authorStreamId].some(
                (name) => JSON.stringify(item.wire ?? null).includes(name)
              )
          );
        if (named.length) {
          throw new Error(`${label} got ${named.map((item) => item.kind)}`);
        }
        if (
          identity !== dave &&
          [restore, update].some((event) =>
            holdsEvent(paths.get(identity.address).chat, event.eventId)
          )
        ) {
          throw new Error(`${label} holds the admins' settings`);
        }
      }
      // Opened to members again: the settings, then a restore, both with the
      // group key.
      const reopenAt = Date.now();
      await publish(alice, {
        scope: 'g',
        eventType: 'channel_update',
        channelId: 'ch-team',
        timestamp: reopenAt,
        plaintext: channelSettings('ch-team', 'members'),
        apply: true,
      });
      await publish(alice, {
        scope: 'g',
        eventType: 'channel_restore',
        channelId: 'ch-team',
        timestamp: reopenAt + 1,
        plaintext: JSON.stringify({ channelId: 'ch-team' }),
        apply: true,
      });
      const backForCarol = await waitFor(ctx, () =>
        carolManager
          .getChannels(GROUP)
          .some(
            (channel) =>
              channel.channelId === 'ch-team' && channel.readMode === 'members'
          )
      );
      if (!backForCarol) throw new Error('carol does not get ch-team back');
      return 'archived for carol, admins-only for alice and bob, back for carol';
    }
  );

  // --- Promotion and demotion ----------------------------------------------
  await ctx.check(
    'Carol made an admin catches up on what admins wrote before, without a newer event',
    async () => {
      admins.add(carol.address);
      for (const manager of [aliceManager, bobManager, carolManager]) {
        manager.groupAdminValidationCache.clear();
      }
      ctx.giveE2eKeys(carolManager, { group: adminKeys });
      carolManager.setLocalGroupMemberships([
        {
          groupId: GROUP,
          localAddress: carol.address,
          isAdmin: true,
          adminStatusAuthoritative: true,
        },
      ]);
      const wanted = [roomCreate, bobSaid, aliceReplied, generalNote];
      const caughtUp = await waitFor(
        ctx,
        () => wanted.every((event) => carolManager.db.hasEvent(event.eventId)),
        40_000
      );
      if (!caughtUp) {
        throw new Error(
          `carol lacks ${wanted
            .filter((event) => !carolManager.db.hasEvent(event.eventId))
            .map((event) => event.eventId)}`
        );
      }
      const shown = carolManager.eventForRenderer(
        carolManager.db.getEvent(generalNote.eventId)
      );
      if (shown?.payloadState !== 'opened') {
        throw new Error(`carol's General note: ${shown?.payloadState}`);
      }
      if (
        older &&
        hidden.some((event) =>
          holdsEvent(paths.get(older.member.address).chat, event.eventId)
        )
      ) {
        throw new Error('the older member got some');
      }
      return `${wanted.length} earlier events opened at carol`;
    }
  );

  await ctx.check('Carol an admin no more gets nothing new', async () => {
    admins.delete(carol.address);
    for (const manager of [aliceManager, bobManager, carolManager]) {
      manager.groupAdminValidationCache.clear();
    }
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
    const later = await publish(alice, {
      scope: 'a',
      plaintext: '{"messageText":"after the demotion"}',
    });
    ctx.exchangeSubscriptions(aliceManager, daveManager);
    ctx.exchangeSubscriptions(carolManager, daveManager);
    const atBob = await waitFor(ctx, () =>
      bobManager.db.hasEvent(later.eventId)
    );
    if (!atBob)
      throw new Error('bob did not get it (the check could not fail)');
    await ctx.settle(3_000);
    if (carolManager.db.hasEvent(later.eventId)) {
      throw new Error('carol stored it');
    }
    const named = router.received
      .slice(mark)
      .filter(
        (item) =>
          item.to === carol.presence &&
          JSON.stringify(item.wire ?? null).includes(later.eventId)
      );
    if (named.length) {
      throw new Error(`carol got ${named.map((item) => item.kind)}`);
    }
    return 'at bob, not at carol';
  });

  if (older) {
    await ctx.check(
      'the older Hubs still run and took the members events',
      async () => {
        for (const [label, identity] of [
          ['older member', older.member],
          ['older admin', older.admin],
        ]) {
          const took = await waitFor(ctx, () =>
            holdsEvent(
              paths.get(identity.address).chat,
              membersEvents[1].eventId
            )
          );
          if (!took)
            throw new Error(`the ${label} lacks alice's members message`);
        }
        return 'both hold the members message, none of the admins-only events';
      }
    );
  }
}
