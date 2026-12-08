import { describe, expect, it, vi } from 'vitest';
import type { ReticulumChatEvent, ReticulumDmEvent } from './reticulum-chat';
import {
  ReticulumChatE2eKeyStore,
  openWithoutKeys,
} from './reticulum-chat-e2e-keys';
import {
  bytesToBase64,
  keyFingerprint,
  keyedMentionHash,
  mentionKey,
  sealPayload,
} from './reticulum-e2e';
import nacl from 'tweetnacl';

const ALICE = 'QaliceAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const BOB = 'QbobBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB';
const AUTHOR = 'QauthorCCCCCCCCCCCCCCCCCCCCCCCCCCC';

function key(fill: number): Uint8Array {
  const bytes = new Uint8Array(32);
  bytes.fill(fill);
  bytes[0] = 1;
  return bytes;
}

function groupEvent(
  overrides: Partial<ReticulumChatEvent> & {
    plaintext?: string;
    scope?: 'g' | 'a';
    sealKey?: Uint8Array;
    keyNumber?: number;
  } = {}
): ReticulumChatEvent {
  const base = {
    eventId:
      overrides.eventId ?? `event-${Math.random().toString(16).slice(2)}`,
    groupId: overrides.groupId ?? 42,
    channelId: overrides.channelId ?? 'general',
    authorAddress: overrides.authorAddress ?? AUTHOR,
    eventType: overrides.eventType ?? 'message',
  };
  const encryptedPayload =
    overrides.encryptedPayload ??
    sealPayload({
      plaintext: overrides.plaintext ?? '{"messageText":"hi"}',
      scope: overrides.scope ?? 'g',
      key: overrides.sealKey ?? key(7),
      keyNumber: overrides.keyNumber ?? 1,
      info: {
        groupId: base.groupId,
        channelId: base.channelId,
        eventId: base.eventId,
        authorAddress: base.authorAddress,
        eventType: base.eventType,
      },
    });
  return {
    ...base,
    authorPublicKey: 'pk',
    authorStreamId: 'f'.repeat(32),
    authorSeq: 1,
    timestamp: 1,
    encryptedPayload,
    payloadHash: 'h',
    mentionAddressHashes: [],
    signature: 's',
  } as ReticulumChatEvent;
}

function dmEvent(
  convKey: Uint8Array,
  overrides: Partial<ReticulumDmEvent> & { plaintext?: string } = {}
): ReticulumDmEvent {
  const base = {
    eventId: overrides.eventId ?? 'dm-1',
    conversationId: overrides.conversationId ?? 'conv-1',
    senderAddress: overrides.senderAddress ?? ALICE,
    eventType: overrides.eventType ?? 'message',
  };
  const payload =
    overrides.payload ??
    sealPayload({
      plaintext: overrides.plaintext ?? '{"messageText":"yo"}',
      scope: 'd',
      key: convKey,
      info: {
        conversationId: base.conversationId,
        eventId: base.eventId,
        senderAddress: base.senderAddress,
        eventType: base.eventType,
      },
      expiryDurationMs: 0,
    });
  return {
    ...base,
    recipientAddress: BOB,
    senderPublicKey: 'pk',
    senderSeq: 1,
    timestamp: 1,
    payload,
    payloadHash: 'h',
    signature: 's',
  } as ReticulumDmEvent;
}

describe('ReticulumChatE2eKeyStore', () => {
  it('returns plain payloads as they are, with or without keys', () => {
    const store = new ReticulumChatE2eKeyStore();
    const event = groupEvent({ encryptedPayload: '{"messageText":"plain"}' });
    expect(store.openGroupEvent(ALICE, event)).toEqual({
      state: 'plain',
      text: '{"messageText":"plain"}',
    });
    expect(store.openGroupEvent(null, event).state).toBe('plain');
    expect(openWithoutKeys(event.encryptedPayload, 'group')).toEqual({
      state: 'plain',
      text: '{"messageText":"plain"}',
    });
  });

  it('opens a group envelope with the key its fingerprint names', () => {
    const store = new ReticulumChatE2eKeyStore();
    const event = groupEvent({ plaintext: '{"messageText":"secret"}' });
    expect(store.openGroupEvent(ALICE, event)).toEqual({
      state: 'waiting_key',
      text: null,
    });
    store.addKeys(ALICE, {
      group: [{ groupId: 42, scope: 'g', keyNumber: 1, key: key(7) }],
    });
    expect(store.openGroupEvent(ALICE, event)).toEqual({
      state: 'opened',
      text: '{"messageText":"secret"}',
    });
  });

  it('looks only in the list the scope names', () => {
    const store = new ReticulumChatE2eKeyStore();
    // The admin key happens to be held in the group key list only.
    store.addKeys(ALICE, {
      group: [{ groupId: 42, scope: 'g', keyNumber: 1, key: key(7) }],
    });
    const adminEvent = groupEvent({ scope: 'a', sealKey: key(7) });
    expect(store.openGroupEvent(ALICE, adminEvent).state).toBe('waiting_key');
    store.addKeys(ALICE, {
      group: [{ groupId: 42, scope: 'a', keyNumber: 1, key: key(7) }],
    });
    expect(store.openGroupEvent(ALICE, adminEvent).state).toBe('opened');
    // And the group's list, never another group's.
    const otherGroup = groupEvent({ groupId: 43, sealKey: key(7) });
    expect(store.openGroupEvent(ALICE, otherGroup).state).toBe('waiting_key');
  });

  it('finds a renumbered key by its fingerprint, and never opens with a same-number key', () => {
    const store = new ReticulumChatE2eKeyStore();
    const event = groupEvent({ sealKey: key(9), keyNumber: 3 });
    store.addKeys(ALICE, {
      group: [{ groupId: 42, scope: 'g', keyNumber: 3, key: key(8) }],
    });
    expect(store.openGroupEvent(ALICE, event).state).toBe('waiting_key');
    store.addKeys(ALICE, {
      group: [{ groupId: 42, scope: 'g', keyNumber: 5, key: key(9) }],
    });
    expect(store.openGroupEvent(ALICE, event).state).toBe('opened');
  });

  it('marks an envelope its named key can not open unreadable', () => {
    const store = new ReticulumChatE2eKeyStore();
    store.addKeys(ALICE, {
      group: [{ groupId: 42, scope: 'g', keyNumber: 1, key: key(7) }],
    });
    const sealed = groupEvent({ eventId: 'original' });
    // The same ciphertext signed as another author's event: it won't open.
    const moved = { ...sealed, authorAddress: BOB };
    expect(store.openGroupEvent(ALICE, moved)).toEqual({
      state: 'unreadable',
      text: null,
    });
    // A DM envelope in a group event.
    const dmInGroup = {
      ...sealed,
      eventId: 'dm-in-group',
      encryptedPayload: dmEvent(key(3)).payload,
    };
    expect(store.openGroupEvent(ALICE, dmInGroup).state).toBe('unreadable');
    expect(openWithoutKeys(dmInGroup.encryptedPayload, 'group').state).toBe(
      'unreadable'
    );
  });

  it('marks a key number no list can hold unreadable', () => {
    const store = new ReticulumChatE2eKeyStore();
    const fp = keyFingerprint(key(7));
    const event = groupEvent({
      encryptedPayload: `{"e2e":1,"s":"g","kn":0,"kf":"${fp}","n":"${'A'.repeat(32)}","c":"${'A'.repeat(24)}"}`,
    });
    expect(store.openGroupEvent(ALICE, event).state).toBe('unreadable');
  });

  it('opens only for the account the keys belong to', () => {
    const store = new ReticulumChatE2eKeyStore();
    const event = groupEvent();
    store.addKeys(ALICE, {
      group: [{ groupId: 42, scope: 'g', keyNumber: 1, key: key(7) }],
    });
    expect(store.openGroupEvent(ALICE, event).state).toBe('opened');
    // Cached for Alice, but never handed to Bob.
    expect(store.openGroupEvent(BOB, event)).toEqual({
      state: 'waiting_key',
      text: null,
    });
    // Keys for Bob replace Alice's set and her opened text.
    store.addKeys(BOB, { dm: [{ conversationId: 'c', key: key(4) }] });
    expect(store.openedCacheSize).toBe(0);
    expect(store.openGroupEvent(ALICE, event).state).toBe('waiting_key');
    expect(store.openGroupEvent(BOB, event).state).toBe('waiting_key');
  });

  it('zeroes every key and forgets opened text when dropped', () => {
    const store = new ReticulumChatE2eKeyStore();
    store.addKeys(ALICE, {
      dm: [{ conversationId: 'conv-1', key: key(3) }],
      group: [{ groupId: 42, scope: 'g', keyNumber: 1, key: key(7) }],
    });
    const event = groupEvent();
    expect(store.openGroupEvent(ALICE, event).state).toBe('opened');
    const internals = store as unknown as {
      dmKeys: Map<string, Uint8Array>;
      groupKeys: Map<string, Array<{ key: Uint8Array }>>;
    };
    const held = [
      ...internals.dmKeys.values(),
      ...[...internals.groupKeys.values()].flat().map((record) => record.key),
    ];
    expect(held).toHaveLength(2);
    store.drop();
    for (const bytes of held) expect(bytes.every((b) => b === 0)).toBe(true);
    expect(store.keyAccount).toBeNull();
    expect(store.openedCacheSize).toBe(0);
    expect(store.openGroupEvent(ALICE, event).state).toBe('waiting_key');
  });

  it('never returns cached text for a payload that changed under the same event', () => {
    const store = new ReticulumChatE2eKeyStore();
    store.addKeys(ALICE, {
      group: [{ groupId: 42, scope: 'g', keyNumber: 1, key: key(7) }],
    });
    const event = groupEvent({ eventId: 'same', plaintext: '{"a":1}' });
    expect(store.openGroupEvent(ALICE, event).text).toBe('{"a":1}');
    const scrubbed = {
      ...event,
      encryptedPayload: '{"deleted":true,"eventId":"same"}',
    };
    expect(store.openGroupEvent(ALICE, scrubbed)).toEqual({
      state: 'plain',
      text: '{"deleted":true,"eventId":"same"}',
    });
    const resealed = groupEvent({ eventId: 'same', plaintext: '{"a":2}' });
    expect(store.openGroupEvent(ALICE, resealed).text).toBe('{"a":2}');
  });

  it('never hands cached text to another event that copies the event ID and nonce', () => {
    const store = new ReticulumChatE2eKeyStore();
    store.addKeys(ALICE, {
      group: [
        { groupId: 42, scope: 'a', keyNumber: 1, key: key(6) },
        { groupId: 77, scope: 'g', keyNumber: 1, key: key(8) },
      ],
      dm: [{ conversationId: 'conv-1', key: key(3) }],
    });
    const secret = '{"messageText":"admins only"}';
    const real = groupEvent({
      eventId: 'x-1',
      scope: 'a',
      sealKey: key(6),
      plaintext: secret,
    });
    expect(store.openGroupEvent(ALICE, real).text).toBe(secret);
    const realEnvelope = JSON.parse(real.encryptedPayload);
    // Same event ID, same public nonce, other ciphertext or context.
    const forgedDmPayload = JSON.stringify({
      e2e: 1,
      s: 'd',
      n: realEnvelope.n,
      c: Buffer.alloc(40, 9).toString('base64'),
    });
    const forgedDm = dmEvent(key(3), {
      eventId: 'x-1',
      payload: forgedDmPayload,
    });
    expect(store.openDirectEvent(ALICE, forgedDm)).toEqual({
      state: 'unreadable',
      text: null,
    });
    const otherCiphertext = {
      ...real,
      encryptedPayload: JSON.stringify({
        ...realEnvelope,
        c: Buffer.alloc(60, 4).toString('base64'),
      }),
    };
    const variants: ReticulumChatEvent[] = [
      otherCiphertext,
      { ...real, authorAddress: BOB },
      { ...real, channelId: 'ch-other' },
      { ...real, groupId: 77 },
      { ...real, eventType: 'edit' },
    ];
    for (const variant of variants) {
      const result = store.openGroupEvent(ALICE, variant);
      expect(result.text).toBeNull();
      expect(result.state).not.toBe('opened');
    }
    // None of them poisoned the real event.
    expect(store.openGroupEvent(ALICE, real)).toEqual({
      state: 'opened',
      text: secret,
    });
    // A forged copy opened first doesn't poison the real one either.
    const fresh = new ReticulumChatE2eKeyStore();
    fresh.addKeys(ALICE, {
      group: [{ groupId: 42, scope: 'a', keyNumber: 1, key: key(6) }],
    });
    expect(fresh.openGroupEvent(ALICE, otherCiphertext).state).toBe(
      'unreadable'
    );
    expect(fresh.openGroupEvent(ALICE, real)).toEqual({
      state: 'opened',
      text: secret,
    });
  });

  it('zeroes the decoded bytes of a base64 key', () => {
    const store = new ReticulumChatE2eKeyStore();
    const fill = vi.spyOn(Buffer.prototype, 'fill');
    try {
      store.addKeys(ALICE, {
        dm: [
          { conversationId: 'c', key: Buffer.from(key(2)).toString('base64') },
        ],
      });
      expect(fill).toHaveBeenCalledWith(0);
    } finally {
      fill.mockRestore();
    }
    expect(
      store.openDirectEvent(ALICE, dmEvent(key(2), { conversationId: 'c' }))
        .state
    ).toBe('opened');
  });

  it('keeps the opened-text cache bounded', () => {
    const store = new ReticulumChatE2eKeyStore({ maxOpenedEntries: 2 });
    store.addKeys(ALICE, {
      group: [{ groupId: 42, scope: 'g', keyNumber: 1, key: key(7) }],
    });
    for (let i = 0; i < 5; i += 1) {
      expect(store.openGroupEvent(ALICE, groupEvent()).state).toBe('opened');
    }
    expect(store.openedCacheSize).toBe(2);
    const first = groupEvent({ plaintext: 'x'.repeat(20) });
    // One entry (its key, payload and text) fits, two don't.
    const bySize = new ReticulumChatE2eKeyStore({
      maxOpenedChars: first.encryptedPayload.length + 200,
    });
    bySize.addKeys(ALICE, {
      group: [{ groupId: 42, scope: 'g', keyNumber: 1, key: key(7) }],
    });
    bySize.openGroupEvent(ALICE, first);
    expect(bySize.openedCacheSize).toBe(1);
    bySize.openGroupEvent(ALICE, groupEvent({ plaintext: 'y'.repeat(20) }));
    expect(bySize.openedCacheSize).toBe(1);
  });

  it('opens DMs with the conversation key only', () => {
    const store = new ReticulumChatE2eKeyStore();
    const event = dmEvent(key(3), { plaintext: '{"messageText":"dm"}' });
    expect(store.openDirectEvent(ALICE, event).state).toBe('waiting_key');
    store.addKeys(ALICE, { dm: [{ conversationId: 'conv-2', key: key(3) }] });
    expect(store.openDirectEvent(ALICE, event).state).toBe('waiting_key');
    store.addKeys(ALICE, { dm: [{ conversationId: 'conv-1', key: key(3) }] });
    expect(store.openDirectEvent(ALICE, event)).toEqual({
      state: 'opened',
      text: '{"messageText":"dm"}',
    });
    const wrongKey = new ReticulumChatE2eKeyStore();
    wrongKey.addKeys(ALICE, {
      dm: [{ conversationId: 'conv-1', key: key(5) }],
    });
    expect(wrongKey.openDirectEvent(ALICE, event).state).toBe('unreadable');
    const groupInDm = { ...event, payload: groupEvent().encryptedPayload };
    expect(store.openDirectEvent(ALICE, groupInDm).state).toBe('unreadable');
    expect(
      store.openDirectEvent(ALICE, { ...event, payload: 'hello' })
    ).toEqual({ state: 'plain', text: 'hello' });
  });

  it('makes the keyed mention hash with the key that opens the event', () => {
    const store = new ReticulumChatE2eKeyStore();
    const event = groupEvent({ eventId: 'm1', scope: 'a', sealKey: key(6) });
    expect(store.groupMentionHash(ALICE, event, BOB)).toBeNull();
    store.addKeys(ALICE, {
      group: [{ groupId: 42, scope: 'a', keyNumber: 1, key: key(6) }],
    });
    expect(store.groupMentionHash(ALICE, event, BOB)).toBe(
      keyedMentionHash(mentionKey(key(6), { groupId: 42, eventId: 'm1' }), BOB)
    );
    expect(store.groupMentionHash(BOB, event, BOB)).toBeNull();
  });

  /** Base64 of `bytes` whose last character also sets an unused bit. */
  const nonCanonicalBase64 = (bytes: Uint8Array) => {
    const canonical = Buffer.from(bytes).toString('base64');
    const alphabet =
      'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
    const last = alphabet.indexOf(canonical[42]);
    const text = `${canonical.slice(0, 42)}${alphabet[last + 1]}=`;
    // Node reads it as the same bytes, so only the pattern can refuse it.
    expect(Buffer.from(text, 'base64').equals(Buffer.from(bytes))).toBe(true);
    return text;
  };

  it('refuses malformed keys and takes base64 keys', () => {
    const store = new ReticulumChatE2eKeyStore();
    const zero = new Uint8Array(32);
    const added = store.addKeys(ALICE, {
      dm: [
        { conversationId: 'a', key: zero },
        { conversationId: 'b', key: new Uint8Array(16).fill(1) },
        { conversationId: 'c', key: Buffer.from(key(2)).toString('base64') },
        // The same bytes with an unused bit set: not canonical base64.
        { conversationId: 'd', key: nonCanonicalBase64(key(2)) },
      ],
      group: [
        { groupId: 0, scope: 'g', keyNumber: 1, key: key(1) },
        { groupId: 42, scope: 'x' as 'g', keyNumber: 1, key: key(1) },
        { groupId: 42, scope: 'g', keyNumber: 0, key: key(1) },
        {
          groupId: 42,
          scope: 'g',
          keyNumber: 1,
          key: key(1),
          fingerprint: keyFingerprint(key(2)),
        },
        {
          groupId: 42,
          scope: 'g',
          keyNumber: 2,
          key: key(1),
          fingerprint: keyFingerprint(key(1)),
        },
      ],
    });
    expect(added.rejected).toBe(7);
    expect(added.conversations).toEqual(['c']);
    expect(added.groupScopes).toEqual([{ groupId: 42, scope: 'g' }]);
    expect(store.highestGroupKeyNumber(42, 'g')).toBe(2);
    expect(store.hasGroupKeys(42, 'a')).toBe(false);
  });
});

/**
 * An older private-group payload as Hub's `encryptSingle` wrote it (key
 * number, type number, nonce, box; base64): see
 * reticulum-chat-legacy-group-payload.test.ts for every shape.
 */
function legacyPayload(
  keyNumber: number,
  sealKey: Uint8Array,
  plaintext = '{"message":"<p>older</p>","version":3}'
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

describe('ReticulumChatE2eKeyStore: older private-group payloads', () => {
  const older = '{"message":"<p>older</p>","version":3}';

  it('opens an older payload with the group key list, as an envelope', () => {
    const store = new ReticulumChatE2eKeyStore();
    const event = groupEvent({ encryptedPayload: legacyPayload(3, key(9)) });
    // Never handed out as its raw text, keys or not.
    expect(store.openGroupEvent(ALICE, event)).toEqual({
      state: 'waiting_key',
      text: null,
    });
    expect(openWithoutKeys(event.encryptedPayload, 'group').state).toBe(
      'plain'
    );
    store.addKeys(ALICE, {
      group: [{ groupId: 42, scope: 'g', keyNumber: 3, key: key(9) }],
    });
    expect(store.openGroupEvent(ALICE, event)).toEqual({
      state: 'opened',
      text: older,
    });
    expect(store.openGroupEvent(BOB, event).state).toBe('waiting_key');
    expect(store.openGroupEvent(null, event).state).toBe('waiting_key');
  });

  it('opens it with a later key list once the first one could not', () => {
    const store = new ReticulumChatE2eKeyStore();
    const event = groupEvent({ encryptedPayload: legacyPayload(4, key(5)) });
    store.addKeys(ALICE, {
      group: [{ groupId: 42, scope: 'g', keyNumber: 4, key: key(6) }],
    });
    expect(store.openGroupEvent(ALICE, event)).toEqual({
      state: 'unreadable',
      text: null,
    });
    // A key from another admin's file, renumbered: kept apart by number, but
    // the older payload is tried with every key in the list.
    store.addKeys(ALICE, {
      group: [{ groupId: 42, scope: 'g', keyNumber: 9, key: key(5) }],
    });
    expect(store.openGroupEvent(ALICE, event)).toEqual({
      state: 'opened',
      text: older,
    });
  });

  it('uses only the group key list, never the admin key list', () => {
    const store = new ReticulumChatE2eKeyStore();
    const event = groupEvent({ encryptedPayload: legacyPayload(1, key(4)) });
    store.addKeys(ALICE, {
      group: [{ groupId: 42, scope: 'a', keyNumber: 1, key: key(4) }],
    });
    expect(store.openGroupEvent(ALICE, event).state).toBe('waiting_key');
  });

  it('leaves older channel and category settings plain, as before', () => {
    const store = new ReticulumChatE2eKeyStore();
    store.addKeys(ALICE, {
      group: [{ groupId: 42, scope: 'g', keyNumber: 2, key: key(3) }],
    });
    for (const eventType of ['channel_create', 'category_update']) {
      const payload = legacyPayload(2, key(3));
      const event = groupEvent({
        eventType: eventType as ReticulumChatEvent['eventType'],
        encryptedPayload: payload,
      });
      expect(store.openGroupEvent(ALICE, event)).toEqual({
        state: 'plain',
        text: payload,
      });
    }
  });
});

describe('ReticulumChatE2eKeyStore: older payloads waiting for their key', () => {
  const older = '{"message":"<p>older</p>","version":3}';
  const keysUpTo = (highest: number) =>
    Array.from({ length: highest }, (_, i) => ({
      groupId: 42,
      scope: 'g' as const,
      keyNumber: i + 1,
      key: key(20 + i),
    }));

  it('waits for a key number above the highest held, and opens once it comes', () => {
    const store = new ReticulumChatE2eKeyStore();
    const event = groupEvent({ encryptedPayload: legacyPayload(4, key(9)) });
    store.addKeys(ALICE, { group: keysUpTo(3) });
    expect(store.openGroupEvent(ALICE, event)).toEqual({
      state: 'waiting_key',
      text: null,
    });
    // Asked again with the same keys: still waiting, from the cache.
    expect(store.openGroupEvent(ALICE, event).state).toBe('waiting_key');
    store.addKeys(ALICE, {
      group: [{ groupId: 42, scope: 'g', keyNumber: 4, key: key(9) }],
    });
    expect(store.openGroupEvent(ALICE, event)).toEqual({
      state: 'opened',
      text: older,
    });
  });

  it('is unreadable when the number it names is held and nothing opens it', () => {
    const store = new ReticulumChatE2eKeyStore();
    const event = groupEvent({ encryptedPayload: legacyPayload(2, key(9)) });
    store.addKeys(ALICE, { group: keysUpTo(3) });
    expect(store.openGroupEvent(ALICE, event)).toEqual({
      state: 'unreadable',
      text: null,
    });
    expect(store.takeLegacyWaitingEvents(42)).toEqual([]);
  });

  it('hands back the older payloads read while waiting, per group, once, also those read before the first keys', () => {
    const store = new ReticulumChatE2eKeyStore();
    const waitingNoKeys = groupEvent({
      eventId: 'older-1',
      encryptedPayload: legacyPayload(1, key(9)),
    });
    const otherGroup = groupEvent({
      eventId: 'older-2',
      groupId: 43,
      encryptedPayload: legacyPayload(1, key(9)),
    });
    expect(store.openGroupEvent(ALICE, waitingNoKeys).state).toBe(
      'waiting_key'
    );
    expect(store.openGroupEvent(ALICE, otherGroup).state).toBe('waiting_key');
    store.addKeys(ALICE, { group: keysUpTo(3) });
    const aboveHighest = groupEvent({
      eventId: 'older-3',
      encryptedPayload: legacyPayload(5, key(9)),
    });
    expect(store.openGroupEvent(ALICE, aboveHighest).state).toBe('waiting_key');
    expect(store.takeLegacyWaitingEvents(42).sort()).toEqual([
      'older-1',
      'older-3',
    ]);
    expect(store.takeLegacyWaitingEvents(42)).toEqual([]);
    expect(store.takeLegacyWaitingEvents(43)).toEqual(['older-2']);
    // Read again while still waiting: noted again, and kept when the keys
    // are dropped (a lock), so it opens when they come back.
    expect(store.openGroupEvent(ALICE, aboveHighest).state).toBe('waiting_key');
    store.drop();
    expect(store.takeLegacyWaitingEvents(42)).toEqual(['older-3']);
  });
});

describe('ReticulumChatE2eKeyStore: a full key list', () => {
  /** A distinct key per number (key() has only 255 fills). */
  const numberedKey = (keyNumber: number) => {
    const bytes = key(7);
    new DataView(bytes.buffer).setUint32(1, keyNumber);
    return bytes;
  };
  /** Keys `from`..`to` (either way round), as Hub's window hands them over. */
  const keysBetween = (from: number, to: number) => {
    const step = from <= to ? 1 : -1;
    const list = [];
    for (let n = from; n !== to + step; n += step) {
      list.push({
        groupId: 42,
        scope: 'g' as const,
        keyNumber: n,
        key: numberedKey(n),
      });
    }
    return list;
  };
  const sealedUnder = (keyNumber: number) =>
    groupEvent({
      eventId: `under-${keyNumber}`,
      keyNumber,
      sealKey: numberedKey(keyNumber),
      plaintext: `{"messageText":"key ${keyNumber}"}`,
    });

  it('keeps the highest 1,024 keys: a newer key takes the lowest one’s place', () => {
    const store = new ReticulumChatE2eKeyStore();
    expect(store.addKeys(ALICE, { group: keysBetween(1, 1_024) })).toEqual({
      conversations: [],
      groupScopes: [{ groupId: 42, scope: 'g' }],
      rejected: 0,
    });
    const lowest = (store as any).groupKeys
      .get('42|g')
      .find((record: { keyNumber: number }) => record.keyNumber === 1);
    const newest = sealedUnder(1_025);
    expect(store.openGroupEvent(ALICE, newest).state).toBe('waiting_key');

    // Key 1,025 is published: Hub's window hands over the highest 1,024.
    expect(store.addKeys(ALICE, { group: keysBetween(1_025, 2) })).toEqual({
      conversations: [],
      groupScopes: [{ groupId: 42, scope: 'g' }],
      rejected: 0,
    });
    expect(store.highestGroupKeyNumber(42, 'g')).toBe(1_025);
    expect(store.openGroupEvent(ALICE, newest)).toEqual({
      state: 'opened',
      text: '{"messageText":"key 1025"}',
    });
    // The key that made room is zeroed.
    expect(lowest.key.every((byte: number) => byte === 0)).toBe(true);
    expect(store.openGroupEvent(ALICE, sealedUnder(1)).state).toBe(
      'waiting_key'
    );

    // And every key after it, not only the first.
    expect(
      store.addKeys(ALICE, { group: keysBetween(1_026, 3) }).rejected
    ).toBe(0);
    expect(store.openGroupEvent(ALICE, sealedUnder(1_026)).state).toBe(
      'opened'
    );

    // A key below every one held never pushes a higher one out.
    expect(store.addKeys(ALICE, { group: keysBetween(2, 2) })).toEqual({
      conversations: [],
      groupScopes: [],
      rejected: 1,
    });
    expect(store.openGroupEvent(ALICE, sealedUnder(3)).state).toBe('opened');
    expect((store as any).groupKeys.get('42|g')).toHaveLength(1_024);
  });

  it('ends with the highest 1,024 however a longer hand-over is ordered', () => {
    for (const [from, to] of [
      [1, 1_025],
      [1_025, 1],
    ]) {
      const store = new ReticulumChatE2eKeyStore();
      const added = store.addKeys(ALICE, { group: keysBetween(from, to) });
      expect(added.rejected).toBe(from === 1 ? 0 : 1);
      expect(store.highestGroupKeyNumber(42, 'g')).toBe(1_025);
      expect(store.openGroupEvent(ALICE, sealedUnder(1_025)).state).toBe(
        'opened'
      );
      expect(store.openGroupEvent(ALICE, sealedUnder(1)).state).toBe(
        'waiting_key'
      );
    }
  });
});

describe("ReticulumChatE2eKeyStore: a key's entry nonce that comes later", () => {
  /** An older payload sealed with a 2024 entry's own nonce. */
  function entryNoncePayload(
    keyNumber: number,
    sealKey: Uint8Array,
    nonce: Uint8Array
  ): string {
    const box = nacl.secretbox(
      new Uint8Array(
        new TextEncoder().encode('{"message":"<p>older</p>","version":3}')
      ),
      nonce,
      sealKey
    );
    return btoa(String(keyNumber).padStart(10, '0') + bytesToBase64(box));
  }

  it('takes the nonce from a later hand-over of the same key', () => {
    const store = new ReticulumChatE2eKeyStore();
    const sealKey = key(11);
    const nonce = nacl.randomBytes(24);
    const event = groupEvent({
      encryptedPayload: entryNoncePayload(5, sealKey, nonce),
    });
    const entry = { groupId: 42, scope: 'g' as const, keyNumber: 5 };
    store.addKeys(ALICE, { group: [{ ...entry, key: sealKey }] });
    expect(store.openGroupEvent(ALICE, event).state).toBe('unreadable');

    // The file with the entry's nonce came in on a later load.
    expect(
      store.addKeys(ALICE, {
        group: [{ ...entry, key: sealKey, nonce: bytesToBase64(nonce) }],
      })
    ).toEqual({
      conversations: [],
      groupScopes: [{ groupId: 42, scope: 'g' }],
      rejected: 0,
    });
    expect(store.openGroupEvent(ALICE, event)).toEqual({
      state: 'opened',
      text: '{"message":"<p>older</p>","version":3}',
    });

    // A nonce already held is never replaced.
    expect(
      store.addKeys(ALICE, {
        group: [
          {
            ...entry,
            key: sealKey,
            nonce: bytesToBase64(nacl.randomBytes(24)),
          },
        ],
      }).groupScopes
    ).toEqual([]);
    const fresh = groupEvent({
      encryptedPayload: entryNoncePayload(5, sealKey, nonce),
    });
    expect(store.openGroupEvent(ALICE, fresh).state).toBe('opened');
  });
});

describe('ReticulumChatE2eKeyStore: two keys under one number', () => {
  // As the renderer's groupKeysForMain hands a list over: canonical base64
  // and the key's fingerprint. A former admin's kept key 10, and a current
  // admin's new key whose Hub never saw it, numbered 10 too.
  const handedOver = (keyNumber: number, bytes: Uint8Array) => ({
    groupId: 42,
    scope: 'g' as const,
    keyNumber,
    fingerprint: keyFingerprint(bytes),
    key: bytesToBase64(bytes),
  });
  const former = key(100);
  const newKey = key(77);

  it('waits for a key while another key holds its number, then opens each event with the key its envelope names', () => {
    const store = new ReticulumChatE2eKeyStore();
    store.addKeys(ALICE, { group: [handedOver(10, former)] });
    const early = groupEvent({
      sealKey: newKey,
      keyNumber: 10,
      plaintext: '{"messageText":"early"}',
    });
    // The other key 10 doesn't open it: it waits, never unreadable.
    expect(store.openGroupEvent(ALICE, early)).toEqual({
      state: 'waiting_key',
      text: null,
    });
    // The next hand-over is the whole list: both keys numbered 10.
    expect(
      store.addKeys(ALICE, {
        group: [handedOver(10, newKey), handedOver(10, former)],
      }).rejected
    ).toBe(0);
    expect(store.openGroupEvent(ALICE, early)).toEqual({
      state: 'opened',
      text: '{"messageText":"early"}',
    });
    expect(
      store.openGroupEvent(
        ALICE,
        groupEvent({
          sealKey: former,
          keyNumber: 10,
          plaintext: '{"messageText":"old"}',
        })
      )
    ).toEqual({ state: 'opened', text: '{"messageText":"old"}' });
  });
});

describe("ReticulumChatE2eKeyStore: a full list keeps the keys a current admin's file holds", () => {
  /** A distinct key per number (key() has only 255 fills). */
  const numberedKey = (keyNumber: number) => {
    const bytes = key(9);
    new DataView(bytes.buffer).setUint32(1, keyNumber);
    return bytes;
  };
  const entry = (keyNumber: number, current: boolean) => {
    const bytes = numberedKey(keyNumber);
    return {
      groupId: 42,
      scope: 'g' as const,
      keyNumber,
      fingerprint: keyFingerprint(bytes),
      key: bytesToBase64(bytes),
      ...(current ? { heldByCurrentAdmin: true } : {}),
    };
  };
  const range = (from: number, to: number) => {
    const numbers: number[] = [];
    for (let n = from; n >= to; n -= 1) numbers.push(n);
    return numbers;
  };
  /**
   * A list as Hub's window hands it over (groupKeysForMain): the key that
   * seals first, then the other keys a current admin's file holds, then the
   * rest, each part highest first; at most 1,024 keys.
   */
  const handOver = (list: {
    sealing?: number;
    current?: number[];
    others?: number[];
  }) =>
    [
      ...(list.sealing !== undefined ? [entry(list.sealing, true)] : []),
      ...(list.current ?? []).map((n) => entry(n, true)),
      ...(list.others ?? []).map((n) => entry(n, false)),
    ].slice(0, 1_024);
  const sealedUnder = (keyNumber: number) =>
    groupEvent({
      eventId: `held-${keyNumber}`,
      keyNumber,
      sealKey: numberedKey(keyNumber),
      plaintext: `{"messageText":"key ${keyNumber}"}`,
    });
  const opens = (store: ReticulumChatE2eKeyStore, keyNumber: number) =>
    store.openGroupEvent(ALICE, sealedUnder(keyNumber)).state === 'opened';

  it.each([1_023, 1_024, 1_100])(
    'opens what the key that seals sealed with %i of a former admin’s kept keys above it',
    (keptAbove) => {
      const store = new ReticulumChatE2eKeyStore();
      const kept = range(999 + keptAbove, 1_000);
      // While the former admin was an admin, every key was a current one.
      store.addKeys(ALICE, {
        group: handOver({
          sealing: kept[0],
          current: [...kept.slice(1), 4, 3, 2, 1],
        }),
      });
      // Demoted: its keys are kept ones now, and nothing seals.
      store.addKeys(ALICE, {
        group: handOver({ current: [4, 3, 2, 1], others: kept }),
      });
      // A current admin's new key 5 ends the wait: it seals.
      const added = store.addKeys(ALICE, {
        group: handOver({ sealing: 5, current: [4, 3, 2, 1], others: kept }),
      });
      expect(added.rejected).toBe(0);
      expect(opens(store, 5)).toBe(true);
      for (const n of [4, 3, 2, 1]) expect(opens(store, n)).toBe(true);
      // The highest kept keys stay too, as many as fit.
      expect(opens(store, kept[0])).toBe(true);
      expect(opens(store, kept[1_018])).toBe(true);
      expect((store as any).groupKeys.get('42|g')).toHaveLength(
        Math.min(1_024, keptAbove + 5)
      );
    }
  );

  it('takes a key a current admin’s file holds in place of the lowest other key, whatever their numbers', () => {
    const store = new ReticulumChatE2eKeyStore();
    store.addKeys(ALICE, { group: handOver({ others: range(2_023, 1_000) }) });
    const lowest = (store as any).groupKeys
      .get('42|g')
      .find((record: { keyNumber: number }) => record.keyNumber === 1_000);
    expect(
      store.addKeys(ALICE, {
        group: handOver({ sealing: 5, others: range(2_023, 1_001) }),
      })
    ).toEqual({
      conversations: [],
      groupScopes: [{ groupId: 42, scope: 'g' }],
      rejected: 0,
    });
    expect(opens(store, 5)).toBe(true);
    expect(opens(store, 1_000)).toBe(false);
    expect(lowest.key.every((byte: number) => byte === 0)).toBe(true);
  });

  it('never lets a key a current admin’s file holds go for one no such file holds', () => {
    const store = new ReticulumChatE2eKeyStore();
    const current = range(1_024, 1);
    store.addKeys(ALICE, { group: handOver({ current }) });
    // More than Hub's window hands over at once: the other key is refused.
    const added = store.addKeys(ALICE, {
      group: [...current.map((n) => entry(n, true)), entry(5_000, false)],
    });
    expect(added.rejected).toBe(1);
    expect(opens(store, 1)).toBe(true);
    expect(opens(store, 5_000)).toBe(false);
  });

  it('never lets the key that seals go, also with more than 1,024 keys a current admin’s file holds', () => {
    const store = new ReticulumChatE2eKeyStore();
    // Key 6 seals; 1,023 more current keys are above it (sent again).
    store.addKeys(ALICE, {
      group: handOver({ sealing: 6, current: range(2_000, 978) }),
    });
    expect(opens(store, 6)).toBe(true);
    // A current admin's key 2,001 comes: the hand-over leaves 978 out.
    const added = store.addKeys(ALICE, {
      group: handOver({ sealing: 6, current: range(2_001, 978) }),
    });
    expect(added.rejected).toBe(0);
    expect(opens(store, 6)).toBe(true);
    expect(opens(store, 2_001)).toBe(true);
    expect(opens(store, 978)).toBe(false);
  });

  it('follows the latest hand-over: a key no current admin’s file holds any more can go', () => {
    const store = new ReticulumChatE2eKeyStore();
    store.addKeys(ALICE, { group: handOver({ current: range(1_024, 1) }) });
    // Keys 1,015-1,024 are a former admin's kept ones now.
    store.addKeys(ALICE, {
      group: handOver({
        current: range(1_014, 1),
        others: range(1_024, 1_015),
      }),
    });
    expect(
      store.addKeys(ALICE, {
        group: handOver({
          sealing: 1_025,
          current: range(1_014, 1),
          others: range(1_024, 1_015),
        }),
      }).rejected
    ).toBe(0);
    expect(opens(store, 1_025)).toBe(true);
    expect(opens(store, 1)).toBe(true);
    expect(opens(store, 1_015)).toBe(false);
    expect(opens(store, 1_016)).toBe(true);
  });

  it('keeps the flag in memory only: its answer and what it opens never carry it', () => {
    const store = new ReticulumChatE2eKeyStore();
    const added = store.addKeys(ALICE, {
      group: handOver({ sealing: 2, current: [1] }),
    });
    expect(JSON.stringify(added)).not.toContain('heldByCurrentAdmin');
    const opened = store.openGroupEvent(ALICE, sealedUnder(2));
    expect(opened).toEqual({
      state: 'opened',
      text: '{"messageText":"key 2"}',
    });
  });
});
