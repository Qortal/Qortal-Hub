/**
 * Members' reactions in a channel only admins write in
 * (docs/reticulum-chat-sync-architecture.md, "Members' Reactions Where Only
 * Admins Write"): sent and taken by updated Hubs, marked by the channel's
 * settings and their author's answer from Core, kept out of digests and
 * channel heads, and served only to Hubs that said they take them in a
 * `caps_v1` over a link. 3.0.x and GO refuse them and count them against the
 * Hub that sent them.
 *
 * What an older Hub does with what it is served is in the
 * `e2e-legacy-member-reactions` scenario.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import nacl from 'tweetnacl';
import {
  buildReticulumChatEventRequestSignedFields,
  buildReticulumChatLinkedEventRequestSignedFields,
  buildReticulumChatSignedFields,
  hashReticulumChatPayload,
  ReticulumChatManager,
  type ReticulumChatEvent,
  type ReticulumChatManagerOptions,
} from './reticulum-chat';
import {
  hashReticulumChatMetadataEntityState,
  type ReticulumChatDatabase,
} from './reticulum-chat-db';
import {
  base58Encode,
  canonicalizeForSigning,
  deriveAddressFromPublicKey,
} from './presence';
import { wireFitsReticulumChat } from './reticulum-wire-size';

const GROUP_ID = 7412;
const CHANNEL = 'news';
const STREAM = 'c'.repeat(32);
/** When admins made the channel theirs to write in. */
const WRITE_MODE_AT = Date.now() - 600_000;

const managers: ReticulumChatManager[] = [];
const tempDirs: string[] = [];

afterEach(() => {
  while (managers.length) {
    try {
      managers.pop()?.close();
    } catch {
      // Closing is not what these tests are about.
    }
  }
  while (tempDirs.length) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
  vi.restoreAllMocks();
});

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rchat-member-reactions-'));
  tempDirs.push(dir);
  return dir;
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

function signGroupEvent(
  author: Identity,
  fields: {
    eventId: string;
    authorSeq: number;
    channelId?: string;
    eventType?: ReticulumChatEvent['eventType'];
    targetEventId?: string;
    timestamp?: number;
    plaintext?: string;
  }
): ReticulumChatEvent {
  const eventType = fields.eventType ?? 'message';
  const encryptedPayload =
    fields.plaintext ??
    (eventType === 'message'
      ? '{"messageText":"hi"}'
      : '{"type":"reaction","content":"+1","contentState":true}');
  const event: ReticulumChatEvent = {
    eventId: fields.eventId,
    groupId: GROUP_ID,
    channelId: fields.channelId ?? CHANNEL,
    authorAddress: author.address,
    authorPublicKey: author.publicKey,
    authorStreamId: STREAM,
    authorSeq: fields.authorSeq,
    timestamp: fields.timestamp ?? Date.now(),
    eventType,
    ...(fields.targetEventId ? { targetEventId: fields.targetEventId } : {}),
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

/** A linked event request, signed as the requester's wallet signs one. */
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

/**
 * A Hub's hello: this build's (which says `e2`), or one without the
 * envelopes (3.0.x and GO).
 */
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

/** What another Hub takes beyond its hello: this build says `mr1`. */
function capsWire(caps: string[] = ['mr1'], ask = false) {
  return { t: 'RCHAT', k: 'caps_v1', f: caps, ...(ask ? { a: 1 } : {}) };
}

function overLink(
  manager: ReticulumChatManager,
  peer: string,
  wire: Record<string, unknown>
): void {
  manager.handleWire(wire, peer, peer, false, -1, `link-${peer.slice(0, 4)}`);
}

/**
 * Greets this Hub over a link as a Hub that is `legacy` (3.0.x, GO),
 * `envelopes` (opens envelopes, without this change) or `updated` (this
 * build: its hello, then its `caps_v1`).
 */
function helloOverLink(
  manager: ReticulumChatManager,
  peer: string,
  kind: 'legacy' | 'envelopes' | 'updated'
): void {
  overLink(manager, peer, helloFrom(manager, kind !== 'legacy'));
  if (kind === 'updated') overLink(manager, peer, capsWire());
}

type Sent = { peer: string; wire: Record<string, any> };

function makeManager(
  options: {
    local?: Identity;
    isAdmin?: boolean;
    admins?: Set<string>;
    /** Core can't be asked whether these are admins. */
    adminUnknown?: Set<string>;
    /** The window's own admin flag counts (default), or Core is asked. */
    adminStatusAuthoritative?: boolean;
    localPeer?: string;
    dbPath?: string;
    /** Core's answers, in place of `admins` and `adminUnknown`. */
    validateGroupAdmin?: (address: string) => Promise<boolean>;
    validateGroupMember?: (address: string) => Promise<boolean>;
    /** Without the channel's settings yet. */
    withoutChannel?: boolean;
    /** This Hub's clock. */
    now?: () => number;
  } = {}
) {
  const local = options.local ?? identity();
  const admins = options.admins ?? new Set<string>();
  const sent: Sent[] = [];
  const rejected: Array<Record<string, any>> = [];
  const registered: Array<Record<string, any>> = [];
  const authorized: Array<Record<string, any>> = [];
  const manager = new ReticulumChatManager({
    dbPath: options.dbPath ?? path.join(tempDir(), 'reticulum-chat.db'),
    now: options.now,
    bridge: {
      on: () => undefined,
      off: () => undefined,
      getLocalDestinationHash: () => options.localPeer ?? 'f'.repeat(32),
      getOverlayLinkSnapshots: () => [],
      sendReticulumChatDetailed: async (peer: string, wire: any) => {
        sent.push({ peer, wire });
        return { ok: true as const };
      },
      sendReticulumChatResourceDetailed: async (payload: any) => {
        registered.push(payload);
        return { ok: true as const };
      },
      authorizeReticulumChatResourceDetailed: async (payload: any) => {
        authorized.push(payload);
        return { ok: true as const };
      },
      rejectReticulumChatResourceDetailed: async (payload: any) => {
        rejected.push(payload);
        return { ok: true as const };
      },
    } as any,
    validateGroupMember: async (_groupId: number, address: string) =>
      options.validateGroupMember ? options.validateGroupMember(address) : true,
    validateGroupAdmin: async (_groupId: number, address: string) => {
      if (options.validateGroupAdmin)
        return options.validateGroupAdmin(address);
      if (options.adminUnknown?.has(address)) {
        throw new Error('Core unreachable');
      }
      return admins.has(address);
    },
  } as ReticulumChatManagerOptions);
  managers.push(manager);
  manager.setLocalDmAddresses([local.address]);
  manager.setLocalGroupMemberships([
    {
      groupId: GROUP_ID,
      localAddress: local.address,
      isAdmin: options.isAdmin === true,
      adminStatusAuthoritative: options.adminStatusAuthoritative !== false,
    } as any,
  ]);
  manager.subscribeGroup(GROUP_ID);
  const db = (manager as any).db as ReticulumChatDatabase;
  if (!options.withoutChannel)
    db.upsertChannel({
      groupId: GROUP_ID,
      channelId: CHANNEL,
      name: CHANNEL,
      position: 1,
      archived: false,
      writeMode: 'admins',
      readMode: 'members',
      writeModeUpdatedAt: WRITE_MODE_AT,
      createdBy: 'Qcreator',
      createdAt: WRITE_MODE_AT,
      updatedAt: WRITE_MODE_AT,
    } as any);
  return { manager, local, sent, rejected, registered, authorized, db };
}

type Hub = ReturnType<typeof makeManager>;

/** Opens the channel to everyone, as its settings event projects. */
function openToEveryone(db: ReticulumChatDatabase): void {
  db.upsertChannel({
    ...db.getChannel(GROUP_ID, CHANNEL)!,
    writeMode: 'members',
    writeModeUpdatedAt: WRITE_MODE_AT + 300_000,
    updatedAt: WRITE_MODE_AT + 300_000,
  } as any);
}

/** A Hub's group digest hash and channel heads hash, built again. */
function fingerprints(manager: ReticulumChatManager) {
  const atHub = manager as any;
  atHub.invalidateGroupDigestSnapshot(GROUP_ID);
  atHub.invalidateStateHeadsCache(GROUP_ID);
  return cachedFingerprints(manager);
}

/** The same, from what the Hub holds now (cached or not). */
function cachedFingerprints(manager: ReticulumChatManager) {
  const atHub = manager as any;
  return {
    digest: atHub.buildGroupDigestSnapshot(GROUP_ID).digestHash as string,
    heads: atHub.getStateHeadsCache(GROUP_ID).channelHash as string,
  };
}

const LEGACY_PEER = '4'.repeat(32);

/** What a Hub serves a linked 3.0.x Hub of the given events. */
async function servedToLegacyHub(
  hub: Hub,
  events: ReticulumChatEvent[]
): Promise<string[]> {
  helloOverLink(hub.manager, LEGACY_PEER, 'legacy');
  const served = (await (hub.manager as any).filterEventsForRequesterReadAccess(
    GROUP_ID,
    events,
    identity().address,
    LEGACY_PEER
  )) as ReticulumChatEvent[];
  return served.map((event) => event.eventId);
}

/** Authors of a Hub's marked reactions Core hasn't answered about yet. */
function unchecked(db: ReticulumChatDatabase): string[] {
  return db.getUncheckedMemberReactionAuthors(GROUP_ID, CHANNEL, 100);
}

/** Lets Core be asked again at once about an author it couldn't answer. */
async function checkAuthorsNow(manager: ReticulumChatManager): Promise<void> {
  const atHub = manager as any;
  atHub.groupAdminValidationUnavailableUntil.clear();
  await atHub.checkMemberReactionAuthors(GROUP_ID, CHANNEL);
}

function violations(manager: ReticulumChatManager): string[] {
  return [...(manager as any).peerProtocolViolations.keys()];
}

/** Imports a history page as one a peer sent this Hub. */
async function importPage(
  manager: ReticulumChatManager,
  transferId: string,
  sourcePeer: string,
  events: ReticulumChatEvent[]
): Promise<void> {
  const page = {
    v: 1,
    g: GROUP_ID,
    c: CHANNEL,
    d: 'after',
    more: false,
    start: { id: events[0].eventId, ts: events[0].timestamp },
    end: {
      id: events[events.length - 1].eventId,
      ts: events[events.length - 1].timestamp,
    },
    wh: (manager as any).db.computeWindowHash(events),
    events,
  };
  const blob = JSON.stringify(page);
  const filePath = path.join(tempDir(), `${transferId}.json`);
  fs.writeFileSync(filePath, blob, 'utf8');
  (manager as any).eventPageOffers.set(transferId, {
    transferId,
    groupId: GROUP_ID,
    channelId: CHANNEL,
    direction: 'after',
    pageHash: createHash('sha256').update(blob, 'utf8').digest('hex'),
    sizeBytes: Buffer.byteLength(blob, 'utf8'),
    eventCount: events.length,
    sourcePeerHash: sourcePeer,
  });
  await (manager as any).importReceivedEventPageResource({
    status: 'received',
    path: filePath,
    transferId,
    peerPresenceHash: sourcePeer,
  });
}

/** Imports one event as a resource a peer sent this Hub. */
async function importEventResource(
  manager: ReticulumChatManager,
  transferId: string,
  sourcePeer: string,
  event: ReticulumChatEvent
): Promise<void> {
  const blob = JSON.stringify(event);
  const filePath = path.join(tempDir(), `${transferId}.json`);
  fs.writeFileSync(filePath, blob, 'utf8');
  (manager as any).resourceOffers.set(transferId, {
    transferId,
    eventId: event.eventId,
    groupId: GROUP_ID,
    payloadHash: '',
    wireHash: '',
    sizeBytes: Buffer.byteLength(blob, 'utf8'),
    sourcePeerHash: sourcePeer,
  });
  await (manager as any).importReceivedEventResource({
    status: 'received',
    path: filePath,
    transferId,
    peerPresenceHash: sourcePeer,
  });
}

/** An admin's post in the channel and a member's reaction to it. */
function postAndReaction(admin: Identity, member: Identity) {
  const post = signGroupEvent(admin, {
    eventId: 'news-post-0001',
    authorSeq: 1,
    timestamp: WRITE_MODE_AT + 60_000,
  });
  const reaction = signGroupEvent(member, {
    eventId: 'news-reaction-0001',
    authorSeq: 1,
    eventType: 'reaction_add',
    targetEventId: post.eventId,
    timestamp: WRITE_MODE_AT + 120_000,
  });
  return { post, reaction };
}

describe('sending a reaction where only admins write', () => {
  it("sends a member's reaction and keeps it apart, and still refuses a member's message", async () => {
    const admin = identity();
    const member = identity();
    const { manager, db } = makeManager({
      local: member,
      admins: new Set([admin.address]),
    });
    const { post, reaction } = postAndReaction(admin, member);
    expect(db.insertEvent(post, false)).toBe(true);

    await expect(manager.publishEvent(reaction)).resolves.toMatchObject({
      ok: true,
    });
    expect(db.hasEvent(reaction.eventId)).toBe(true);
    expect(db.isWriteExemptEvent(reaction.eventId)).toBe(true);

    const removal = signGroupEvent(member, {
      eventId: 'news-reaction-0002',
      authorSeq: 2,
      eventType: 'reaction_remove',
      targetEventId: post.eventId,
      plaintext: '{"type":"reaction","content":"+1","contentState":false}',
    });
    await expect(manager.publishEvent(removal)).resolves.toMatchObject({
      ok: true,
    });
    expect(db.isWriteExemptEvent(removal.eventId)).toBe(true);

    const message = signGroupEvent(member, {
      eventId: 'news-message-0001',
      authorSeq: 3,
    });
    await expect(manager.publishEvent(message)).resolves.toMatchObject({
      ok: false,
      error: expect.stringContaining('read-only for non-admins'),
    });
    expect(db.hasEvent(message.eventId)).toBe(false);
  });

  it("stores an admin's reaction there as any other", async () => {
    const admin = identity();
    const { manager, db } = makeManager({
      local: admin,
      isAdmin: true,
      admins: new Set([admin.address]),
    });
    const { post } = postAndReaction(admin, identity());
    expect(db.insertEvent(post, false)).toBe(true);
    const reaction = signGroupEvent(admin, {
      eventId: 'news-admin-reaction',
      authorSeq: 2,
      eventType: 'reaction_add',
      targetEventId: post.eventId,
    });
    await expect(manager.publishEvent(reaction)).resolves.toMatchObject({
      ok: true,
    });
    expect(db.hasEvent(reaction.eventId)).toBe(true);
    expect(db.isWriteExemptEvent(reaction.eventId)).toBe(false);
  });

  it("sends a reaction while Core can't say whether its author is an admin, kept apart until Core says", async () => {
    const admin = identity();
    const member = identity();
    const adminUnknown = new Set([member.address, admin.address]);
    const memberHub = makeManager({
      local: member,
      admins: new Set([admin.address]),
      adminUnknown,
      adminStatusAuthoritative: false,
    });
    const { post, reaction } = postAndReaction(admin, member);
    expect(memberHub.db.insertEvent(post, false)).toBe(true);
    await expect(
      memberHub.manager.publishEvent(reaction)
    ).resolves.toMatchObject({ ok: true });
    expect(memberHub.db.isWriteExemptEvent(reaction.eventId)).toBe(true);
    expect(unchecked(memberHub.db)).toEqual([member.address]);

    // An admin's own, the same way, until Core says it's an admin's.
    const adminHub = makeManager({
      local: admin,
      isAdmin: true,
      admins: new Set([admin.address]),
      adminUnknown,
      adminStatusAuthoritative: false,
    });
    expect(adminHub.db.insertEvent(post, false)).toBe(true);
    const adminReaction = signGroupEvent(admin, {
      eventId: 'news-admin-reaction-0002',
      authorSeq: 2,
      eventType: 'reaction_add',
      targetEventId: post.eventId,
    });
    await expect(
      adminHub.manager.publishEvent(adminReaction)
    ).resolves.toMatchObject({ ok: true });
    expect(adminHub.db.isWriteExemptEvent(adminReaction.eventId)).toBe(true);

    adminUnknown.clear();
    await checkAuthorsNow(memberHub.manager);
    await checkAuthorsNow(adminHub.manager);
    expect(memberHub.db.isWriteExemptEvent(reaction.eventId)).toBe(true);
    expect(unchecked(memberHub.db)).toEqual([]);
    expect(adminHub.db.isWriteExemptEvent(adminReaction.eventId)).toBe(false);
    expect(unchecked(adminHub.db)).toEqual([]);
  });
});

describe("taking a member's reaction from another Hub", () => {
  it('takes it from a page, keeps it apart and counts nothing against the Hub', async () => {
    const admin = identity();
    const member = identity();
    const { manager, db } = makeManager({ admins: new Set([admin.address]) });
    const { post, reaction } = postAndReaction(admin, member);

    await importPage(manager, 'page-0000000001', 'a'.repeat(32), [
      post,
      reaction,
    ]);
    expect(db.hasEvent(reaction.eventId)).toBe(true);
    expect(db.isWriteExemptEvent(reaction.eventId)).toBe(true);
    expect(db.isWriteExemptEvent(post.eventId)).toBe(false);
    expect(violations(manager)).toEqual([]);

    // A member's message there is still refused, and counted.
    const message = signGroupEvent(member, {
      eventId: 'news-message-0002',
      authorSeq: 2,
      timestamp: WRITE_MODE_AT + 180_000,
    });
    await importPage(manager, 'page-0000000002', 'a'.repeat(32), [message]);
    expect(db.hasEvent(message.eventId)).toBe(false);
    expect(violations(manager)).toHaveLength(1);
  });

  it("takes it as one event, kept apart, and still refuses a member's message", async () => {
    const admin = identity();
    const member = identity();
    const { manager, db } = makeManager({ admins: new Set([admin.address]) });
    const { post, reaction } = postAndReaction(admin, member);
    expect(db.insertEvent(post, false)).toBe(true);

    await importEventResource(
      manager,
      'event-0000000001',
      'b'.repeat(32),
      reaction
    );
    expect(db.hasEvent(reaction.eventId)).toBe(true);
    expect(db.isWriteExemptEvent(reaction.eventId)).toBe(true);
    expect(violations(manager)).toEqual([]);

    const message = signGroupEvent(member, {
      eventId: 'news-message-0002',
      authorSeq: 2,
      timestamp: WRITE_MODE_AT + 180_000,
    });
    await importEventResource(
      manager,
      'event-0000000002',
      'b'.repeat(32),
      message
    );
    expect(db.hasEvent(message.eventId)).toBe(false);
    expect(violations(manager)).toHaveLength(1);
  });

  it("takes it in an event batch, kept apart, and still refuses a member's message", async () => {
    const admin = identity();
    const member = identity();
    const { manager, db } = makeManager({ admins: new Set([admin.address]) });
    const { post, reaction } = postAndReaction(admin, member);
    const batch = (events: ReticulumChatEvent[]) => ({
      c: CHANNEL,
      batch: {
        dir: 'after',
        more: false,
        start: { id: events[0].eventId, ts: events[0].timestamp },
        end: {
          id: events[events.length - 1].eventId,
          ts: events[events.length - 1].timestamp,
        },
        wh: (manager as any).db.computeWindowHash(events),
        events,
      },
    });

    await (manager as any).handleEventBatch(
      GROUP_ID,
      batch([post, reaction]),
      'b'.repeat(32)
    );
    expect(db.hasEvent(post.eventId)).toBe(true);
    expect(db.hasEvent(reaction.eventId)).toBe(true);
    expect(db.isWriteExemptEvent(reaction.eventId)).toBe(true);
    expect(violations(manager)).toEqual([]);

    const message = signGroupEvent(member, {
      eventId: 'news-message-0002',
      authorSeq: 2,
      timestamp: WRITE_MODE_AT + 180_000,
    });
    await (manager as any).handleEventBatch(
      GROUP_ID,
      batch([message]),
      'b'.repeat(32)
    );
    expect(db.hasEvent(message.eventId)).toBe(false);
    expect(violations(manager)).toHaveLength(1);
  });

  it("takes one whose author Core can't be asked about, kept apart until Core says, without counting it against the Hub", async () => {
    const admin = identity();
    const member = identity();
    const adminUnknown = new Set([member.address]);
    const { manager, db } = makeManager({
      admins: new Set([admin.address]),
      adminUnknown,
    });
    const { post, reaction } = postAndReaction(admin, member);

    await importPage(manager, 'page-0000000003', 'c'.repeat(32), [
      post,
      reaction,
    ]);
    expect(db.hasEvent(post.eventId)).toBe(true);
    expect(db.hasEvent(reaction.eventId)).toBe(true);
    expect(db.isWriteExemptEvent(reaction.eventId)).toBe(true);
    expect(violations(manager)).toEqual([]);

    // The same as one event.
    const another = signGroupEvent(member, {
      eventId: 'news-reaction-0005',
      authorSeq: 2,
      eventType: 'reaction_remove',
      targetEventId: post.eventId,
      timestamp: WRITE_MODE_AT + 130_000,
      plaintext: '{"type":"reaction","content":"+1","contentState":false}',
    });
    await importEventResource(
      manager,
      'event-0000000002',
      'c'.repeat(32),
      another
    );
    expect(db.isWriteExemptEvent(another.eventId)).toBe(true);
    expect(violations(manager)).toEqual([]);
    expect(unchecked(db)).toEqual([member.address]);

    // Core answers: a member's, so they stay apart.
    adminUnknown.clear();
    await checkAuthorsNow(manager);
    expect(unchecked(db)).toEqual([]);
    expect(db.isWriteExemptEvent(reaction.eventId)).toBe(true);
    expect(db.isWriteExemptEvent(another.eventId)).toBe(true);
  });

  it('marks a reaction by the channel as it is when it is stored, also when it opened while Core was asked about the author', async () => {
    const admin = identity();
    const member = identity();
    const asked: string[] = [];
    let answer!: (isAdmin: boolean) => void;
    const hub = makeManager({
      validateGroupAdmin: (address) => {
        asked.push(address);
        if (address !== member.address)
          return Promise.resolve(address === admin.address);
        return new Promise<boolean>((resolve) => {
          answer = resolve;
        });
      },
    });
    const { post, reaction } = postAndReaction(admin, member);
    expect(hub.db.insertEvent(post, false)).toBe(true);

    const taking = importEventResource(
      hub.manager,
      'event-0000000101',
      'b'.repeat(32),
      reaction
    );
    await vi.waitUntil(() => asked.includes(member.address), {
      timeout: 2_000,
    });
    // The settings event opening the channel lands meanwhile.
    openToEveryone(hub.db);
    answer(false);
    await taking;

    // A Hub that took the same reaction once the channel was open.
    const after = makeManager({ admins: new Set([admin.address]) });
    openToEveryone(after.db);
    expect(after.db.insertEvent(post, false)).toBe(true);
    await importEventResource(
      after.manager,
      'event-0000000102',
      'b'.repeat(32),
      reaction
    );
    expect(after.db.isWriteExemptEvent(reaction.eventId)).toBe(false);

    expect(hub.db.hasEvent(reaction.eventId)).toBe(true);
    expect(hub.db.isWriteExemptEvent(reaction.eventId)).toBe(false);
    expect(await servedToLegacyHub(hub, [post, reaction])).toEqual([
      post.eventId,
      reaction.eventId,
    ]);
    expect(fingerprints(hub.manager)).toEqual(fingerprints(after.manager));
  });

  it("marks a member's own reaction by the channel as it is when it is stored, also when it opened while Core was asked about membership", async () => {
    const admin = identity();
    const member = identity();
    let holdMembership = false;
    const asked: string[] = [];
    let answer!: (isMember: boolean) => void;
    const hub = makeManager({
      local: member,
      admins: new Set([admin.address]),
      validateGroupMember: (address) => {
        if (!holdMembership) return Promise.resolve(true);
        asked.push(address);
        return new Promise<boolean>((resolve) => {
          answer = resolve;
        });
      },
    });
    const { post, reaction } = postAndReaction(admin, member);
    expect(hub.db.insertEvent(post, false)).toBe(true);
    // Core's membership answer has expired since it was last asked.
    (hub.manager as any).groupMemberValidationCache.clear();
    holdMembership = true;

    const sending = hub.manager.publishEvent(reaction);
    await vi.waitUntil(() => asked.includes(member.address), {
      timeout: 2_000,
    });
    openToEveryone(hub.db);
    answer(true);
    await expect(sending).resolves.toMatchObject({ ok: true });

    expect(hub.db.isWriteExemptEvent(reaction.eventId)).toBe(false);
    expect(await servedToLegacyHub(hub, [post, reaction])).toEqual([
      post.eventId,
      reaction.eventId,
    ]);
  });

  it('marks reactions that follow the channel settings in the same page, once Core says who made the channel', async () => {
    const admin = identity();
    const member = identity();
    const create = signGroupEvent(admin, {
      eventId: 'news-create-0001',
      authorSeq: 1,
      eventType: 'channel_create',
      timestamp: WRITE_MODE_AT,
      plaintext: JSON.stringify({
        channelId: CHANNEL,
        name: CHANNEL,
        writeMode: 'admins',
        readMode: 'members',
        position: 1,
      }),
    });
    const post = signGroupEvent(admin, {
      eventId: 'news-post-0001',
      authorSeq: 2,
      timestamp: WRITE_MODE_AT + 60_000,
    });
    const reaction = signGroupEvent(member, {
      eventId: 'news-reaction-0001',
      authorSeq: 1,
      eventType: 'reaction_add',
      targetEventId: post.eventId,
      timestamp: WRITE_MODE_AT + 120_000,
    });

    // A Hub catching up: the channel's settings come in the page before the
    // reaction, and Core takes its time to say their author is an admin.
    let answerAdmin: ((isAdmin: boolean) => void) | null = null;
    const hub = makeManager({
      withoutChannel: true,
      validateGroupAdmin: (address) =>
        address === admin.address
          ? new Promise<boolean>((resolve) => {
              answerAdmin = resolve;
            })
          : Promise.resolve(false),
    });
    expect(hub.db.getChannel(GROUP_ID, CHANNEL)).toBeNull();
    await importPage(hub.manager, 'page-0000000301', 'a'.repeat(32), [
      create,
      post,
      reaction,
    ]);
    expect(hub.db.hasEvent(reaction.eventId)).toBe(true);
    expect(hub.db.isWriteExemptEvent(reaction.eventId)).toBe(false);
    await vi.waitUntil(() => answerAdmin !== null, { timeout: 2_000 });
    answerAdmin!(true);
    await vi.waitUntil(
      () => hub.db.getChannel(GROUP_ID, CHANNEL)?.writeMode === 'admins',
      { timeout: 3_000 }
    );
    // Marked as soon as the settings are, and kept so once Core says its
    // author is a member.
    expect(hub.db.isWriteExemptEvent(reaction.eventId)).toBe(true);
    await vi.waitUntil(() => unchecked(hub.db).length === 0, {
      timeout: 2_000,
    });
    expect(hub.db.isWriteExemptEvent(reaction.eventId)).toBe(true);
    expect(await servedToLegacyHub(hub, [post, reaction])).toEqual([
      post.eventId,
    ]);
  });

  it("checks, after a restart, the authors Core couldn't answer about", async () => {
    const admin = identity();
    const dbPath = path.join(tempDir(), 'reticulum-chat.db');
    const adminUnknown = new Set([admin.address]);
    const first = makeManager({
      dbPath,
      admins: new Set([admin.address]),
      adminUnknown,
    });
    const { post } = postAndReaction(admin, identity());
    expect(first.db.insertEvent(post, false)).toBe(true);
    const adminReaction = signGroupEvent(admin, {
      eventId: 'news-admin-reaction-0003',
      authorSeq: 2,
      eventType: 'reaction_add',
      targetEventId: post.eventId,
    });
    await importEventResource(
      first.manager,
      'event-0000000301',
      'b'.repeat(32),
      adminReaction
    );
    expect(first.db.isWriteExemptEvent(adminReaction.eventId)).toBe(true);
    first.manager.close();

    const second = makeManager({ dbPath, admins: new Set([admin.address]) });
    await vi.waitUntil(() => unchecked(second.db).length === 0, {
      timeout: 2_000,
    });
    expect(second.db.isWriteExemptEvent(adminReaction.eventId)).toBe(false);
  });

  it('takes it as an ordinary reaction once everyone writes there again', async () => {
    const admin = identity();
    const member = identity();
    const { manager, db } = makeManager({ admins: new Set([admin.address]) });
    const { post, reaction } = postAndReaction(admin, member);
    db.upsertChannel({
      ...db.getChannel(GROUP_ID, CHANNEL)!,
      writeMode: 'members',
      writeModeUpdatedAt: WRITE_MODE_AT + 300_000,
      updatedAt: WRITE_MODE_AT + 300_000,
    } as any);
    await importPage(manager, 'page-0000000004', 'd'.repeat(32), [
      post,
      reaction,
    ]);
    expect(db.hasEvent(reaction.eventId)).toBe(true);
    expect(db.isWriteExemptEvent(reaction.eventId)).toBe(false);

    // Also one made since everyone may write there.
    const later = signGroupEvent(member, {
      eventId: 'news-reaction-0006',
      authorSeq: 2,
      eventType: 'reaction_remove',
      targetEventId: post.eventId,
      timestamp: WRITE_MODE_AT + 400_000,
      plaintext: '{"type":"reaction","content":"+1","contentState":false}',
    });
    await importEventResource(
      manager,
      'event-0000000006',
      'd'.repeat(32),
      later
    );
    expect(db.hasEvent(later.eventId)).toBe(true);
    expect(db.isWriteExemptEvent(later.eventId)).toBe(false);
    expect(violations(manager)).toEqual([]);
  });

  it('takes a reaction made before admins took the channel as an ordinary one, as 3.0.x does', async () => {
    const admin = identity();
    const member = identity();
    const hub = makeManager({ admins: new Set([admin.address]) });
    const post = signGroupEvent(admin, {
      eventId: 'news-post-0000',
      authorSeq: 1,
      timestamp: WRITE_MODE_AT - 120_000,
    });
    const reaction = signGroupEvent(member, {
      eventId: 'news-reaction-0000',
      authorSeq: 1,
      eventType: 'reaction_add',
      targetEventId: post.eventId,
      timestamp: WRITE_MODE_AT - 60_000,
    });

    await importPage(hub.manager, 'page-0000000005', 'd'.repeat(32), [
      post,
      reaction,
    ]);
    expect(hub.db.hasEvent(reaction.eventId)).toBe(true);
    expect(hub.db.isWriteExemptEvent(reaction.eventId)).toBe(false);
    expect(violations(hub.manager)).toEqual([]);
    expect(await servedToLegacyHub(hub, [post, reaction])).toEqual([
      post.eventId,
      reaction.eventId,
    ]);
  });
});

describe('checking their authors with Core', () => {
  /** When this Hub checks a channel's authors next, if it is to. */
  const checkDueAt = (manager: ReticulumChatManager) =>
    (manager as any).memberReactionChecksDue.get(`${GROUP_ID}:${CHANNEL}`) as
      | number
      | undefined;

  it("checks every author Core hasn't answered about, fifty at a time", async () => {
    const admin = identity();
    const { db } = makeManager({ admins: new Set([admin.address]) });
    const { post } = postAndReaction(admin, identity());
    expect(db.insertEvent(post, false)).toBe(true);
    // Members' reactions taken while Core couldn't be asked about them.
    for (let index = 0; index < 51; index += 1) {
      const reaction = signGroupEvent(identity(), {
        eventId: `news-reaction-1${String(index).padStart(3, '0')}`,
        authorSeq: 1,
        eventType: 'reaction_add',
        targetEventId: post.eventId,
        timestamp: WRITE_MODE_AT + 120_000 + index,
      });
      expect(db.insertEvent(reaction, false, 0, null)).toBe(true);
    }
    expect(unchecked(db)).toHaveLength(51);

    await vi.waitUntil(() => unchecked(db).length === 0, { timeout: 5_000 });
  });

  it("asks Core again a minute later about an author it couldn't answer about", async () => {
    const admin = identity();
    let clock = Date.now();
    let coreAnswers = false;
    const { manager, db } = makeManager({
      now: () => clock,
      validateGroupAdmin: async (address) => {
        if (!coreAnswers) throw new Error('Core unreachable');
        return address === admin.address;
      },
    });
    const { post } = postAndReaction(admin, identity());
    expect(db.insertEvent(post, false)).toBe(true);
    const adminReaction = signGroupEvent(admin, {
      eventId: 'news-admin-reaction-0007',
      authorSeq: 2,
      eventType: 'reaction_add',
      targetEventId: post.eventId,
      timestamp: WRITE_MODE_AT + 120_000,
    });
    await importEventResource(
      manager,
      'event-0000000007',
      'b'.repeat(32),
      adminReaction
    );
    expect(db.isWriteExemptEvent(adminReaction.eventId)).toBe(true);
    // Checked at once, without an answer from Core.
    await vi.waitUntil(
      () =>
        checkDueAt(manager) === clock + 60_000 &&
        !(manager as any).memberReactionCheckRunning,
      { timeout: 2_000 }
    );

    coreAnswers = true;
    clock += 59_000;
    await (manager as any).runMemberReactionChecks();
    expect(db.isWriteExemptEvent(adminReaction.eventId)).toBe(true);
    clock += 1_000;
    await (manager as any).runMemberReactionChecks();
    expect(db.isWriteExemptEvent(adminReaction.eventId)).toBe(false);
  });

  it('checks them once their group is back on this Hub', async () => {
    const admin = identity();
    const { manager, db, local } = makeManager({
      admins: new Set([admin.address]),
    });
    const { post } = postAndReaction(admin, identity());
    // The group left this Hub (its account went) while an admin's reaction
    // waited for Core.
    manager.setLocalGroupMemberships([]);
    expect(db.insertEvent(post, false)).toBe(true);
    const adminReaction = signGroupEvent(admin, {
      eventId: 'news-admin-reaction-0009',
      authorSeq: 2,
      eventType: 'reaction_add',
      targetEventId: post.eventId,
      timestamp: WRITE_MODE_AT + 120_000,
    });
    expect(db.insertEvent(adminReaction, false, 0, null)).toBe(true);
    await vi.waitUntil(
      () =>
        checkDueAt(manager) === undefined &&
        !(manager as any).memberReactionCheckRunning,
      { timeout: 2_000 }
    );
    expect(unchecked(db)).toEqual([admin.address]);

    manager.setLocalGroupMemberships([
      {
        groupId: GROUP_ID,
        localAddress: local.address,
        isAdmin: false,
        adminStatusAuthoritative: true,
      } as any,
    ]);
    await vi.waitUntil(() => unchecked(db).length === 0, { timeout: 2_000 });
    expect(db.isWriteExemptEvent(adminReaction.eventId)).toBe(false);
  });
});

describe('serving them', () => {
  /** A Hub holding an admin's post and a member's reaction to it. */
  function holder() {
    const admin = identity();
    const member = identity();
    const hub = makeManager({
      localPeer: '1'.repeat(32),
      admins: new Set([admin.address]),
    });
    const { post, reaction } = postAndReaction(admin, member);
    expect(hub.db.insertEvent(post, false)).toBe(true);
    expect(hub.db.insertEvent(reaction, false, 0, 1)).toBe(true);
    return { ...hub, admin, member, post, reaction };
  }

  const ids = (events: ReticulumChatEvent[]) =>
    events.map((event) => event.eventId);

  it("serves them only to a Hub that said over a link it takes them, and asks a Hub it hasn't heard from", async () => {
    const { manager, sent, post, reaction, member } = holder();
    const legacyPeer = '4'.repeat(32);
    const updatedPeer = '5'.repeat(32);
    const unheardPeer = '6'.repeat(32);
    const packetPeer = '7'.repeat(32);
    const envelopesPeer = '8'.repeat(32);
    const requester = identity();
    helloOverLink(manager, legacyPeer, 'legacy');
    helloOverLink(manager, updatedPeer, 'updated');
    helloOverLink(manager, envelopesPeer, 'envelopes');
    // A single packet names its sender in a field anyone fills in.
    manager.handleWire(helloFrom(manager, true), packetPeer);
    manager.handleWire(capsWire(), packetPeer);
    const sentTo = (peer: string, kind: string) =>
      sent.filter((item) => item.peer === peer && item.wire.k === kind);
    const hellos = (peer: string) => sentTo(peer, 'hello_v3').length;
    const legacyHellosBefore = hellos(legacyPeer);
    const asks = (peer: string) =>
      sentTo(peer, 'caps_v1').filter((item) => item.wire.a === 1).length;
    const atHub = manager as any;
    const served = (peer?: string) =>
      atHub.filterEventsForRequesterReadAccess(
        GROUP_ID,
        [post, reaction],
        requester.address,
        peer
      ) as Promise<ReticulumChatEvent[]>;

    expect(ids(await served(legacyPeer))).toEqual([post.eventId]);
    expect(ids(await served(updatedPeer))).toEqual([
      post.eventId,
      reaction.eventId,
    ]);
    expect(ids(await served(packetPeer))).toEqual([post.eventId]);
    expect(ids(await served(unheardPeer))).toEqual([post.eventId]);
    expect(ids(await served(envelopesPeer))).toEqual([post.eventId]);
    // This Hub's own views.
    expect(ids(await served(undefined))).toEqual([
      post.eventId,
      reaction.eventId,
    ]);
    expect(
      await atHub.canRequesterHubReadEvent(
        reaction,
        requester.address,
        legacyPeer
      )
    ).toBe(false);
    expect(
      await atHub.canRequesterHubReadEvent(
        reaction,
        requester.address,
        updatedPeer
      )
    ).toBe(true);
    // The reacting member's own Hub, if older, doesn't get it either.
    expect(
      await atHub.canRequesterHubReadEvent(reaction, member.address, '')
    ).toBe(false);
    // Asked once for its hello; a Hub heard from isn't asked again.
    expect(hellos(unheardPeer)).toBe(1);
    expect(hellos(legacyPeer)).toBe(legacyHellosBefore);
    // A Hub that opens envelopes is asked once what else it takes; a Hub
    // without them, or that said, never is.
    await served(envelopesPeer);
    expect(asks(envelopesPeer)).toBe(1);
    expect(asks(legacyPeer)).toBe(0);
    expect(asks(updatedPeer)).toBe(0);
    expect(asks(packetPeer)).toBe(0);
    // Once it says so, it gets them.
    overLink(manager, envelopesPeer, capsWire());
    expect(ids(await served(envelopesPeer))).toEqual([
      post.eventId,
      reaction.eventId,
    ]);
  });

  it("answers a linked request for one with unknown_event to a Hub that doesn't take them", async () => {
    const providerPeer = '1'.repeat(32);
    const legacyPeer = '4'.repeat(32);
    const updatedPeer = '5'.repeat(32);
    const { manager, rejected, registered, reaction } = holder();
    helloOverLink(manager, legacyPeer, 'legacy');
    helloOverLink(manager, updatedPeer, 'updated');
    const requester = identity();
    const ask = (transferId: string, peer: string) =>
      manager.handleResourceEvent({
        status: 'auth',
        linkId: `link-${transferId}`,
        transferId,
        peerPresenceHash: peer,
        auth: linkedEventRequest(requester, {
          transferId,
          eventId: reaction.eventId,
          requesterPeerHash: peer,
          providerPeerHash: providerPeer,
        }),
      } as any);

    ask('1111111111111111', legacyPeer);
    await vi.waitUntil(() => rejected.length === 1, { timeout: 2_000 });
    expect(rejected[0]).toMatchObject({ reason: 'unknown_event' });
    expect(registered).toHaveLength(0);

    ask('2222222222222222', updatedPeer);
    await vi.waitUntil(() => registered.length === 1, { timeout: 2_000 });
    expect(registered[0]).toMatchObject({
      allowedRecipientAddress: updatedPeer,
      metadata: { eventId: reaction.eventId },
    });
  });

  it('never answers a routed event request with one, nor lets a relay cache take one', async () => {
    const { manager, post, reaction } = holder();
    const offered: unknown[] = [];
    (manager as any).offerEventResource = async (...args: unknown[]) => {
      offered.push(args);
    };
    const requester = identity();
    for (const event of [reaction, post]) {
      await (manager as any).handleEventResourceRequest(
        GROUP_ID,
        {
          t: 'RCHAT',
          k: 'event_req',
          g: GROUP_ID,
          q: signedEventRequest(requester, event.eventId),
        },
        '8'.repeat(32)
      );
    }
    expect(offered).toHaveLength(1);
    expect((offered[0] as unknown[])[2]).toBe(post.eventId);
    expect((manager as any).mayRelayCacheTakeEvent(reaction)).toBe(false);
    expect((manager as any).mayRelayCacheTakeEvent(post)).toBe(true);
  });

  it('never answers a routed range request with one', async () => {
    const { manager, db, member, reaction } = holder();
    const message = signGroupEvent(member, {
      eventId: 'general-message-0002',
      authorSeq: 2,
      channelId: 'general',
      timestamp: WRITE_MODE_AT + 180_000,
    });
    expect(db.insertEvent(message, false)).toBe(true);
    const served: string[] = [];
    (manager as any).sendEventBatchOrResourceDigest = async (
      _peer: string,
      _groupId: number,
      _channelId: string,
      events: ReticulumChatEvent[]
    ) => {
      served.push(...ids(events));
    };
    // The requester may read both: only the mark keeps the reaction back.
    (manager as any).filterEventsForRequesterReadAccess = async (
      _groupId: number,
      events: ReticulumChatEvent[]
    ) => events;
    await (manager as any).handleRangeReq(
      GROUP_ID,
      {
        t: 'RCHAT',
        k: 'range_req',
        g: GROUP_ID,
        id: 'abcdef0123456789',
        ranges: [[member.address, STREAM, reaction.authorSeq, 2]],
        limit: 50,
      },
      '7'.repeat(32)
    );
    expect(served).toEqual([message.eventId]);
  });

  it("refills a history page past them for a Hub that doesn't take them", async () => {
    const { manager, db, admin, member } = holder();
    const legacyPeer = '4'.repeat(32);
    const updatedPeer = '5'.repeat(32);
    helloOverLink(manager, legacyPeer, 'legacy');
    helloOverLink(manager, updatedPeer, 'updated');
    const later = signGroupEvent(admin, {
      eventId: 'news-post-0002',
      authorSeq: 2,
      timestamp: WRITE_MODE_AT + 240_000,
    });
    const laterReaction = signGroupEvent(member, {
      eventId: 'news-reaction-0003',
      authorSeq: 2,
      eventType: 'reaction_add',
      targetEventId: later.eventId,
      timestamp: WRITE_MODE_AT + 300_000,
    });
    expect(db.insertEvent(later, false)).toBe(true);
    expect(db.insertEvent(laterReaction, false, 0, 1)).toBe(true);
    const page = (peer: string) =>
      (manager as any).readableHistoryPageEvents(
        GROUP_ID,
        CHANNEL,
        null,
        { eventId: 'news-post-0000', feedTimestamp: WRITE_MODE_AT },
        false,
        2,
        undefined,
        identity().address,
        peer
      ) as Promise<{ events: ReticulumChatEvent[]; hasMore: boolean }>;

    const legacy = await page(legacyPeer);
    expect(ids(legacy.events)).toEqual(['news-post-0001', 'news-post-0002']);
    expect(legacy.hasMore).toBe(false);
    const updated = await page(updatedPeer);
    expect(ids(updated.events)).toEqual([
      'news-post-0001',
      'news-reaction-0001',
    ]);
    expect(updated.hasMore).toBe(true);
  });
});

describe('digests and channel heads', () => {
  it('leaves them out, so they match a Hub that never held them; the author tree still counts them', async () => {
    const admin = identity();
    const member = identity();
    const { post, reaction } = postAndReaction(admin, member);
    const admins = new Set([admin.address]);
    // An updated Hub that took the reaction, a Hub that never held it (as
    // 3.0.x, which refuses it), and one holding it as an ordinary reaction.
    const updated = makeManager({ admins });
    const older = makeManager({ admins });
    const ordinary = makeManager({ admins });
    for (const hub of [updated, older, ordinary]) {
      expect(hub.db.insertEvent(post, false)).toBe(true);
    }
    expect(updated.db.insertEvent(reaction, false, 0, 1)).toBe(true);
    expect(ordinary.db.insertEvent(reaction, false)).toBe(true);

    expect(fingerprints(updated.manager)).toEqual(fingerprints(older.manager));
    expect(fingerprints(ordinary.manager).digest).not.toBe(
      fingerprints(older.manager).digest
    );
    expect(fingerprints(ordinary.manager).heads).not.toBe(
      fingerprints(older.manager).heads
    );
    const head = updated.db.getMembersChannelHead(GROUP_ID, CHANNEL);
    expect(ids(head.events)).toEqual([post.eventId]);
    expect(head.latest?.eventId).toBe(post.eventId);
    // Hubs that take them find them through the author tree.
    const tree = async (hub: ReturnType<typeof makeManager>) =>
      (
        (await (hub.manager as any).ensureAuthorTreeSnapshot(GROUP_ID)) as {
          root: string;
        }
      ).root;
    expect(await tree(updated)).toBe(await tree(ordinary));
    expect(await tree(updated)).not.toBe(await tree(older));
  });

  it("leaves them out before the window's limit, so a busy channel's digest still matches a Hub that never held them", () => {
    const admin = identity();
    const members = Array.from({ length: 70 }, () => identity());
    const admins = new Set([admin.address]);
    const updated = makeManager({ admins });
    const older = makeManager({ admins });

    // 250 announcements, then 10 reactions by each of 70 members to the
    // newest ones: most of the newest 800 events.
    const posts: ReticulumChatEvent[] = [];
    for (let i = 0; i < 250; i += 1) {
      const post = signGroupEvent(admin, {
        eventId: `news-post-${String(i).padStart(4, '0')}`,
        authorSeq: i + 1,
        timestamp: WRITE_MODE_AT + 1_000 + i * 1_000,
      });
      posts.push(post);
      expect(updated.db.insertEvent(post, false)).toBe(true);
      expect(older.db.insertEvent(post, false)).toBe(true);
    }
    let n = 0;
    members.forEach((member, m) => {
      for (let k = 0; k < 10; k += 1) {
        const reaction = signGroupEvent(member, {
          eventId: `news-reaction-${String(m).padStart(3, '0')}-${k}`,
          authorSeq: k + 1,
          eventType: 'reaction_add',
          targetEventId: posts[posts.length - 1 - k].eventId,
          timestamp: WRITE_MODE_AT + 300_000 + n * 100,
        });
        n += 1;
        expect(updated.db.insertEvent(reaction, false, 0, 1)).toBe(true);
      }
    });

    const window = (hub: Hub) =>
      ((hub.manager as any).getGroupDigestEvents(GROUP_ID) as unknown[]).length;
    expect(window(updated)).toBe(window(older));
    expect(fingerprints(updated.manager)).toEqual(fingerprints(older.manager));
  }, 60_000);

  const ids = (events: ReticulumChatEvent[]) =>
    events.map((event) => event.eventId);
});

describe('when Core answers about an author', () => {
  /** An admin's reaction taken while Core couldn't say it was an admin's. */
  async function takeAdminReaction(hub: Hub, admin: Identity) {
    const { post } = postAndReaction(admin, identity());
    expect(hub.db.insertEvent(post, false)).toBe(true);
    const adminReaction = signGroupEvent(admin, {
      eventId: 'news-admin-reaction-0008',
      authorSeq: 2,
      eventType: 'reaction_add',
      targetEventId: post.eventId,
      timestamp: WRITE_MODE_AT + 150_000,
    });
    await importEventResource(
      hub.manager,
      'event-0000000008',
      'b'.repeat(32),
      adminReaction
    );
    expect(hub.db.isWriteExemptEvent(adminReaction.eventId)).toBe(true);
    return adminReaction;
  }

  it('moves its digest and channel heads at once', async () => {
    const admin = identity();
    const adminUnknown = new Set([admin.address]);
    const clock = Date.now();
    const hub = makeManager({
      admins: new Set([admin.address]),
      adminUnknown,
      now: () => clock,
    });
    const adminReaction = await takeAdminReaction(hub, admin);
    const before = cachedFingerprints(hub.manager);

    adminUnknown.clear();
    await checkAuthorsNow(hub.manager);
    expect(hub.db.isWriteExemptEvent(adminReaction.eventId)).toBe(false);
    expect(cachedFingerprints(hub.manager)).not.toEqual(before);
    expect(cachedFingerprints(hub.manager)).toEqual(fingerprints(hub.manager));
  });

  it('moves the digest and channel heads of another Hub sharing the chat database', async () => {
    const admin = identity();
    const admins = new Set([admin.address]);
    const adminUnknown = new Set([admin.address]);
    const dbPath = path.join(tempDir(), 'reticulum-chat.db');
    const hub = makeManager({ dbPath, admins, adminUnknown });
    // Another Hub window on this PC; it reads the database's revision at
    // most once a second.
    let clock = Date.now();
    const other = makeManager({
      dbPath,
      admins,
      withoutChannel: true,
      now: () => clock,
    });
    const adminReaction = await takeAdminReaction(hub, admin);
    const before = cachedFingerprints(other.manager);

    adminUnknown.clear();
    await checkAuthorsNow(hub.manager);
    expect(other.db.isWriteExemptEvent(adminReaction.eventId)).toBe(false);
    clock += 1_000;
    expect(cachedFingerprints(other.manager)).not.toEqual(before);
    expect(cachedFingerprints(other.manager)).toEqual(
      fingerprints(other.manager)
    );
  });
});

describe('when admins open the channel to everyone again', () => {
  it('makes their reactions ordinary: served to every Hub and counted', async () => {
    const admin = identity();
    const member = identity();
    const legacyPeer = '4'.repeat(32);
    const { manager, db } = makeManager({ admins: new Set([admin.address]) });
    helloOverLink(manager, legacyPeer, 'legacy');
    const { post, reaction } = postAndReaction(admin, member);
    expect(db.insertEvent(post, false)).toBe(true);
    expect(db.insertEvent(reaction, false, 0, 1)).toBe(true);
    const channel = db.getChannel(GROUP_ID, CHANNEL)!;

    // Admins-only again since a later time: still only admins write, but
    // the reaction came before that.
    db.upsertChannel({
      ...channel,
      writeModeUpdatedAt: WRITE_MODE_AT + 90_000,
    } as any);
    expect(db.isWriteExemptEvent(reaction.eventId)).toBe(true);
    db.upsertChannel({
      ...channel,
      writeModeUpdatedAt: WRITE_MODE_AT + 150_000,
    } as any);
    expect(db.isWriteExemptEvent(reaction.eventId)).toBe(false);

    expect(
      db.insertEvent(
        signGroupEvent(member, {
          eventId: 'news-reaction-0004',
          authorSeq: 2,
          eventType: 'reaction_add',
          targetEventId: post.eventId,
          timestamp: WRITE_MODE_AT + 200_000,
        }),
        false,
        0,
        1
      )
    ).toBe(true);
    expect(db.isWriteExemptEvent('news-reaction-0004')).toBe(true);
    // Everyone writes there now; the time admins took it stays as it was.
    db.upsertChannel({
      ...db.getChannel(GROUP_ID, CHANNEL)!,
      writeMode: 'members',
    } as any);
    expect(db.isWriteExemptEvent('news-reaction-0004')).toBe(false);
    const served = await (manager as any).filterEventsForRequesterReadAccess(
      GROUP_ID,
      [post, reaction],
      identity().address,
      legacyPeer
    );
    expect(served).toHaveLength(2);
  });

  it('moves digests and channel heads with them, without waiting for the caches to expire', () => {
    const admin = identity();
    const member = identity();
    const admins = new Set([admin.address]);
    const { post, reaction } = postAndReaction(admin, member);
    const updated = makeManager({ admins });
    const ordinary = makeManager({ admins });
    for (const hub of [updated, ordinary]) {
      expect(hub.db.insertEvent(post, false)).toBe(true);
      openToEveryone(hub.db);
    }
    expect(ordinary.db.insertEvent(reaction, false)).toBe(true);
    // Taken while only admins wrote, cached, then the channel opens.
    const atHub = updated.manager as any;
    atHub.invalidateGroupDigestSnapshot(GROUP_ID);
    updated.db.upsertChannel({
      ...updated.db.getChannel(GROUP_ID, CHANNEL)!,
      writeMode: 'admins',
      writeModeUpdatedAt: WRITE_MODE_AT,
    } as any);
    expect(updated.db.insertEvent(reaction, false, 0, 1)).toBe(true);
    const before = cachedFingerprints(updated.manager);
    openToEveryone(updated.db);

    expect(cachedFingerprints(updated.manager)).not.toEqual(before);
    expect(cachedFingerprints(updated.manager)).toEqual(
      fingerprints(ordinary.manager)
    );
  });
});

describe('when a snapshot removes the channel', () => {
  it('makes them ordinary, as 3.0.x takes reactions in a channel it has no settings for', async () => {
    const admin = identity();
    const member = identity();
    const hub = makeManager({ admins: new Set([admin.address]) });
    const { post, reaction } = postAndReaction(admin, member);
    expect(hub.db.insertEvent(post, false)).toBe(true);
    expect(hub.db.insertEvent(reaction, false, 0, 1)).toBe(true);

    expect(
      hub.db.applyMetadataSnapshot({
        groupId: GROUP_ID,
        snapshotId: 'news-removed-snapshot',
        scope: 'full',
        parentSnapshotHash: '',
        version: 1,
        createdAt: WRITE_MODE_AT + 400_000,
        latestEventId: 'news-removed',
        latestFeedTimestamp: WRITE_MODE_AT + 400_000,
        snapshotHash: '9'.repeat(64),
        adminAddress: admin.address,
        adminPublicKey: admin.publicKey,
        signature: 'signature',
        channels: [],
        categories: [],
        revisions: [
          {
            entityType: 'channel',
            entityId: CHANNEL,
            eventId: 'news-removed',
            eventType: 'channel_update',
            timestamp: WRITE_MODE_AT + 400_000,
            deleted: true,
            stateHash: hashReticulumChatMetadataEntityState(
              'channel',
              CHANNEL,
              null
            ),
          },
        ],
      })
    ).toBe(true);
    expect(hub.db.getChannel(GROUP_ID, CHANNEL)).toBeNull();
    expect(hub.db.isWriteExemptEvent(reaction.eventId)).toBe(false);
    expect(await servedToLegacyHub(hub, [post, reaction])).toEqual([
      post.eventId,
      reaction.eventId,
    ]);
  });
});

describe('when a channel is archived and restored', () => {
  it('keeps them apart throughout, as a Hub that took them after the restore does', async () => {
    const admin = identity();
    const member = identity();
    const admins = new Set([admin.address]);
    const { post, reaction } = postAndReaction(admin, member);
    const archiveAndRestore = (hub: Hub) => {
      const atHub = hub.manager as any;
      const settingsEvent = (
        eventType: ReticulumChatEvent['eventType'],
        timestamp: number
      ) => ({
        groupId: GROUP_ID,
        channelId: CHANNEL,
        eventType,
        timestamp,
        authorAddress: admin.address,
      });
      // As the channel's settings events project.
      const archived = atHub.channelFromMetadataPayload(
        settingsEvent('channel_archive', WRITE_MODE_AT + 200_000),
        { channelId: CHANNEL }
      );
      expect(archived).toMatchObject({ archived: true });
      hub.db.upsertChannel(archived);
      // Archived: 3.0.x would take it now, but it's kept from it all the
      // same, so no 3.0.x Hub holds it once the channel is restored.
      expect(hub.db.isWriteExemptEvent(reaction.eventId)).toBe(
        hub.db.hasEvent(reaction.eventId)
      );
      const restored = atHub.channelFromMetadataPayload(
        settingsEvent('channel_restore', WRITE_MODE_AT + 250_000),
        { channelId: CHANNEL }
      );
      expect(restored).toMatchObject({
        archived: false,
        writeMode: 'admins',
        writeModeUpdatedAt: WRITE_MODE_AT,
      });
      hub.db.upsertChannel(restored);
    };

    // Took the reaction while only admins wrote, then saw both changes.
    const holder = makeManager({ admins });
    expect(holder.db.insertEvent(post, false)).toBe(true);
    await importEventResource(
      holder.manager,
      'event-0000000201',
      'b'.repeat(32),
      reaction
    );
    expect(holder.db.isWriteExemptEvent(reaction.eventId)).toBe(true);
    archiveAndRestore(holder);

    // Took it after the restore.
    const later = makeManager({ admins });
    archiveAndRestore(later);
    expect(later.db.insertEvent(post, false)).toBe(true);
    await importEventResource(
      later.manager,
      'event-0000000202',
      'b'.repeat(32),
      reaction
    );

    expect(await (holder.manager as any).channelWritePolicyFor(reaction)).toBe(
      'member'
    );
    expect(later.db.isWriteExemptEvent(reaction.eventId)).toBe(true);
    expect(holder.db.isWriteExemptEvent(reaction.eventId)).toBe(true);
    expect(await servedToLegacyHub(holder, [post, reaction])).toEqual([
      post.eventId,
    ]);
    expect(fingerprints(holder.manager)).toEqual(fingerprints(later.manager));
  });
});

describe('saying it takes them', () => {
  it('says so in a caps_v1 over a link, only to a Hub that opens envelopes, and leaves the hello as it was', () => {
    const { manager, sent } = makeManager();
    const atHub = manager as any;
    const hello = atHub.buildHelloWire() as { f: string[] };
    // The hello has no room left: with GO's ds1 it still fits.
    expect(hello.f).not.toContain('mr1');
    expect(wireFitsReticulumChat({ ...hello, f: [...hello.f, 'ds1'] })).toBe(
      true
    );
    expect(atHub.isCompatibleHello(helloFrom(manager, false))).toBe(true);

    const legacyPeer = '4'.repeat(32);
    const envelopesPeer = '8'.repeat(32);
    const packetPeer = '7'.repeat(32);
    const caps = (peer: string) =>
      sent.filter((item) => item.peer === peer && item.wire.k === 'caps_v1');
    helloOverLink(manager, legacyPeer, 'legacy');
    helloOverLink(manager, envelopesPeer, 'envelopes');
    manager.handleWire(helloFrom(manager, true), packetPeer);
    expect(caps(legacyPeer)).toHaveLength(0);
    expect(caps(packetPeer)).toHaveLength(0);
    expect(caps(envelopesPeer).map((item) => item.wire)).toEqual([
      { t: 'RCHAT', k: 'caps_v1', f: ['mr1'] },
    ]);
    expect(wireFitsReticulumChat(caps(envelopesPeer)[0].wire)).toBe(true);
    // Not again for every hello.
    helloOverLink(manager, envelopesPeer, 'envelopes');
    expect(caps(envelopesPeer)).toHaveLength(1);
  });

  it('answers an ask over a link once in a while, and forgets what a Hub said once its hello stops opening envelopes', async () => {
    let now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const { manager, sent } = makeManager();
    const atHub = manager as any;
    const peer = '5'.repeat(32);
    const packetPeer = '7'.repeat(32);
    const answers = (to: string) =>
      sent.filter(
        (item) =>
          item.peer === to && item.wire.k === 'caps_v1' && item.wire.a !== 1
      ).length;

    // Said without asking: noted, not answered.
    overLink(manager, peer, helloFrom(manager, true));
    const afterHello = answers(peer);
    overLink(manager, peer, capsWire());
    expect(answers(peer)).toBe(afterHello);
    expect(atHub.requesterHubTakesMemberReactions(peer)).toBe(true);

    // An ask, answered at most every 30 s.
    now += 31_000;
    overLink(manager, peer, capsWire(['mr1'], true));
    expect(answers(peer)).toBe(afterHello + 1);
    overLink(manager, peer, capsWire(['mr1'], true));
    expect(answers(peer)).toBe(afterHello + 1);

    // Nothing from a single packet: not noted, not answered.
    manager.handleWire(capsWire(['mr1'], true), packetPeer);
    expect(answers(packetPeer)).toBe(0);
    expect(atHub.requesterHubTakesMemberReactions(packetPeer)).toBe(false);

    // What it no longer says.
    overLink(manager, peer, capsWire(['other']));
    expect(atHub.requesterHubTakesMemberReactions(peer)).toBe(false);
    overLink(manager, peer, capsWire());
    expect(atHub.requesterHubTakesMemberReactions(peer)).toBe(true);
    overLink(manager, peer, helloFrom(manager, false));
    expect(atHub.requesterHubTakesMemberReactions(peer)).toBe(false);
  });
});
