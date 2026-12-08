import { describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import nacl from 'tweetnacl';
import {
  buildReticulumDmSignedFields,
  hashReticulumChatPayload,
  isAcceptableDirectPayloadEnvelope,
  isDirectE2eStreamReady,
  RETICULUM_DM_E2E_READY_WINDOW_MS,
  RETICULUM_DM_E2E_REQUIRED_ERROR,
  ReticulumChatManager,
  validateReticulumDmEventShape,
  type ReticulumDmEvent,
} from './reticulum-chat';
import {
  base58Encode,
  canonicalizeForSigning,
  deriveAddressFromPublicKey,
} from './presence';
import { reticulumDmConversationId } from './reticulum-chat-db';
import { sealPayload } from './reticulum-e2e';

// Encrypted DMs in main (docs/qchat-encryption.md, "Encrypted DMs"): the
// envelope check on DM payloads, readiness per author stream and the state
// the renderer reads to decide whether to seal. The SQL behind the state is
// in the e2e-dm-seal-open scenario.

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

const convKey = () => {
  const key = new Uint8Array(32).fill(7);
  key[0] = 1;
  return key;
};

function sealDm(
  sender: Identity,
  recipient: Identity,
  eventId: string,
  plaintext = '{"messageText":"hi","expiryDurationMs":0}'
) {
  return sealPayload({
    plaintext,
    scope: 'd',
    key: convKey(),
    info: {
      conversationId: reticulumDmConversationId(
        sender.address,
        recipient.address
      ),
      eventId,
      senderAddress: sender.address,
      eventType: 'message',
    },
    expiryDurationMs: 0,
  });
}

const groupEnvelope = (author: Identity) =>
  sealPayload({
    plaintext: '{"messageText":"group"}',
    scope: 'g',
    key: convKey(),
    keyNumber: 1,
    info: {
      groupId: 12,
      channelId: 'general',
      eventId: 'group-event-1',
      authorAddress: author.address,
      eventType: 'message',
    },
    expiryDurationMs: 0,
  });

function signDm(
  sender: Identity,
  recipient: Identity,
  payload: string,
  eventId = 'dm-event-0001'
): ReticulumDmEvent {
  const event: ReticulumDmEvent = {
    eventId,
    conversationId: reticulumDmConversationId(
      sender.address,
      recipient.address
    ),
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

describe('DM payloads that claim to be envelopes', () => {
  const alice = identity();
  const bob = identity();

  it('takes plain payloads and DM envelopes', () => {
    expect(isAcceptableDirectPayloadEnvelope('plain text')).toBe(true);
    expect(
      isAcceptableDirectPayloadEnvelope(
        '{"messageText":"hi","expiryDurationMs":0,"e2eReady":1}'
      )
    ).toBe(true);
    expect(
      isAcceptableDirectPayloadEnvelope(sealDm(alice, bob, 'dm-event-0001'))
    ).toBe(true);
  });

  it('refuses a group envelope, another version and near-misses', () => {
    expect(isAcceptableDirectPayloadEnvelope(groupEnvelope(alice))).toBe(false);
    expect(isAcceptableDirectPayloadEnvelope('{"e2e":2,"s":"d"}')).toBe(false);
    const sealed = sealDm(alice, bob, 'dm-event-0001');
    // The same fields with a space: not the one canonical form.
    expect(
      isAcceptableDirectPayloadEnvelope(sealed.replace('"s":"d"', '"s": "d"'))
    ).toBe(false);
    expect(
      isAcceptableDirectPayloadEnvelope(
        `${sealed.slice(0, -1)},"messageText":"x"}`
      )
    ).toBe(false);
    expect(isAcceptableDirectPayloadEnvelope(` \n${sealed}`)).toBe(false);
  });

  it('keeps the 32 KiB cap and the expiry rule on the envelope', () => {
    const now = Date.now();
    expect(
      validateReticulumDmEventShape(
        signDm(alice, bob, sealDm(alice, bob, 'dm-event-0001')),
        now
      )
    ).toBe(true);
    expect(
      validateReticulumDmEventShape(
        signDm(alice, bob, groupEnvelope(alice)),
        now
      )
    ).toBe(false);
    const big = sealPayload({
      plaintext: JSON.stringify({ messageText: 'x'.repeat(25_000) }),
      scope: 'd',
      key: convKey(),
      info: {
        conversationId: reticulumDmConversationId(alice.address, bob.address),
        eventId: 'dm-event-0001',
        senderAddress: alice.address,
        eventType: 'message',
      },
      expiryDurationMs: 0,
    });
    expect(Buffer.byteLength(big)).toBeGreaterThan(32 * 1024);
    expect(validateReticulumDmEventShape(signDm(alice, bob, big), now)).toBe(
      false
    );
    // An expiry no Hub offers, in the envelope's readable field.
    const oddExpiry = sealPayload({
      plaintext: '{"messageText":"hi"}',
      scope: 'd',
      key: convKey(),
      info: {
        conversationId: reticulumDmConversationId(alice.address, bob.address),
        eventId: 'dm-event-0001',
        senderAddress: alice.address,
        eventType: 'message',
      },
      expiryDurationMs: 12_345,
    });
    expect(
      validateReticulumDmEventShape(signDm(alice, bob, oddExpiry), now)
    ).toBe(false);
  });
});

describe('DM readiness per author stream', () => {
  const alice = identity();
  const bob = identity();

  it('is ready when the newest plain DM carries e2eReady', () => {
    expect(
      isDirectE2eStreamReady([
        '{"messageText":"new","e2eReady":1}',
        '{"messageText":"old"}',
      ])
    ).toBe(true);
  });

  it('is not ready when only an older plain DM carried it', () => {
    expect(
      isDirectE2eStreamReady([
        '{"messageText":"new"}',
        '{"messageText":"old","e2eReady":1}',
      ])
    ).toBe(false);
    expect(isDirectE2eStreamReady(['{"e2eReady":true}'])).toBe(false);
    expect(isDirectE2eStreamReady(['plain text'])).toBe(false);
    expect(isDirectE2eStreamReady([])).toBe(false);
  });

  it('is ready once it sent a DM envelope, not a group one', () => {
    expect(
      isDirectE2eStreamReady([
        '{"messageText":"new"}',
        sealDm(alice, bob, 'dm-event-0001'),
      ])
    ).toBe(true);
    expect(isDirectE2eStreamReady([groupEnvelope(alice)])).toBe(false);
  });
});

function tempDbPath(): string {
  return path.join(
    fs.mkdtempSync(path.join(os.tmpdir(), 'reticulum-chat-dm-e2e-test-')),
    'reticulum-chat.db'
  );
}

describe('the DM encryption state main gives the renderer', () => {
  const makeManager = (now = 10 * RETICULUM_DM_E2E_READY_WINDOW_MS) => {
    const local = identity();
    const manager = new ReticulumChatManager({
      dbPath: tempDbPath(),
      validateGroupMember: async () => true,
      validateGroupAdmin: async () => false,
      now: () => now,
    });
    manager.setLocalDmAddresses([local.address]);
    return { manager, local, now };
  };

  it('answers only for the signed-in account', () => {
    const { manager, local } = makeManager();
    const peer = identity();
    expect(manager.getDirectE2eState(peer.address, local.address)).toBeNull();
    expect(manager.getDirectE2eState(local.address, 'not an address')).toBe(
      null
    );
    expect(manager.getDirectE2eState(local.address, peer.address)).toEqual(
      expect.objectContaining({
        conversationId: reticulumDmConversationId(local.address, peer.address),
      })
    );
    manager.close();
  });

  it('reads the peer streams of the last 30 days and marks each one', () => {
    const { manager, local, now } = makeManager();
    const peer = identity();
    const db = (manager as any).db;
    const streams = vi.spyOn(db, 'getDirectE2eStreamPayloads').mockReturnValue([
      {
        streamId: 'a'.repeat(32),
        lastSeenAt: now - 1000,
        payloads: ['{"messageText":"x","e2eReady":1}'],
      },
      {
        streamId: 'b'.repeat(32),
        lastSeenAt: now - 2000,
        payloads: ['{"messageText":"y"}'],
      },
    ]);
    vi.spyOn(db, 'isE2eDirectConversation').mockReturnValue(true);
    const state = manager.getDirectE2eState(local.address, peer.address);
    const conversationId = reticulumDmConversationId(
      local.address,
      peer.address
    );
    expect(streams).toHaveBeenCalledWith(
      conversationId,
      peer.address,
      now - RETICULUM_DM_E2E_READY_WINDOW_MS
    );
    expect(state).toEqual({
      conversationId,
      encrypted: true,
      streams: [
        { streamId: 'a'.repeat(32), lastSeenAt: now - 1000, ready: true },
        { streamId: 'b'.repeat(32), lastSeenAt: now - 2000, ready: false },
      ],
      peerPublicKey: null,
    });
    manager.close();
  });

  it("gives the peer's stored public key only when it is the peer's", () => {
    const { manager, local } = makeManager();
    const peer = identity();
    const stranger = identity();
    const db = (manager as any).db;
    const stored = vi.spyOn(db, 'latestDirectSenderPublicKey');
    stored.mockReturnValue(peer.publicKey);
    expect(
      manager.getDirectE2eState(local.address, peer.address)?.peerPublicKey
    ).toBe(peer.publicKey);
    stored.mockReturnValue(stranger.publicKey);
    expect(
      manager.getDirectE2eState(local.address, peer.address)?.peerPublicKey
    ).toBeNull();
    stored.mockReturnValue('not base58 !');
    expect(
      manager.getDirectE2eState(local.address, peer.address)?.peerPublicKey
    ).toBeNull();
    manager.close();
  });

  it('marks a conversation encrypted when a DM envelope is stored', () => {
    const { manager, local } = makeManager(Date.now());
    const peer = identity();
    const db = (manager as any).db;
    const mark = vi.spyOn(db, 'markE2eDirectConversation');
    const sealed = signDm(peer, local, sealDm(peer, local, 'dm-event-0002'));
    expect((manager as any).acceptDirectEvent(sealed, false)).toBe(true);
    expect(mark).toHaveBeenCalledWith(
      sealed.conversationId,
      'envelope',
      expect.any(Number)
    );
    mark.mockClear();
    const plain = signDm(
      peer,
      local,
      '{"messageText":"plain","expiryDurationMs":0,"e2eReady":1}',
      'dm-event-0003'
    );
    expect((manager as any).acceptDirectEvent(plain, false)).toBe(true);
    expect(mark).not.toHaveBeenCalled();
    manager.close();
  });

  it('refuses a DM whose payload is a group envelope', () => {
    const { manager, local } = makeManager(Date.now());
    const peer = identity();
    const event = signDm(peer, local, groupEnvelope(peer), 'dm-event-0004');
    expect((manager as any).acceptDirectEvent(event, false)).toBe(false);
    manager.close();
  });
});

// A stand-in for the few statements the DM encryption state runs, over rows
// held here (Vitest's SQLite stand-in has no rows; the real SQL runs in the
// e2e-dm-legacy and e2e-dm-seal-open scenarios).
type FakeDmRow = {
  event_id: string;
  conversation_id: string;
  payload: string;
  e2e_scope: string | null;
};

function fakeE2eStatements(rows: FakeDmRow[]) {
  const marked = new Set<string>();
  const failNext = { dScan: false };
  const statement = (sql: string) => {
    const text = sql.replace(/\s+/g, ' ');
    return {
      get: (...args: unknown[]) => {
        if (text.includes('FROM rchat_e2e_dm_conversations')) {
          const id = String(args[0]);
          return marked.has(id) ? { conversation_id: id } : undefined;
        }
        return undefined;
      },
      all: (...args: unknown[]) => {
        if (text.includes('e2e_scope IS NULL AND payload LIKE ?')) {
          const prefix = String(args[1]).replace(/%$/, '');
          return rows
            .filter(
              (row) =>
                row.conversation_id === args[0] &&
                row.e2e_scope === null &&
                row.payload.startsWith(prefix)
            )
            .slice(0, 64);
        }
        if (text.includes("e2e_scope = 'd'")) {
          if (failNext.dScan) {
            failNext.dScan = false;
            throw new Error('SQLITE_BUSY');
          }
          return rows.filter(
            (row) => row.conversation_id === args[0] && row.e2e_scope === 'd'
          );
        }
        return [];
      },
      run: (...args: unknown[]) => {
        if (text.includes('INSERT OR IGNORE INTO rchat_e2e_dm_conversations')) {
          marked.add(String(args[0]));
        } else if (
          text.includes("UPDATE rchat_dm_events SET e2e_scope = '-'")
        ) {
          const row = rows.find((item) => item.event_id === args[0]);
          if (row) row.e2e_scope = '-';
        } else if (text.includes('UPDATE rchat_dm_events SET e2e_scope = ?')) {
          const row = rows.find((item) => item.event_id === args[1]);
          if (row) row.e2e_scope = String(args[0]);
        }
        return { changes: 1 };
      },
    };
  };
  return { statement, marked, failNext };
}

describe('the sticky rule over a database other Hubs share', () => {
  const setup = () => {
    const local = identity();
    const peer = identity();
    const manager = new ReticulumChatManager({
      dbPath: tempDbPath(),
      validateGroupMember: async () => true,
      validateGroupAdmin: async () => false,
    });
    manager.setLocalDmAddresses([local.address]);
    const db = (manager as any).db;
    const rows: FakeDmRow[] = [];
    const fake = fakeE2eStatements(rows);
    db.e2eStatement = fake.statement;
    const conversationId = reticulumDmConversationId(
      local.address,
      peer.address
    );
    return { manager, db, rows, fake, local, peer, conversationId };
  };

  it('sees an envelope an older Hub stored after the first look, while running', () => {
    const { manager, db, rows, fake, local, peer, conversationId } = setup();
    rows.push({
      event_id: 'plain-1',
      conversation_id: conversationId,
      payload: '{"messageText":"hi","expiryDurationMs":0}',
      e2e_scope: null,
    });
    expect(db.isE2eDirectConversation(conversationId)).toBe(false);
    // An older Hub sharing the database stores the peer's sealed DM, with no
    // mark, while this Hub runs.
    rows.push({
      event_id: 'sealed-1',
      conversation_id: conversationId,
      payload: sealDm(peer, local, 'sealed-1'),
      e2e_scope: null,
    });
    expect(
      manager.getDirectE2eState(local.address, peer.address)?.encrypted
    ).toBe(true);
    expect(fake.marked.has(conversationId)).toBe(true);
    expect(rows.find((row) => row.event_id === 'sealed-1')?.e2e_scope).toBe(
      'd'
    );
    manager.close();
  });

  it('does not take a group envelope stored in a DM for a DM one', () => {
    const { manager, db, rows, local, conversationId } = setup();
    rows.push({
      event_id: 'group-1',
      conversation_id: conversationId,
      payload: groupEnvelope(local),
      e2e_scope: null,
    });
    expect(db.isE2eDirectConversation(conversationId)).toBe(false);
    expect(rows[0].e2e_scope).toBe('g');
    manager.close();
  });

  it('looks again after a look that failed', () => {
    const { manager, db, rows, fake, local, peer, conversationId } = setup();
    rows.push({
      event_id: 'sealed-2',
      conversation_id: conversationId,
      payload: sealDm(peer, local, 'sealed-2'),
      // Marked as an envelope before the conversation table existed.
      e2e_scope: 'd',
    });
    fake.failNext.dScan = true;
    expect(() => db.isE2eDirectConversation(conversationId)).toThrow(
      'SQLITE_BUSY'
    );
    expect(db.isE2eDirectConversation(conversationId)).toBe(true);
    manager.close();
  });

  it('marks the conversation for an envelope already stored by another Hub', () => {
    const local = identity();
    const peer = identity();
    const manager = new ReticulumChatManager({
      dbPath: tempDbPath(),
      validateGroupMember: async () => true,
      validateGroupAdmin: async () => false,
    });
    manager.setLocalDmAddresses([local.address]);
    const db = (manager as any).db;
    vi.spyOn(db, 'hasDirectEvent').mockReturnValue(true);
    vi.spyOn(db, 'hasE2eDirectConversationMark').mockReturnValue(false);
    const mark = vi.spyOn(db, 'markE2eDirectConversation');
    const sealed = signDm(peer, local, sealDm(peer, local, 'dm-event-0005'));
    expect((manager as any).acceptDirectEvent(sealed, false)).toBe(false);
    expect(mark).toHaveBeenCalledWith(sealed.conversationId, 'envelope');
    mark.mockClear();
    const plain = signDm(
      peer,
      local,
      '{"messageText":"plain","expiryDurationMs":0}',
      'dm-event-0006'
    );
    (manager as any).acceptDirectEvent(plain, false);
    expect(mark).not.toHaveBeenCalled();
    manager.close();
  });

  it('marks the conversation for an envelope that had expired when it came', () => {
    const local = identity();
    const peer = identity();
    const manager = new ReticulumChatManager({
      dbPath: tempDbPath(),
      validateGroupMember: async () => true,
      validateGroupAdmin: async () => false,
    });
    manager.setLocalDmAddresses([local.address]);
    const db = (manager as any).db;
    vi.spyOn(db, 'insertDirectEvent').mockReturnValue(false);
    vi.spyOn(db, 'hasDirectExpiredEventMarker').mockReturnValue(true);
    vi.spyOn(db, 'hasE2eDirectConversationMark').mockReturnValue(false);
    const mark = vi.spyOn(db, 'markE2eDirectConversation');
    const sealed = signDm(peer, local, sealDm(peer, local, 'dm-event-0007'));
    expect((manager as any).acceptDirectEvent(sealed, false)).toBe(true);
    expect(mark).toHaveBeenCalledWith(sealed.conversationId, 'envelope');
    manager.close();
  });
});

describe('publishing an own DM in a conversation that encrypts', () => {
  it('refuses a plain one, takes a sealed one', async () => {
    const local = identity();
    const peer = identity();
    const manager = new ReticulumChatManager({
      dbPath: tempDbPath(),
      validateGroupMember: async () => true,
      validateGroupAdmin: async () => false,
    });
    manager.setLocalDmAddresses([local.address]);
    const db = (manager as any).db;
    const encrypted = vi
      .spyOn(db, 'isE2eDirectConversation')
      .mockReturnValue(true);
    vi.spyOn(manager as any, 'announceDirectNotifyForEvent').mockResolvedValue(
      undefined
    );
    const accept = vi.spyOn(manager as any, 'acceptDirectEvent');
    const plain = signDm(
      local,
      peer,
      '{"messageText":"plain","expiryDurationMs":0,"e2eReady":1}',
      'dm-event-0008'
    );
    await expect(manager.publishDirectEvent(plain)).resolves.toEqual({
      ok: false,
      reason: 'send-command-failed',
      error: RETICULUM_DM_E2E_REQUIRED_ERROR,
    });
    expect(accept).not.toHaveBeenCalled();
    const sealed = signDm(local, peer, sealDm(local, peer, 'dm-event-0009'));
    await expect(manager.publishDirectEvent(sealed)).resolves.toEqual({
      ok: true,
    });
    expect(accept).toHaveBeenCalledTimes(1);
    // A plain conversation still takes plain DMs.
    encrypted.mockReturnValue(false);
    const plain2 = signDm(
      local,
      peer,
      '{"messageText":"plain","expiryDurationMs":0,"e2eReady":1}',
      'dm-event-0010'
    );
    await expect(manager.publishDirectEvent(plain2)).resolves.toEqual({
      ok: true,
    });
    manager.close();
  });
});

describe("the peer's key and streams, at the edges", () => {
  const setup = () => {
    const local = identity();
    const manager = new ReticulumChatManager({
      dbPath: tempDbPath(),
      validateGroupMember: async () => true,
      validateGroupAdmin: async () => false,
    });
    manager.setLocalDmAddresses([local.address]);
    return { manager, local, db: (manager as any).db };
  };

  it("takes the peer's key from their group events when their DMs are gone", () => {
    const { manager, local, db } = setup();
    const peer = identity();
    const stranger = identity();
    vi.spyOn(db, 'latestDirectSenderPublicKey').mockReturnValue(null);
    const encrypted = vi
      .spyOn(db, 'isE2eDirectConversation')
      .mockReturnValue(true);
    const fromGroups = vi
      .spyOn(db, 'latestGroupAuthorPublicKey')
      .mockReturnValue(peer.publicKey);
    expect(
      manager.getDirectE2eState(local.address, peer.address)?.peerPublicKey
    ).toBe(peer.publicKey);
    expect(fromGroups).toHaveBeenCalledWith(peer.address);
    fromGroups.mockReturnValue(stranger.publicKey);
    expect(
      manager.getDirectE2eState(local.address, peer.address)?.peerPublicKey
    ).toBeNull();
    // Not looked for in a conversation that doesn't encrypt.
    fromGroups.mockClear();
    encrypted.mockReturnValue(false);
    manager.getDirectE2eState(local.address, peer.address);
    expect(fromGroups).not.toHaveBeenCalled();
    manager.close();
  });

  it('counts a stream past the limit as not ready', () => {
    const { manager, local, db } = setup();
    const peer = identity();
    const ready = JSON.stringify({ messageText: 'x', e2eReady: 1 });
    db.e2eStatement = (sql: string) => ({
      all: (...args: unknown[]) => {
        if (sql.includes('GROUP BY sender_stream_id')) {
          const limit = Number(args[3]);
          return Array.from({ length: 40 }, (_, index) => ({
            sender_stream_id: `stream-${index}`,
            last_seen_at: Date.now() - index,
          })).slice(0, limit);
        }
        return [{ payload: ready }];
      },
      get: () => undefined,
      run: () => ({ changes: 0 }),
    });
    const state = manager.getDirectE2eState(local.address, peer.address);
    expect(state?.streams).toHaveLength(33);
    expect(state?.streams.slice(0, 32).every((stream) => stream.ready)).toBe(
      true
    );
    expect(state?.streams[32].ready).toBe(false);
    manager.close();
  });
});
