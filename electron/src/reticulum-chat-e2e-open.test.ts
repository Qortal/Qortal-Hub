import { describe, expect, it, vi } from 'vitest';
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import nacl from 'tweetnacl';
import {
  buildReticulumChatSignedFields,
  buildReticulumDmSignedFields,
  hashReticulumChatPayload,
  pickDirectWireFields,
  pickWireFields,
  ReticulumChatManager,
  serializeReticulumChatEvent,
  type ReticulumChatEvent,
  type ReticulumDmEvent,
} from './reticulum-chat';
import {
  base58Encode,
  canonicalizeForSigning,
  deriveAddressFromPublicKey,
} from './presence';
import {
  ReticulumChatDatabase,
  reticulumDmConversationId,
} from './reticulum-chat-db';
import { ReticulumChatE2eKeyStore } from './reticulum-chat-e2e-keys';
import { wireFitsReticulumChat } from './reticulum-wire-size';
import {
  bytesToBase64,
  keyFingerprint,
  keyedMentionHash,
  mentionKey,
  sealPayload,
} from './reticulum-e2e';

const GROUP_ID = 4242;

function tempDbPath(): string {
  return path.join(
    fs.mkdtempSync(path.join(os.tmpdir(), 'reticulum-chat-e2e-test-')),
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

function groupKey(fill: number): Uint8Array {
  const bytes = new Uint8Array(32).fill(fill);
  bytes[0] = 1;
  return bytes;
}

type Identity = ReturnType<typeof identity>;

function signGroupEvent(
  author: Identity,
  overrides: Partial<ReticulumChatEvent> & {
    plaintext?: string;
    seal?: {
      scope: 'g' | 'a';
      key: Uint8Array;
      keyNumber?: number;
      expiryDurationMs?: number;
    };
  } = {}
): ReticulumChatEvent {
  const eventId =
    overrides.eventId ?? `e2e-${Math.random().toString(16).slice(2)}`;
  const channelId = overrides.channelId ?? 'general';
  const eventType = overrides.eventType ?? 'message';
  const groupId = overrides.groupId ?? GROUP_ID;
  const encryptedPayload =
    overrides.encryptedPayload ??
    (overrides.seal
      ? sealPayload({
          plaintext: overrides.plaintext ?? '{"messageText":"hi"}',
          scope: overrides.seal.scope,
          key: overrides.seal.key,
          keyNumber: overrides.seal.keyNumber ?? 1,
          ...(overrides.seal.expiryDurationMs !== undefined
            ? { expiryDurationMs: overrides.seal.expiryDurationMs }
            : {}),
          info: {
            groupId,
            channelId,
            eventId,
            authorAddress: author.address,
            eventType,
          },
        })
      : (overrides.plaintext ?? '{"messageText":"hi"}'));
  const event: ReticulumChatEvent = {
    eventId,
    groupId,
    channelId,
    authorAddress: author.address,
    authorPublicKey: author.publicKey,
    // Admins-only events travel on the author's admin stream, apart from the
    // group's shared one.
    authorStreamId:
      overrides.authorStreamId ??
      (overrides.seal?.scope === 'a' ? 'a'.repeat(32) : 'f'.repeat(32)),
    authorSeq: overrides.authorSeq ?? 1,
    timestamp: overrides.timestamp ?? Date.now(),
    eventType,
    ...(overrides.targetEventId
      ? { targetEventId: overrides.targetEventId }
      : {}),
    ...(overrides.replyToEventId
      ? { replyToEventId: overrides.replyToEventId }
      : {}),
    encryptedPayload,
    payloadHash: hashReticulumChatPayload(encryptedPayload),
    mentionAddressHashes: overrides.mentionAddressHashes ?? [],
    ...(overrides.mentionTargets
      ? { mentionTargets: overrides.mentionTargets }
      : {}),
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

function signDmEvent(
  sender: Identity,
  recipient: Identity,
  overrides: { eventId?: string; payload?: string; convKey?: Uint8Array } = {}
): ReticulumDmEvent {
  const eventId = overrides.eventId ?? 'dm-e2e-1';
  const conversationId = reticulumDmConversationId(
    sender.address,
    recipient.address
  );
  const payload =
    overrides.payload ??
    (overrides.convKey
      ? sealPayload({
          plaintext: '{"messageText":"secret dm","expiryDurationMs":0}',
          scope: 'd',
          key: overrides.convKey,
          info: {
            conversationId,
            eventId,
            senderAddress: sender.address,
            eventType: 'message',
          },
          expiryDurationMs: 0,
        })
      : '{"messageText":"plain dm","expiryDurationMs":0}');
  const event: ReticulumDmEvent = {
    eventId,
    conversationId,
    senderAddress: sender.address,
    recipientAddress: recipient.address,
    senderPublicKey: sender.publicKey,
    senderSeq: 1,
    timestamp: Date.now(),
    eventType: 'message',
    payload,
    payloadHash: hashReticulumChatPayload(payload),
    signature: '',
  };
  event.signature = base58Encode(
    nacl.sign.detached(
      new Uint8Array(
        canonicalizeForSigning(buildReticulumDmSignedFields(event))
      ),
      sender.secretKey
    )
  );
  return event;
}

function makeManager(options: { admin?: boolean; now?: () => number } = {}) {
  const local = identity();
  const manager = new ReticulumChatManager({
    dbPath: tempDbPath(),
    validateGroupMember: async () => true,
    validateGroupAdmin: async () => options.admin === true,
    ...(options.now ? { now: options.now } : {}),
  });
  manager.setLocalDmAddresses([local.address]);
  manager.setLocalGroupMemberships([
    {
      groupId: GROUP_ID,
      isAdmin: options.admin === true,
      localAddress: local.address,
    } as any,
  ]);
  return { manager, local };
}

function accept(manager: ReticulumChatManager, event: unknown): boolean {
  return (manager as any).acceptEvent(event, false) as boolean;
}

describe('reticulum chat: opening payloads in main', () => {
  it('advertises e2 in a hello that still fits, also with GO ds1', () => {
    const { manager } = makeManager();
    const hello = (manager as any).buildHelloWire();
    expect(hello.f).toContain('e2');
    expect(wireFitsReticulumChat(hello)).toBe(true);
    expect(wireFitsReticulumChat({ ...hello, f: [...hello.f, 'ds1'] })).toBe(
      true
    );
    manager.handleWire(
      { t: 'RCHAT', k: 'hello_v3', v: 3, f: hello.f },
      'b'.repeat(32)
    );
    expect(manager.peerSupportsE2e('b'.repeat(32))).toBe(true);
    manager.handleWire(
      {
        t: 'RCHAT',
        k: 'hello_v3',
        v: 3,
        f: hello.f.filter((feature: string) => feature !== 'e2'),
      },
      'c'.repeat(32)
    );
    expect(manager.peerSupportsE2e('c'.repeat(32))).toBe(false);
    manager.close();
  });

  it('stores, serves and renders inbound events without planted local fields', () => {
    const { manager } = makeManager();
    const author = identity();
    const event = signGroupEvent(author);
    const planted = {
      ...event,
      openedPayload: '{"messageText":"forged"}',
      payloadState: 'opened',
      extra: 'x',
    };
    expect(accept(manager, planted)).toBe(true);
    const stored = (manager as any).db.getEvent(event.eventId);
    expect(stored).not.toHaveProperty('openedPayload');
    expect(stored).not.toHaveProperty('payloadState');
    expect(stored).not.toHaveProperty('extra');
    expect(serializeReticulumChatEvent(stored)).not.toContain('forged');
    const rendered = (manager as any).eventForRenderer(planted);
    expect(rendered.payloadState).toBe('plain');
    expect(rendered.openedPayload).toBeUndefined();
    manager.close();
  });

  it('cuts events to their signed wire fields', () => {
    const author = identity();
    const event = signGroupEvent(author, { replyToEventId: 'parent' });
    expect(
      pickWireFields({ ...event, openedPayload: 'x', payloadState: 'opened' })
    ).toEqual(event);
    const dm = signDmEvent(author, identity());
    expect(
      pickDirectWireFields({
        ...dm,
        openedPayload: 'x',
        localDeliveryStatus: 'sent',
      })
    ).toEqual(dm);
  });

  it('gives no fields at all for something that is not an event object', () => {
    for (const junk of [
      null,
      undefined,
      'event',
      42,
      true,
      [{ eventId: 'x' }],
    ]) {
      expect(pickWireFields(junk)).toEqual({});
      expect(pickDirectWireFields(junk)).toEqual({});
    }
  });

  it('drops local fields from what the renderer publishes', async () => {
    const { manager } = makeManager();
    const author = identity();
    const event = signGroupEvent(author);
    const fanout = vi
      .spyOn(manager as any, 'fanoutPublishedEvent')
      .mockResolvedValue({ ok: true });
    const result = await manager.publishEvent({
      ...event,
      openedPayload: '{"messageText":"forged"}',
      payloadState: 'opened',
    } as ReticulumChatEvent);
    expect(result.ok).toBe(true);
    const stored = (manager as any).db.getEvent(event.eventId);
    expect(stored).not.toHaveProperty('openedPayload');
    expect(stored).not.toHaveProperty('payloadState');
    // What goes out to peers is the signed event only.
    expect(fanout.mock.calls[0][0]).toEqual(event);
    manager.close();
  });

  it('opens an envelope only for the account holding its key', () => {
    const { manager, local } = makeManager();
    const author = identity();
    const event = signGroupEvent(author, {
      plaintext: '{"messageText":"for members"}',
      seal: { scope: 'g', key: groupKey(7) },
    });
    expect(accept(manager, event)).toBe(true);
    let rendered = (manager as any).eventForRenderer(event);
    expect(rendered.payloadState).toBe('waiting_key');
    expect(rendered.openedPayload).toBeUndefined();
    expect(
      manager.setE2eKeys({
        group: [
          { groupId: GROUP_ID, scope: 'g', keyNumber: 1, key: groupKey(7) },
        ],
      })
    ).toMatchObject({ ok: true, groups: 1 });
    rendered = (manager as any).eventForRenderer(event);
    expect(rendered.payloadState).toBe('opened');
    expect(rendered.openedPayload).toBe('{"messageText":"for members"}');
    // The stored event never carries the opened text.
    expect(
      serializeReticulumChatEvent((manager as any).db.getEvent(event.eventId))
    ).not.toContain('for members');
    // Another account on this PC: the keys go with the old one.
    const other = identity();
    manager.setLocalDmAddresses([other.address]);
    rendered = (manager as any).eventForRenderer(event);
    expect(rendered.payloadState).toBe('waiting_key');
    expect(rendered.openedPayload).toBeUndefined();
    expect(manager.openEventPayload(event).state).toBe('waiting_key');
    expect(local.address).not.toBe(other.address);
    manager.close();
  });

  it('refuses keys while locked and drops them on lock and sign-out', async () => {
    const { manager } = makeManager();
    const author = identity();
    const event = signGroupEvent(author, {
      seal: { scope: 'g', key: groupKey(7) },
    });
    const keys = {
      group: [
        {
          groupId: GROUP_ID,
          scope: 'g' as const,
          keyNumber: 1,
          key: groupKey(7),
        },
      ],
    };
    expect(manager.setE2eKeys(keys).ok).toBe(true);
    expect(manager.openEventPayload(event).state).toBe('opened');
    manager.setLocked(true);
    expect(manager.isLocked()).toBe(true);
    expect(manager.openEventPayload(event).state).toBe('waiting_key');
    expect(manager.setE2eKeys(keys)).toMatchObject({
      ok: false,
      reason: 'locked',
    });
    // Even keys that reached the store while locked are never used.
    (manager as any).e2eKeys.addKeys(
      (manager as any).localDmAddresses.values().next().value,
      keys
    );
    expect(manager.openEventPayload(event).state).toBe('waiting_key');
    (manager as any).e2eKeys.drop();
    manager.setLocked(false);
    expect(manager.openEventPayload(event).state).toBe('waiting_key');
    expect(manager.setE2eKeys(keys).ok).toBe(true);
    expect(manager.openEventPayload(event).state).toBe('opened');
    await manager.clearLocalAccountState();
    // Dropped (zeroed), not only unused.
    expect((manager as any).e2eKeys.keyAccount).toBeNull();
    expect(manager.openEventPayload(event).state).toBe('waiting_key');
    expect(manager.setE2eKeys(keys)).toMatchObject({
      ok: false,
      reason: 'no_account',
    });
    manager.close();
  });

  it('asks for keys while locked never, and at most once per list', () => {
    const { manager } = makeManager();
    const author = identity();
    const needed: unknown[] = [];
    manager.on('keysNeeded', (payload) => needed.push(payload));
    const first = signGroupEvent(author, {
      seal: { scope: 'g', key: groupKey(7), keyNumber: 3 },
    });
    const second = signGroupEvent(author, {
      authorSeq: 2,
      seal: { scope: 'g', key: groupKey(7), keyNumber: 4 },
    });
    expect(accept(manager, first)).toBe(true);
    expect(accept(manager, second)).toBe(true);
    expect(needed).toEqual([{ groupId: GROUP_ID, scope: 'g', keyNumber: 3 }]);
    // The admin key list is never asked for by a non-admin.
    const adminOnly = signGroupEvent(author, {
      authorSeq: 3,
      channelId: 'general',
      seal: { scope: 'a', key: groupKey(8), keyNumber: 9 },
    });
    (manager as any).noteE2eKeyNeeded(adminOnly);
    expect(needed).toHaveLength(1);
    manager.setLocked(true);
    (manager as any).e2eKeysNeededAt.clear();
    (manager as any).noteE2eKeyNeeded(first);
    expect(needed).toHaveLength(1);
    manager.close();
  });

  it("asks for a key it doesn't hold under a number it holds, with its fingerprint, at most once per list every 3 minutes", () => {
    let clock = Date.now();
    const { manager } = makeManager({ now: () => clock });
    const author = identity();
    const needed: unknown[] = [];
    manager.on('keysNeeded', (payload) => needed.push(payload));
    expect(
      manager.setE2eKeys({
        group: [
          { groupId: GROUP_ID, scope: 'g', keyNumber: 1, key: groupKey(7) },
          { groupId: GROUP_ID, scope: 'g', keyNumber: 10, key: groupKey(10) },
        ],
      }).ok
    ).toBe(true);
    let seq = 0;
    const sealed = (keyNumber: number, fill: number) =>
      signGroupEvent(author, {
        authorSeq: ++seq,
        seal: { scope: 'g', key: groupKey(fill), keyNumber },
      });
    // A current admin's new key shares number 1 with the key held.
    expect(accept(manager, sealed(1, 8))).toBe(true);
    expect(needed).toEqual([
      {
        groupId: GROUP_ID,
        scope: 'g',
        keyNumber: 1,
        fingerprint: keyFingerprint(groupKey(8)),
      },
    ]);
    // Another made-up key, or the same one again, within 3 minutes: no more.
    expect(accept(manager, sealed(1, 9))).toBe(true);
    expect(accept(manager, sealed(6, 8))).toBe(true);
    expect(accept(manager, sealed(1, 8))).toBe(true);
    expect(needed).toHaveLength(1);
    // A number above the highest held is asked for on its own limit.
    expect(accept(manager, sealed(11, 8))).toBe(true);
    expect(needed).toHaveLength(2);
    expect(needed[1]).toEqual({ groupId: GROUP_ID, scope: 'g', keyNumber: 11 });
    // 3 minutes on: a gap below the highest number held, by fingerprint.
    clock += 3 * 60_000 - 1;
    expect(accept(manager, sealed(6, 9))).toBe(true);
    expect(needed).toHaveLength(2);
    clock += 1;
    expect(accept(manager, sealed(6, 9))).toBe(true);
    expect(needed[2]).toEqual({
      groupId: GROUP_ID,
      scope: 'g',
      keyNumber: 6,
      fingerprint: keyFingerprint(groupKey(9)),
    });
    // The key the envelope names, held: nothing to ask for.
    (manager as any).e2eKeysNeededAt.clear();
    (manager as any).noteE2eKeyNeeded(sealed(10, 10));
    expect(needed).toHaveLength(3);
    // The admin key list: never for a non-admin (an admin's: next test).
    (manager as any).e2eKeysNeededAt.clear();
    manager.setE2eKeys({
      group: [
        { groupId: GROUP_ID, scope: 'a', keyNumber: 3, key: groupKey(30) },
      ],
    });
    (manager as any).noteE2eKeyNeeded(
      signGroupEvent(author, {
        authorSeq: ++seq,
        seal: { scope: 'a', key: groupKey(31), keyNumber: 3 },
      })
    );
    expect(needed).toHaveLength(3);
    manager.close();
  });

  it("asks an admin's window for an admin key it doesn't hold, by fingerprint, under a number it holds or in a gap", () => {
    let clock = Date.now();
    const { manager } = makeManager({ admin: true, now: () => clock });
    const author = identity();
    const needed: unknown[] = [];
    manager.on('keysNeeded', (payload) => needed.push(payload));
    expect(
      manager.setE2eKeys({
        group: [
          { groupId: GROUP_ID, scope: 'a', keyNumber: 1, key: groupKey(20) },
          { groupId: GROUP_ID, scope: 'a', keyNumber: 3, key: groupKey(30) },
          { groupId: GROUP_ID, scope: 'a', keyNumber: 10, key: groupKey(40) },
        ],
      }).ok
    ).toBe(true);
    let seq = 0;
    const sealed = (keyNumber: number, fill: number) =>
      signGroupEvent(author, {
        authorSeq: ++seq,
        seal: { scope: 'a', key: groupKey(fill), keyNumber },
      });
    // Another admin's admin key under number 3, which this Hub holds.
    expect(accept(manager, sealed(3, 31))).toBe(true);
    expect(needed).toEqual([
      {
        groupId: GROUP_ID,
        scope: 'a',
        keyNumber: 3,
        fingerprint: keyFingerprint(groupKey(31)),
      },
    ]);
    // 3 minutes on: a gap below the highest admin key held.
    clock += 3 * 60_000;
    expect(accept(manager, sealed(6, 32))).toBe(true);
    expect(needed[1]).toEqual({
      groupId: GROUP_ID,
      scope: 'a',
      keyNumber: 6,
      fingerprint: keyFingerprint(groupKey(32)),
    });
    expect(needed).toHaveLength(2);
    manager.close();
  });

  it('processes a stored envelope again once its key comes', async () => {
    const { manager } = makeManager();
    const author = identity();
    const event = signGroupEvent(author, {
      plaintext: '{"messageText":"later"}',
      seal: { scope: 'g', key: groupKey(7) },
    });
    const emitted: any[] = [];
    manager.on('event', (payload: any) => emitted.push(payload.event));
    expect(accept(manager, event)).toBe(true);
    // The SQL waiting list is tested in the scenario harness.
    vi.spyOn((manager as any).db, 'listE2ePending').mockImplementation(
      (...args: unknown[]) =>
        args[1]
          ? []
          : [
              {
                event_id: event.eventId,
                kind: 'group',
                group_id: GROUP_ID,
                conversation_id: null,
                scope: 'g',
                key_number: 1,
                key_fp: null,
                attempts: 0,
              },
            ]
    );
    const reprocessed = vi.spyOn(
      (manager as any).db,
      'reprocessOpenedGroupEvent'
    );
    manager.setE2eKeys({
      group: [
        { groupId: GROUP_ID, scope: 'g', keyNumber: 1, key: groupKey(7) },
      ],
    });
    await vi.waitFor(() => expect(reprocessed).toHaveBeenCalled());
    await vi.waitFor(() =>
      expect(
        emitted.find(
          (rendered) =>
            rendered.eventId === event.eventId &&
            rendered.payloadState === 'opened'
        )?.openedPayload
      ).toBe('{"messageText":"later"}')
    );
    manager.close();
  });

  it('decides @everyone inside an envelope once it opens', () => {
    const { manager } = makeManager();
    const author = identity();
    const event = signGroupEvent(author, {
      plaintext:
        '{"message":{"type":"doc","content":[{"type":"mention","attrs":{"id":"everyone"}}]}}',
      seal: { scope: 'g', key: groupKey(7) },
    });
    expect((manager as any).eventRequiresPrivilegedAuthorization(event)).toBe(
      false
    );
    manager.setE2eKeys({
      group: [
        { groupId: GROUP_ID, scope: 'g', keyNumber: 1, key: groupKey(7) },
      ],
    });
    expect((manager as any).eventRequiresPrivilegedAuthorization(event)).toBe(
      true
    );
    // Readable targets always count.
    const targeted = signGroupEvent(author, {
      mentionTargets: [{ type: 'everyone', groupId: GROUP_ID }],
      seal: { scope: 'g', key: groupKey(9) },
    });
    expect(
      (manager as any).eventRequiresPrivilegedAuthorization(targeted)
    ).toBe(true);
    manager.close();
  });

  it('parks channel settings it can not open instead of retrying them', async () => {
    const { manager } = makeManager();
    const author = identity();
    const event = signGroupEvent(author, {
      channelId: 'ch-secret',
      eventType: 'channel_update',
      plaintext: '{"channelId":"ch-secret","name":"Secret"}',
      seal: { scope: 'g', key: groupKey(7) },
    });
    expect(accept(manager, event)).toBe(true);
    const result = await (manager as any).tryApplyPublicChannelMetadata(event);
    expect(result).toBe('waiting_key');
    expect(
      (manager as any).channelMetadataProjectionRetryTimers.has(event.eventId)
    ).toBe(false);
    manager.close();
  });

  it("follows a waiting settings envelope's clear channel expiry without its key", async () => {
    const { manager } = makeManager({ admin: true });
    const admin = identity();
    const DAY = 24 * 60 * 60 * 1000;
    const base = Date.now() - 60_000;
    const create = signGroupEvent(admin, {
      eventId: 'ch-x-create',
      authorSeq: 1,
      timestamp: base,
      channelId: 'ch-x',
      eventType: 'channel_create',
      plaintext: JSON.stringify({
        channelId: 'ch-x',
        name: 'X',
        expiryDurationMs: 30 * DAY,
      }),
    });
    expect(accept(manager, create)).toBe(true);
    await (manager as any).rebuildChannelMetadataProjection(GROUP_ID, 'ch-x');
    const db = (manager as any).db;
    expect(db.getChannel(GROUP_ID, 'ch-x')?.expiryDurationMs).toBe(30 * DAY);
    const shorter = signGroupEvent(admin, {
      eventId: 'ch-x-shorter',
      authorSeq: 2,
      timestamp: base + 1_000,
      channelId: 'ch-x',
      eventType: 'channel_update',
      plaintext: JSON.stringify({ channelId: 'ch-x', expiryDurationMs: DAY }),
      seal: { scope: 'g', key: groupKey(7), expiryDurationMs: DAY },
    });
    expect(accept(manager, shorter)).toBe(true);
    expect(
      await (manager as any).rebuildChannelMetadataProjection(GROUP_ID, 'ch-x')
    ).not.toBe('deferred');
    expect(db.getChannel(GROUP_ID, 'ch-x')?.name).toBe('X');
    expect(db.getChannel(GROUP_ID, 'ch-x')?.expiryDurationMs).toBe(DAY);
    const none = signGroupEvent(admin, {
      eventId: 'ch-x-none',
      authorSeq: 3,
      timestamp: base + 2_000,
      channelId: 'ch-x',
      eventType: 'channel_update',
      plaintext: JSON.stringify({ channelId: 'ch-x', expiryDurationMs: 0 }),
      seal: { scope: 'g', key: groupKey(7), expiryDurationMs: 0 },
    });
    expect(accept(manager, none)).toBe(true);
    await (manager as any).rebuildChannelMetadataProjection(GROUP_ID, 'ch-x');
    expect(db.getChannel(GROUP_ID, 'ch-x')?.expiryDurationMs).toBeUndefined();
    // A channel known only from a snapshot, whose only settings event waits.
    db.upsertChannel({
      groupId: GROUP_ID,
      channelId: 'ch-y',
      name: 'Y',
      position: 1,
      archived: false,
      writeMode: 'members',
      readMode: 'members',
      writeModeUpdatedAt: base,
      expiryDurationMs: 30 * DAY,
      createdBy: admin.address,
      createdAt: base,
      updatedAt: base,
    });
    const onlyWaiting = signGroupEvent(admin, {
      eventId: 'ch-y-shorter',
      authorSeq: 4,
      timestamp: base + 3_000,
      channelId: 'ch-y',
      eventType: 'channel_update',
      plaintext: JSON.stringify({ channelId: 'ch-y', expiryDurationMs: DAY }),
      seal: { scope: 'g', key: groupKey(7), expiryDurationMs: DAY },
    });
    expect(accept(manager, onlyWaiting)).toBe(true);
    expect(
      await (manager as any).rebuildChannelMetadataProjection(GROUP_ID, 'ch-y')
    ).toBe('waiting_key');
    expect(db.getChannel(GROUP_ID, 'ch-y')?.name).toBe('Y');
    expect(db.getChannel(GROUP_ID, 'ch-y')?.expiryDurationMs).toBe(DAY);
    manager.close();
  });

  it("keeps a channel an `a` envelope made admins only so after an older admin's plain settings save", async () => {
    const alice = identity(); // admin, updated Hub
    const olderAdmin = identity(); // admin on a Hub that can't open `a`
    const carol = identity(); // member, updated Hub
    const admins = new Set([alice.address, olderAdmin.address]);
    const groupSecret = groupKey(11);
    const adminSecret = groupKey(12);
    const hub = (who: Identity, scopes: Array<'g' | 'a'>) => {
      const manager = new ReticulumChatManager({
        dbPath: tempDbPath(),
        validateGroupMember: async () => true,
        validateGroupAdmin: async (_groupId, address) => admins.has(address),
      });
      manager.setLocalDmAddresses([who.address]);
      manager.setLocalGroupMemberships([
        {
          groupId: GROUP_ID,
          isAdmin: admins.has(who.address),
          localAddress: who.address,
        },
      ] as any);
      expect(
        manager.setE2eKeys({
          group: scopes.map((scope) => ({
            groupId: GROUP_ID,
            scope,
            keyNumber: 1,
            key: scope === 'a' ? adminSecret : groupSecret,
          })),
        }).ok
      ).toBe(true);
      return manager;
    };
    const aliceHub = hub(alice, ['g', 'a']);
    const carolHub = hub(carol, ['g']);
    const DAY = 24 * 60 * 60 * 1000;
    const base = Date.now() - 60_000;
    const settings = (
      name: string,
      mode: 'members' | 'admins',
      extra: Record<string, unknown> = {}
    ) =>
      JSON.stringify({
        channelId: 'board',
        categoryId: '',
        name,
        position: 3,
        writeMode: mode,
        readMode: mode,
        ...extra,
      });
    const deliver = async (
      manager: ReticulumChatManager,
      event: ReticulumChatEvent
    ) => {
      expect((manager as any).db.insertEvent(event, false)).toBe(true);
      await manager.applyChannelMetadataEvent(event.eventId);
      await (manager as any).flushChannelMetadataProjectionForGroup(GROUP_ID);
    };
    const listed = (manager: ReticulumChatManager) =>
      manager.getChannels(GROUP_ID).map((channel) => channel.channelId);
    const create = signGroupEvent(alice, {
      eventId: 'board-create',
      authorSeq: 1,
      timestamp: base,
      channelId: 'board',
      eventType: 'channel_create',
      plaintext: settings('Team room', 'members'),
    });
    const toAdmins = signGroupEvent(alice, {
      eventId: 'board-to-admins',
      authorSeq: 2,
      timestamp: base + 1_000,
      channelId: 'board',
      eventType: 'channel_update',
      plaintext: settings('Board only', 'admins', { expiryDurationMs: 0 }),
      seal: { scope: 'a', key: adminSecret, expiryDurationMs: 0 },
    });
    for (const manager of [aliceHub, carolHub]) {
      await deliver(manager, create);
      await deliver(manager, toAdmins);
    }
    expect(
      aliceHub.getChannels(GROUP_ID).find((item) => item.channelId === 'board')
        ?.readMode
    ).toBe('admins');
    expect(listed(carolHub)).not.toContain('board');

    // The older admin's Hub still reads it as a members channel named "Team
    // room"; its settings dialog saves a longer expiry with that read mode.
    const olderSave = signGroupEvent(olderAdmin, {
      eventId: 'board-older-save',
      authorSeq: 1,
      timestamp: base + 2_000,
      channelId: 'board',
      eventType: 'channel_update',
      plaintext: settings('Team room', 'members', {
        expiryDurationMs: 7 * DAY,
      }),
    });
    for (const manager of [aliceHub, carolHub]) {
      await deliver(manager, olderSave);
      expect((manager as any).db.getChannel(GROUP_ID, 'board')?.readMode).toBe(
        'admins'
      );
    }
    expect(
      aliceHub.getChannels(GROUP_ID).find((item) => item.channelId === 'board')
    ).toMatchObject({
      name: 'Team room',
      readMode: 'admins',
      expiryDurationMs: 7 * DAY,
    });
    expect(listed(carolHub)).not.toContain('board');
    expect(
      (carolHub as any).db.getChannel(GROUP_ID, 'board')?.expiryDurationMs
    ).toBe(7 * DAY);

    // An updated admin's settings under the group key open it again.
    const reopen = signGroupEvent(alice, {
      eventId: 'board-reopen',
      authorSeq: 3,
      timestamp: base + 3_000,
      channelId: 'board',
      eventType: 'channel_update',
      plaintext: settings('Team room', 'members', {
        expiryDurationMs: 7 * DAY,
      }),
      seal: { scope: 'g', key: groupSecret, expiryDurationMs: 7 * DAY },
    });
    for (const manager of [aliceHub, carolHub]) {
      await deliver(manager, reopen);
      expect((manager as any).db.getChannel(GROUP_ID, 'board')?.readMode).toBe(
        'members'
      );
    }
    expect(listed(carolHub)).toContain('board');
    aliceHub.close();
    carolHub.close();
  });

  it('applies category settings from the stored event, never the renderer copy', async () => {
    const { manager } = makeManager({ admin: true });
    const author = identity();
    const category = signGroupEvent(author, {
      eventType: 'category_create',
      plaintext: JSON.stringify({ categoryId: 'cat-real', name: 'Real' }),
    });
    // Stored without the projection queue, so only this call applies it.
    expect((manager as any).db.insertEvent(category, false)).toBe(true);
    await manager.applyChannelMetadataEvent(category.eventId, {
      categoryId: 'cat-real',
      name: 'Forged',
    });
    expect((manager as any).db.getCategory(GROUP_ID, 'cat-real')?.name).toBe(
      'Real'
    );
    const sealedCategory = signGroupEvent(author, {
      authorSeq: 2,
      eventType: 'category_create',
      plaintext: JSON.stringify({ categoryId: 'cat-sealed', name: 'Sealed' }),
      seal: { scope: 'g', key: groupKey(7) },
    });
    expect(accept(manager, sealedCategory)).toBe(true);
    expect(
      await manager.applyChannelMetadataEvent(sealedCategory.eventId, {
        categoryId: 'cat-sealed',
        name: 'Forged',
      })
    ).toBe(false);
    expect((manager as any).db.getCategory(GROUP_ID, 'cat-sealed')).toBeFalsy();
    manager.close();
  });

  it('applies channel settings from the stored event, never the renderer copy', async () => {
    const { manager } = makeManager({ admin: true });
    const author = identity();
    const event = signGroupEvent(author, {
      channelId: 'ch-real',
      eventType: 'channel_create',
      plaintext: JSON.stringify({ channelId: 'ch-real', name: 'Real' }),
    });
    expect(accept(manager, event)).toBe(true);
    await manager.applyChannelMetadataEvent(event.eventId, {
      channelId: 'ch-real',
      name: 'Forged',
    });
    expect((manager as any).db.getChannel(GROUP_ID, 'ch-real')?.name).not.toBe(
      'Forged'
    );
    // An envelope that doesn't open here isn't applied at all.
    const sealed = signGroupEvent(author, {
      authorSeq: 2,
      channelId: 'ch-sealed',
      eventType: 'channel_create',
      plaintext: JSON.stringify({ channelId: 'ch-sealed', name: 'Sealed' }),
      seal: { scope: 'g', key: groupKey(7) },
    });
    expect(accept(manager, sealed)).toBe(true);
    expect(
      await manager.applyChannelMetadataEvent(sealed.eventId, {
        channelId: 'ch-sealed',
        name: 'Forged',
      })
    ).toBe(false);
    expect((manager as any).db.getChannel(GROUP_ID, 'ch-sealed')).toBeFalsy();
    manager.close();
  });

  it('serves and imports admins-only events only for admins, and refuses them quietly', async () => {
    const member = makeManager({ admin: false });
    const admin = identity();
    const scopeA = signGroupEvent(admin, {
      seal: { scope: 'a', key: groupKey(5) },
    });
    // A non-admin here: refused, quietly (never a peer's violation).
    expect(await (member.manager as any).e2eOnlyRefusal(scopeA)).toBe(
      'refuse_author'
    );
    expect(
      await (member.manager as any).canRequesterReadEvent(
        scopeA,
        member.local.address
      )
    ).toBe(false);
    expect(
      await (member.manager as any).filterEventsForRequesterReadAccess(
        GROUP_ID,
        [scopeA],
        member.local.address
      )
    ).toEqual([]);
    // Settings with scope a reach every member (they carry the signal).
    const settings = signGroupEvent(admin, {
      eventType: 'channel_update',
      channelId: 'ch-admins',
      seal: { scope: 'a', key: groupKey(5) },
    });
    const adminHub = makeManager({ admin: true });
    expect(await (adminHub.manager as any).e2eOnlyRefusal(scopeA)).toBe(
      'accept'
    );
    expect(await (adminHub.manager as any).e2eOnlyRefusal(settings)).toBe(
      'accept'
    );
    member.manager.close();
    adminHub.manager.close();

    // An admin author, a member here: refused for the reader, not the author.
    const reader = identity();
    const memberHub = new ReticulumChatManager({
      dbPath: tempDbPath(),
      validateGroupMember: async () => true,
      validateGroupAdmin: async (_groupId, address) =>
        address === admin.address,
    });
    memberHub.setLocalGroupMemberships([
      {
        groupId: GROUP_ID,
        isAdmin: false,
        localAddress: reader.address,
      } as any,
    ]);
    expect(await (memberHub as any).e2eOnlyRefusal(scopeA)).toBe(
      'refuse_reader'
    );
    memberHub.close();

    // An author who isn't an admin can't write scope a, even to admins.
    const adminReader = identity();
    const strictHub = new ReticulumChatManager({
      dbPath: tempDbPath(),
      validateGroupMember: async () => true,
      validateGroupAdmin: async (_groupId, address) =>
        address === adminReader.address,
    });
    strictHub.setLocalGroupMemberships([
      {
        groupId: GROUP_ID,
        isAdmin: true,
        localAddress: adminReader.address,
      } as any,
    ]);
    expect(await (strictHub as any).e2eOnlyRefusal(scopeA)).toBe(
      'refuse_author'
    );
    strictHub.close();
  });

  describe('importing admins-only events from older Hubs', () => {
    function readerHub(options: {
      admins: () => string[];
      throwAdmin?: () => boolean;
      now?: () => number;
    }) {
      const reader = identity();
      const dbPath = tempDbPath();
      const manager = new ReticulumChatManager({
        dbPath,
        bridge: { on: () => undefined, off: () => undefined } as any,
        validateGroupMember: async () => true,
        validateGroupAdmin: async (_groupId, address) => {
          if (options.throwAdmin?.()) throw new Error('core unavailable');
          return options.admins().includes(address);
        },
        ...(options.now ? { now: options.now } : {}),
      });
      manager.setLocalDmAddresses([reader.address]);
      manager.setLocalGroupMemberships([
        { groupId: GROUP_ID, isAdmin: false, localAddress: reader.address },
      ] as any);
      manager.subscribeGroup(GROUP_ID);
      return { manager, reader, dbPath };
    }

    function batchWire(
      manager: ReticulumChatManager,
      events: ReticulumChatEvent[],
      windowEvents: ReticulumChatEvent[] = events
    ) {
      const sorted = [...windowEvents].sort(
        (a, b) => a.timestamp - b.timestamp
      );
      return {
        c: 'general',
        batch: {
          dir: 'after',
          more: false,
          start: { id: sorted[0].eventId, ts: sorted[0].timestamp },
          end: {
            id: sorted[sorted.length - 1].eventId,
            ts: sorted[sorted.length - 1].timestamp,
          },
          wh: (manager as any).db.computeWindowHash(windowEvents),
          events,
        },
      };
    }

    function violations(manager: ReticulumChatManager): string[] {
      return [...(manager as any).peerProtocolViolations.keys()];
    }

    it('takes the rest of a batch quietly, with no marker, and takes the event once the reader is an admin', async () => {
      const admin = identity();
      let readerIsAdmin = false;
      const { manager, reader } = readerHub({
        admins: () => [admin.address, ...(readerIsAdmin ? [current] : [])],
      });
      const current = reader.address;
      const base = Date.now() - 60_000;
      const plain = signGroupEvent(admin, {
        eventId: 'plain-001',
        authorSeq: 1,
        timestamp: base,
      });
      const hidden = signGroupEvent(admin, {
        eventId: 'hidden-001',
        authorSeq: 2,
        timestamp: base + 1_000,
        seal: { scope: 'a', key: groupKey(5) },
      });
      const emitted: any[] = [];
      manager.on('event', (payload: any) => emitted.push(payload.event));
      // An older Hub serves both and hashes its window over both; it also
      // planted a name on the plain one.
      const planted = { ...plain, authorPrimaryName: 'Forged name' };
      await (manager as any).handleEventBatch(
        GROUP_ID,
        batchWire(manager, [planted, hidden], [plain, hidden]),
        'peer-old-hub'
      );
      expect(violations(manager)).toEqual([]);
      const db = (manager as any).db;
      expect(db.hasEvent('plain-001')).toBe(true);
      expect(db.hasEvent('hidden-001')).toBe(false);
      expect(db.getRejectedEventMarker(GROUP_ID, 'hidden-001')).toBeFalsy();
      // Only the signed fields went on to the renderer.
      expect(emitted.map((event) => event.eventId)).toEqual(['plain-001']);
      expect(emitted[0].authorPrimaryName).toBeUndefined();

      // The reader becomes an admin: the same event now imports.
      readerIsAdmin = true;
      manager.setLocalGroupMemberships([
        { groupId: GROUP_ID, isAdmin: true, localAddress: reader.address },
      ] as any);
      await (manager as any).handleEventBatch(
        GROUP_ID,
        batchWire(manager, [hidden]),
        'peer-old-hub-2'
      );
      expect(db.hasEvent('hidden-001')).toBe(true);
      expect(violations(manager)).toEqual([]);
      manager.close();
    });

    it("keeps the marker for an author who isn't an admin", async () => {
      const notAdmin = identity();
      const { manager } = readerHub({ admins: () => [] });
      const forged = signGroupEvent(notAdmin, {
        eventId: 'forged-a',
        seal: { scope: 'a', key: groupKey(5) },
      });
      await (manager as any).handleEventBatch(
        GROUP_ID,
        batchWire(manager, [forged]),
        'peer-old-hub'
      );
      expect(violations(manager)).toEqual([]);
      expect(
        (manager as any).db.getRejectedEventMarker(GROUP_ID, 'forged-a')
      ).toBeTruthy();
      manager.close();
    });

    it("takes the author's plain delete of an admins-only message whatever order the two came in", async () => {
      const author = identity();
      const admins = [author.address];
      const base = Date.now() - 60_000;
      const message = signGroupEvent(author, {
        eventId: 'admins-only-message',
        authorSeq: 1,
        timestamp: base,
        plaintext: '{"messageText":"for admins"}',
        seal: { scope: 'a', key: groupKey(5) },
      });
      // What GO and older Hubs send: they can only delete in the clear.
      const plainDelete = signGroupEvent(author, {
        eventId: 'plain-delete',
        authorSeq: 2,
        timestamp: base + 1_000,
        eventType: 'delete',
        targetEventId: message.eventId,
        plaintext: JSON.stringify({
          message: '',
          type: 'delete',
          targetEventId: message.eventId,
          version: 3,
        }),
      });
      // A plain reaction to it still isn't taken: it carries what it says.
      const plainReaction = signGroupEvent(author, {
        eventId: 'plain-reaction',
        authorSeq: 3,
        timestamp: base + 2_000,
        eventType: 'reaction_add',
        targetEventId: message.eventId,
        plaintext: '{"content":"+1"}',
      });
      const messageFirst = readerHub({ admins: () => admins });
      const deleteFirst = readerHub({ admins: () => admins });
      admins.push(messageFirst.reader.address, deleteFirst.reader.address);
      const orders: Array<[ReticulumChatManager, ReticulumChatEvent[]]> = [
        [messageFirst.manager, [message, plainDelete]],
        [deleteFirst.manager, [plainDelete, message]],
      ];
      for (const [manager, events] of orders) {
        for (const event of events) {
          if (event === plainDelete && manager === messageFirst.manager) {
            expect(await (manager as any).e2eOnlyRefusal(plainDelete)).toBe(
              'accept'
            );
            expect(await (manager as any).e2eOnlyRefusal(plainReaction)).toBe(
              'refuse_author'
            );
          }
          await (manager as any).handleEventBatch(
            GROUP_ID,
            batchWire(manager, [event]),
            'peer-old-hub'
          );
        }
      }
      for (const [manager] of orders) {
        const db = (manager as any).db;
        expect(violations(manager)).toEqual([]);
        expect(db.hasEvent(message.eventId)).toBe(true);
        expect(db.hasEvent(plainDelete.eventId)).toBe(true);
        expect(
          db.getRejectedEventMarker(GROUP_ID, plainDelete.eventId)
        ).toBeFalsy();
        expect(db.isEventPayloadScrubbed(message.eventId)).toBe(true);
        manager.close();
      }
    });

    it("defers an event when the admin check can't be made, instead of dropping it", async () => {
      const admin = identity();
      let unavailable = true;
      const { manager } = readerHub({
        admins: () => [admin.address],
        throwAdmin: () => unavailable,
      });
      const hidden = signGroupEvent(admin, {
        eventId: 'hidden-retry',
        seal: { scope: 'a', key: groupKey(5) },
      });
      await (manager as any).handleEventBatch(
        GROUP_ID,
        batchWire(manager, [hidden]),
        'peer-old-hub'
      );
      expect(violations(manager)).toEqual([]);
      expect(
        (manager as any).pendingEventPulls.has(
          (manager as any).eventPullKey(GROUP_ID, 'hidden-retry')
        )
      ).toBe(true);
      expect(
        (manager as any).db.getRejectedEventMarker(GROUP_ID, 'hidden-retry')
      ).toBeFalsy();
      unavailable = false;
      manager.close();
    });

    it("counts a history page's out-of-bounds admins-only event, and nothing for one in bounds", async () => {
      const admin = identity();
      const { manager, dbPath } = readerHub({ admins: () => [admin.address] });
      const base = Date.now() - 60_000;
      const plain = signGroupEvent(admin, {
        eventId: 'page-plain',
        authorSeq: 1,
        timestamp: base,
      });
      const inBounds = signGroupEvent(admin, {
        eventId: 'page-hidden',
        authorSeq: 2,
        timestamp: base + 1_000,
        seal: { scope: 'a', key: groupKey(5) },
      });
      const outOfBounds = signGroupEvent(admin, {
        eventId: 'page-elsewhere',
        authorSeq: 3,
        channelId: 'ch-other',
        timestamp: base + 2_000,
        seal: { scope: 'a', key: groupKey(5) },
      });
      async function importPage(
        transferId: string,
        events: ReticulumChatEvent[]
      ) {
        const page = {
          v: 1,
          g: GROUP_ID,
          c: 'general',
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
        const filePath = path.join(path.dirname(dbPath), `${transferId}.json`);
        fs.writeFileSync(filePath, blob, 'utf8');
        (manager as any).eventPageOffers.set(transferId, {
          transferId,
          groupId: GROUP_ID,
          channelId: 'general',
          direction: 'after',
          pageHash: createHash('sha256').update(blob, 'utf8').digest('hex'),
          sizeBytes: Buffer.byteLength(blob, 'utf8'),
          eventCount: events.length,
          sourcePeerHash: 'peer-page',
        });
        await (manager as any).importReceivedEventPageResource({
          status: 'received',
          path: filePath,
          transferId,
          peerPresenceHash: 'peer-page',
        });
      }
      await importPage('page-1', [plain, inBounds]);
      expect((manager as any).db.hasEvent('page-plain')).toBe(true);
      expect(violations(manager)).toEqual([]);
      await importPage('page-2', [outOfBounds]);
      expect(violations(manager).length).toBe(1);
      manager.close();
    });
  });

  it("leaves admins-only events another instance stored out of a non-admin's history, summaries and live events", async () => {
    const admin = identity();
    const { manager, local } = makeManager({ admin: false });
    const db = (manager as any).db;
    const base = Date.now() - 60_000;
    const plain = signGroupEvent(admin, {
      eventId: 'shared-plain',
      authorSeq: 1,
      timestamp: base,
    });
    const hidden = signGroupEvent(admin, {
      eventId: 'shared-hidden',
      authorSeq: 2,
      timestamp: base + 1_000,
      seal: { scope: 'a', key: groupKey(5) },
    });
    const hiddenReply = signGroupEvent(admin, {
      eventId: 'shared-hidden-reply',
      authorSeq: 3,
      timestamp: base + 2_000,
      replyToEventId: 'shared-plain',
      seal: { scope: 'a', key: groupKey(5) },
    });
    // Stored as another instance (an admin account, or 3.0.3) would.
    expect(db.insertEvent(plain, true)).toBe(true);
    expect(db.insertEvent(hidden, true)).toBe(true);
    expect(db.insertEvent(hiddenReply, true)).toBe(true);
    const ids = (events: Array<{ eventId: string }>) =>
      events.map((event) => event.eventId);
    expect(ids(manager.getHistory(GROUP_ID, 'general', 50))).toEqual([
      'shared-plain',
    ]);
    expect(ids(manager.getMessageHistory(GROUP_ID, 'general', 50))).toEqual([
      'shared-plain',
    ]);
    const [summary] = manager.getChatSummaries(local.address);
    expect(summary.lastEvent?.eventId).toBe('shared-plain');
    expect(summary.unreadCount).toBe(1);
    const emitted: any[] = [];
    manager.on('event', (payload: any) => emitted.push(payload.event));
    (manager as any).emitGroupEventIfVisible(hidden);
    (manager as any).emitGroupEventIfVisible(plain);
    expect(ids(emitted)).toEqual(['shared-plain']);
    // An admin here sees them all.
    manager.setLocalGroupMemberships([
      { groupId: GROUP_ID, isAdmin: true, localAddress: local.address },
    ] as any);
    expect(ids(manager.getHistory(GROUP_ID, 'general', 50))).toEqual([
      'shared-plain',
      'shared-hidden',
      'shared-hidden-reply',
    ]);
    const [adminSummary] = manager.getChatSummaries(local.address);
    expect(adminSummary.lastEvent?.eventId).toBe('shared-hidden-reply');
    expect(adminSummary.unreadCount).toBe(3);
    manager.close();
  });

  it('serves an event whose target is held as admins-only only to admins, whatever order they came in', async () => {
    const admin = identity();
    const member = identity();
    const manager = new ReticulumChatManager({
      dbPath: tempDbPath(),
      validateGroupMember: async () => true,
      validateGroupAdmin: async (_groupId, address) =>
        address === admin.address,
    });
    manager.setLocalGroupMemberships([
      { groupId: GROUP_ID, isAdmin: true, localAddress: admin.address },
    ] as any);
    const target = signGroupEvent(admin, {
      eventId: 'hidden-target',
      authorSeq: 1,
      seal: { scope: 'a', key: groupKey(5) },
    });
    // A plain reaction (an older Hub's) that came before its target.
    const reaction = signGroupEvent(admin, {
      eventId: 'early-reaction',
      authorSeq: 2,
      eventType: 'reaction_add',
      targetEventId: 'hidden-target',
      plaintext: '{"content":"+1"}',
    });
    // Stored in that order by an older version on this database (this one's
    // import refuses the reaction once its target comes).
    expect((manager as any).db.insertEvent(reaction, false)).toBe(true);
    expect((manager as any).db.insertEvent(target, false)).toBe(true);
    const stored = (manager as any).db.getEvent('early-reaction');
    expect(
      await (manager as any).canRequesterReadEvent(stored, member.address)
    ).toBe(false);
    expect(
      await (manager as any).filterEventsForRequesterReadAccess(
        GROUP_ID,
        [stored],
        member.address
      )
    ).toEqual([]);
    expect(
      await (manager as any).canRequesterReadEvent(stored, admin.address)
    ).toBe(true);
    manager.close();
  });

  it('refuses a reply or reaction that drops an admins-only target to members', async () => {
    const { manager } = makeManager({ admin: true });
    const admin = identity();
    const target = signGroupEvent(admin, {
      seal: { scope: 'a', key: groupKey(5) },
    });
    expect(accept(manager, target)).toBe(true);
    const reply = signGroupEvent(admin, {
      authorSeq: 2,
      replyToEventId: target.eventId,
      seal: { scope: 'g', key: groupKey(6) },
    });
    expect(await (manager as any).e2eOnlyRefusal(reply)).toBe('refuse_author');
    const adminReply = signGroupEvent(admin, {
      authorSeq: 3,
      replyToEventId: target.eventId,
      seal: { scope: 'a', key: groupKey(5) },
    });
    expect(await (manager as any).e2eOnlyRefusal(adminReply)).toBe('accept');
    expect(await manager.publishEvent(reply).then((result) => result.ok)).toBe(
      false
    );
    // A delete has nothing to read: a plain one goes out.
    const plainDelete = signGroupEvent(admin, {
      authorSeq: 4,
      eventType: 'delete',
      targetEventId: target.eventId,
      plaintext: JSON.stringify({
        message: '',
        type: 'delete',
        targetEventId: target.eventId,
        version: 3,
      }),
    });
    const published = await manager.publishEvent(plainDelete);
    expect(published.ok ? '' : (published.error ?? '')).not.toMatch(
      /admins-only/
    );
    manager.close();
  });

  it('gives DMs to the renderer with the payload fields set at every exit', () => {
    const { manager, local } = makeManager();
    const peer = identity();
    const convKey = groupKey(3);
    const event = signDmEvent(peer, local, { convKey });
    const emitted: any[] = [];
    manager.on('directEvent', (payload: any) => emitted.push(payload.event));
    expect(
      (manager as any).acceptDirectEvent(
        { ...event, openedPayload: 'forged', payloadState: 'opened' },
        false
      )
    ).toBe(true);
    expect(emitted[0].payloadState).toBe('waiting_key');
    expect(emitted[0].openedPayload).toBeUndefined();
    manager.setE2eKeys({
      dm: [{ conversationId: event.conversationId, key: convKey }],
    });
    const [history] = manager.getDirectHistory(local.address, peer.address);
    expect(history.payloadState).toBe('opened');
    expect(history.openedPayload).toBe(
      '{"messageText":"secret dm","expiryDurationMs":0}'
    );
    const [summary] = manager.getDirectSummaries(local.address, peer.address);
    expect((summary.lastEvent as any)?.payloadState).toBe('opened');
    const plain = signDmEvent(peer, local, { eventId: 'dm-plain' });
    expect((manager as any).directEventForRenderer(plain)).toMatchObject({
      payloadState: 'plain',
      openedPayload: undefined,
    });
    manager.close();
  });

  it('records no file references for an envelope until it opens', () => {
    const recordReference = vi.fn();
    const local = identity();
    const manager = new ReticulumChatManager({
      dbPath: tempDbPath(),
      validateGroupMember: async () => true,
      resourceStore: {
        recordReference,
        setReferenceState: vi.fn(),
        hasLiveReference: () => true,
      } as any,
    });
    manager.setLocalDmAddresses([local.address]);
    const author = identity();
    const manifest = {
      namespace: 'reticulum-group-resource',
      fileHash: 'a'.repeat(64),
      ownerId: String(GROUP_ID),
      groupId: GROUP_ID,
    };
    const event = signGroupEvent(author, {
      plaintext: JSON.stringify({ attachments: [manifest] }),
      seal: { scope: 'g', key: groupKey(7) },
    });
    vi.spyOn(manager as any, 'resourceManifestsFromPayload');
    (manager as any).syncGroupResourceReferences(event, false);
    expect(
      (manager as any).resourceManifestsFromPayload
    ).not.toHaveBeenCalled();
    manager.setE2eKeys({
      group: [
        { groupId: GROUP_ID, scope: 'g', keyNumber: 1, key: groupKey(7) },
      ],
    });
    (manager as any).syncGroupResourceReferences(event, false);
    expect((manager as any).resourceManifestsFromPayload).toHaveBeenCalledWith(
      JSON.stringify({ attachments: [manifest] })
    );
    manager.close();
  });
});

describe('reticulum chat: v3 snapshots and envelope heads', () => {
  function channelRow(channelId: string, name: string) {
    return {
      groupId: GROUP_ID,
      channelId,
      name,
      position: 2,
      archived: false,
      writeMode: 'members' as const,
      readMode: 'members' as const,
      createdBy: 'Qadmin',
      createdAt: 1,
      updatedAt: 1,
    };
  }

  it('never lets a v3 snapshot replace a channel whose head is an envelope', () => {
    const db = new ReticulumChatDatabase(tempDbPath());
    const author = identity();
    const head = signGroupEvent(author, {
      eventId: 'sealed-head',
      channelId: 'ch-sealed',
      eventType: 'channel_update',
      timestamp: 1_000,
      plaintext: JSON.stringify({ channelId: 'ch-sealed', name: 'Real' }),
      seal: { scope: 'g', key: groupKey(7) },
    });
    expect(db.insertEvent(head, false)).toBe(true);
    db.upsertChannel(channelRow('ch-sealed', 'Real'));
    db.upsertMetadataEntityRevision(
      GROUP_ID,
      {
        entityType: 'channel',
        entityId: 'ch-sealed',
        eventId: head.eventId,
        eventType: 'channel_update',
        timestamp: 1_000,
        deleted: false,
        stateHash: 'x'.repeat(64),
      },
      { replaceSameEvent: true, source: 'event' }
    );
    const stale = channelRow('ch-sealed', 'Stale');
    (db as any).applyMetadataSnapshotProjection({
      groupId: GROUP_ID,
      channels: [stale],
      categories: [],
      // An older admin's snapshot of the same head, applied without its
      // settings (3.0.3 keeps the old name for an encrypted update).
      revisions: [
        {
          entityType: 'channel',
          entityId: 'ch-sealed',
          eventId: head.eventId,
          eventType: 'channel_update',
          timestamp: 1_000,
          deleted: false,
          stateHash: 'y'.repeat(64),
        },
      ],
    });
    expect(db.getChannel(GROUP_ID, 'ch-sealed')?.name).toBe('Real');
    db.close();
  });
});

describe('reticulum chat database: content readers and envelopes', () => {
  const ACCOUNT = 'Qaccount000000000000000000000000000';

  function dbWithKeys() {
    const db = new ReticulumChatDatabase(tempDbPath());
    const store = new ReticulumChatE2eKeyStore();
    let account: string | null = ACCOUNT;
    db.setPayloadOpener({
      openGroupEvent: (event) => store.openGroupEvent(account, event),
      groupMentionHash: (event, address) =>
        store.groupMentionHash(account, event, address),
    });
    const addKey = (fill: number) =>
      store.addKeys(ACCOUNT, {
        group: [
          { groupId: GROUP_ID, scope: 'g', keyNumber: 1, key: groupKey(fill) },
        ],
      });
    return {
      db,
      store,
      addKey,
      signOut: () => {
        account = null;
      },
    };
  }

  it('keeps search text and has_attachment while an edit waits for its key', () => {
    const { db } = dbWithKeys();
    const author = identity();
    const timestamp = Date.now();
    const root = signGroupEvent(author, {
      eventId: 'e2e-root',
      timestamp,
      plaintext: JSON.stringify({
        messageText: 'needle before',
        attachments: [{ fileName: 'a.txt' }],
      }),
    });
    db.insertEvent(root, false);
    expect((db as any).memorySearchText.get('e2e-root')).toContain('needle');
    const edit = signGroupEvent(author, {
      eventId: 'e2e-edit',
      authorSeq: 2,
      timestamp: timestamp + 1,
      eventType: 'edit',
      targetEventId: 'e2e-root',
      plaintext: JSON.stringify({ messageText: 'after' }),
      seal: { scope: 'g', key: groupKey(7) },
    });
    db.insertEvent(edit, false);
    // Unknown, not empty: the old row stays until the edit opens.
    expect((db as any).memorySearchText.get('e2e-root')).toContain('needle');
    const projection = (db as any).stmtGetMessageProjection.get('e2e-root');
    expect(projection.current_event_id).toBe('e2e-edit');
    expect(Number(projection.has_attachment)).toBe(1);
    db.close();
  });

  it('indexes an encrypted message with its own ID and type once it opens', () => {
    const { db, addKey } = dbWithKeys();
    const author = identity();
    addKey(7);
    const event = signGroupEvent(author, {
      eventId: 'e2e-open-root',
      plaintext: JSON.stringify({
        messageText: 'opened needle',
        attachments: [{ fileName: 'b.pdf' }],
      }),
      seal: { scope: 'g', key: groupKey(7) },
    });
    db.insertEvent(event, false);
    expect((db as any).memorySearchText.get('e2e-open-root')).toBe(
      'opened needle b.pdf'
    );
    const projection = (db as any).stmtGetMessageProjection.get(
      'e2e-open-root'
    );
    expect(Number(projection.has_attachment)).toBe(1);
    db.close();
  });

  it("opens an encrypted edit with its own ID and type, not the root's", () => {
    const { db, addKey } = dbWithKeys();
    const author = identity();
    addKey(7);
    const timestamp = Date.now();
    const root = signGroupEvent(author, {
      eventId: 'e2e-edit-root',
      timestamp,
      plaintext: JSON.stringify({ messageText: 'first words' }),
      seal: { scope: 'g', key: groupKey(7) },
    });
    const edit = signGroupEvent(author, {
      eventId: 'e2e-edit-edit',
      authorSeq: 2,
      timestamp: timestamp + 1,
      eventType: 'edit',
      targetEventId: 'e2e-edit-root',
      plaintext: JSON.stringify({ messageText: 'second words' }),
      seal: { scope: 'g', key: groupKey(7) },
    });
    db.insertEvent(root, false);
    db.insertEvent(edit, false);
    expect((db as any).memorySearchText.get('e2e-edit-root')).toBe(
      'second words'
    );
    db.close();
  });

  it('keeps only mentions whose keyed hash is signed', () => {
    const { db, addKey } = dbWithKeys();
    const author = identity();
    addKey(7);
    const mentioned = 'Qmentioned00000000000000000000000000';
    const notSigned = 'Qnotsigned00000000000000000000000000';
    const eventId = 'e2e-mention-root';
    const keyed = keyedMentionHash(
      mentionKey(groupKey(7), { groupId: GROUP_ID, eventId }),
      mentioned
    );
    const event = signGroupEvent(author, {
      eventId,
      plaintext: JSON.stringify({
        messageText: 'hi',
        mentionedAddresses: [mentioned, notSigned],
      }),
      mentionAddressHashes: [keyed],
      seal: { scope: 'g', key: groupKey(7) },
    });
    db.insertEvent(event, false);
    expect(
      (db as any).memoryMentions
        .get(eventId)
        ?.map((row: { mentionedAddress: string }) => row.mentionedAddress)
    ).toEqual([mentioned]);
    db.close();
  });

  it("refuses the renderer's search text and mentions for an envelope", () => {
    const { db, addKey, signOut } = dbWithKeys();
    const author = identity();
    addKey(7);
    const mentioned = 'Qmentioned00000000000000000000000000';
    const eventId = 'e2e-renderer-index';
    const keyed = keyedMentionHash(
      mentionKey(groupKey(7), { groupId: GROUP_ID, eventId }),
      mentioned
    );
    db.insertEvent(
      signGroupEvent(author, {
        eventId,
        plaintext: JSON.stringify({
          messageText: 'sealed needle',
          mentionedAddresses: [mentioned],
        }),
        mentionAddressHashes: [keyed],
        seal: { scope: 'g', key: groupKey(7) },
      }),
      false
    );
    const mentionsOf = () =>
      ((db as any).memoryMentions.get(eventId) ?? []).map(
        (row: { mentionedAddress: string }) => row.mentionedAddress
      );
    expect(mentionsOf()).toEqual([mentioned]);

    // Another account on this PC (no key here) must not wipe or replace
    // what was resolved when the event opened.
    signOut();
    expect(db.replaceMentionsForEvent(eventId, [])).toBe(false);
    expect(db.indexSearchText(eventId, 'other words')).toBe(false);
    expect(mentionsOf()).toEqual([mentioned]);
    expect((db as any).memorySearchText.get(eventId)).toBe('sealed needle');

    // Plain messages keep taking the renderer's text and mentions.
    const plainId = 'e2e-renderer-index-plain';
    db.insertEvent(
      signGroupEvent(author, {
        eventId: plainId,
        authorSeq: 2,
        plaintext: JSON.stringify({ messageText: 'plain words' }),
      }),
      false
    );
    expect(db.indexSearchText(plainId, 'renderer words')).toBe(true);
    expect((db as any).memorySearchText.get(plainId)).toBe('renderer words');
    db.close();
  });

  it('never matches an encrypted message by the unkeyed mention hash', () => {
    const { db, addKey } = dbWithKeys();
    const author = identity();
    addKey(7);
    const mentioned = 'Qmentioned00000000000000000000000000';
    const event = signGroupEvent(author, {
      eventId: 'e2e-unkeyed',
      plaintext: JSON.stringify({
        messageText: 'hi',
        mentionedAddresses: [mentioned],
      }),
      mentionAddressHashes: [
        nodeCryptoSha256(`reticulum-chat-mention:${mentioned}`),
      ],
      seal: { scope: 'g', key: groupKey(7) },
    });
    db.insertEvent(event, false);
    expect((db as any).memoryMentions.get('e2e-unkeyed') ?? []).toEqual([]);
    db.close();
  });

  it('fails the @everyone payload check closed while an envelope is unopened', () => {
    const { db, addKey } = dbWithKeys();
    const author = identity();
    const event = signGroupEvent(author, {
      plaintext: JSON.stringify({ messageText: 'quiet' }),
      seal: { scope: 'g', key: groupKey(7) },
    });
    expect((db as any).payloadHasPrivilegedMentionForEvent(event)).toBe(true);
    addKey(7);
    expect((db as any).payloadHasPrivilegedMentionForEvent(event)).toBe(false);
    db.close();
  });

  it("takes expiry from the envelope: the sender's choice, the channel's stand-in only while unknown", () => {
    const { db } = dbWithKeys();
    const author = identity();
    const timestamp = Date.now();
    const sealedWith = (fields: {
      expiryDurationMs?: number;
      expiresInMs?: number;
    }) =>
      sealPayload({
        plaintext: '{"messageText":"x"}',
        scope: 'g',
        key: groupKey(7),
        keyNumber: 1,
        info: {
          groupId: GROUP_ID,
          channelId: 'ch-unknown',
          eventId: 'expiry-event',
          authorAddress: author.address,
          eventType: 'message',
        },
        ...fields,
      });
    const state = (payload: string, channelId = 'ch-unknown') =>
      (db as any).rootMessageExpiryState({
        ...signGroupEvent(author, {
          eventId: 'expiry-event',
          channelId,
          timestamp,
          encryptedPayload: payload,
        }),
      });
    // Unknown channel: expiresInMs stands in for the channel's expiry.
    expect(state(sealedWith({ expiresInMs: 60_000 })).expiresAt).toBe(
      timestamp + 60_000
    );
    expect(
      state(sealedWith({ expiresInMs: 60_000 })).messageExpiryDurationMs
    ).toBeUndefined();
    // The sender's own choice is the message's expiry.
    expect(
      state(sealedWith({ expiryDurationMs: 120_000, expiresInMs: 60_000 }))
    ).toEqual({
      expiresAt: timestamp + 60_000,
      messageExpiryDurationMs: 120_000,
    });
    // A known channel: expiresInMs is ignored.
    db.upsertChannel({
      groupId: GROUP_ID,
      channelId: 'ch-known',
      name: 'known',
      position: 1,
      archived: false,
      writeMode: 'members',
      readMode: 'members',
      createdBy: author.address,
      createdAt: 1,
      updatedAt: 1,
    } as any);
    const known = sealPayload({
      plaintext: '{"messageText":"x"}',
      scope: 'g',
      key: groupKey(7),
      keyNumber: 1,
      info: {
        groupId: GROUP_ID,
        channelId: 'ch-known',
        eventId: 'expiry-event',
        authorAddress: author.address,
        eventType: 'message',
      },
      expiresInMs: 60_000,
    });
    expect(state(known, 'ch-known').expiresAt).toBeNull();
    db.close();
  });
});

function nodeCryptoSha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/** An older private-group payload, as Hub's `encryptSingle` wrote it. */
function legacyGroupPayload(
  keyNumber: number,
  sealKey: Uint8Array,
  plaintext: string
): string {
  const nonce = nacl.randomBytes(24);
  const box = nacl.secretbox(
    new Uint8Array(new TextEncoder().encode(plaintext)),
    nonce,
    sealKey
  );
  const head = new TextEncoder().encode(
    String(keyNumber).padStart(10, '0') + '002'
  );
  const bytes = new Uint8Array(head.length + nonce.length + box.length);
  bytes.set(head, 0);
  bytes.set(nonce, head.length);
  bytes.set(box, head.length + nonce.length);
  return bytesToBase64(bytes);
}

describe('reticulum chat: older private-group payloads waiting for their key', () => {
  const plaintext = '{"message":"<p>sealed under key 4</p>","version":3}';
  const keysUpTo = (highest: number) =>
    Array.from({ length: highest }, (_, i) => ({
      groupId: GROUP_ID,
      scope: 'g' as const,
      keyNumber: i + 1,
      key: groupKey(20 + i),
    }));

  it('asks for the key it names and shows it once that key comes', async () => {
    const { manager } = makeManager();
    const author = identity();
    expect(manager.setE2eKeys({ group: keysUpTo(3) }).ok).toBe(true);
    const needed: unknown[] = [];
    manager.on('keysNeeded', (payload) => needed.push(payload));
    const emitted: any[] = [];
    manager.on('event', (payload: any) => emitted.push(payload.event));
    const event = signGroupEvent(author, {
      encryptedPayload: legacyGroupPayload(4, groupKey(9), plaintext),
    });
    expect(accept(manager, event)).toBe(true);
    expect((manager as any).eventForRenderer(event).payloadState).toBe(
      'waiting_key'
    );
    expect(needed).toEqual([{ groupId: GROUP_ID, scope: 'g', keyNumber: 4 }]);
    manager.setE2eKeys({
      group: [
        { groupId: GROUP_ID, scope: 'g', keyNumber: 4, key: groupKey(9) },
      ],
    });
    await vi.waitFor(() =>
      expect(
        emitted.find(
          (rendered) =>
            rendered.eventId === event.eventId &&
            rendered.payloadState === 'opened'
        )?.openedPayload
      ).toBe(plaintext)
    );
    manager.close();
  });

  it("shows one read before the account's first keys once they come", async () => {
    const { manager } = makeManager();
    const author = identity();
    const emitted: any[] = [];
    manager.on('event', (payload: any) => emitted.push(payload.event));
    const event = signGroupEvent(author, {
      encryptedPayload: legacyGroupPayload(1, groupKey(9), plaintext),
    });
    expect(accept(manager, event)).toBe(true);
    expect((manager as any).eventForRenderer(event).payloadState).toBe(
      'waiting_key'
    );
    manager.setE2eKeys({
      group: [
        { groupId: GROUP_ID, scope: 'g', keyNumber: 1, key: groupKey(9) },
      ],
    });
    await vi.waitFor(() =>
      expect(
        emitted.find(
          (rendered) =>
            rendered.eventId === event.eventId &&
            rendered.payloadState === 'opened'
        )?.openedPayload
      ).toBe(plaintext)
    );
    manager.close();
  });

  it("gives an older payload's search snippet only to an account that opens it", async () => {
    const { manager, local: first } = makeManager();
    const second = identity();
    const author = identity();
    const signIn = (account: Identity | { address: string }) => {
      manager.setLocalDmAddresses([account.address]);
      manager.setLocalGroupMemberships([
        {
          groupId: GROUP_ID,
          isAdmin: false,
          localAddress: account.address,
        } as any,
      ]);
    };
    const older = signGroupEvent(author, {
      eventId: 'older-walrus',
      encryptedPayload: legacyGroupPayload(
        1,
        groupKey(9),
        '{"message":"<p>walrus secret minutes</p>","version":3}'
      ),
    });
    const plain = signGroupEvent(author, {
      eventId: 'plain-walrus',
      authorSeq: 2,
      plaintext: '{"messageText":"walrus plain notes"}',
    });
    const search = async (query: string) =>
      (await manager.searchEvents(query, { groupIds: [GROUP_ID] }))
        .map((result) => `${result.event.eventId}: ${result.snippet}`)
        .sort();

    // The first account opens it, so it is indexed by its opened text.
    expect(
      manager.setE2eKeys({
        account: first.address,
        group: [
          { groupId: GROUP_ID, scope: 'g', keyNumber: 1, key: groupKey(9) },
        ],
      }).ok
    ).toBe(true);
    expect(accept(manager, older)).toBe(true);
    expect(accept(manager, plain)).toBe(true);
    expect(manager.openEventPayload(older).state).toBe('opened');
    expect((await search('secret'))[0]).toMatch(/^older-walrus: .*secret/);

    // Another account on this PC, with no key: the plain one only.
    signIn(second);
    expect(manager.openEventPayload(older).state).toBe('waiting_key');
    for (const query of ['walrus', '']) {
      const found = await search(query);
      expect(found.some((line) => line.startsWith('plain-walrus'))).toBe(true);
      expect(found.filter((line) => line.startsWith('older-walrus'))).toEqual(
        []
      );
    }

    // With a key that doesn't open it: still nothing of it.
    expect(
      manager.setE2eKeys({
        account: second.address,
        group: [
          { groupId: GROUP_ID, scope: 'g', keyNumber: 1, key: groupKey(10) },
        ],
      }).ok
    ).toBe(true);
    expect(manager.openEventPayload(older).state).toBe('unreadable');
    const found = await search('walrus');
    expect(found.some((line) => line.startsWith('plain-walrus'))).toBe(true);
    expect(found.filter((line) => line.startsWith('older-walrus'))).toEqual([]);
    manager.close();
  });

  it("shows nothing again for an older payload its new key doesn't open", async () => {
    const { manager } = makeManager();
    const author = identity();
    expect(manager.setE2eKeys({ group: keysUpTo(1) }).ok).toBe(true);
    const emitted: any[] = [];
    manager.on('event', (payload: any) => emitted.push(payload.event));
    const event = signGroupEvent(author, {
      encryptedPayload: legacyGroupPayload(3, groupKey(9), plaintext),
    });
    expect(accept(manager, event)).toBe(true);
    emitted.length = 0;
    manager.setE2eKeys({
      group: [
        { groupId: GROUP_ID, scope: 'g', keyNumber: 3, key: groupKey(10) },
      ],
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(emitted.filter((item) => item.eventId === event.eventId)).toEqual(
      []
    );
    expect(manager.openEventPayload(event).state).toBe('unreadable');
    manager.close();
  });
});
