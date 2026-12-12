/**
 * Admins' own sync (docs/reticulum-chat-sync-architecture.md, "Admins' own
 * sync"): admins-only events (envelope scope `a`) travel on admin streams and
 * only between admins' Hubs, so nothing a member's Hub or a relay gets says
 * that admins are writing.
 *
 * The wires between Hubs go through the scenario harness's router, which
 * keeps every wire it hands to a Hub (`received`).
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import nacl from 'tweetnacl';
import { assertAllowedReticulumSigningPayload } from '../../src/background/reticulum-signing-policy';
import {
  buildReticulumChatSignedFields,
  hashReticulumChatPayload,
  RETICULUM_CHAT_ADMIN_NOTICE_UNDELIVERED_ERROR,
  ReticulumChatManager,
  type ReticulumChatEvent,
  type ReticulumChatManagerOptions,
} from './reticulum-chat';
import type { ReticulumChatDatabase } from './reticulum-chat-db';
import {
  base58Encode,
  canonicalizeForSigning,
  deriveAddressFromPublicKey,
} from './presence';
import { sealPayload } from './reticulum-e2e';
// The scenario harness's in-process router (plain JavaScript, no types).
// @ts-ignore
import { createRouter } from '../scenarios/router.mjs';

const GROUP_ID = 7311;
const SHARED_STREAM = 'c'.repeat(32);

type Identity = ReturnType<typeof identity>;
type Received = {
  to: string;
  from: string;
  kind: string;
  dropped: boolean;
  wire: any;
};

const managers: ReticulumChatManager[] = [];

afterEach(() => {
  while (managers.length) {
    try {
      managers.pop()?.close();
    } catch {
      // Closing is not what these tests are about.
    }
  }
});

function tempDbPath(): string {
  return path.join(
    fs.mkdtempSync(path.join(os.tmpdir(), 'rchat-admin-sync-')),
    'reticulum-chat.db'
  );
}

function presenceHash(): string {
  return Buffer.from(nacl.randomBytes(16)).toString('hex');
}

function identity(label = 'hub') {
  const kp = nacl.sign.keyPair();
  const publicKey = base58Encode(kp.publicKey);
  return {
    label,
    address: deriveAddressFromPublicKey(publicKey),
    publicKey,
    secretKey: kp.secretKey,
    presence: presenceHash(),
  };
}

function key(fill: number): Uint8Array {
  const bytes = new Uint8Array(32).fill(fill);
  bytes[0] = 1;
  return bytes;
}

const GROUP_KEY = key(11);
const ADMIN_KEY = key(12);

/** Signs as the wallet does: the policy first, then the author fields. */
function walletSigner(
  who: Identity
): NonNullable<ReticulumChatManagerOptions['signLocalFields']> {
  return async (fields) => {
    assertAllowedReticulumSigningPayload(fields);
    const full = {
      ...fields,
      authorAddress: who.address,
      authorPublicKey: who.publicKey,
    };
    return {
      authorAddress: who.address,
      authorPublicKey: who.publicKey,
      signature: base58Encode(
        nacl.sign.detached(
          new Uint8Array(canonicalizeForSigning(full)),
          who.secretKey
        )
      ),
    };
  };
}

function signGroupEvent(
  author: Identity,
  fields: {
    eventId: string;
    authorStreamId: string;
    authorSeq: number;
    channelId?: string;
    eventType?: ReticulumChatEvent['eventType'];
    timestamp?: number;
    scope?: 'g' | 'a';
    plaintext?: string;
    targetEventId?: string;
    replyToEventId?: string;
  }
): ReticulumChatEvent {
  const channelId = fields.channelId ?? 'general';
  const eventType = fields.eventType ?? 'message';
  const plaintext = fields.plaintext ?? '{"messageText":"hi"}';
  const encryptedPayload = fields.scope
    ? sealPayload({
        plaintext,
        scope: fields.scope,
        key: fields.scope === 'a' ? ADMIN_KEY : GROUP_KEY,
        keyNumber: 1,
        expiryDurationMs: 0,
        info: {
          groupId: GROUP_ID,
          channelId,
          eventId: fields.eventId,
          authorAddress: author.address,
          eventType,
        },
      })
    : plaintext;
  const event: ReticulumChatEvent = {
    eventId: fields.eventId,
    groupId: GROUP_ID,
    channelId,
    authorAddress: author.address,
    authorPublicKey: author.publicKey,
    authorStreamId: fields.authorStreamId,
    authorSeq: fields.authorSeq,
    timestamp: fields.timestamp ?? Date.now(),
    eventType,
    encryptedPayload,
    payloadHash: hashReticulumChatPayload(encryptedPayload),
    mentionAddressHashes: [],
    ...(fields.targetEventId ? { targetEventId: fields.targetEventId } : {}),
    ...(fields.replyToEventId ? { replyToEventId: fields.replyToEventId } : {}),
    signature: '',
  };
  event.signature = base58Encode(
    nacl.sign.detached(
      new Uint8Array(
        canonicalizeForSigning(buildReticulumChatSignedFields(event))
      ),
      author.secretKey
    )
  );
  return event;
}

type Hub = {
  who: Identity;
  manager: ReticulumChatManager;
  db: ReticulumChatDatabase;
};

/**
 * Hubs on one router. `admins` and `members` are what Core says (changeable
 * by the test); every Hub knows the others by bound account leases.
 */
function network(
  people: Array<{ who: Identity; member?: boolean }>,
  admins: Set<string>,
  members: Set<string>
) {
  const router = createRouter();
  const hubs = new Map<string, Hub>();
  for (const { who } of people) {
    const bridge = router.register(who);
    const manager = new ReticulumChatManager({
      dbPath: tempDbPath(),
      bridge,
      signLocalFields: walletSigner(who),
      validateGroupMember: async (_groupId, address) => members.has(address),
      validateGroupAdmin: async (_groupId, address) => admins.has(address),
      hasGoodOverlayHealth: () => true,
      getAccountEndpointLeases: () =>
        people
          .filter((other) => other.who !== who)
          .map((other) => ({
            address: other.who.address,
            destinationHash: other.who.presence,
            sessionId: `test-${other.who.presence}`,
            lastSeen: Date.now(),
            expiresAt: Date.now() + 60_000,
            verification: 'direct-bound' as const,
          })),
    });
    managers.push(manager);
    router.attachManager(who, manager);
    manager.setLocalDmAddresses([who.address]);
    hubs.set(who.address, {
      who,
      manager,
      db: (manager as any).db as ReticulumChatDatabase,
    });
  }
  const setRole = (who: Identity) => {
    const manager = hubs.get(who.address)!.manager;
    manager.setLocalGroupMemberships(
      members.has(who.address)
        ? [
            {
              groupId: GROUP_ID,
              localAddress: who.address,
              isAdmin: admins.has(who.address),
              adminStatusAuthoritative: true,
            } as any,
          ]
        : []
    );
    if (members.has(who.address)) manager.subscribeGroup(GROUP_ID);
  };
  for (const { who } of people) setRole(who);
  const hub = (who: Identity) => hubs.get(who.address)!;
  return { router, hub, setRole };
}

async function settle(ms = 50): Promise<void> {
  for (let i = 0; i < 10; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, Math.ceil(ms / 10)));
  }
}

async function waitFor(test: () => boolean, ms = 8_000): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (!test() && Date.now() < deadline) await settle(100);
  return test();
}

/** An admins-only message on the author's own admin stream. */
function adminsOnly(hub: Hub, eventId: string, text = 'board talk') {
  const sequence = hub.db.reserveAuthorSequence(GROUP_ID, hub.who.address, 'a');
  return signGroupEvent(hub.who, {
    eventId,
    authorStreamId: sequence.authorStreamId,
    authorSeq: sequence.authorSeq,
    scope: 'a',
    plaintext: JSON.stringify({ messageText: text }),
  });
}

function receivedSince(router: any, mark: number): Received[] {
  return (router.received as Received[]).slice(mark);
}

describe("admins' own streams", () => {
  it('gives admins-only events a stream of their own, one per account and group', () => {
    const who = identity();
    const { hub } = network(
      [{ who }],
      new Set([who.address]),
      new Set([who.address])
    );
    const { db } = hub(who);
    const shared = db.reserveAuthorSequence(GROUP_ID, who.address);
    db.releaseAuthorSequence(
      GROUP_ID,
      who.address,
      shared.authorStreamId,
      shared.authorSeq
    );
    const admin = db.reserveAuthorSequence(GROUP_ID, who.address, 'a');
    db.releaseAuthorSequence(
      GROUP_ID,
      who.address,
      admin.authorStreamId,
      admin.authorSeq
    );
    const again = db.reserveAuthorSequence(GROUP_ID, who.address, 'a');
    db.releaseAuthorSequence(
      GROUP_ID,
      who.address,
      again.authorStreamId,
      again.authorSeq
    );
    const otherGroup = db.reserveAuthorSequence(GROUP_ID + 1, who.address, 'a');
    const members = db.reserveAuthorSequence(GROUP_ID, who.address, 'g');

    expect(admin.authorStreamId).toMatch(/^[0-9a-f]{32}$/);
    expect(admin.authorStreamId).not.toBe(shared.authorStreamId);
    expect(again.authorStreamId).toBe(admin.authorStreamId);
    expect(otherGroup.authorStreamId).not.toBe(admin.authorStreamId);
    expect(members.authorStreamId).toBe(shared.authorStreamId);
    expect(db.ownAdminAuthorStreamId(GROUP_ID, who.address)).toBe(
      admin.authorStreamId
    );
  });

  it('refuses a stream that mixes admins-only events with members ones', async () => {
    const admin = identity('admin');
    const reader = identity('reader');
    const { hub } = network(
      [{ who: reader }],
      new Set([admin.address, reader.address]),
      new Set([admin.address, reader.address])
    );
    const { manager } = hub(reader);
    const refusal = (event: ReticulumChatEvent) =>
      (manager as any).e2eOnlyRefusal(event);
    const accept = (event: ReticulumChatEvent) =>
      (manager as any).acceptEvent(event, false) as boolean;
    const adminStream = 'a'.repeat(32);

    expect(
      accept(
        signGroupEvent(admin, {
          eventId: 'members-1',
          authorStreamId: SHARED_STREAM,
          authorSeq: 1,
          scope: 'g',
        })
      )
    ).toBe(true);
    // An admins-only event on the stream members already hold.
    await expect(
      refusal(
        signGroupEvent(admin, {
          eventId: 'mixed-a',
          authorStreamId: SHARED_STREAM,
          authorSeq: 2,
          scope: 'a',
        })
      )
    ).resolves.toBe('refuse_author');
    // On an admin stream of its own, it's taken.
    const onAdminStream = signGroupEvent(admin, {
      eventId: 'admins-1',
      authorStreamId: adminStream,
      authorSeq: 1,
      scope: 'a',
    });
    await expect(refusal(onAdminStream)).resolves.toBe('accept');
    expect(accept(onAdminStream)).toBe(true);
    // A members' event on that admin stream.
    await expect(
      refusal(
        signGroupEvent(admin, {
          eventId: 'mixed-g',
          authorStreamId: adminStream,
          authorSeq: 2,
          scope: 'g',
        })
      )
    ).resolves.toBe('refuse_author');
    await expect(
      refusal(
        signGroupEvent(admin, {
          eventId: 'admins-2',
          authorStreamId: adminStream,
          authorSeq: 2,
          scope: 'a',
        })
      )
    ).resolves.toBe('accept');
  });

  it('publishes an admins-only event only on its own admin stream, and nothing else there', async () => {
    const who = identity('admin');
    const { hub } = network(
      [{ who }],
      new Set([who.address]),
      new Set([who.address])
    );
    const { manager, db } = hub(who);
    const onShared = await manager.publishEvent(
      signGroupEvent(who, {
        eventId: 'pub-a-shared',
        authorStreamId: SHARED_STREAM,
        authorSeq: 1,
        scope: 'a',
      })
    );
    expect(onShared.ok).toBe(false);
    const adminSequence = db.reserveAuthorSequence(GROUP_ID, who.address, 'a');
    const membersOnAdmin = await manager.publishEvent(
      signGroupEvent(who, {
        eventId: 'pub-g-admin',
        authorStreamId: adminSequence.authorStreamId,
        authorSeq: adminSequence.authorSeq,
        scope: 'g',
      })
    );
    expect(membersOnAdmin.ok).toBe(false);
    const published = await manager.publishEvent(
      signGroupEvent(who, {
        eventId: 'pub-a-admin',
        authorStreamId: adminSequence.authorStreamId,
        authorSeq: adminSequence.authorSeq,
        scope: 'a',
      })
    );
    expect(published.ok).toBe(true);
    expect(db.hasEvent('pub-a-shared')).toBe(false);
    expect(db.hasEvent('pub-g-admin')).toBe(false);
    expect(db.hasEvent('pub-a-admin')).toBe(true);
  });
});

describe('the admin notice', () => {
  function fourHubs() {
    const alice = identity('alice-admin');
    const bob = identity('bob-admin');
    const carol = identity('carol-member');
    const dave = identity('dave-relay');
    const admins = new Set([alice.address, bob.address]);
    const members = new Set([alice.address, bob.address, carol.address]);
    const net = network(
      [{ who: alice }, { who: bob }, { who: carol }, { who: dave }],
      admins,
      members
    );
    return { alice, bob, carol, dave, admins, members, ...net };
  }

  it("answers a code, not words, when no admin's Hub took the notice; the publish still stands", async () => {
    const { alice, hub } = fourHubs();
    await settle(200);
    const manager = hub(alice).manager as any;
    // Bob's Hub is known, but nothing reaches it.
    manager.sendDirectToPeers = async () => 0;
    const event = adminsOnly(hub(alice), 'notice-lost-1');
    // The publish keeps the event and only logs the failed notice.
    await expect(hub(alice).manager.publishEvent(event)).resolves.toEqual({
      ok: true,
    });
    await expect(manager.sendAdminEventNotice(event)).resolves.toEqual({
      ok: false,
      reason: 'send-command-failed',
      error: RETICULUM_CHAT_ADMIN_NOTICE_UNDELIVERED_ERROR,
    });
  });

  it("goes straight to admins' Hubs only, and the group digest doesn't move", async () => {
    const { alice, bob, carol, dave, router, hub } = fourHubs();
    await settle(200);
    const sharedState = (digest: any) =>
      JSON.stringify([
        digest?.authorTreeRoot,
        digest?.authorTreeCount,
        digest?.eventHash,
        digest?.latest,
        digest?.channelHeadsHash,
      ]);
    const digestNow = async () =>
      sharedState(
        (await (hub(alice).manager as any).buildGroupStateDigestWire(GROUP_ID))
          ?.d
      );
    const baseline = await digestNow();
    const mark = router.received.length;
    const event = adminsOnly(hub(alice), 'notice-a-1');
    const result = await hub(alice).manager.publishEvent(event);
    expect(result.ok).toBe(true);
    await settle(300);
    const fromAlice = receivedSince(router, mark).filter(
      (item) => item.from === alice.presence
    );
    const notices = fromAlice.filter((item) => item.kind === 'admin_notice_v1');
    expect(notices.map((item) => item.to)).toEqual([bob.presence]);
    expect(notices[0].wire.n.id).toBe(event.eventId);
    // Nothing along the group's routes, and any group digest still says what
    // it said before (no new author tree, latest or heads).
    expect(fromAlice.filter((item) => item.kind === 'event_notice_v3')).toEqual(
      []
    );
    expect(
      fromAlice
        .filter((item) => item.kind === 'group_state_digest_v3')
        .map((item) => sharedState(item.wire.d))
        .filter((state) => state !== baseline)
    ).toEqual([]);
    expect(await digestNow()).toBe(baseline);
    for (const who of [carol, dave]) {
      expect(
        receivedSince(router, mark).filter(
          (item) =>
            item.to === who.presence &&
            JSON.stringify(item.wire).includes(event.eventId)
        )
      ).toEqual([]);
    }

    // A members' message, for comparison, goes along the routes.
    const sharedMark = router.received.length;
    const members = hub(alice).db.reserveAuthorSequence(
      GROUP_ID,
      alice.address
    );
    await hub(alice).manager.publishEvent(
      signGroupEvent(alice, {
        eventId: 'notice-g-1',
        authorStreamId: members.authorStreamId,
        authorSeq: members.authorSeq,
        scope: 'g',
      })
    );
    await settle(300);
    expect(
      receivedSince(router, sharedMark).some(
        (item) => item.to === carol.presence && item.kind === 'event_notice_v3'
      )
    ).toBe(true);
  });

  it("an admin's Hub fetches the event from its author's Hub and never passes the notice on", async () => {
    const { alice, bob, router, hub } = fourHubs();
    await settle(200);
    const event = adminsOnly(hub(alice), 'notice-a-2');
    const mark = router.received.length;
    // Bob's Hub can't fetch it at first: a relay query (along the group's
    // routes) would then be the fallback, and must never name it.
    const atBob = hub(bob).manager as any;
    const holdEvent = atBob.requestEventPull.bind(atBob);
    let held = true;
    atBob.requestEventPull = async (...args: unknown[]) => {
      if (!held) return holdEvent(...args);
    };
    expect((await hub(alice).manager.publishEvent(event)).ok).toBe(true);
    expect(
      await waitFor(() =>
        [...atBob.pendingEventPulls.keys()].some((key: string) =>
          key.endsWith(event.eventId)
        )
      )
    ).toBe(true);
    expect(atBob.relayQueryEventIds(GROUP_ID, [event.eventId])).toEqual([]);
    held = false;
    for (const item of atBob.pendingEventPulls.values()) item.inFlight = false;
    atBob.scheduleEventPullQueue(0);
    expect(await waitFor(() => hub(bob).db.hasEvent(event.eventId))).toBe(true);
    expect(
      receivedSince(router, mark).filter(
        (item) => item.from === bob.presence && item.kind === 'admin_notice_v1'
      )
    ).toEqual([]);
  });

  it('no Hub sends a group digest when an admins-only event is published and fetched', async () => {
    const { alice, bob, carol, dave, router, hub } = fourHubs();
    await settle(200);
    // Wait for the start-up sync to finish: no group digest for 1.5 s.
    for (let round = 0; round < 20; round += 1) {
      const quietMark = router.received.length;
      await settle(1_500);
      if (
        !receivedSince(router, quietMark).some(
          (item) => item.kind === 'group_state_digest_v3'
        )
      ) {
        break;
      }
    }
    // As if every Hub's last group digest went out long ago, so nothing
    // holds one back.
    for (const who of [alice, bob, carol, dave]) {
      (
        (hub(who).manager as any).subscriptionFanoutLastSentAt as Map<
          string,
          number
        >
      ).clear();
    }
    const mark = router.received.length;
    const event = adminsOnly(hub(alice), 'notice-a-quiet');
    expect((await hub(alice).manager.publishEvent(event)).ok).toBe(true);
    expect(await waitFor(() => hub(bob).db.hasEvent(event.eventId))).toBe(true);
    await settle(600);
    // A digest now, off its schedule, would tell members and relays that
    // admins just wrote something, even with nothing new in it.
    expect(
      receivedSince(router, mark)
        .filter((item) => item.kind === 'group_state_digest_v3')
        .map((item) => `${item.from.slice(0, 8)}->${item.to.slice(0, 8)}`)
    ).toEqual([]);
  });

  it('an admins-only event in a batch sends no group digest, a members one does', async () => {
    const { alice, bob, hub } = fourHubs();
    await settle(200);
    const bobManager = hub(bob).manager as any;
    const queued: string[] = [];
    const enqueue = bobManager.enqueueDigestSend.bind(bobManager);
    bobManager.enqueueDigestSend = (item: any) => {
      queued.push(item.reason);
      return enqueue(item);
    };
    const adminEvent = adminsOnly(hub(alice), 'batch-a-1');
    await bobManager.handleEventBatch(
      GROUP_ID,
      {
        k: 'event_batch',
        c: 'general',
        batch: { events: [adminEvent], dir: 'range' },
      },
      alice.presence
    );
    expect(hub(bob).db.hasEvent(adminEvent.eventId)).toBe(true);
    expect(queued).toEqual([]);

    const members = hub(alice).db.reserveAuthorSequence(
      GROUP_ID,
      alice.address
    );
    const membersEvent = signGroupEvent(alice, {
      eventId: 'batch-g-1',
      authorStreamId: members.authorStreamId,
      authorSeq: members.authorSeq,
      scope: 'g',
    });
    await bobManager.handleEventBatch(
      GROUP_ID,
      {
        k: 'event_batch',
        c: 'general',
        batch: { events: [membersEvent], dir: 'range' },
      },
      alice.presence
    );
    expect(hub(bob).db.hasEvent(membersEvent.eventId)).toBe(true);
    expect(queued).toEqual(['imported-event-page']);
  });

  it("a member's Hub drops it unread", async () => {
    const { alice, carol, router, hub } = fourHubs();
    await settle(200);
    const event = adminsOnly(hub(alice), 'notice-a-3');
    const mark = router.received.length;
    await hub(alice).manager.publishEvent(event);
    await settle(200);
    const notice = receivedSince(router, mark).find(
      (item) => item.kind === 'admin_notice_v1'
    );
    expect(notice).toBeTruthy();
    const carolMark = router.received.length;
    const requestsBefore = router.stats.requesterInitiated;
    router.deliverTo(carol, notice!.wire, alice);
    await settle(300);
    const pulls = (hub(carol).manager as any).pendingEventPulls as Map<
      string,
      unknown
    >;
    expect([...pulls.keys()].some((key) => key.includes(event.eventId))).toBe(
      false
    );
    expect(router.stats.requesterInitiated).toBe(requestsBefore);
    expect(
      receivedSince(router, carolMark).filter(
        (item) =>
          item.from === carol.presence &&
          JSON.stringify(item.wire).includes(event.eventId)
      )
    ).toEqual([]);
    expect(hub(carol).db.hasEvent(event.eventId)).toBe(false);
  });
});

describe("what members' Hubs are served", () => {
  it("gives the same shared author tree, heads and digest window on an admin's and a member's database", async () => {
    const admin = identity('admin');
    const member = identity('member');
    const { hub } = network(
      [{ who: admin }, { who: member }],
      new Set([admin.address]),
      new Set([admin.address, member.address])
    );
    const now = Date.now();
    const membersEvent = signGroupEvent(admin, {
      eventId: 'tree-g-1',
      authorStreamId: SHARED_STREAM,
      authorSeq: 1,
      scope: 'g',
      timestamp: now - 3_000,
    });
    const adminStream = 'a'.repeat(32);
    const adminMessage = signGroupEvent(admin, {
      eventId: 'tree-a-1',
      authorStreamId: adminStream,
      authorSeq: 1,
      scope: 'a',
      timestamp: now - 2_000,
    });
    const adminSettings = signGroupEvent(admin, {
      eventId: 'tree-a-2',
      authorStreamId: adminStream,
      authorSeq: 2,
      scope: 'a',
      channelId: 'ch-board',
      eventType: 'channel_create',
      timestamp: now - 1_000,
      plaintext: JSON.stringify({
        channelId: 'ch-board',
        name: 'Board',
        position: 4,
        readMode: 'admins',
        writeMode: 'admins',
      }),
    });
    const atAdmin = hub(admin).manager as any;
    const atMember = hub(member).manager as any;
    for (const event of [membersEvent, adminMessage, adminSettings]) {
      expect(atAdmin.acceptEvent(event, false)).toBe(true);
    }
    expect(atMember.acceptEvent(membersEvent, false)).toBe(true);

    const adminTree = await atAdmin.ensureAuthorTreeSnapshot(GROUP_ID);
    const memberTree = await atMember.ensureAuthorTreeSnapshot(GROUP_ID);
    expect(adminTree.root).toBe(memberTree.root);
    expect(adminTree.count).toBe(1);
    expect(JSON.stringify(atAdmin.buildChannelHeads(GROUP_ID))).toBe(
      JSON.stringify(atMember.buildChannelHeads(GROUP_ID))
    );
    expect(
      atAdmin
        .getGroupDigestEvents(GROUP_ID)
        .map((event: ReticulumChatEvent) => event.eventId)
    ).toEqual(['tree-g-1']);
    // The admin's own tree holds its stream, apart.
    expect(atAdmin.adminAuthorTree(GROUP_ID).count).toBe(1);
    expect(hub(admin).db.getAuthorSequenceHeadsFor(GROUP_ID, 'admin')).toEqual([
      { authorAddress: admin.address, authorStreamId: adminStream, maxSeq: 2 },
    ]);
  });

  it("leaves an admins' channel made the old way out of the heads and digest window after an admin's sealed change of it", async () => {
    const admin = identity('admin');
    const member = identity('member');
    const { hub } = network(
      [{ who: admin }, { who: member }],
      new Set([admin.address]),
      new Set([admin.address, member.address])
    );
    const now = Date.now();
    const settings = {
      channelId: 'ch-old',
      name: 'Admins',
      position: 1,
      readMode: 'admins',
      writeMode: 'admins',
    };
    // Plain settings, as an admin on 3.0.x or GO (or before the group
    // encrypted) makes an admins' channel: every member's Hub holds them.
    const oldCreate = signGroupEvent(admin, {
      eventId: 'old-create',
      authorStreamId: SHARED_STREAM,
      authorSeq: 1,
      channelId: 'ch-old',
      eventType: 'channel_create',
      timestamp: now - 4_000,
      plaintext: JSON.stringify(settings),
    });
    const membersTalk = signGroupEvent(admin, {
      eventId: 'members-general',
      authorStreamId: SHARED_STREAM,
      authorSeq: 2,
      scope: 'g',
      timestamp: now - 3_000,
    });
    // Its plain talk, which only admins' Hubs hold.
    const adminsTalk = signGroupEvent(admin, {
      eventId: 'old-admins-talk',
      authorStreamId: SHARED_STREAM,
      authorSeq: 3,
      channelId: 'ch-old',
      timestamp: now - 2_000,
    });
    // An updated admin renames it in a group that encrypts: sealed with the
    // admin key, so admins' Hubs flag the channel admins-only.
    const renamed = signGroupEvent(admin, {
      eventId: 'old-renamed',
      authorStreamId: 'a'.repeat(32),
      authorSeq: 1,
      scope: 'a',
      channelId: 'ch-old',
      eventType: 'channel_update',
      timestamp: now - 1_000,
      plaintext: JSON.stringify({ ...settings, name: 'Board' }),
    });
    const atAdmin = hub(admin).manager as any;
    const atMember = hub(member).manager as any;
    for (const event of [oldCreate, membersTalk, adminsTalk, renamed]) {
      expect(atAdmin.acceptEvent(event, false)).toBe(true);
    }
    for (const event of [oldCreate, membersTalk]) {
      expect(atMember.acceptEvent(event, false)).toBe(true);
    }
    await atAdmin.flushChannelMetadataProjectionForGroup(GROUP_ID);
    await atMember.flushChannelMetadataProjectionForGroup(GROUP_ID);
    const flagged = hub(admin).db;
    const isFlagged = flagged.isE2eChannelAdminOnly.bind(flagged);
    flagged.isE2eChannelAdminOnly = (groupId: number, channelId: string) =>
      channelId === 'ch-old' || isFlagged(groupId, channelId);

    const heads = (manager: any) =>
      manager
        .buildChannelHeads(GROUP_ID)
        .map((head: { channelId: string }) => head.channelId);
    const window = (manager: any) =>
      manager
        .getGroupDigestEvents(GROUP_ID)
        .map((event: ReticulumChatEvent) => event.eventId);
    expect(heads(atMember)).not.toContain('ch-old');
    expect(heads(atAdmin)).toEqual(heads(atMember));
    expect(JSON.stringify(atAdmin.buildChannelHeads(GROUP_ID))).toBe(
      JSON.stringify(atMember.buildChannelHeads(GROUP_ID))
    );
    expect(window(atAdmin)).toEqual(window(atMember));
    expect(window(atAdmin)).not.toContain(adminsTalk.eventId);
  });
});

describe("admins' own sync between their Hubs", () => {
  function twoHubs() {
    const alice = identity('alice-admin');
    const carol = identity('carol-member');
    const admins = new Set([alice.address]);
    const members = new Set([alice.address, carol.address]);
    const net = network([{ who: alice }, { who: carol }], admins, members);
    return { alice, carol, admins, members, ...net };
  }

  it('catches a newly made admin up on an earlier admins-only message, with no newer event', async () => {
    const { alice, carol, admins, router, hub, setRole } = twoHubs();
    await settle(200);
    const earlier = adminsOnly(hub(alice), 'sync-a-1', 'before');
    expect((await hub(alice).manager.publishEvent(earlier)).ok).toBe(true);
    await settle(300);
    expect(hub(carol).db.hasEvent(earlier.eventId)).toBe(false);

    admins.add(carol.address);
    // Core's earlier answer about Carol has expired on Alice's Hub.
    (hub(alice).manager as any).groupAdminValidationCache.clear();
    const mark = router.received.length;
    setRole(carol);
    expect(await waitFor(() => hub(carol).db.hasEvent(earlier.eventId))).toBe(
      true
    );
    const digests = receivedSince(router, mark).filter(
      (item) => item.kind === 'admin_digest_v1'
    );
    expect(digests.map((item) => [item.from, item.to])).toEqual(
      expect.arrayContaining([
        [carol.presence, alice.presence],
        [alice.presence, carol.presence],
      ])
    );
    // Nothing newer was published.
    expect(
      receivedSince(router, mark).filter(
        (item) => item.kind === 'admin_notice_v1'
      )
    ).toEqual([]);
  });

  it('stops for an admin no more: no notice, its digest dropped, admin streams refused', async () => {
    const { alice, carol, admins, router, hub, setRole } = twoHubs();
    admins.add(carol.address);
    setRole(carol);
    await settle(300);
    admins.delete(carol.address);
    for (const who of [alice, carol]) {
      (hub(who).manager as any).groupAdminValidationCache.clear();
    }
    setRole(carol);
    await settle(200);
    const mark = router.received.length;
    const later = adminsOnly(hub(alice), 'sync-a-2', 'after');
    expect((await hub(alice).manager.publishEvent(later)).ok).toBe(true);
    await settle(300);
    expect(
      receivedSince(router, mark).filter(
        (item) => item.to === carol.presence && item.kind === 'admin_notice_v1'
      )
    ).toEqual([]);

    // An admin digest reaching Carol's Hub starts nothing there.
    const atCarol = hub(carol).manager as any;
    router.deliverTo(
      carol,
      (hub(alice).manager as any).buildAdminDigestWire(GROUP_ID),
      alice,
      { overLink: true }
    );
    await settle(300);
    expect(
      [...atCarol.authorManifestSyncs.values()].filter(
        (session: any) => session.audience === 'admin'
      )
    ).toEqual([]);
    expect(
      receivedSince(router, mark).filter(
        (item) =>
          item.from === carol.presence && item.kind === 'admin_digest_v1'
      )
    ).toEqual([]);

    // Alice's Hub serves Carol neither the admin tree nor an admin stream.
    const atAlice = hub(alice).manager as any;
    expect(
      await atAlice.requesterMayGetAdminStreams(
        GROUP_ID,
        carol.address,
        carol.presence
      )
    ).toBe(false);
    const adminRoot = atAlice.adminAuthorTree(GROUP_ID).root;
    expect(await atAlice.authorTreeAudienceForRoot(GROUP_ID, adminRoot)).toBe(
      'admin'
    );
    expect(hub(carol).db.hasEvent(later.eventId)).toBe(false);
  });

  it('serves admin streams only to an admin whose Hub opens envelopes', async () => {
    const { alice, carol, admins, hub } = twoHubs();
    const atAlice = hub(alice).manager as any;
    const stranger = presenceHash();
    admins.add(carol.address);
    atAlice.groupAdminValidationCache.clear();
    // An admin, but a Hub not known to open envelopes.
    expect(
      await atAlice.requesterMayGetAdminStreams(
        GROUP_ID,
        carol.address,
        stranger
      )
    ).toBe(false);
    // Known through its hello, over a link.
    atAlice.handleWire(
      (hub(carol).manager as any).buildHelloWire(),
      carol.presence,
      carol.presence,
      false,
      -1,
      'link-carol'
    );
    expect(
      await atAlice.requesterMayGetAdminStreams(
        GROUP_ID,
        carol.address,
        carol.presence
      )
    ).toBe(true);
    // A member, whatever its Hub.
    admins.delete(carol.address);
    atAlice.groupAdminValidationCache.clear();
    expect(
      await atAlice.requesterMayGetAdminStreams(
        GROUP_ID,
        carol.address,
        carol.presence
      )
    ).toBe(false);
  });

  it('takes a hello or an admin digest into account only when it came over a link', async () => {
    const alice = identity('alice-admin');
    const bob = identity('bob-admin');
    const gary = identity('gary-older-admin');
    const admins = new Set([alice.address, bob.address, gary.address]);
    const { router, hub } = network(
      [{ who: alice }, { who: bob }, { who: gary }],
      admins,
      new Set(admins)
    );
    await settle(300);
    // Gary's Hub stands for an older one: it sends nothing of its own here.
    hub(gary).manager.close();
    const atAlice = hub(alice).manager as any;
    const full = atAlice.buildHelloWire() as { f: string[] };
    const older = { ...full, f: full.f.filter((feature) => feature !== 'e2') };
    // Over their links: Gary's Hub doesn't open envelopes, Bob's does.
    router.deliverTo(alice, older, gary, { overLink: true });
    router.deliverTo(alice, full, bob, { overLink: true });
    await settle(100);
    atAlice.adminSyncPeers.clear();
    const event = adminsOnly(hub(alice), 'link-only-a-1');
    expect((await hub(alice).manager.publishEvent(event)).ok).toBe(true);
    const served = async (who: Identity) =>
      (
        await atAlice.filterEventsForRequesterReadAccess(
          GROUP_ID,
          [hub(alice).db.getEvent(event.eventId)],
          who.address,
          who.presence
        )
      ).length;
    expect(await served(gary)).toBe(0);
    expect(await served(bob)).toBe(1);

    // A single packet can name any Hub as its sender: a hello in one that
    // names Gary's Hub and says it opens envelopes changes nothing,
    router.deliverTo(alice, full, gary);
    await settle(100);
    expect(await served(gary)).toBe(0);
    // nor does an admin digest in one,
    router.deliverTo(
      alice,
      {
        t: 'RCHAT',
        v: 3,
        k: 'admin_digest_v1',
        g: GROUP_ID,
        d: { r: 'a'.repeat(43), n: 0, ts: Date.now() },
      },
      gary
    );
    await settle(300);
    expect(await served(gary)).toBe(0);
    expect(atAlice.currentAdminSyncPeers(GROUP_ID)).toEqual([]);
    // and one naming Bob's Hub without envelopes doesn't shut it out.
    router.deliverTo(alice, older, bob);
    await settle(100);
    expect(await served(bob)).toBe(1);
    expect(await atAlice.adminHubPeers(GROUP_ID)).toContain(bob.presence);

    // The same hello over Gary's own link is what counts.
    router.deliverTo(alice, full, gary, { overLink: true });
    await settle(100);
    expect(await served(gary)).toBe(1);
  });

  it("drops an admin digest from a Hub that isn't an admin's", async () => {
    const { alice, carol, router, hub } = twoHubs();
    await settle(200);
    const atAlice = hub(alice).manager as any;
    // Carol's Hub, a member's, sends what an admin's Hub would.
    router.deliverTo(
      alice,
      {
        t: 'RCHAT',
        v: 3,
        k: 'admin_digest_v1',
        g: GROUP_ID,
        d: { r: 'A'.repeat(43), n: 1, ts: Date.now() },
      },
      carol,
      { overLink: true }
    );
    await settle(300);
    expect(atAlice.currentAdminSyncPeers(GROUP_ID)).toEqual([]);
    expect(
      [...atAlice.authorManifestSyncs.values()].filter(
        (session: any) => session.audience === 'admin'
      )
    ).toEqual([]);
  });

  it("serves the admin tree's manifest and an admin stream's range only to an admin's Hub", async () => {
    const alice = identity('alice-admin');
    const bob = identity('bob-admin');
    const carol = identity('carol-member');
    const admins = new Set([alice.address, bob.address]);
    const { hub } = network(
      [{ who: alice }, { who: bob }, { who: carol }],
      admins,
      new Set([alice.address, bob.address, carol.address])
    );
    await settle(200);
    const event = adminsOnly(hub(alice), 'serve-a-1');
    expect((await hub(alice).manager.publishEvent(event)).ok).toBe(true);
    const atAlice = hub(alice).manager as any;
    const bridge = atAlice.bridge;
    const rejected: string[] = [];
    const sent: string[] = [];
    bridge.rejectReticulumChatResourceDetailed = async (input: any) => {
      rejected.push(input.reason);
      return { ok: true };
    };
    bridge.sendReticulumChatResourceDetailed = async (input: any) => {
      // Manifests and author ranges only (Bob's Hub also fetches the event
      // after its notice).
      const type = String(input.metadata?.logicalResourceType ?? '');
      if (/author_(manifest|range)/.test(type)) sent.push(type);
      return { ok: true };
    };
    bridge.authorizeReticulumChatResourceDetailed = async () => ({ ok: true });
    // Both Hubs said in their hello that they open envelopes.
    for (const who of [bob, carol]) {
      atAlice.handleWire(
        (hub(who).manager as any).buildHelloWire(),
        who.presence,
        who.presence,
        false,
        -1,
        `link-${who.label}`
      );
    }
    const adminRoot = atAlice.adminAuthorTree(GROUP_ID).root;
    const asManifest = async (who: Identity) => {
      const transferId = Buffer.from(nacl.randomBytes(8)).toString('hex');
      const request = await (
        hub(who).manager as any
      ).buildSignedAuthorManifestRequest({
        transferId,
        groupId: GROUP_ID,
        root: adminRoot,
        baseRoot: (hub(who).manager as any).adminAuthorTree(GROUP_ID).root,
        requesterPeerHash: who.presence,
        providerPeerHash: alice.presence,
      });
      expect(request).toBeTruthy();
      await atAlice.authorizeAuthorManifestResource(
        {
          linkId: `l-${transferId}`,
          transferId,
          peerPresenceHash: who.presence,
        },
        request
      );
    };
    const asRange = async (who: Identity) => {
      const transferId = Buffer.from(nacl.randomBytes(8)).toString('hex');
      const request = await (
        hub(who).manager as any
      ).buildSignedLinkedAuthorRangeRequest({
        transferId,
        groupId: GROUP_ID,
        range: {
          a: alice.address,
          s: event.authorStreamId,
          from: 1,
          to: 1,
        },
        requesterPeerHash: who.presence,
        providerPeerHash: alice.presence,
      });
      expect(request).toBeTruthy();
      await atAlice.authorizeLinkedAuthorRangeResource(
        {
          linkId: `l-${transferId}`,
          transferId,
          peerPresenceHash: who.presence,
        },
        request
      );
    };

    await asManifest(carol);
    await asRange(carol);
    expect(rejected).toEqual([
      'author_manifest_unavailable',
      'no_history_events',
    ]);
    expect(sent).toEqual([]);

    await asManifest(bob);
    await asRange(bob);
    expect(rejected).toHaveLength(2);
    expect(sent).toEqual([
      'reticulum_chat_author_manifest',
      'reticulum_chat_author_range',
    ]);
  });

  it("asks only admins' Hubs for an admin stream's gaps", async () => {
    const { alice, carol, admins, hub } = twoHubs();
    const atAlice = hub(alice).manager as any;
    const db = hub(alice).db;
    const admin = identity('other-admin');
    const range = { a: admin.address, s: 'e'.repeat(32), from: 1, to: 3 };
    db.recordAdminAuthorStream(GROUP_ID, range.a, range.s, 'manifest');
    // Carol's Hub is subscribed to the group but no admin's.
    expect(atAlice.getAuthorGapRepairCandidates(GROUP_ID, range)).not.toContain(
      carol.presence
    );
    // Noted without Core saying its account is an admin: still not asked,
    // and dropped once Core says it isn't.
    atAlice.noteAdminSyncPeer(GROUP_ID, carol.presence);
    expect(atAlice.getAuthorGapRepairCandidates(GROUP_ID, range)).not.toContain(
      carol.presence
    );
    expect(
      await waitFor(
        () => !atAlice.currentAdminSyncPeers(GROUP_ID).includes(carol.presence)
      )
    ).toBe(true);
    // Made an admin, as an admin digest from it is taken: Core says so first.
    admins.add(carol.address);
    atAlice.groupAdminValidationCache.clear();
    expect(await atAlice.isAdminHubPeer(GROUP_ID, carol.presence)).toBe(true);
    atAlice.noteAdminSyncPeer(GROUP_ID, carol.presence);
    expect(atAlice.getAuthorGapRepairCandidates(GROUP_ID, range)).toContain(
      carol.presence
    );
  });

  it("asks a former admin's Hub nothing about admin streams once Core says its account isn't an admin", async () => {
    const alice = identity('alice-admin');
    const carol = identity('carol-admin-then-member');
    // An admin whose own Hub is offline (no lease): its admins-only events
    // reach Alice's Hub through other admins' Hubs.
    const dave = identity('dave-admin-offline');
    const admins = new Set([alice.address, carol.address, dave.address]);
    const members = new Set([alice.address, carol.address, dave.address]);
    const { hub, setRole } = network(
      [{ who: alice }, { who: carol }],
      admins,
      members
    );
    const atAlice = hub(alice).manager as any;
    const atCarol = hub(carol).manager as any;
    // While Carol is an admin her Hub takes part in admins' own sync.
    expect(
      await waitFor(() =>
        atAlice.currentAdminSyncPeers(GROUP_ID).includes(carol.presence)
      )
    ).toBe(true);

    // Carol is demoted: Core says so, Alice's Hub's kept answer about her
    // runs out, and Carol's window hands her Hub the new list.
    admins.delete(carol.address);
    atAlice.groupAdminValidationCache.clear();
    atCarol.groupAdminValidationCache.clear();
    setRole(carol);
    await settle(300);

    // Alice's Hub then misses Dave's admins-only event #3 (it holds #4).
    const daveStream = 'e'.repeat(32);
    hub(alice).db.recordAdminAuthorStream(
      GROUP_ID,
      dave.address,
      daveStream,
      'event'
    );
    const range = { a: dave.address, s: daveStream, from: 3, to: 3 };
    expect(atAlice.getAuthorGapRepairCandidates(GROUP_ID, range)).not.toContain(
      carol.presence
    );
    // Core is asked about her again, and her Hub is dropped.
    expect(
      await waitFor(
        () => !atAlice.currentAdminSyncPeers(GROUP_ID).includes(carol.presence)
      )
    ).toBe(true);

    // The background repair: no range request reaches Carol's Hub.
    const rangesAtCarol: any[] = [];
    const authorize = atCarol.authorizeResource.bind(atCarol);
    atCarol.authorizeResource = async (payload: any) => {
      if (
        payload?.auth?.type === 'RETICULUM_CHAT_LINKED_AUTHOR_RANGE_REQUEST'
      ) {
        rangesAtCarol.push(payload.auth);
      }
      return authorize(payload);
    };
    hub(alice).db.ensureMissingRange(
      GROUP_ID,
      dave.address,
      daveStream,
      3,
      3,
      ''
    );
    atAlice.backgroundAuthorGapGroupNextAttemptAt.clear();
    atAlice.processBackgroundAuthorGapRepair();
    await waitFor(() => rangesAtCarol.length > 0, 3_000);
    expect(rangesAtCarol).toEqual([]);
    expect(atAlice.getAuthorGapRepairCandidates(GROUP_ID, range)).not.toContain(
      carol.presence
    );
  });

  it("asks an admin's Hub again once Core confirms its account, after its kept answer ran out", async () => {
    const { alice, carol, admins, hub } = twoHubs();
    const atAlice = hub(alice).manager as any;
    const range = { a: alice.address, s: 'e'.repeat(32), from: 1, to: 1 };
    hub(alice).db.recordAdminAuthorStream(GROUP_ID, range.a, range.s, 'event');
    admins.add(carol.address);
    atAlice.groupAdminValidationCache.clear();
    expect(await atAlice.isAdminHubPeer(GROUP_ID, carol.presence)).toBe(true);
    atAlice.noteAdminSyncPeer(GROUP_ID, carol.presence);
    expect(atAlice.getAuthorGapRepairCandidates(GROUP_ID, range)).toContain(
      carol.presence
    );
    // Core's kept answer runs out: left out until Core says so again.
    atAlice.groupAdminValidationCache.clear();
    expect(atAlice.getAuthorGapRepairCandidates(GROUP_ID, range)).not.toContain(
      carol.presence
    );
    expect(
      await waitFor(() =>
        atAlice
          .getAuthorGapRepairCandidates(GROUP_ID, range)
          .includes(carol.presence)
      )
    ).toBe(true);
    expect(atAlice.currentAdminSyncPeers(GROUP_ID)).toContain(carol.presence);
  });

  it("keeps an admin's Hub in admins' sync while Core can't say, and drops it once Core says no or no bound lease names it", async () => {
    const { alice, carol, admins, hub } = twoHubs();
    const atAlice = hub(alice).manager as any;
    const range = { a: alice.address, s: 'e'.repeat(32), from: 1, to: 1 };
    hub(alice).db.recordAdminAuthorStream(GROUP_ID, range.a, range.s, 'event');
    admins.add(carol.address);
    atAlice.groupAdminValidationCache.clear();
    expect(await atAlice.isAdminHubPeer(GROUP_ID, carol.presence)).toBe(true);
    atAlice.noteAdminSyncPeer(GROUP_ID, carol.presence);
    // Core can't be asked (syncing, restarting): her Hub is left out of the
    // candidates until Core confirms it again, but not dropped.
    const askCore = atAlice.validateGroupAdmin;
    atAlice.validateGroupAdmin = async () => {
      throw new Error('Core is syncing');
    };
    atAlice.groupAdminValidationCache.clear();
    expect(atAlice.getAuthorGapRepairCandidates(GROUP_ID, range)).not.toContain(
      carol.presence
    );
    await settle(300);
    expect(atAlice.currentAdminSyncPeers(GROUP_ID)).toContain(carol.presence);
    atAlice.validateGroupAdmin = askCore;
    atAlice.groupAdminValidationUnavailableUntil.clear();
    expect(
      await waitFor(() =>
        atAlice
          .getAuthorGapRepairCandidates(GROUP_ID, range)
          .includes(carol.presence)
      )
    ).toBe(true);
    // Core says she isn't an admin: dropped.
    admins.delete(carol.address);
    atAlice.groupAdminValidationCache.clear();
    expect(atAlice.getAuthorGapRepairCandidates(GROUP_ID, range)).not.toContain(
      carol.presence
    );
    expect(
      await waitFor(
        () => !atAlice.currentAdminSyncPeers(GROUP_ID).includes(carol.presence)
      )
    ).toBe(true);
    // An admin again, and then no bound lease names her Hub: dropped.
    admins.add(carol.address);
    atAlice.groupAdminValidationCache.clear();
    expect(await atAlice.isAdminHubPeer(GROUP_ID, carol.presence)).toBe(true);
    atAlice.noteAdminSyncPeer(GROUP_ID, carol.presence);
    const leases = atAlice.getAccountEndpointLeasesForRouting.bind(atAlice);
    atAlice.getAccountEndpointLeasesForRouting = () =>
      leases().filter((lease: any) => lease.address !== carol.address);
    atAlice.groupAdminValidationCache.clear();
    expect(atAlice.getAuthorGapRepairCandidates(GROUP_ID, range)).not.toContain(
      carol.presence
    );
    expect(
      await waitFor(
        () => !atAlice.currentAdminSyncPeers(GROUP_ID).includes(carol.presence)
      )
    ).toBe(true);
  });
});

// What differed on real Hubs (live test, 2026-12-02): a member made an admin
// got none of the earlier admins-only events until a newer one came.
describe("a new admin's catch-up, as on real Hubs", () => {
  function promoted() {
    const alice = identity('alice-admin');
    const carol = identity('carol-promoted');
    const admins = new Set([alice.address]);
    const members = new Set([alice.address, carol.address]);
    const net = network([{ who: alice }, { who: carol }], admins, members);
    return { alice, carol, admins, members, ...net };
  }

  const digestsFrom = (
    router: any,
    mark: number,
    from: Identity,
    to: Identity
  ) =>
    receivedSince(router, mark).filter(
      (item) =>
        item.kind === 'admin_digest_v1' &&
        item.from === from.presence &&
        item.to === to.presence
    );

  async function earlierAdminsOnly(
    hub: (who: Identity) => Hub,
    alice: Identity
  ) {
    await settle(200);
    const earlier = adminsOnly(hub(alice), 'real-hubs-a-1', 'before');
    expect((await hub(alice).manager.publishEvent(earlier)).ok).toBe(true);
    await settle(300);
    return earlier;
  }

  /**
   * Core lists Carol as an admin; a group digest from Carol's Hub makes
   * Alice's send it her admin digest before Carol's window has read its
   * admin list again, so Carol's Hub drops it.
   */
  async function sentBeforeCarolsWindowKnew(net: ReturnType<typeof promoted>) {
    const { alice, carol, admins, router, hub } = net;
    admins.add(carol.address);
    const atAlice = hub(alice).manager as any;
    atAlice.groupAdminValidationCache.clear();
    const mark = router.received.length;
    await atAlice.maybeSendAdminDigestToHub(GROUP_ID, carol.presence);
    await settle(200);
    expect(digestsFrom(router, mark, alice, carol)).toHaveLength(1);
    expect(
      [...(hub(carol).manager as any).authorManifestSyncs.values()].filter(
        (session: any) => session.audience === 'admin'
      )
    ).toEqual([]);
    return { atAlice, mark };
  }

  it("answers a new admin's digest at once, though its Hub dropped the one sent before its window knew", async () => {
    const net = promoted();
    const { alice, carol, router, hub, setRole } = net;
    const earlier = await earlierAdminsOnly(hub, alice);
    const { atAlice, mark } = await sentBeforeCarolsWindowKnew(net);
    // A while later (past the minimum interval), Carol's window reads it.
    atAlice.adminDigestSent.get(`${GROUP_ID}:${carol.presence}`).at -= 10_000;
    setRole(carol);
    expect(
      await waitFor(() => hub(carol).db.hasEvent(earlier.eventId), 4_000)
    ).toBe(true);
    expect(digestsFrom(router, mark, alice, carol)).toHaveLength(2);
  });

  it('keeps an admin digest only while it can still be acted on', async () => {
    const net = promoted();
    const { alice, carol, hub, setRole } = net;
    await earlierAdminsOnly(hub, alice);
    await sentBeforeCarolsWindowKnew(net);
    const atCarol = hub(carol).manager as any;
    const hold = atCarol.promotionHolds.get(GROUP_ID);
    expect(hold.adminDigests).toHaveLength(1);
    // The window's read comes after the digest is past the age a digest may
    // be acted on (2 minutes), well within the hold's 6.
    hold.adminDigests[0].wire.d.ts -= 3 * 60_000;
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    try {
      setRole(carol);
      await settle(300);
      const replayed = info.mock.calls
        .map((call) => String(call[0]))
        .find((line) => line.includes('promotion_hold_replayed'));
      expect(replayed ?? '').toContain('admin_digests=0');
    } finally {
      info.mockRestore();
    }
  });

  it('sends an answer held back by the minimum interval once it has passed', async () => {
    const net = promoted();
    const { alice, carol, router, hub, setRole } = net;
    const earlier = await earlierAdminsOnly(hub, alice);
    const { mark } = await sentBeforeCarolsWindowKnew(net);
    // Carol's window reads it at once: Alice's answer must wait 5 s (what
    // Carol's Hub kept of Alice's first digest has run out here).
    (hub(carol).manager as any).promotionHolds.clear();
    setRole(carol);
    await settle(1_000);
    expect(hub(carol).db.hasEvent(earlier.eventId)).toBe(false);
    expect(
      await waitFor(() => hub(carol).db.hasEvent(earlier.eventId), 9_000)
    ).toBe(true);
    expect(digestsFrom(router, mark, alice, carol)).toHaveLength(2);
  }, 20_000);

  it('answers one Hub at most once in a while, so two Hubs never keep answering each other', async () => {
    const alice = identity('alice-admin');
    const bob = identity('bob-admin');
    const admins = new Set([alice.address, bob.address]);
    const { router, hub } = network(
      [{ who: alice }, { who: bob }],
      admins,
      new Set(admins)
    );
    await settle(300);
    const atAlice = hub(alice).manager as any;
    const key = `${GROUP_ID}:${bob.presence}`;
    const mark = router.received.length;
    atAlice.adminDigestSent.delete(key);
    await atAlice.answerAdminDigest(GROUP_ID, bob.presence);
    // Past the minimum interval, but not the answer interval.
    atAlice.adminDigestSent.get(key).at -= 10_000;
    await atAlice.answerAdminDigest(GROUP_ID, bob.presence);
    await settle(200);
    expect(digestsFrom(router, mark, alice, bob)).toHaveLength(1);
  });

  it("takes the answer when the window's flag isn't authoritative and Core's kept answer about the account predates the promotion", async () => {
    const { alice, carol, admins, hub } = promoted();
    const earlier = await earlierAdminsOnly(hub, alice);
    const atCarol = hub(carol).manager as any;
    // Carol's Hub asked Core about her account a moment before.
    expect(await atCarol.getCoreGroupAdminStatus(GROUP_ID, carol.address)).toBe(
      'not_admin'
    );
    admins.add(carol.address);
    (hub(alice).manager as any).groupAdminValidationCache.clear();
    hub(carol).manager.setLocalGroupMemberships([
      { groupId: GROUP_ID, localAddress: carol.address, isAdmin: true } as any,
    ]);
    expect(
      await waitFor(() => hub(carol).db.hasEvent(earlier.eventId), 4_000)
    ).toBe(true);
  });

  it('acts on an admin digest it kept from before the window said the account is an admin, once it does', async () => {
    const net = promoted();
    const { alice, carol, router, hub, setRole } = net;
    const earlier = await earlierAdminsOnly(hub, alice);
    const asked: unknown[] = [];
    hub(carol).manager.on('adminGroupsStale', (payload) => asked.push(payload));
    const { atAlice } = await sentBeforeCarolsWindowKnew(net);
    router.deliverTo(carol, atAlice.buildAdminDigestWire(GROUP_ID), alice, {
      overLink: true,
    });
    // Alice's Hub sends nothing more: what Carol's Hub kept must do.
    atAlice.sendAdminDigestToPeer = async () => 'unchanged';
    atAlice.answerAdminDigest = async () => undefined;
    await settle(300);
    expect(asked).toEqual([{ groupId: GROUP_ID, account: carol.address }]);
    expect(hub(carol).db.hasEvent(earlier.eventId)).toBe(false);
    setRole(carol);
    expect(
      await waitFor(() => hub(carol).db.hasEvent(earlier.eventId), 4_000)
    ).toBe(true);
  });

  it("pulls an admin notice's event it kept from before the window said the account is an admin, once it does", async () => {
    const { alice, carol, admins, hub, setRole } = promoted();
    await settle(200);
    // Core lists Carol as an admin; Alice's Hub sends the next admins-only
    // message's notice to hers, whose window hasn't read its list again.
    admins.add(carol.address);
    (hub(alice).manager as any).groupAdminValidationCache.clear();
    const atCarol = hub(carol).manager as any;
    const asked: unknown[] = [];
    atCarol.on('adminGroupsStale', (payload: unknown) => asked.push(payload));
    const later = adminsOnly(hub(alice), 'real-hubs-a-2', 'after');
    expect((await hub(alice).manager.publishEvent(later)).ok).toBe(true);
    expect(await waitFor(() => asked.length > 0, 3_000)).toBe(true);
    const pulling = () =>
      [...atCarol.pendingEventPulls.keys()].some((key: string) =>
        key.includes(later.eventId)
      );
    expect(pulling()).toBe(false);
    expect(hub(carol).db.hasEvent(later.eventId)).toBe(false);
    // Her window reads it: the kept notice's event is asked for at once.
    setRole(carol);
    expect(pulling() || hub(carol).db.hasEvent(later.eventId)).toBe(true);
    expect(
      await waitFor(() => hub(carol).db.hasEvent(later.eventId), 4_000)
    ).toBe(true);
  });

  it("runs a new admin's sync beside a members' one that holds the group's slot", async () => {
    const { alice, carol, admins, hub, setRole } = promoted();
    const earlier = await earlierAdminsOnly(hub, alice);
    const atCarol = hub(carol).manager as any;
    // Members' streams being synced with a Hub that doesn't answer.
    const stuck = presenceHash();
    const stuckKey = `${GROUP_ID}:${'d'.repeat(64)}`;
    atCarol.authorManifestSyncs.set(stuckKey, {
      key: stuckKey,
      audience: 'shared',
      groupId: GROUP_ID,
      remoteRoot: 'd'.repeat(64),
      baseRoot: '',
      baseHeads: [],
      candidates: [stuck],
      attemptedPeers: new Set([stuck]),
      status: 'active',
      createdAt: Date.now(),
      expiresAt: Date.now() + 120_000,
      retryAt: 0,
      rounds: 0,
      activePeer: stuck,
    });
    atCarol.activeAuthorManifestSyncByGroup.set(GROUP_ID, stuckKey);
    admins.add(carol.address);
    (hub(alice).manager as any).groupAdminValidationCache.clear();
    setRole(carol);
    // More members' syncs keep coming meanwhile.
    const local = await atCarol.ensureAuthorTreeSnapshot(GROUP_ID);
    for (const fill of ['1', '2', '3']) {
      atCarol.enqueueAuthorManifestSync(
        stuck,
        GROUP_ID,
        fill.repeat(64),
        local
      );
      await settle(100);
    }
    expect(
      await waitFor(() => hub(carol).db.hasEvent(earlier.eventId), 4_000)
    ).toBe(true);
    expect(atCarol.activeAuthorManifestSyncByGroup.get(GROUP_ID)).toBe(
      stuckKey
    );
  });

  it("keeps a waiting admin sync when members' syncs pile up for the group", async () => {
    const { carol, admins, hub, setRole } = promoted();
    await settle(200);
    admins.add(carol.address);
    setRole(carol);
    const atCarol = hub(carol).manager as any;
    // Two other groups' syncs take every running slot.
    atCarol.activeAuthorManifestSyncByGroup.set(9001, 'other-1');
    atCarol.activeAuthorManifestSyncByGroup.set(9002, 'other-2');
    const peer = presenceHash();
    const local = await atCarol.ensureAuthorTreeSnapshot(GROUP_ID);
    atCarol.enqueueAuthorManifestSync(
      peer,
      GROUP_ID,
      'a'.repeat(64),
      atCarol.adminAuthorTree(GROUP_ID),
      'admin'
    );
    for (const fill of ['1', '2', '3']) {
      atCarol.enqueueAuthorManifestSync(peer, GROUP_ID, fill.repeat(64), local);
    }
    expect(
      [...atCarol.authorManifestSyncs.values()]
        .filter((session: any) => session.audience === 'admin')
        .map((session: any) => [session.remoteRoot, session.status])
    ).toEqual([['a'.repeat(64), 'queued']]);
    atCarol.activeAuthorManifestSyncByGroup.clear();
  });

  it("tells admins' Hubs again when the admin key list is handed over", async () => {
    const { alice, carol, admins, router, hub, setRole } = promoted();
    admins.add(carol.address);
    (hub(alice).manager as any).groupAdminValidationCache.clear();
    setRole(carol);
    await settle(300);
    const atCarol = hub(carol).manager as any;
    // Some time later (past the minimum interval).
    atCarol.adminDigestSent.clear();
    const mark = router.received.length;
    hub(carol).manager.setE2eKeys({
      account: carol.address,
      group: [{ groupId: GROUP_ID, scope: 'g', keyNumber: 1, key: GROUP_KEY }],
    });
    await settle(500);
    expect(digestsFrom(router, mark, carol, alice)).toEqual([]);
    hub(carol).manager.setE2eKeys({
      account: carol.address,
      group: [{ groupId: GROUP_ID, scope: 'a', keyNumber: 1, key: ADMIN_KEY }],
    });
    expect(
      await waitFor(
        () => digestsFrom(router, mark, carol, alice).length > 0,
        2_000
      )
    ).toBe(true);
  });

  it('says at info level why an admin digest was dropped, once a minute, with no key or address', async () => {
    const { alice, carol, router, hub } = promoted();
    await settle(200);
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    try {
      const wire = (hub(alice).manager as any).buildAdminDigestWire(GROUP_ID);
      router.deliverTo(carol, wire, alice, { overLink: true });
      router.deliverTo(carol, wire, alice, { overLink: true });
      await settle(300);
      const lines = info.mock.calls
        .map((call) => String(call[0]))
        .filter((line) => line.includes('admin_digest_'));
      // Carol is in the group: kept, in case she was just made an admin.
      expect(lines).toEqual([
        `[ReticulumChat] admin_digest_dropped group=${GROUP_ID} peer=${alice.presence.slice(0, 16)} reason=not_admin_here_kept`,
      ]);
      expect(lines.join()).not.toContain(alice.address);
    } finally {
      info.mockRestore();
    }
  });
});

describe("admins' settings and requests", () => {
  it("never gives members' Hubs admins-only settings, and a member's Hub refuses them", async () => {
    const admin = identity('admin');
    const member = identity('member');
    const { hub } = network(
      [{ who: admin }, { who: member }],
      new Set([admin.address]),
      new Set([admin.address, member.address])
    );
    const settings = signGroupEvent(admin, {
      eventId: 'settings-a-1',
      authorStreamId: 'a'.repeat(32),
      authorSeq: 1,
      scope: 'a',
      channelId: 'ch-board',
      eventType: 'channel_create',
      plaintext: JSON.stringify({
        channelId: 'ch-board',
        name: 'Board',
        position: 4,
        readMode: 'admins',
        writeMode: 'admins',
      }),
    });
    const membersSettings = signGroupEvent(admin, {
      eventId: 'settings-g-1',
      authorStreamId: SHARED_STREAM,
      authorSeq: 1,
      scope: 'g',
      channelId: 'ch-team',
      eventType: 'channel_create',
      plaintext: JSON.stringify({
        channelId: 'ch-team',
        name: 'Team',
        position: 5,
        readMode: 'members',
        writeMode: 'members',
      }),
    });
    const atMember = hub(member).manager as any;
    await expect(atMember.e2eOnlyRefusal(settings)).resolves.toBe(
      'refuse_reader'
    );
    await expect(atMember.e2eOnlyRefusal(membersSettings)).resolves.toBe(
      'accept'
    );
    const atAdmin = hub(admin).manager as any;
    await expect(atAdmin.e2eOnlyRefusal(settings)).resolves.toBe('accept');
    await expect(
      atAdmin.canRequesterReadEvent(settings, member.address)
    ).resolves.toBe(false);
    await expect(
      atAdmin.canRequesterReadEvent(settings, admin.address)
    ).resolves.toBe(true);
    await expect(
      atAdmin.canRequesterReadEvent(membersSettings, member.address)
    ).resolves.toBe(true);
    const served = await atAdmin.filterEventsForRequesterReadAccess(
      GROUP_ID,
      [settings, membersSettings],
      member.address
    );
    expect(served.map((event: ReticulumChatEvent) => event.eventId)).toEqual([
      'settings-g-1',
    ]);
  });

  it("asks only admins' Hubs about a channel only admins read, and names no admins-only event to members' Hubs", async () => {
    const alice = identity('alice-admin');
    const bob = identity('bob-admin');
    const carol = identity('carol-member');
    const { hub } = network(
      [{ who: alice }, { who: bob }, { who: carol }],
      new Set([alice.address, bob.address]),
      new Set([alice.address, bob.address, carol.address])
    );
    const atAlice = hub(alice).manager as any;
    const asked: Array<[string, string, string | null]> = [];
    atAlice.requestLinkedHistoryPage = async (
      peer: string,
      _groupId: number,
      channelId: string,
      cursor: { eventId: string } | null
    ) => {
      asked.push([peer, channelId, cursor?.eventId ?? null]);
    };
    atAlice.requestStateHeadsFromPeer = () => undefined;
    atAlice.getInterestedPeers = () => [carol.presence, bob.presence];
    atAlice.isChannelAdminPrivate = (_groupId: number, channelId: string) =>
      channelId === 'ch-board';
    const now = Date.now();
    const membersEvent = signGroupEvent(alice, {
      eventId: 'read-g-1',
      authorStreamId: SHARED_STREAM,
      authorSeq: 1,
      scope: 'g',
      timestamp: now - 2_000,
    });
    const adminEvent = signGroupEvent(alice, {
      eventId: 'read-a-1',
      authorStreamId: 'a'.repeat(32),
      authorSeq: 1,
      scope: 'a',
      timestamp: now - 1_000,
    });

    atAlice.requestNetworkHistoryForRead(
      GROUP_ID,
      'ch-board',
      [adminEvent],
      {},
      'test'
    );
    await settle(200);
    expect(asked.map(([peer, channel]) => [peer, channel])).toEqual([
      [bob.presence, 'ch-board'],
    ]);

    asked.length = 0;
    atAlice.requestNetworkHistoryForRead(
      GROUP_ID,
      'general',
      [membersEvent, adminEvent],
      {},
      'test'
    );
    await settle(200);
    expect(asked.length).toBeGreaterThan(0);
    for (const [, channel, cursor] of asked) {
      expect(channel).toBe('general');
      expect(cursor).not.toBe('read-a-1');
    }
  });

  it("names no admins-only message nor its time to a member's Hub when the window reads older messages from one", async () => {
    const alice = identity('alice-admin');
    const carol = identity('carol-member');
    const { hub } = network(
      [{ who: alice }, { who: carol }],
      new Set([alice.address]),
      new Set([alice.address, carol.address])
    );
    const atAlice = hub(alice).manager as any;
    const atCarol = hub(carol).manager as any;
    expect(
      await waitFor(() =>
        atAlice.getInterestedPeers(GROUP_ID).includes(carol.presence)
      )
    ).toBe(true);
    const now = Date.now();
    // A members' message, then an "Admins only" one in general: the oldest
    // message Alice's open chat shows once she scrolled up to it.
    const membersMessage = signGroupEvent(carol, {
      eventId: 'cursor-g-1',
      authorStreamId: SHARED_STREAM,
      authorSeq: 1,
      scope: 'g',
      timestamp: now - 60_000,
    });
    expect(atAlice.acceptEvent(membersMessage, false)).toBe(true);
    const secret = adminsOnly(hub(alice), 'cursor-a-1', 'board talk');
    expect((await hub(alice).manager.publishEvent(secret)).ok).toBe(true);
    await settle(200);
    expect(hub(carol).db.hasEvent(secret.eventId)).toBe(false);

    const requested = vi.spyOn(atAlice, 'requestLinkedHistoryPage');
    const pagesAtCarol: any[] = [];
    const authorize = atCarol.authorizeResource.bind(atCarol);
    atCarol.authorizeResource = async (payload: any) => {
      if (payload?.auth?.type === 'RETICULUM_CHAT_HISTORY_PAGE_REQUEST') {
        pagesAtCarol.push(payload.auth);
      }
      return authorize(payload);
    };

    // What the window's "load older" asks main for (useReticulumGroupChat).
    hub(alice).manager.getMessageHistory(GROUP_ID, 'general', 50, {
      beforeTimestamp: secret.timestamp,
      beforeEventId: secret.eventId,
      repairNetwork: true,
    } as any);
    await settle(500);
    await waitFor(() => pagesAtCarol.length > 0, 3_000);

    const namesSecret = (cursor: any) =>
      !!cursor &&
      (cursor.eventId === secret.eventId ||
        cursor.id === secret.eventId ||
        cursor.feedTimestamp === secret.timestamp ||
        cursor.ts === secret.timestamp);
    const toCarol = requested.mock.calls
      .filter((call) => call[0] === carol.presence)
      .map((call) => call[3] as { eventId: string; feedTimestamp: number });
    expect(toCarol.length).toBeGreaterThan(0);
    expect(toCarol.filter(namesSecret)).toEqual([]);
    expect(
      pagesAtCarol.filter(
        (auth) => namesSecret(auth.before) || namesSecret(auth.after)
      )
    ).toEqual([]);
    // It starts at the members' message the window holds.
    expect(toCarol[0]).toEqual({
      eventId: membersMessage.eventId,
      feedTimestamp: membersMessage.timestamp,
    });
  });

  it("starts a read from an admins-only message at the nearest members' message past it", async () => {
    const alice = identity('alice-admin');
    const carol = identity('carol-member');
    const { hub } = network(
      [{ who: alice }, { who: carol }],
      new Set([alice.address]),
      new Set([alice.address, carol.address])
    );
    const atAlice = hub(alice).manager as any;
    const asked: Array<[string, unknown]> = [];
    atAlice.requestLinkedHistoryPage = async (
      _peer: string,
      _groupId: number,
      _channelId: string,
      cursor: unknown,
      direction: string,
      _metadata: boolean,
      reason: string
    ) => {
      if (reason === 'test') asked.push([direction, cursor]);
    };
    atAlice.requestStateHeadsFromPeer = () => undefined;
    atAlice.getInterestedPeers = () => [carol.presence];
    const now = Date.now();
    const older = signGroupEvent(carol, {
      eventId: 'near-g-1',
      authorStreamId: SHARED_STREAM,
      authorSeq: 1,
      scope: 'g',
      timestamp: now - 3_000,
    });
    const secret = signGroupEvent(alice, {
      eventId: 'near-a-1',
      authorStreamId: 'a'.repeat(32),
      authorSeq: 1,
      scope: 'a',
      timestamp: now - 2_000,
    });
    const newer = signGroupEvent(carol, {
      eventId: 'near-g-2',
      authorStreamId: SHARED_STREAM,
      authorSeq: 2,
      scope: 'g',
      timestamp: now - 1_000,
    });
    for (const event of [older, secret, newer]) {
      expect(atAlice.acceptEvent(event, false)).toBe(true);
    }
    const cursorOf = (event: ReticulumChatEvent) => ({
      eventId: event.eventId,
      feedTimestamp: event.timestamp,
    });

    // Older messages than the admins-only one: asked from the members'
    // message after it, so the page covers what lies between.
    atAlice.requestNetworkHistoryForRead(
      GROUP_ID,
      'general',
      [older],
      { beforeTimestamp: secret.timestamp, beforeEventId: secret.eventId },
      'test'
    );
    // Newer ones: from the members' message before it.
    atAlice.requestNetworkHistoryForRead(
      GROUP_ID,
      'general',
      [newer],
      { afterTimestamp: secret.timestamp, afterEventId: secret.eventId },
      'test'
    );
    // A members' message as the window's cursor goes out as it is.
    atAlice.requestNetworkHistoryForRead(
      GROUP_ID,
      'general',
      [],
      { beforeTimestamp: older.timestamp, beforeEventId: older.eventId },
      'test'
    );
    await settle(200);
    expect(asked).toEqual([
      ['before', cursorOf(newer)],
      ['after', cursorOf(older)],
      ['before', cursorOf(older)],
    ]);
  });

  it("asks older admins' Hubs too about a channel whose plain settings say admins read it", async () => {
    const alice = identity('alice-admin');
    const bob = identity('bob-admin');
    const gary = identity('gary-older-admin');
    const admins = new Set([alice.address, bob.address, gary.address]);
    const { router, hub } = network(
      [{ who: alice }, { who: bob }, { who: gary }],
      admins,
      new Set(admins)
    );
    await settle(300);
    hub(gary).manager.close();
    const atAlice = hub(alice).manager as any;
    const full = atAlice.buildHelloWire() as { f: string[] };
    router.deliverTo(
      alice,
      { ...full, f: full.f.filter((feature) => feature !== 'e2') },
      gary,
      { overLink: true }
    );
    router.deliverTo(alice, full, bob, { overLink: true });
    await settle(100);
    const asked: Array<[string, string]> = [];
    atAlice.requestLinkedHistoryPage = async (
      peer: string,
      _groupId: number,
      channelId: string
    ) => {
      asked.push([peer, channelId]);
    };
    for (const channelId of ['ch-plain', 'ch-sealed']) {
      hub(alice).db.upsertChannel({
        groupId: GROUP_ID,
        channelId,
        name: channelId,
        position: 1,
        archived: false,
        writeMode: 'admins',
        readMode: 'admins',
        createdBy: alice.address,
        createdAt: 10_000,
        updatedAt: 10_000,
      } as any);
    }
    // ch-sealed is admins-only by its settings' envelope.
    const db = hub(alice).db as any;
    const flagged = db.isE2eChannelAdminOnly.bind(db);
    db.isE2eChannelAdminOnly = (groupId: number, channelId: string) =>
      channelId === 'ch-sealed' || flagged(groupId, channelId);

    atAlice.requestNetworkHistoryForRead(GROUP_ID, 'ch-plain', [], {}, 'test');
    await settle(200);
    expect(asked.map(([peer]) => peer).sort()).toEqual(
      [bob.presence, gary.presence].sort()
    );

    asked.length = 0;
    atAlice.requestNetworkHistoryForRead(GROUP_ID, 'ch-sealed', [], {}, 'test');
    await settle(200);
    expect(asked.map(([peer]) => peer)).toEqual([bob.presence]);
  });

  it("asks for an admins-only reply's missing parent only at its author's Hub, never a member's", async () => {
    const alice = identity('alice-admin');
    const bob = identity('bob-admin');
    const carol = identity('carol-member');
    const { hub } = network(
      [{ who: alice }, { who: bob }, { who: carol }],
      new Set([alice.address, bob.address]),
      new Set([alice.address, bob.address, carol.address])
    );
    const atAlice = hub(alice).manager as any;
    const asked: Array<[string, string]> = [];
    atAlice.enqueueEventPull = (peer: string, hint: { eventId: string }) => {
      asked.push([peer, hint.eventId]);
    };
    atAlice.getInterestedPeers = () => [carol.presence, bob.presence];
    atAlice.getResourceDiscoveryPeers = () => [carol.presence];
    const reply = (eventId: string, scope: 'g' | 'a', parentId: string) => ({
      ...signGroupEvent(bob, {
        eventId,
        authorStreamId: scope === 'a' ? 'b'.repeat(32) : SHARED_STREAM,
        authorSeq: 1,
        scope,
      }),
      replyToEventId: parentId,
    });

    atAlice.requestMissingReplyTargets(GROUP_ID, [
      reply('reply-a-1', 'a', 'missing-admins-parent'),
    ]);
    expect(asked).toEqual([[bob.presence, 'missing-admins-parent']]);

    // A members' reply's parent may be asked of anyone who has the group.
    asked.length = 0;
    atAlice.requestMissingReplyTargets(GROUP_ID, [
      reply('reply-g-1', 'g', 'missing-members-parent'),
    ]);
    expect(asked.map(([peer]) => peer)).toContain(carol.presence);

    // Should those pulls fail, a relay query (along the group's routes) may
    // name the members' parent only.
    expect(
      atAlice.relayQueryEventIds(GROUP_ID, [
        'missing-admins-parent',
        'missing-members-parent',
      ])
    ).toEqual(['missing-members-parent']);
  });
});

// An admin's delete of an admins-only message replaces its stored envelope
// with the delete marker; the row keeps the admins-only scope.
describe('a deleted admins-only message as a reply target', () => {
  function setup() {
    const alice = identity('alice-admin');
    const bob = identity('bob-admin');
    const carol = identity('carol-member');
    const { hub } = network(
      [{ who: alice }, { who: bob }, { who: carol }],
      new Set([alice.address, bob.address]),
      new Set([alice.address, bob.address, carol.address])
    );
    /** Stores an admins-only event at `at`, then its admin's delete. */
    const storeDeleted = (
      at: Identity,
      author: Identity,
      event: ReticulumChatEvent
    ) => {
      const db = hub(at).db as any;
      expect(db.insertEvent(event, false)).toBe(true);
      db.e2eStatement(
        `UPDATE reticulum_chat_events SET e2e_scope = 'a' WHERE event_id = ?`
      ).run(event.eventId);
      const removal = signGroupEvent(author, {
        eventId: `delete-${event.eventId}`,
        authorStreamId: SHARED_STREAM,
        authorSeq: 9,
        eventType: 'delete',
        channelId: event.channelId,
        targetEventId: event.eventId,
      });
      expect(db.insertEvent(removal, false)).toBe(true);
      return db.getEvent(event.eventId) as ReticulumChatEvent;
    };
    return { alice, bob, carol, hub, storeDeleted };
  }

  it("asks a deleted admins-only reply's missing parent only of admins' Hubs", () => {
    const { alice, bob, carol, hub, storeDeleted } = setup();
    const atAlice = hub(alice).manager as any;
    const asked: Array<[string, string]> = [];
    atAlice.enqueueEventPull = (peer: string, hint: { eventId: string }) => {
      asked.push([peer, hint.eventId]);
    };
    atAlice.getInterestedPeers = () => [carol.presence, bob.presence];
    atAlice.getResourceDiscoveryPeers = () => [carol.presence];
    const sequence = hub(bob).db.reserveAuthorSequence(
      GROUP_ID,
      bob.address,
      'a'
    );
    const deletedReply = storeDeleted(
      alice,
      bob,
      signGroupEvent(bob, {
        eventId: 'deleted-reply',
        authorStreamId: sequence.authorStreamId,
        authorSeq: sequence.authorSeq,
        scope: 'a',
        replyToEventId: 'missing-admins-parent',
      })
    );
    expect(hub(alice).db.isScrubbedAdminScopeEvent(deletedReply)).toBe(true);

    atAlice.requestMissingReplyTargets(GROUP_ID, [deletedReply]);
    expect(asked.map(([peer]) => peer)).not.toContain(carol.presence);
    expect(asked).toEqual([[bob.presence, 'missing-admins-parent']]);
  });

  it("refuses a member's reply or reaction to a deleted admins-only message", async () => {
    const { alice, carol, hub, storeDeleted } = setup();
    const atCarol = hub(carol).manager as any;
    storeDeleted(carol, alice, adminsOnly(hub(alice), 'deleted-parent'));
    const aimed = (eventId: string, fields: Partial<ReticulumChatEvent>) => ({
      ...signGroupEvent(carol, {
        eventId,
        authorStreamId: SHARED_STREAM,
        authorSeq: 1,
        scope: 'g',
      }),
      ...fields,
    });
    const reply = aimed('member-reply', { replyToEventId: 'deleted-parent' });
    const reaction = aimed('member-reaction', {
      eventType: 'reaction',
      targetEventId: 'deleted-parent',
    });
    await expect(atCarol.e2eOnlyRefusal(reply)).resolves.toBe('refuse_author');
    await expect(atCarol.e2eOnlyRefusal(reaction)).resolves.toBe(
      'refuse_author'
    );
    // This Hub's own publish follows the same rule.
    const published = await atCarol.publishEvent(reply);
    expect(published.ok).toBe(false);
    expect(String(published.error)).toMatch(/admins-only reply/);
  });
});

// Every history page request main sends goes through one rule: only an
// admin's Hub learns of what only admins read. What each Hub is asked is
// what reaches it (its `authorizeResource`).
describe("history requests to members' Hubs", () => {
  async function adminHoldingAdminsOnly() {
    const alice = identity('alice-admin');
    const bob = identity('bob-admin');
    const carol = identity('carol-member');
    const { hub } = network(
      [{ who: alice }, { who: bob }, { who: carol }],
      new Set([alice.address, bob.address]),
      new Set([alice.address, bob.address, carol.address])
    );
    const atAlice = hub(alice).manager as any;
    expect(
      await waitFor(() =>
        atAlice.getInterestedPeers(GROUP_ID).includes(carol.presence)
      )
    ).toBe(true);
    const now = Date.now();
    // In general: a members' message, then an admins-only one; Carol's Hub
    // holds a newer members' message Alice's doesn't.
    const members = signGroupEvent(carol, {
      eventId: 'asked-g-1',
      authorStreamId: SHARED_STREAM,
      authorSeq: 1,
      scope: 'g',
      timestamp: now - 60_000,
    });
    expect(atAlice.acceptEvent(members, false)).toBe(true);
    const sequence = hub(alice).db.reserveAuthorSequence(
      GROUP_ID,
      alice.address,
      'a'
    );
    const secret = signGroupEvent(alice, {
      eventId: 'asked-a-1',
      authorStreamId: sequence.authorStreamId,
      authorSeq: sequence.authorSeq,
      scope: 'a',
      timestamp: now - 30_000,
      plaintext: JSON.stringify({ messageText: 'board talk' }),
    });
    expect((await hub(alice).manager.publishEvent(secret)).ok).toBe(true);
    const newer = signGroupEvent(carol, {
      eventId: 'asked-g-2',
      authorStreamId: SHARED_STREAM,
      authorSeq: 2,
      scope: 'g',
      timestamp: now - 10_000,
    });
    await settle(200);
    expect(hub(carol).db.hasEvent(secret.eventId)).toBe(false);
    const asked = new Map<string, any[]>();
    for (const who of [bob, carol]) {
      const manager = hub(who).manager as any;
      const authorize = manager.authorizeResource.bind(manager);
      const pages: any[] = [];
      asked.set(who.presence, pages);
      manager.authorizeResource = async (payload: any) => {
        if (payload?.auth?.type === 'RETICULUM_CHAT_HISTORY_PAGE_REQUEST')
          pages.push(payload.auth);
        return authorize(payload);
      };
    }
    // Asked by Alice's Hub, of a Hub.
    const askedOf = (who: Identity) =>
      asked.get(who.presence)!.filter((auth) => auth.a === alice.address);
    const namesSecret = (auth: any) =>
      [auth.before, auth.after].some(
        (cursor) =>
          !!cursor &&
          (cursor.id === secret.eventId || cursor.ts === secret.timestamp)
      );
    const cursorOf = (event: ReticulumChatEvent) => ({
      id: event.eventId,
      ts: event.timestamp,
    });
    const digestRepair = (wire: Record<string, unknown>, latest = null) => ({
      key: `test-${carol.presence}`,
      peerHash: carol.presence,
      providerPeerHash: carol.presence,
      candidatePeerHashes: [carol.presence],
      groupId: GROUP_ID,
      wire,
      remoteGroupLatest: latest,
      remoteDigestHash: '',
      enqueuedAt: Date.now(),
      coalescedCount: 0,
      localRevision: 0,
    });
    return {
      alice,
      bob,
      carol,
      hub,
      atAlice,
      members,
      secret,
      newer,
      asked,
      askedOf,
      namesSecret,
      cursorOf,
      digestRepair,
    };
  }

  it("names no admins-only message nor its time in a recovery asked of a member's Hub", async () => {
    const s = await adminHoldingAdminsOnly();
    // Notices past the live-hint allowance from Carol's Hub (and Bob's).
    s.atAlice.scheduleCoalescedEventRecovery(
      GROUP_ID,
      s.carol.address,
      s.carol.presence
    );
    s.atAlice.scheduleCoalescedEventRecovery(
      GROUP_ID,
      s.bob.address,
      s.bob.presence
    );
    expect(
      await waitFor(
        () => s.askedOf(s.carol).length > 0 && s.askedOf(s.bob).length > 0,
        3_000
      )
    ).toBe(true);
    expect(s.asked.get(s.carol.presence)!.filter(s.namesSecret)).toEqual([]);
    expect(s.askedOf(s.carol)[0].after).toEqual(s.cursorOf(s.members));
    // An admin's Hub is asked from the newest message, as before.
    expect(s.askedOf(s.bob).map((auth) => auth.after)).toContainEqual(
      s.cursorOf(s.secret)
    );
  });

  it("compares a member's channel digest with members' events only, and names no admins-only message in the repair", async () => {
    const s = await adminHoldingAdminsOnly();
    // A digest whose channel list says Carol's Hub holds newer in general
    // (3.0.x digests carry it).
    s.atAlice.processGroupDigestRepair(
      s.digestRepair({
        channels: [
          {
            c: 'general',
            latest: s.cursorOf(s.newer),
            wh: 'f'.repeat(64),
          },
        ],
      })
    );
    expect(await waitFor(() => s.askedOf(s.carol).length > 0, 3_000)).toBe(
      true
    );
    await settle(200);
    expect(s.asked.get(s.carol.presence)!.filter(s.namesSecret)).toEqual([]);
    expect(
      s
        .askedOf(s.carol)
        .map((auth) => auth.after)
        .filter(Boolean)
    ).toEqual([s.cursorOf(s.members)]);
  });

  it("names no admins-only message in a group digest repair asked of a member's Hub", async () => {
    const s = await adminHoldingAdminsOnly();
    // The newest event's pull already ran out of attempts, and a newest-group
    // repair was just asked of Carol's Hub: each channel is asked from what
    // Alice's Hub holds.
    s.atAlice.enqueueDigestLatestEventPull = () => false;
    s.atAlice.shouldRequestGroupRepair(s.carol.presence, GROUP_ID, '*');
    s.atAlice.processGroupDigestRepair(
      s.digestRepair({}, {
        eventId: s.newer.eventId,
        feedTimestamp: s.newer.timestamp,
      } as any)
    );
    expect(await waitFor(() => s.askedOf(s.carol).length > 0, 3_000)).toBe(
      true
    );
    await settle(200);
    expect(s.asked.get(s.carol.presence)!.filter(s.namesSecret)).toEqual([]);
    expect(
      s.askedOf(s.carol).find((auth) => auth.c === 'general')?.after
    ).toEqual(s.cursorOf(s.members));
  });

  it("asks of an admin's Hub only about a channel only admins read, or from an event fetched as admins-only", async () => {
    const s = await adminHoldingAdminsOnly();
    s.hub(s.alice).db.upsertChannel({
      groupId: GROUP_ID,
      channelId: 'ch-board',
      name: 'Board',
      position: 1,
      archived: false,
      writeMode: 'admins',
      readMode: 'admins',
      createdBy: s.alice.address,
      createdAt: 10_000,
      updatedAt: 10_000,
    } as any);
    for (const who of [s.carol, s.bob]) {
      void s.atAlice.requestLinkedHistoryPage(
        who.presence,
        GROUP_ID,
        'ch-board',
        null,
        'before',
        false,
        'event-resource-continuation'
      );
    }
    expect(
      await waitFor(
        () => s.askedOf(s.bob).some((auth) => auth.c === 'ch-board'),
        3_000
      )
    ).toBe(true);
    await settle(200);
    expect(s.askedOf(s.carol).filter((auth) => auth.c === 'ch-board')).toEqual(
      []
    );

    // An admin notice's event Alice's Hub is fetching: a fallback page asked
    // from it of Carol's Hub names neither it nor its time.
    const fetchedAt = Date.now() - 5_000;
    s.atAlice.noteAdminOnlyEventPull(GROUP_ID, 'ask-a-pulled');
    void s.atAlice.requestLinkedHistoryPage(
      s.carol.presence,
      GROUP_ID,
      '*',
      { eventId: 'ask-a-pulled', feedTimestamp: fetchedAt },
      'before',
      true,
      'latest-event-pull-fallback'
    );
    expect(
      await waitFor(
        () => s.askedOf(s.carol).some((auth) => auth.c === '*' && auth.before),
        3_000
      )
    ).toBe(true);
    const fallback = s
      .askedOf(s.carol)
      .filter((auth) => auth.c === '*' && auth.before);
    expect(
      fallback.filter(
        (auth) =>
          auth.before.id === 'ask-a-pulled' || auth.before.ts === fetchedAt
      )
    ).toEqual([]);
  });
});

describe('the public settings snapshot', () => {
  it("counts members' settings only: its version and latest event don't move with admins' settings", async () => {
    const admin = identity('admin');
    const { hub } = network(
      [{ who: admin }],
      new Set([admin.address]),
      new Set([admin.address])
    );
    const atAdmin = hub(admin).manager as any;
    const now = Date.now();
    const settings = (
      eventId: string,
      timestamp: number,
      scope: 'g' | 'a',
      authorSeq: number
    ) =>
      signGroupEvent(admin, {
        eventId,
        authorStreamId: scope === 'a' ? 'a'.repeat(32) : SHARED_STREAM,
        authorSeq,
        scope,
        channelId: scope === 'a' ? 'ch-board' : 'ch-team',
        eventType: 'channel_create',
        timestamp,
        plaintext: JSON.stringify({
          channelId: scope === 'a' ? 'ch-board' : 'ch-team',
          name: 'Room',
          position: 4,
          readMode: scope === 'a' ? 'admins' : 'members',
          writeMode: 'members',
        }),
      });
    const members1 = settings('snap-g-1', now - 3_000, 'g', 1);
    const admins1 = settings('snap-a-1', now - 2_000, 'a', 1);
    const members2 = settings('snap-g-2', now - 1_000, 'g', 2);
    const full = (latest: ReticulumChatEvent, version: number) => ({
      groupId: GROUP_ID,
      snapshotId: `full-${version}`,
      scope: 'full',
      parentSnapshotHash: '',
      version,
      createdAt: latest.timestamp + 10,
      latestEventId: latest.eventId,
      latestFeedTimestamp: latest.timestamp,
      snapshotHash: String(version).repeat(64).slice(0, 64),
      adminAddress: admin.address,
      adminPublicKey: admin.publicKey,
      signature: '',
      channels: [],
      categories: [],
      revisions: [],
    });

    expect(atAdmin.acceptEvent(members1, false)).toBe(true);
    const first = await atAdmin.buildPublicMetadataSnapshotFromFull(
      full(members1, 1)
    );
    expect(first).toMatchObject({
      scope: 'public',
      version: 1,
      latestEventId: members1.eventId,
    });

    expect(atAdmin.acceptEvent(admins1, false)).toBe(true);
    const afterAdmins = await atAdmin.buildPublicMetadataSnapshotFromFull(
      full(admins1, 2)
    );
    expect(afterAdmins.snapshotHash).toBe(first.snapshotHash);
    expect(afterAdmins).toMatchObject({
      version: 1,
      latestEventId: members1.eventId,
    });

    expect(atAdmin.acceptEvent(members2, false)).toBe(true);
    const afterMembers = await atAdmin.buildPublicMetadataSnapshotFromFull(
      full(members2, 3)
    );
    expect(afterMembers).toMatchObject({
      version: 2,
      latestEventId: members2.eventId,
      parentSnapshotHash: first.snapshotHash,
    });
  });

  // 521 signed inserts take several seconds on a slow machine.
  it("finds members' newest settings past any number of admins-only ones", async () => {
    const admin = identity('admin');
    const { hub } = network(
      [{ who: admin }],
      new Set([admin.address]),
      new Set([admin.address])
    );
    const atAdmin = hub(admin).manager as any;
    const start = Date.now() - 100_000;
    const settings = (
      eventId: string,
      timestamp: number,
      scope: 'g' | 'a',
      authorSeq: number
    ) =>
      signGroupEvent(admin, {
        eventId,
        authorStreamId: scope === 'a' ? 'a'.repeat(32) : SHARED_STREAM,
        authorSeq,
        scope,
        channelId: scope === 'a' ? 'ch-board' : 'ch-team',
        eventType: 'channel_update',
        timestamp,
        plaintext: JSON.stringify({
          channelId: scope === 'a' ? 'ch-board' : 'ch-team',
          name: 'Room',
          position: authorSeq,
          readMode: scope === 'a' ? 'admins' : 'members',
          writeMode: 'members',
        }),
      });
    const members = settings('many-g-1', start, 'g', 1);
    expect(hub(admin).db.insertEvent(members, false)).toBe(true);
    // Each drag of admins-only channels publishes settings: 520 of them.
    let last = members;
    for (let seq = 1; seq <= 520; seq += 1) {
      last = settings(
        `many-a-${String(seq).padStart(4, '0')}`,
        start + seq,
        'a',
        seq
      );
      expect(hub(admin).db.insertEvent(last, false)).toBe(true);
    }
    const latest = atAdmin.latestMembersMetadataEventUpTo({
      groupId: GROUP_ID,
      latestEventId: last.eventId,
      latestFeedTimestamp: last.timestamp,
    });
    expect(latest).toEqual({
      eventId: members.eventId,
      feedTimestamp: members.timestamp,
    });
  }, 30_000);

  it("signs the kept public snapshot again once its signer isn't an admin", async () => {
    const alice = identity('alice-admin');
    const bob = identity('bob-admin');
    const admins = new Set([alice.address, bob.address]);
    const { hub } = network(
      [{ who: alice }, { who: bob }],
      admins,
      new Set(admins)
    );
    const now = Date.now();
    const members1 = signGroupEvent(alice, {
      eventId: 'kept-g-1',
      authorStreamId: SHARED_STREAM,
      authorSeq: 1,
      scope: 'g',
      channelId: 'ch-team',
      eventType: 'channel_create',
      timestamp: now - 3_000,
      plaintext: JSON.stringify({
        channelId: 'ch-team',
        name: 'Team',
        position: 1,
        readMode: 'members',
        writeMode: 'members',
      }),
    });
    const full = {
      groupId: GROUP_ID,
      snapshotId: 'full-kept',
      scope: 'full',
      parentSnapshotHash: '',
      version: 1,
      createdAt: members1.timestamp + 10,
      latestEventId: members1.eventId,
      latestFeedTimestamp: members1.timestamp,
      snapshotHash: '7'.repeat(64),
      adminAddress: alice.address,
      adminPublicKey: alice.publicKey,
      signature: '',
      channels: [],
      categories: [],
      revisions: [],
    };
    const atAlice = hub(alice).manager as any;
    const atBob = hub(bob).manager as any;
    for (const who of [alice, bob]) {
      expect(hub(who).db.insertEvent(members1, false)).toBe(true);
    }
    const alicePublic = await atAlice.buildPublicMetadataSnapshotFromFull(full);
    expect(alicePublic).toMatchObject({ adminAddress: alice.address });
    hub(bob).db.upsertMetadataSnapshot(alicePublic);
    // Same members' settings: Bob's Hub keeps Alice's.
    const kept = await atBob.buildPublicMetadataSnapshotFromFull(full);
    expect(kept.snapshotHash).toBe(alicePublic.snapshotHash);

    admins.delete(alice.address);
    atBob.groupAdminValidationCache.clear();
    const signedAgain = await atBob.buildPublicMetadataSnapshotFromFull(full);
    expect(signedAgain).toMatchObject({
      adminAddress: bob.address,
      version: alicePublic.version + 1,
      parentSnapshotHash: alicePublic.snapshotHash,
      latestEventId: members1.eventId,
    });
  });
});
