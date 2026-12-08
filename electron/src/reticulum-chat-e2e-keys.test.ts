import { describe, expect, it, vi } from 'vitest';
import type { ReticulumChatEvent, ReticulumDmEvent } from './reticulum-chat';
import {
  ReticulumChatE2eKeyStore,
  openWithoutKeys,
} from './reticulum-chat-e2e-keys';
import {
  keyFingerprint,
  keyedMentionHash,
  mentionKey,
  sealPayload,
} from './reticulum-e2e';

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
