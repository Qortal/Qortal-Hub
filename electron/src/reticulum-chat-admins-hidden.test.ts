/**
 * Admins-only activity stays out of sight of everyone else: what a Hub
 * answers to anyone, what it passes on, what it tells its own window, and
 * what it keeps once its account stops being an admin
 * (docs/qchat-encryption.md, "Admins only").
 *
 * The database rules that need real SQLite (opened text, search rows, the
 * channel flag) are in the `e2e-admins-hidden` scenario.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import nacl from 'tweetnacl';
import {
  buildReticulumChatEventRequestSignedFields,
  buildReticulumChatHistoryPageRequestSignedFields,
  buildReticulumChatLinkedEventRequestSignedFields,
  buildReticulumChatSignedFields,
  hashReticulumChatPayload,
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

const GROUP_ID = 7411;
const SHARED_STREAM = 'c'.repeat(32);
const ADMIN_STREAM = 'a'.repeat(32);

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
    fs.mkdtempSync(path.join(os.tmpdir(), 'rchat-admins-hidden-')),
    'reticulum-chat.db'
  );
}

function identity() {
  const kp = nacl.sign.keyPair();
  const publicKey = base58Encode(kp.publicKey);
  return {
    address: deriveAddressFromPublicKey(publicKey),
    publicKey,
    secretKey: kp.secretKey,
  };
}

type Identity = ReturnType<typeof identity>;

function key(fill: number): Uint8Array {
  const bytes = new Uint8Array(32).fill(fill);
  bytes[0] = 1;
  return bytes;
}

const GROUP_KEY = key(21);
const ADMIN_KEY = key(22);

function signGroupEvent(
  author: Identity,
  fields: {
    eventId: string;
    authorSeq: number;
    authorStreamId?: string;
    channelId?: string;
    eventType?: ReticulumChatEvent['eventType'];
    timestamp?: number;
    scope?: 'g' | 'a';
    plaintext?: string;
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
    authorStreamId:
      fields.authorStreamId ??
      (fields.scope === 'a' ? ADMIN_STREAM : SHARED_STREAM),
    authorSeq: fields.authorSeq,
    timestamp: fields.timestamp ?? Date.now(),
    eventType,
    ...(fields.replyToEventId ? { replyToEventId: fields.replyToEventId } : {}),
    encryptedPayload,
    payloadHash: hashReticulumChatPayload(encryptedPayload),
    mentionAddressHashes: [],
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

/** Signs a linked event request as the requester's wallet would. */
function linkedEventRequest(
  requester: Identity,
  fields: {
    transferId: string;
    eventId: string;
    requesterPeerHash: string;
    providerPeerHash: string;
  }
): Record<string, unknown> {
  const request = {
    transferId: fields.transferId,
    eventId: fields.eventId,
    groupId: GROUP_ID,
    requesterPeerHash: fields.requesterPeerHash,
    providerPeerHash: fields.providerPeerHash,
    authorAddress: requester.address,
    authorPublicKey: requester.publicKey,
    timestamp: Date.now(),
  };
  return {
    type: 'RETICULUM_CHAT_LINKED_EVENT_REQUEST',
    ...request,
    signature: base58Encode(
      nacl.sign.detached(
        new Uint8Array(
          canonicalizeForSigning(
            buildReticulumChatLinkedEventRequestSignedFields(request)
          )
        ),
        requester.secretKey
      )
    ),
  };
}

function signedEventRequest(requester: Identity, eventId: string) {
  const timestamp = Date.now();
  const fields = buildReticulumChatEventRequestSignedFields({
    groupId: GROUP_ID,
    eventId,
    authorAddress: requester.address,
    authorPublicKey: requester.publicKey,
    timestamp,
  });
  return {
    id: eventId,
    a: requester.address,
    pk: requester.publicKey,
    ts: timestamp,
    sig: base58Encode(
      nacl.sign.detached(
        new Uint8Array(canonicalizeForSigning(fields)),
        requester.secretKey
      )
    ),
  };
}

/** A signed history page request, as the requester's wallet signs one. */
function historyPageRequest(requester: Identity, timestamp = Date.now()) {
  const fields = buildReticulumChatHistoryPageRequestSignedFields({
    groupId: GROUP_ID,
    channelId: 'general',
    direction: 'before',
    includeCursor: false,
    limit: 100,
    authorAddress: requester.address,
    authorPublicKey: requester.publicKey,
    timestamp,
  });
  return {
    c: 'general',
    d: 'before' as const,
    limit: 100,
    a: requester.address,
    pk: requester.publicKey,
    ts: timestamp,
    sig: base58Encode(
      nacl.sign.detached(
        new Uint8Array(canonicalizeForSigning(fields)),
        requester.secretKey
      )
    ),
  };
}

/** A Hub's hello: as this build's, or an older Hub's that doesn't open envelopes. */
function helloFrom(
  manager: ReticulumChatManager,
  opensEnvelopes: boolean
): Record<string, unknown> {
  const own = (manager as any).buildHelloWire() as { f: string[] };
  return {
    ...own,
    f: own.f.filter((feature) => opensEnvelopes || feature !== 'e2'),
  };
}

type Sent = { peer: string; wire: Record<string, any> };

function makeManager(
  options: {
    local?: Identity;
    isAdmin?: boolean;
    admins?: Set<string>;
    /** Who Core says is a member (default: everyone). */
    members?: Set<string>;
    localPeer?: string;
    overlayPeers?: string[];
    bridge?: Record<string, unknown>;
  } = {}
) {
  const local = options.local ?? identity();
  const admins = options.admins ?? new Set<string>();
  const sent: Sent[] = [];
  const rejected: Array<Record<string, any>> = [];
  const registered: Array<Record<string, any>> = [];
  const manager = new ReticulumChatManager({
    dbPath: tempDbPath(),
    bridge: {
      on: () => undefined,
      off: () => undefined,
      getLocalDestinationHash: () => options.localPeer ?? 'f'.repeat(32),
      getOverlayLinkSnapshots: () =>
        (options.overlayPeers ?? []).map((peerPresenceHash) => ({
          peerPresenceHash,
        })),
      sendReticulumChatDetailed: async (peer: string, wire: any) => {
        sent.push({ peer, wire });
        return { ok: true as const };
      },
      sendReticulumChatResourceDetailed: async (payload: any) => {
        registered.push(payload);
        return { ok: true as const };
      },
      authorizeReticulumChatResourceDetailed: async () => ({
        ok: true as const,
      }),
      rejectReticulumChatResourceDetailed: async (payload: any) => {
        rejected.push(payload);
        return { ok: true as const };
      },
      ...(options.bridge ?? {}),
    } as any,
    validateGroupMember: async (_groupId: number, address: string) =>
      options.members ? options.members.has(address) : true,
    validateGroupAdmin: async (_groupId: number, address: string) =>
      admins.has(address),
  } as ReticulumChatManagerOptions);
  managers.push(manager);
  manager.setLocalDmAddresses([local.address]);
  manager.setLocalGroupMemberships([
    {
      groupId: GROUP_ID,
      localAddress: local.address,
      isAdmin: options.isAdmin === true,
      adminStatusAuthoritative: true,
    } as any,
  ]);
  manager.subscribeGroup(GROUP_ID);
  return {
    manager,
    local,
    sent,
    rejected,
    registered,
    db: (manager as any).db as ReticulumChatDatabase,
  };
}

function adminsChannel(manager: ReticulumChatManager, channelId: string) {
  (manager as any).db.upsertChannel({
    groupId: GROUP_ID,
    channelId,
    name: channelId,
    position: 1,
    archived: false,
    writeMode: 'admins',
    readMode: 'admins',
    createdBy: 'Qcreator',
    createdAt: 10_000,
    updatedAt: 10_000,
  });
}

async function settle(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

describe('typing for admins-only writing', () => {
  it('sends no typing in a channel only admins read', () => {
    const { manager, local } = makeManager({ isAdmin: true });
    adminsChannel(manager, 'board');
    const fanout = vi.fn(async () => ({ ok: true as const }));
    (manager as any).fanout = fanout;

    manager.sendTyping(GROUP_ID, 'board', local.address, true);
    manager.sendTyping(GROUP_ID, 'board', local.address, false);
    expect(fanout).not.toHaveBeenCalled();

    manager.sendTyping(GROUP_ID, 'general', local.address, true);
    expect(fanout).toHaveBeenCalledTimes(1);
    expect((fanout.mock.calls[0] as any[])[0]).toMatchObject({
      k: 'typing',
      c: 'general',
    });
  });

  it("drops typing for an admins-only channel on a Hub whose account isn't an admin", () => {
    const author = identity();
    const typing = (manager: ReticulumChatManager, channelId: string) => {
      const seen: Array<Record<string, unknown>> = [];
      manager.on('typing', (event) => seen.push(event));
      manager.handleWire(
        {
          t: 'RCHAT',
          k: 'typing',
          g: GROUP_ID,
          c: channelId,
          a: author.address,
          s: `session-${channelId}`,
          ts: Date.now(),
          active: true,
        },
        'b'.repeat(32)
      );
      return seen;
    };
    const member = makeManager({ isAdmin: false });
    adminsChannel(member.manager, 'board');
    expect(typing(member.manager, 'board')).toEqual([]);
    expect(typing(member.manager, 'general')).toHaveLength(1);

    const admin = makeManager({ isAdmin: true });
    adminsChannel(admin.manager, 'board');
    expect(typing(admin.manager, 'board')).toHaveLength(1);
  });
});

describe('what a Hub answers to anyone', () => {
  it('leaves admins-only messages, and what is aimed at them, out of Find groups activity', () => {
    const { manager, db } = makeManager({ isAdmin: true });
    const author = identity();
    const counted = () =>
      ((manager as any).publicGroupActivityStates.get(GROUP_ID)?.days ?? [])
        .map((slot: { count: number }) => slot.count)
        .reduce((sum: number, count: number) => sum + count, 0);
    const adminsOnly = signGroupEvent(author, {
      eventId: 'activity-a',
      authorSeq: 1,
      scope: 'a',
    });
    expect(db.insertEvent(adminsOnly, false)).toBe(true);
    (manager as any).recordPublicGroupActivity(adminsOnly);
    expect(counted()).toBe(0);
    // A reply aimed at it (as a 3.0.x admin's Hub would write one: plain).
    (manager as any).recordPublicGroupActivity(
      signGroupEvent(author, {
        eventId: 'activity-reply',
        authorSeq: 2,
        replyToEventId: adminsOnly.eventId,
      })
    );
    expect(counted()).toBe(0);
    (manager as any).recordPublicGroupActivity(
      signGroupEvent(author, {
        eventId: 'activity-g',
        authorSeq: 3,
        scope: 'g',
      })
    );
    expect(counted()).toBe(1);
  });

  it("never lets a relay's cache take admins-only events, settings or what is aimed at them", () => {
    const { manager, db } = makeManager({ isAdmin: true });
    const author = identity();
    const take = (event: ReticulumChatEvent) =>
      (manager as any).mayRelayCacheTakeEvent(event) as boolean;
    const adminsOnly = signGroupEvent(author, {
      eventId: 'relay-a',
      authorSeq: 1,
      scope: 'a',
    });
    expect(db.insertEvent(adminsOnly, false)).toBe(true);
    expect(take(adminsOnly)).toBe(false);
    expect(
      take(
        signGroupEvent(author, {
          eventId: 'relay-a-settings',
          authorSeq: 2,
          scope: 'a',
          channelId: 'ch-board',
          eventType: 'channel_update',
          plaintext: '{"channelId":"ch-board","name":"Board"}',
        })
      )
    ).toBe(false);
    expect(
      take(
        signGroupEvent(author, {
          eventId: 'relay-reply',
          authorSeq: 3,
          replyToEventId: adminsOnly.eventId,
        })
      )
    ).toBe(false);
    expect(
      take(
        signGroupEvent(author, {
          eventId: 'relay-g',
          authorSeq: 4,
          scope: 'g',
        })
      )
    ).toBe(true);
  });

  it('refills a history page past withheld events, so its size and "more" count nothing held back', async () => {
    const { manager, db } = makeManager({ isAdmin: true });
    const author = identity();
    const member = identity();
    const base = Date.now() - 60_000;
    const events: ReticulumChatEvent[] = [];
    for (let i = 0; i < 12; i += 1) {
      // Admins-only every other event, and two in a row at the end.
      const adminsOnly = i % 2 === 1 || i >= 10;
      events.push(
        signGroupEvent(author, {
          eventId: `page-${String(i).padStart(2, '0')}`,
          authorSeq: i + 1,
          authorStreamId: adminsOnly ? ADMIN_STREAM : SHARED_STREAM,
          scope: adminsOnly ? 'a' : 'g',
          timestamp: base + i * 1_000,
        })
      );
    }
    for (const event of events) expect(db.insertEvent(event, false)).toBe(true);
    const page = (
      before: ReticulumChatEvent | null,
      after: ReticulumChatEvent | null,
      limit: number
    ) =>
      (manager as any).readableHistoryPageEvents(
        GROUP_ID,
        'general',
        before
          ? { eventId: before.eventId, feedTimestamp: before.timestamp }
          : null,
        after
          ? { eventId: after.eventId, feedTimestamp: after.timestamp }
          : null,
        before != null,
        limit,
        undefined,
        member.address,
        'e'.repeat(32)
      ) as Promise<{ events: ReticulumChatEvent[]; hasMore: boolean }>;
    const ids = (result: { events: ReticulumChatEvent[] }) =>
      result.events.map((event) => event.eventId);

    // Newest first: the members' events are 00, 02, 04, 06, 08.
    const newest = await page(events[11], null, 2);
    expect(ids(newest)).toEqual(['page-06', 'page-08']);
    expect(newest.hasMore).toBe(true);
    const older = await page(events[4], null, 3);
    expect(ids(older)).toEqual(['page-00', 'page-02', 'page-04']);
    expect(older.hasMore).toBe(false);
    const forward = await page(null, events[0], 3);
    expect(ids(forward)).toEqual(['page-02', 'page-04', 'page-06']);
    expect(forward.hasMore).toBe(true);
    const last = await page(null, events[6], 3);
    expect(ids(last)).toEqual(['page-08']);
    expect(last.hasMore).toBe(false);
  });

  it('refuses a page it registered as empty once its events are withheld from the requester', async () => {
    const member = identity();
    const admin = identity();
    const unheardPeer = '8'.repeat(32);
    const { manager, db, rejected, sent } = makeManager({
      isAdmin: true,
      admins: new Set([admin.address]),
    });
    const authorized: unknown[] = [];
    (manager as any).bridge.authorizeReticulumChatResourceDetailed = async (
      payload: unknown
    ) => {
      authorized.push(payload);
      return { ok: true as const };
    };
    const adminsOnly = signGroupEvent(identity(), {
      eventId: 'registered-page-admins-only',
      authorSeq: 1,
      scope: 'a',
    });
    expect(db.insertEvent(adminsOnly, false)).toBe(true);
    const register = (transferId: string) =>
      (manager as any).outboundEventPageResources.set(transferId, {
        groupId: GROUP_ID,
        channelId: 'general',
        pageHash: 'e'.repeat(64),
        eventIds: new Set([adminsOnly.eventId]),
        expiresAt: Date.now() + 60_000,
      });
    const ask = (transferId: string, requester: Identity) =>
      manager.handleResourceEvent({
        status: 'auth',
        linkId: `link-${transferId}`,
        transferId,
        groupId: GROUP_ID,
        peerPresenceHash: unheardPeer,
        auth: {
          type: 'RETICULUM_CHAT_EVENT_PAGE_RESOURCE_AUTH',
          transferId,
          groupId: GROUP_ID,
          channelId: 'general',
          pageHash: 'e'.repeat(64),
          ...historyPageRequest(requester),
        },
      } as any);
    register('page-to-a-member');
    ask('page-to-a-member', member);
    await vi.waitUntil(() => rejected.length === 1, { timeout: 2_000 });
    // An admin whose Hub hasn't said it opens envelopes: refused as well,
    // and asked for its hello.
    register('page-to-an-unheard-admin');
    ask('page-to-an-unheard-admin', admin);
    await vi.waitUntil(() => rejected.length === 2, { timeout: 2_000 });
    expect(rejected.map((item) => item.reason)).toEqual([
      'no_history_events',
      'no_history_events',
    ]);
    expect(authorized).toEqual([]);
    expect(
      sent.filter(
        ({ peer, wire }) => peer === unheardPeer && wire.k === 'hello_v3'
      )
    ).toHaveLength(1);
  });

  it("serves a member the members' events of a channel made admins-only, as of an archived one", async () => {
    const admin = identity();
    const member = identity();
    const { manager, db } = makeManager({
      isAdmin: true,
      admins: new Set([admin.address]),
    });
    const atHub = manager as any;
    // ch-made: a members channel made admins-only (members hold its
    // members' settings and see it archived). ch-new: admins-only from the
    // start, unknown to members. ch-old: an admins' channel made the old way
    // (plain settings say admins), then changed by an admin with the admin
    // key.
    for (const channelId of ['ch-made', 'ch-new', 'ch-old'])
      adminsChannel(manager, channelId);
    const membersCreate = signGroupEvent(admin, {
      eventId: 'made-create',
      authorSeq: 1,
      channelId: 'ch-made',
      eventType: 'channel_create',
      scope: 'g',
      plaintext: JSON.stringify({ channelId: 'ch-made', readMode: 'members' }),
    });
    const oldWayCreate = signGroupEvent(admin, {
      eventId: 'old-create',
      authorSeq: 1,
      channelId: 'ch-old',
      eventType: 'channel_create',
      plaintext: JSON.stringify({ channelId: 'ch-old', readMode: 'admins' }),
    });
    vi.spyOn(db, 'isE2eChannelAdminOnly').mockImplementation(
      (_groupId, channelId) =>
        channelId === 'ch-made' ||
        channelId === 'ch-new' ||
        channelId === 'ch-old'
    );
    vi.spyOn(db, 'getChannelMetadataEventsForChannel').mockImplementation(
      (_groupId, channelId) =>
        channelId === 'ch-made'
          ? [membersCreate]
          : channelId === 'ch-old'
            ? [oldWayCreate]
            : []
    );
    const old = (eventId: string, channelId: string, scope?: 'g' | 'a') =>
      signGroupEvent(member, {
        eventId,
        authorSeq: 2,
        channelId,
        ...(scope ? { scope } : {}),
      });
    const membersOld = old('made-members', 'ch-made', 'g');
    // From before the group encrypted: members' Hubs hold and serve it too.
    const plainOld = old('made-plain', 'ch-made');
    const adminsOnly = old('made-admins', 'ch-made', 'a');
    const unknownChannel = old('new-members', 'ch-new', 'g');
    const oldWayTalk = old('old-plain', 'ch-old');

    expect(
      await atHub.canRequesterReadChannel(GROUP_ID, 'ch-made', member.address)
    ).toBe(true);
    for (const channelId of ['ch-new', 'ch-old']) {
      expect(
        await atHub.canRequesterReadChannel(GROUP_ID, channelId, member.address)
      ).toBe(false);
    }
    for (const event of [membersOld, plainOld]) {
      expect(await atHub.canRequesterReadEvent(event, member.address)).toBe(
        true
      );
    }
    for (const event of [adminsOnly, unknownChannel, oldWayTalk]) {
      expect(await atHub.canRequesterReadEvent(event, member.address)).toBe(
        false
      );
    }
    const served = await atHub.filterEventsForRequesterReadAccess(
      GROUP_ID,
      [membersOld, plainOld, adminsOnly, unknownChannel, oldWayTalk],
      member.address,
      '2'.repeat(32)
    );
    expect(served.map((event: ReticulumChatEvent) => event.eventId)).toEqual([
      'made-members',
      'made-plain',
    ]);
    // Admins get all of it.
    expect(await atHub.canRequesterReadEvent(plainOld, admin.address)).toBe(
      true
    );
  });

  it('serves a member the history of a channel made admins-only as of an archived one, from before the group encrypted too', async () => {
    const admin = identity();
    const member = identity();
    const { manager, db } = makeManager({
      isAdmin: true,
      admins: new Set([admin.address]),
    });
    const atHub = manager as any;
    // Two members channels with the same history: a plain message from
    // before the group encrypted, and one sealed with the group key. Both
    // are archived for members; ch-made was made admins-only.
    adminsChannel(manager, 'ch-made');
    db.upsertChannel({
      groupId: GROUP_ID,
      channelId: 'ch-arch',
      name: 'ch-arch',
      position: 2,
      archived: true,
      writeMode: 'members',
      readMode: 'members',
      createdBy: 'Qcreator',
      createdAt: 10_000,
      updatedAt: 10_000,
    });
    const membersCreate = signGroupEvent(admin, {
      eventId: 'made-create',
      authorSeq: 1,
      channelId: 'ch-made',
      eventType: 'channel_create',
      plaintext: JSON.stringify({ channelId: 'ch-made', readMode: 'members' }),
    });
    vi.spyOn(db, 'isE2eChannelAdminOnly').mockImplementation(
      (_groupId, channelId) => channelId === 'ch-made'
    );
    vi.spyOn(db, 'getChannelMetadataEventsForChannel').mockImplementation(
      (_groupId, channelId) => (channelId === 'ch-made' ? [membersCreate] : [])
    );
    const history = (channelId: string) => [
      signGroupEvent(member, {
        eventId: `${channelId}-plain`,
        authorSeq: 2,
        channelId,
      }),
      signGroupEvent(member, {
        eventId: `${channelId}-sealed`,
        authorSeq: 3,
        channelId,
        scope: 'g',
      }),
    ];
    const served = async (channelId: string) =>
      (
        await atHub.filterEventsForRequesterReadAccess(
          GROUP_ID,
          history(channelId),
          member.address,
          '2'.repeat(32)
        )
      ).map((event: ReticulumChatEvent) => event.eventId.split('-').pop());
    expect(await served('ch-arch')).toEqual(['plain', 'sealed']);
    expect(await served('ch-made')).toEqual(await served('ch-arch'));
  });

  it('answers a withheld live event as one it does not hold', async () => {
    const providerPeer = '1'.repeat(32);
    const requesterPeer = '2'.repeat(32);
    const { manager, db, rejected, registered } = makeManager({
      isAdmin: true,
      localPeer: providerPeer,
    });
    const author = identity();
    const member = identity();
    const adminsOnly = signGroupEvent(author, {
      eventId: 'live-admins-only',
      authorSeq: 1,
      scope: 'a',
    });
    expect(db.insertEvent(adminsOnly, false)).toBe(true);
    const auth = linkedEventRequest(member, {
      transferId: '0123456789abcdef',
      eventId: adminsOnly.eventId,
      requesterPeerHash: requesterPeer,
      providerPeerHash: providerPeer,
    });
    manager.handleResourceEvent({
      status: 'auth',
      linkId: 'live-a-link',
      transferId: '0123456789abcdef',
      peerPresenceHash: requesterPeer,
      auth,
    } as any);
    await vi.waitUntil(() => rejected.length === 1, { timeout: 2_000 });
    expect(rejected[0]).toMatchObject({ reason: 'unknown_event' });
    expect(registered).toHaveLength(0);
  });

  it("leaves admins' own streams out of the sync state an account that isn't an admin gets", () => {
    const admin = makeManager({ isAdmin: true });
    const member = makeManager({ isAdmin: false });
    const author = identity();
    for (const { db } of [admin, member]) {
      expect(
        db.insertEvent(
          signGroupEvent(author, {
            eventId: 'sync-g',
            authorSeq: 4,
            scope: 'g',
          }),
          false
        )
      ).toBe(true);
      expect(
        db.insertEvent(
          signGroupEvent(author, {
            eventId: 'sync-a',
            authorSeq: 7,
            scope: 'a',
          }),
          false
        )
      ).toBe(true);
    }
    expect(admin.manager.getSyncState(GROUP_ID)).toEqual({
      [`${author.address}:${SHARED_STREAM}`]: 4,
      [`${author.address}:${ADMIN_STREAM}`]: 7,
    });
    expect(member.manager.getSyncState(GROUP_ID)).toEqual({
      [`${author.address}:${SHARED_STREAM}`]: 4,
    });
  });
});

describe("Hubs that don't open envelopes, or aren't heard from yet", () => {
  it('serves an admins-only event to an admin only once its Hub said it opens envelopes, asking for its hello first', async () => {
    const providerPeer = '1'.repeat(32);
    const requesterPeer = '3'.repeat(32);
    const requester = identity();
    const { manager, db, rejected, registered, sent } = makeManager({
      isAdmin: true,
      localPeer: providerPeer,
      admins: new Set([requester.address]),
    });
    const adminsOnly = signGroupEvent(identity(), {
      eventId: 'gate-admins-only',
      authorSeq: 1,
      scope: 'a',
    });
    expect(db.insertEvent(adminsOnly, false)).toBe(true);
    const ask = (transferId: string) =>
      manager.handleResourceEvent({
        status: 'auth',
        linkId: `link-${transferId}`,
        transferId,
        peerPresenceHash: requesterPeer,
        auth: linkedEventRequest(requester, {
          transferId,
          eventId: adminsOnly.eventId,
          requesterPeerHash: requesterPeer,
          providerPeerHash: providerPeer,
        }),
      } as any);

    ask('1111111111111111');
    await vi.waitUntil(() => rejected.length === 1, { timeout: 2_000 });
    expect(rejected[0]).toMatchObject({ reason: 'unknown_event' });
    expect(registered).toHaveLength(0);
    const hellos = () =>
      sent.filter(
        ({ peer, wire }) => peer === requesterPeer && wire.k === 'hello_v3'
      );
    expect(hellos()).toHaveLength(1);

    // Its hello comes: it opens envelopes.
    manager.handleWire(
      helloFrom(manager, true),
      requesterPeer,
      requesterPeer,
      false,
      -1,
      'link-requester'
    );
    ask('2222222222222222');
    await vi.waitUntil(() => registered.length === 1, { timeout: 2_000 });
    expect(registered[0]).toMatchObject({
      allowedRecipientAddress: requesterPeer,
      metadata: { eventId: adminsOnly.eventId },
    });
    // Asked once: its hello isn't answered, as this Hub just sent its own.
    expect(hellos()).toHaveLength(1);
  });

  it("never serves them to a Hub whose hello didn't say it opens envelopes, and doesn't keep asking it", async () => {
    const providerPeer = '1'.repeat(32);
    const legacyPeer = '4'.repeat(32);
    const requester = identity();
    const { manager, db, sent } = makeManager({
      isAdmin: true,
      localPeer: providerPeer,
      admins: new Set([requester.address]),
    });
    // An older Hub's hello: everything but envelopes.
    manager.handleWire(
      helloFrom(manager, false),
      legacyPeer,
      legacyPeer,
      false,
      -1,
      'link-legacy'
    );
    const adminsOnly = signGroupEvent(identity(), {
      eventId: 'legacy-admins-only',
      authorSeq: 1,
      scope: 'a',
    });
    const members = signGroupEvent(identity(), {
      eventId: 'legacy-members',
      authorSeq: 1,
      scope: 'g',
    });
    expect(db.insertEvent(adminsOnly, false)).toBe(true);
    const asksBefore = sent.length;
    const served = await (manager as any).filterEventsForRequesterReadAccess(
      GROUP_ID,
      [members, adminsOnly],
      requester.address,
      legacyPeer
    );
    expect(served.map((event: ReticulumChatEvent) => event.eventId)).toEqual([
      members.eventId,
    ]);
    expect(
      await (manager as any).canRequesterHubReadEvent(
        adminsOnly,
        requester.address,
        legacyPeer
      )
    ).toBe(false);
    expect(sent.length).toBe(asksBefore);
  });

  it("asks an admin's Hub not heard from yet for its hello when it leaves admins-only events or streams out", async () => {
    const admin = identity();
    const unheardPeer = '9'.repeat(32);
    const { manager, sent } = makeManager({
      isAdmin: true,
      admins: new Set([admin.address]),
    });
    const adminsOnly = signGroupEvent(identity(), {
      eventId: 'unheard-admins-only',
      authorSeq: 1,
      scope: 'a',
    });
    const served = await (manager as any).filterEventsForRequesterReadAccess(
      GROUP_ID,
      [adminsOnly],
      admin.address,
      unheardPeer
    );
    expect(served).toEqual([]);
    const hellos = () =>
      sent.filter(
        ({ peer, wire }) => peer === unheardPeer && wire.k === 'hello_v3'
      ).length;
    expect(hellos()).toBe(1);
    // Asked once in a while, not on every request.
    await (manager as any).filterEventsForRequesterReadAccess(
      GROUP_ID,
      [adminsOnly],
      admin.address,
      unheardPeer
    );
    expect(hellos()).toBe(1);

    const otherPeer = '0'.repeat(31) + '1';
    expect(
      await (manager as any).requesterMayGetAdminStreams(
        GROUP_ID,
        admin.address,
        otherPeer
      )
    ).toBe(false);
    expect(
      sent.filter(
        ({ peer, wire }) => peer === otherPeer && wire.k === 'hello_v3'
      )
    ).toHaveLength(1);
    // A member is never asked: it gets none of them anyway.
    const member = identity();
    const memberPeer = '0'.repeat(31) + '2';
    await (manager as any).requesterMayGetAdminStreams(
      GROUP_ID,
      member.address,
      memberPeer
    );
    expect(sent.some(({ peer }) => peer === memberPeer)).toBe(false);
  });

  it('answers a hello from a Hub it is not linked with, at most once in a while', () => {
    const linked = '5'.repeat(32);
    const other = '6'.repeat(32);
    const { manager, sent } = makeManager({ overlayPeers: [linked] });
    const hello = (peer: string) =>
      manager.handleWire(helloFrom(manager, true), peer);
    hello(other);
    hello(other);
    hello(linked);
    expect(sent.filter(({ wire }) => wire.k === 'hello_v3')).toEqual([
      { peer: other, wire: expect.objectContaining({ k: 'hello_v3' }) },
    ]);
  });

  it('never answers a routed event request with an admins-only event', async () => {
    const requester = identity();
    const { manager, db } = makeManager({
      isAdmin: true,
      admins: new Set([requester.address]),
    });
    const offered: unknown[] = [];
    (manager as any).offerEventResource = async (...args: unknown[]) => {
      offered.push(args);
    };
    const adminsOnly = signGroupEvent(identity(), {
      eventId: 'routed-admins-only',
      authorSeq: 1,
      scope: 'a',
    });
    const members = signGroupEvent(identity(), {
      eventId: 'routed-members',
      authorSeq: 1,
      scope: 'g',
    });
    expect(db.insertEvent(adminsOnly, false)).toBe(true);
    expect(db.insertEvent(members, false)).toBe(true);
    for (const event of [adminsOnly, members]) {
      await (manager as any).handleEventResourceRequest(
        GROUP_ID,
        {
          t: 'RCHAT',
          k: 'event_req',
          g: GROUP_ID,
          q: signedEventRequest(requester, event.eventId),
        },
        '7'.repeat(32)
      );
    }
    expect(offered).toHaveLength(1);
    expect((offered[0] as any[])[2]).toBe(members.eventId);
  });

  it('never answers a routed range request with an admins-only event, even where its reader may read it', async () => {
    const { manager, db } = makeManager({ isAdmin: true });
    const author = identity();
    const served: string[] = [];
    (manager as any).sendEventBatchOrResourceDigest = async (
      _peer: string,
      _groupId: number,
      _channelId: string,
      events: ReticulumChatEvent[]
    ) => {
      served.push(...events.map((event) => event.eventId));
    };
    // As for a request an admin signed: the reader check lets everything by.
    (manager as any).filterEventsForRequesterReadAccess = async (
      _groupId: number,
      events: ReticulumChatEvent[]
    ) => events;
    const stream = '9'.repeat(32);
    const events = [
      signGroupEvent(author, {
        eventId: 'range-members',
        authorSeq: 1,
        authorStreamId: stream,
        scope: 'g',
      }),
      signGroupEvent(author, {
        eventId: 'range-admins-only',
        authorSeq: 2,
        authorStreamId: stream,
        scope: 'a',
      }),
    ];
    for (const event of events) expect(db.insertEvent(event, false)).toBe(true);
    await (manager as any).handleRangeReq(
      GROUP_ID,
      {
        t: 'RCHAT',
        k: 'range_req',
        g: GROUP_ID,
        id: 'abcdef0123456789',
        ranges: [[author.address, stream, 1, 2]],
        limit: 50,
      },
      '7'.repeat(32)
    );
    expect(served).toEqual(['range-members']);
  });
});

describe('a refused send in an admins-only channel', () => {
  it('answers a code, never a sentence that says why', async () => {
    const { manager, local, db } = makeManager({
      isAdmin: true,
      admins: new Set(),
    });
    (manager as any).validateGroupAdmin = async () => true;
    (db as any).upsertChannel({
      groupId: GROUP_ID,
      channelId: 'ch-closed',
      name: 'closed',
      position: 1,
      archived: false,
      writeMode: 'members',
      readMode: 'admins',
      createdBy: 'Qcreator',
      createdAt: 10_000,
      updatedAt: 10_000,
    });
    // Made admins-only by an envelope (the flag itself needs real SQLite).
    db.isE2eChannelAdminOnly = (_groupId: number, channelId: string) =>
      channelId === 'ch-closed';
    const kp = nacl.sign.keyPair();
    const author = {
      address: local.address,
      publicKey: base58Encode(kp.publicKey),
      secretKey: kp.secretKey,
    };
    const refused = await manager.publishEvent(
      signGroupEvent(author, {
        eventId: 'closed-g',
        authorSeq: 1,
        scope: 'g',
        channelId: 'ch-closed',
      })
    );
    expect(refused).toMatchObject({ ok: false, error: 'channel_admins_only' });
  });
});

describe("a former admin's Hub", () => {
  it('forgets the admin key list and what it opened, and lets their files go', async () => {
    const local = identity();
    const { manager, db } = makeManager({ local, isAdmin: true });
    const references: Array<Record<string, unknown>> = [];
    (manager as any).resourceStore = {
      setReferenceState: (input: Record<string, unknown>) => {
        references.push(input);
        return 1;
      },
    };
    expect(
      manager.setE2eKeys({
        account: local.address,
        group: [
          { groupId: GROUP_ID, scope: 'g', keyNumber: 1, key: GROUP_KEY },
          { groupId: GROUP_ID, scope: 'a', keyNumber: 1, key: ADMIN_KEY },
        ],
      }).ok
    ).toBe(true);
    const author = identity();
    const adminsOnly = signGroupEvent(author, {
      eventId: 'demoted-a',
      authorSeq: 1,
      scope: 'a',
      plaintext: '{"messageText":"board plan"}',
    });
    const members = signGroupEvent(author, {
      eventId: 'demoted-g',
      authorSeq: 1,
      scope: 'g',
    });
    const forget = vi.spyOn(db, 'forgetOpenedAdminScopeEvents');
    forget.mockReturnValue([adminsOnly.eventId]);
    expect(manager.openEventPayload(adminsOnly).state).toBe('opened');

    // Another account signs in on this PC: not a demotion.
    const other = identity();
    manager.setLocalGroupMemberships([
      {
        groupId: GROUP_ID,
        localAddress: other.address,
        isAdmin: false,
        adminStatusAuthoritative: true,
      } as any,
    ]);
    expect(forget).not.toHaveBeenCalled();
    manager.setLocalGroupMemberships([
      {
        groupId: GROUP_ID,
        localAddress: local.address,
        isAdmin: true,
        adminStatusAuthoritative: true,
      } as any,
    ]);
    expect(manager.openEventPayload(adminsOnly).state).toBe('opened');

    // Asked for admin keys earlier (a number above the list's, and a key
    // that differs from the one held with its number).
    const needed = (manager as any).e2eKeysNeededAt as Map<string, number>;
    needed.set(`${GROUP_ID}|a`, 1);
    needed.set(`${GROUP_ID}|a|kf`, 1);
    needed.set(`${GROUP_ID}|g|kf`, 1);

    // Demoted.
    manager.setLocalGroupMemberships([
      {
        groupId: GROUP_ID,
        localAddress: local.address,
        isAdmin: false,
        adminStatusAuthoritative: true,
      } as any,
    ]);
    await settle();
    expect(forget).toHaveBeenCalledWith(GROUP_ID);
    const keys = (manager as any).e2eKeys;
    expect(keys.hasGroupKeys(GROUP_ID, 'a')).toBe(false);
    expect(keys.hasGroupKeys(GROUP_ID, 'g')).toBe(true);
    // A re-promoted account asks again at once; the group key's mark stays.
    expect(needed.has(`${GROUP_ID}|a`)).toBe(false);
    expect(needed.has(`${GROUP_ID}|a|kf`)).toBe(false);
    expect(needed.has(`${GROUP_ID}|g|kf`)).toBe(true);
    expect(manager.openEventPayload(adminsOnly).state).toBe('waiting_key');
    expect(manager.openEventPayload(members).state).toBe('opened');
    expect(references).toEqual([
      expect.objectContaining({
        scopeType: 'group',
        scopeId: GROUP_ID,
        eventId: adminsOnly.eventId,
        state: 'inaccessible',
      }),
    ]);
  });
  it('keeps listing a members channel whose settings came sealed, though the newest public snapshot leaves it out', async () => {
    const local = identity();
    const { manager, db } = makeManager({ local, isAdmin: true });
    const channel = (channelId: string) => {
      db.upsertChannel({
        groupId: GROUP_ID,
        channelId,
        name: channelId,
        position: 2,
        archived: false,
        writeMode: 'members',
        readMode: 'members',
        createdBy: 'Qcreator',
        createdAt: 10_000,
        updatedAt: 10_000,
      });
      db.upsertMetadataEntityRevision(
        GROUP_ID,
        {
          entityType: 'channel',
          entityId: channelId,
          eventId: `${channelId}-create`,
          eventType: 'channel_create',
          timestamp: 10_000,
          deleted: false,
          stateHash: 'e'.repeat(64),
        },
        { source: 'event' }
      );
    };
    // Created with its settings sealed for members (as the live group's
    // channel was), and a plain one an admin's later snapshot left out.
    channel('ch-sealed');
    db.markE2eSealedMetadata(
      GROUP_ID,
      'channel',
      'ch-sealed',
      'ch-sealed-create'
    );
    channel('ch-plain-gone');
    // One whose newest settings event is held here as an envelope, with no
    // record of sealed settings (an older build sharing this database).
    channel('ch-held');
    const held = db.isEventHeldAsEnvelope.bind(db);
    vi.spyOn(db, 'isEventHeldAsEnvelope').mockImplementation(
      (eventId) => eventId === 'ch-held-create' || held(eventId)
    );
    // The newest public snapshot, made after them: it can't carry sealed
    // settings, and it no longer carries the plain channel.
    db.upsertMetadataSnapshot({
      groupId: GROUP_ID,
      snapshotId: 'public-after',
      scope: 'public',
      parentSnapshotHash: '',
      version: 2,
      createdAt: 20_000,
      latestEventId: '',
      latestFeedTimestamp: 0,
      snapshotHash: 'b'.repeat(64),
      adminAddress: 'Qcreator',
      adminPublicKey: 'pk',
      signature: 'sig',
      channels: [],
      categories: [],
      revisions: [],
    } as any);
    const listed = () =>
      manager.getChannels(GROUP_ID).map((item) => item.channelId);
    expect(listed()).toEqual(
      expect.arrayContaining(['ch-sealed', 'ch-held', 'ch-plain-gone'])
    );

    // Demoted.
    manager.setLocalGroupMemberships([
      {
        groupId: GROUP_ID,
        localAddress: local.address,
        isAdmin: false,
        adminStatusAuthoritative: true,
      } as any,
    ]);
    await settle();
    expect(listed()).toEqual(expect.arrayContaining(['ch-sealed', 'ch-held']));
    expect(listed()).not.toContain('ch-plain-gone');
    expect(
      manager
        .getChannelMetadataBundle(GROUP_ID)
        .channels.map((item) => item.channelId)
    ).toContain('ch-sealed');
  });

  it('forgets the same once the account is removed from the group, and nothing at a sign-out', async () => {
    const local = identity();
    const members = new Set([local.address]);
    const { manager, db } = makeManager({ local, isAdmin: true, members });
    expect(
      manager.setE2eKeys({
        account: local.address,
        group: [
          { groupId: GROUP_ID, scope: 'g', keyNumber: 1, key: GROUP_KEY },
          { groupId: GROUP_ID, scope: 'a', keyNumber: 1, key: ADMIN_KEY },
        ],
      }).ok
    ).toBe(true);
    const author = identity();
    const adminsOnly = signGroupEvent(author, {
      eventId: 'removed-a',
      authorSeq: 1,
      scope: 'a',
      plaintext: '{"messageText":"board plan"}',
    });
    const forget = vi.spyOn(db, 'forgetOpenedAdminScopeEvents');
    forget.mockReturnValue([adminsOnly.eventId]);
    expect(manager.openEventPayload(adminsOnly).state).toBe('opened');
    const asAdmin = [
      {
        groupId: GROUP_ID,
        localAddress: local.address,
        isAdmin: true,
        adminStatusAuthoritative: true,
      } as any,
    ];

    // Signed out (the window's list goes): Core still lists the account.
    manager.setLocalGroupMemberships([]);
    await settle();
    expect(forget).not.toHaveBeenCalled();
    expect(manager.openEventPayload(adminsOnly).state).toBe('opened');
    manager.setLocalGroupMemberships(asAdmin);

    // Kicked: Core no longer lists it (its earlier answer, kept for minutes,
    // is not what counts), and the window's list drops the group.
    members.delete(local.address);
    manager.setLocalGroupMemberships([]);
    await settle();
    expect(forget).toHaveBeenCalledWith(GROUP_ID);
    const keys = (manager as any).e2eKeys;
    expect(keys.hasGroupKeys(GROUP_ID, 'a')).toBe(false);
    expect(keys.hasGroupKeys(GROUP_ID, 'g')).toBe(true);
    expect(manager.openEventPayload(adminsOnly).state).toBe('waiting_key');
  });
});
