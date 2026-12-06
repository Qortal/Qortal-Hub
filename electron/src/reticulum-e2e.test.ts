import { createHash, createHmac, hkdfSync, randomBytes } from 'node:crypto';
import nacl from 'tweetnacl';
import { describe, expect, it, vi } from 'vitest';
import { normalizeReticulumChatChannelId } from './reticulum-chat-db';
import {
  E2E_BOX_OVERHEAD_BYTES,
  FILE_CIPHER_CHUNK,
  FILE_PLAIN_CHUNK,
  bytesToBase64,
  bytesToHex,
  conversationKey,
  dmEventKey,
  encryptedFileSize,
  envelopeBytes,
  fileChunkCount,
  fileChunkNonce,
  groupEventKey,
  groupKeyFromEntry,
  hkdfSha512,
  hmacSha512,
  isE2eEnvelope,
  isValidGroupKeyNumber,
  keyFingerprint,
  keyedMentionHash,
  mentionKey,
  normalizeE2eChannelId,
  openFileChunk,
  openPayload,
  parseE2eEnvelope,
  sealFileChunk,
  sealPayload,
  serializeE2eEnvelope,
  validGroupKeyEntries,
  validGroupKeyEntry,
  type DmEventInfo,
  type E2eEnvelope,
  type GroupEventInfo,
} from './reticulum-e2e';
import vectors from './reticulum-e2e.vectors.json';

const fromHex = (hex: string) => new Uint8Array(Buffer.from(hex, 'hex'));
const utf8 = (text: string) => new Uint8Array(Buffer.from(text, 'utf8'));

const GROUP_KEY = fromHex(vectors.group.groupKey);
const ADMIN_KEY = fromHex(vectors.group.adminKey);
const CONV_KEY = fromHex(vectors.dm.conversationKey);

const DM_INFO: DmEventInfo = {
  conversationId: vectors.dm.conversationId,
  eventId: '11111111-2222-4333-8444-555555555555',
  senderAddress: 'QTestAddressA',
  eventType: 'message',
};

const GROUP_INFO: GroupEventInfo = {
  groupId: 1234,
  channelId: 'ch-0b9d7e8a-1c2d-4e3f-9a8b-7c6d5e4f3a2b',
  eventId: '0d6c5b4a-3e2f-4a1b-9c8d-7e6f5a4b3c2d',
  authorAddress: 'QTestAddressB',
  eventType: 'message',
};

const PLAIN_GROUP_PAYLOAD = JSON.stringify({
  repliedTo: null,
  type: '',
  specialId: 'abc123',
  images: [],
  mentionedAddresses: [],
  mentionTargets: [],
  isEdited: false,
  messageText: 'hello',
  version: 3,
});

const PLAIN_DM_PAYLOAD = JSON.stringify({
  chatReference: 'target',
  messageText: 'hello',
  otherData: { content: 'x' },
  expiryDurationMs: 86400000,
});

function sealGroup(
  plaintext = 'payload',
  overrides: Partial<Parameters<typeof sealPayload>[0]> = {}
) {
  return sealPayload({
    plaintext,
    scope: 'g',
    key: GROUP_KEY,
    keyNumber: 3,
    info: GROUP_INFO,
    ...overrides,
  });
}

function sealDm(plaintext = 'payload') {
  return sealPayload({
    plaintext,
    scope: 'd',
    key: CONV_KEY,
    info: DM_INFO,
    expiryDurationMs: 86400000,
  });
}

function withField(text: string, changes: Partial<E2eEnvelope>): string {
  const envelope = parseE2eEnvelope(text);
  expect(envelope).not.toBeNull();
  return serializeE2eEnvelope({ ...envelope, ...changes });
}

describe('reticulum-e2e fixed vectors', () => {
  it('matches the HMAC-SHA-512 vectors (RFC 4231) and node:crypto', () => {
    for (const vector of vectors.hmacSha512) {
      const key = fromHex(vector.key);
      const message = fromHex(vector.message);
      expect(bytesToHex(hmacSha512(key, message)), vector.name).toBe(
        vector.mac
      );
      expect(
        createHmac('sha512', key).update(message).digest('hex'),
        vector.name
      ).toBe(vector.mac);
    }
  });

  it('matches the HKDF-SHA-512 vectors and node:crypto', () => {
    for (const vector of vectors.hkdfSha512) {
      const okm = hkdfSha512(
        fromHex(vector.ikm),
        fromHex(vector.salt),
        fromHex(vector.info),
        vector.length
      );
      expect(bytesToHex(okm), vector.name).toBe(vector.okm);
      expect(
        Buffer.from(
          hkdfSync(
            'sha512',
            fromHex(vector.ikm),
            fromHex(vector.salt),
            fromHex(vector.info),
            vector.length
          )
        ).toString('hex'),
        vector.name
      ).toBe(vector.okm);
    }
  });

  it('derives the DM keys', () => {
    const convKey = conversationKey(
      fromHex(vectors.dm.sharedSecret),
      vectors.dm.conversationId
    );
    expect(bytesToHex(convKey)).toBe(vectors.dm.conversationKey);
    expect(bytesToHex(dmEventKey(convKey, vectors.dm.eventInfo))).toBe(
      vectors.dm.eventKey
    );
  });

  it('derives the group event keys, normalising the channel ID', () => {
    for (const vector of vectors.group.events) {
      const key = vector.key === 'group' ? GROUP_KEY : ADMIN_KEY;
      const info = vector.info as GroupEventInfo & { scope: 'g' | 'a' };
      expect(bytesToHex(groupEventKey(key, info)), vector.name).toBe(
        vector.eventKey
      );
    }
  });

  it('derives the mention key and the keyed mention hash', () => {
    const { mention } = vectors.group;
    const key = mentionKey(GROUP_KEY, mention);
    expect(bytesToHex(key)).toBe(mention.mentionKey);
    expect(keyedMentionHash(key, mention.address)).toBe(mention.hash);
  });

  it('gives the key fingerprints and reads the key file form of the keys', () => {
    expect(keyFingerprint(GROUP_KEY)).toBe(vectors.group.groupKeyFingerprint);
    expect(keyFingerprint(ADMIN_KEY)).toBe(vectors.group.adminKeyFingerprint);
    expect(
      createHash('sha512')
        .update('qortal-rchat-key-fp-v1')
        .update(GROUP_KEY)
        .digest('hex')
        .slice(0, 16)
    ).toBe(vectors.group.groupKeyFingerprint);
    expect(
      groupKeyFromEntry({ messageKey: vectors.group.groupKeyMessageKey })
    ).toEqual(GROUP_KEY);
  });

  it('opens the envelope vectors and rebuilds them byte for byte', () => {
    for (const vector of vectors.envelopes) {
      const key = fromHex(vector.key);
      const info = vector.info as DmEventInfo | GroupEventInfo;
      expect(isE2eEnvelope(vector.envelope), vector.name).toBe(true);
      expect(openPayload(vector.envelope, key, info), vector.name).toEqual({
        ok: true,
        plaintext: vector.plaintext,
      });

      const eventKey =
        vector.scope === 'd'
          ? dmEventKey(key, info as DmEventInfo)
          : groupEventKey(key, {
              ...(info as GroupEventInfo),
              scope: vector.scope as 'g' | 'a',
            });
      const nonce = fromHex(vector.nonce);
      const rebuilt = serializeE2eEnvelope({
        e2e: 1,
        s: vector.scope as 'd' | 'g' | 'a',
        ...('keyNumber' in vector
          ? { kn: vector.keyNumber, kf: keyFingerprint(key) }
          : {}),
        n: bytesToBase64(nonce),
        c: bytesToBase64(
          nacl.secretbox(utf8(vector.plaintext), nonce, eventKey)
        ),
        ...('expiryDurationMs' in vector
          ? { expiryDurationMs: vector.expiryDurationMs }
          : {}),
        ...('expiresInMs' in vector ? { expiresInMs: vector.expiresInMs } : {}),
      });
      expect(rebuilt, vector.name).toBe(vector.envelope);
    }
  });

  it('builds the file chunk nonces and chunks', () => {
    const { fileChunks } = vectors;
    const fileKey = fromHex(fileChunks.fileKey);
    const noncePrefix = fromHex(fileChunks.noncePrefix);
    for (const vector of fileChunks.nonces) {
      expect(
        bytesToHex(fileChunkNonce(noncePrefix, vector.index, vector.last)),
        `${vector.index}/${vector.last}`
      ).toBe(vector.nonce);
    }
    for (const vector of fileChunks.chunks) {
      const plaintext =
        'plaintext' in vector
          ? fromHex(vector.plaintext)
          : Uint8Array.from(
              { length: FILE_PLAIN_CHUNK },
              (_, i) => (i * 7 + 3) & 255
            );
      const options = {
        fileKey,
        noncePrefix,
        index: vector.index,
        last: vector.last,
      };
      const ciphertext = sealFileChunk({ ...options, plaintext });
      if ('ciphertext' in vector) {
        expect(bytesToHex(ciphertext), vector.name).toBe(vector.ciphertext);
      } else {
        expect(
          createHash('sha512').update(ciphertext).digest('hex'),
          vector.name
        ).toBe(vector.ciphertextSha512);
      }
      expect(openFileChunk({ ...options, ciphertext }), vector.name).toEqual(
        plaintext
      );
    }
  });
});

describe('reticulum-e2e HMAC and HKDF against node:crypto', () => {
  it('agrees with createHmac for keys and messages of many lengths', () => {
    for (const keyLength of [0, 1, 32, 64, 127, 128, 129, 200, 300]) {
      for (const messageLength of [0, 1, 111, 112, 128, 1000]) {
        const key = new Uint8Array(randomBytes(keyLength));
        const message = new Uint8Array(randomBytes(messageLength));
        expect(bytesToHex(hmacSha512(key, message))).toBe(
          createHmac('sha512', key).update(message).digest('hex')
        );
      }
    }
  });

  it('agrees with hkdfSync for output lengths up to the RFC limit', () => {
    for (const length of [1, 32, 63, 64, 65, 200, 255 * 64]) {
      const ikm = new Uint8Array(randomBytes(32));
      const salt = new Uint8Array(randomBytes(19));
      const info = new Uint8Array(randomBytes(40));
      expect(bytesToHex(hkdfSha512(ikm, salt, info, length))).toBe(
        Buffer.from(hkdfSync('sha512', ikm, salt, info, length)).toString('hex')
      );
    }
    expect(() =>
      hkdfSha512(new Uint8Array(32), new Uint8Array(0), new Uint8Array(0), 0)
    ).toThrow(RangeError);
    expect(() =>
      hkdfSha512(
        new Uint8Array(32),
        new Uint8Array(0),
        new Uint8Array(0),
        255 * 64 + 1
      )
    ).toThrow(RangeError);
  });
});

describe('reticulum-e2e derivations', () => {
  it('uses the channel ID as Hub signs it', () => {
    const inputs: unknown[] = [
      undefined,
      null,
      42,
      '',
      ' ',
      'general',
      'GENERAL',
      '  Announcements ',
      'a',
      'ab',
      '-ab',
      'ab-',
      'a--b',
      'ch-0b9d7e8a-1c2d-4e3f-9a8b-7c6d5e4f3a2b',
      'x'.repeat(40),
      'x'.repeat(41),
      'qortal-land',
      'café',
      'tab\tname',
    ];
    for (const input of inputs) {
      expect(normalizeE2eChannelId(input), String(input)).toBe(
        normalizeReticulumChatChannelId(input)
      );
    }
    const base = { ...GROUP_INFO, scope: 'g' as const };
    expect(
      groupEventKey(GROUP_KEY, { ...base, channelId: '  General ' })
    ).toEqual(groupEventKey(GROUP_KEY, { ...base, channelId: undefined }));
    expect(groupEventKey(GROUP_KEY, { ...base, channelId: 'Ch-AB' })).toEqual(
      groupEventKey(GROUP_KEY, { ...base, channelId: 'ch-ab' })
    );
  });

  it('writes the group ID in decimal and refuses anything else', () => {
    const base = { ...GROUP_INFO, scope: 'g' as const };
    expect(groupEventKey(GROUP_KEY, { ...base, groupId: '1234' })).toEqual(
      groupEventKey(GROUP_KEY, { ...base, groupId: 1234 })
    );
    for (const groupId of [0, -1, 1.5, '007', '12a', '', 2 ** 53, NaN]) {
      expect(
        () => groupEventKey(GROUP_KEY, { ...base, groupId }),
        String(groupId)
      ).toThrow(TypeError);
    }
  });

  it('binds every info field', () => {
    const base: GroupEventInfo & { scope: 'g' | 'a' } = {
      ...GROUP_INFO,
      scope: 'g',
    };
    const reference = bytesToHex(groupEventKey(GROUP_KEY, base));
    const changes: Array<Partial<typeof base>> = [
      { groupId: 1235 },
      { channelId: 'other-channel' },
      { eventId: 'another-event' },
      { authorAddress: 'QTestAddressC' },
      { eventType: 'edit' },
      { scope: 'a' },
    ];
    for (const change of changes) {
      expect(
        bytesToHex(groupEventKey(GROUP_KEY, { ...base, ...change })),
        JSON.stringify(change)
      ).not.toBe(reference);
    }
    const dmReference = bytesToHex(dmEventKey(CONV_KEY, DM_INFO));
    for (const change of [
      { conversationId: 'c'.repeat(64) },
      { eventId: 'another-event' },
      { senderAddress: 'QTestAddressC' },
      { eventType: 'edit' },
    ]) {
      expect(
        bytesToHex(dmEventKey(CONV_KEY, { ...DM_INFO, ...change })),
        JSON.stringify(change)
      ).not.toBe(dmReference);
    }
  });

  it('keeps info fields from running into each other', () => {
    const base = { ...GROUP_INFO, scope: 'g' as const };
    expect(
      groupEventKey(GROUP_KEY, {
        ...base,
        eventId: 'ab',
        authorAddress: 'c',
      })
    ).not.toEqual(
      groupEventKey(GROUP_KEY, { ...base, eventId: 'a', authorAddress: 'bc' })
    );
  });

  it('refuses keys that are the wrong length or all zero, and empty fields', () => {
    const base = { ...GROUP_INFO, scope: 'g' as const };
    expect(() => groupEventKey(new Uint8Array(31), base)).toThrow(TypeError);
    expect(() => groupEventKey(new Uint8Array(32), base)).toThrow(TypeError);
    expect(() => conversationKey(new Uint8Array(32), 'conv')).toThrow(
      TypeError
    );
    expect(() => conversationKey(CONV_KEY, '')).toThrow(TypeError);
    expect(() => groupEventKey(GROUP_KEY, { ...base, eventId: '' })).toThrow(
      TypeError
    );
    expect(() =>
      groupEventKey(GROUP_KEY, { ...base, scope: 'd' as 'g' })
    ).toThrow(TypeError);
    expect(() => dmEventKey(CONV_KEY, { ...DM_INFO, eventType: '' })).toThrow(
      TypeError
    );
    expect(() => keyFingerprint(new Uint8Array(16))).toThrow(TypeError);
  });

  it('gives a different mention hash for each message', () => {
    const first = mentionKey(GROUP_KEY, { groupId: 1234, eventId: 'event-1' });
    const second = mentionKey(GROUP_KEY, { groupId: 1234, eventId: 'event-2' });
    const firstHash = keyedMentionHash(first, 'QTestAddressA');
    expect(firstHash).toMatch(/^[0-9a-f]{64}$/);
    expect(keyedMentionHash(second, 'QTestAddressA')).not.toBe(firstHash);
    expect(keyedMentionHash(first, 'QTestAddressB')).not.toBe(firstHash);
    expect(
      mentionKey(ADMIN_KEY, { groupId: 1234, eventId: 'event-1' })
    ).not.toEqual(first);
    // Not the readable hash main uses for plain events.
    expect(firstHash).not.toBe(
      createHash('sha256')
        .update('reticulum-chat-mention:QTestAddressA')
        .digest('hex')
    );
  });
});

describe('reticulum-e2e derivations against info lists written out', () => {
  // Each info list is written here as the JSON text the format names, and
  // the key is worked out with Node's own HKDF and HMAC, so a change to a
  // label, the field order or the encoding fails even if the vectors were
  // made again with the module.
  const hkdf = (ikm: Uint8Array, info: string) =>
    bytesToHex(
      new Uint8Array(hkdfSync('sha512', ikm, 'qortal-rchat-e2e-v1', info, 32))
    );

  it('derives the DM keys', () => {
    const shared = fromHex(vectors.dm.sharedSecret);
    const convKey = conversationKey(shared, 'conv-1');
    expect(bytesToHex(convKey)).toBe(
      hkdf(shared, '["rchat-dm-conv-v1","conv-1"]')
    );
    expect(
      bytesToHex(
        dmEventKey(convKey, {
          conversationId: 'conv-1',
          eventId: 'event-1',
          senderAddress: 'QSender',
          eventType: 'message',
        })
      )
    ).toBe(
      hkdf(
        convKey,
        '["rchat-dm-event-v1","conv-1","event-1","QSender","message"]'
      )
    );
    // The vectors, from the same written-out lists.
    const { dm } = vectors;
    expect(dm.conversationKey).toBe(
      hkdf(shared, `["rchat-dm-conv-v1","${dm.conversationId}"]`)
    );
    expect(dm.eventKey).toBe(
      hkdf(
        fromHex(dm.conversationKey),
        `["rchat-dm-event-v1","${dm.conversationId}","${dm.eventInfo.eventId}","${dm.eventInfo.senderAddress}","${dm.eventInfo.eventType}"]`
      )
    );
  });

  it('derives the group event keys', () => {
    const base = {
      groupId: 1234,
      eventId: 'event-1',
      authorAddress: 'QAuthor',
      eventType: 'message',
    };
    expect(
      bytesToHex(
        groupEventKey(GROUP_KEY, {
          ...base,
          channelId: '  Announcements ',
          scope: 'g',
        })
      )
    ).toBe(
      hkdf(
        GROUP_KEY,
        '["rchat-group-event-v1","1234","announcements","event-1","QAuthor","message","g"]'
      )
    );
    expect(
      bytesToHex(
        groupEventKey(ADMIN_KEY, {
          ...base,
          groupId: '1234',
          eventType: 'edit',
          scope: 'a',
        })
      )
    ).toBe(
      hkdf(
        ADMIN_KEY,
        '["rchat-group-event-v1","1234","general","event-1","QAuthor","edit","a"]'
      )
    );
    for (const vector of vectors.group.events) {
      const { info } = vector;
      expect(vector.eventKey, vector.name).toBe(
        hkdf(
          vector.key === 'group' ? GROUP_KEY : ADMIN_KEY,
          `["rchat-group-event-v1","${info.groupId}","${vector.signedChannelId}","${info.eventId}","${info.authorAddress}","${info.eventType}","${info.scope}"]`
        )
      );
    }
  });

  it('derives the mention key and hash', () => {
    const key = mentionKey(GROUP_KEY, { groupId: 1234, eventId: 'event-1' });
    expect(bytesToHex(key)).toBe(
      hkdf(GROUP_KEY, '["rchat-mention-v1","1234","event-1"]')
    );
    expect(keyedMentionHash(key, 'QMentioned')).toBe(
      createHmac('sha512', key).update('QMentioned').digest('hex').slice(0, 64)
    );
    const { mention } = vectors.group;
    expect(mention.mentionKey).toBe(
      hkdf(
        GROUP_KEY,
        `["rchat-mention-v1","${mention.groupId}","${mention.eventId}"]`
      )
    );
    expect(mention.hash).toBe(
      createHmac('sha512', fromHex(mention.mentionKey))
        .update(mention.address)
        .digest('hex')
        .slice(0, 64)
    );
  });

  it('writes info as JSON.stringify does: escapes, then UTF-8', () => {
    // é as UTF-8, then a quote, a backslash, a newline and U+0001 escaped.
    const eventId = 'é"\\\n\u0001';
    expect(
      bytesToHex(
        dmEventKey(CONV_KEY, {
          conversationId: 'conv-1',
          eventId,
          senderAddress: 'QSender',
          eventType: 'message',
        })
      )
    ).toBe(
      hkdf(
        CONV_KEY,
        String.raw`["rchat-dm-event-v1","conv-1","é\"\\\n\u0001","QSender","message"]`
      )
    );
  });
});

describe('reticulum-e2e envelope', () => {
  it('seals and opens DM, group and admin payloads', () => {
    const plaintext = PLAIN_GROUP_PAYLOAD + ' 👋 café';
    const dm = sealDm(plaintext);
    expect(JSON.parse(dm)).toMatchObject({
      e2e: 1,
      s: 'd',
      expiryDurationMs: 86400000,
    });
    expect(openPayload(dm, CONV_KEY, DM_INFO)).toEqual({ ok: true, plaintext });

    const group = sealGroup(plaintext, { expiresInMs: 2592000000 });
    expect(JSON.parse(group)).toMatchObject({
      s: 'g',
      kn: 3,
      kf: keyFingerprint(GROUP_KEY),
      expiresInMs: 2592000000,
    });
    expect(openPayload(group, GROUP_KEY, GROUP_INFO)).toEqual({
      ok: true,
      plaintext,
    });

    const admin = sealGroup(plaintext, {
      scope: 'a',
      key: ADMIN_KEY,
      keyNumber: 1,
    });
    expect(openPayload(admin, ADMIN_KEY, GROUP_INFO)).toEqual({
      ok: true,
      plaintext,
    });
    expect(openPayload('{"e2e":1,', GROUP_KEY, GROUP_INFO)).toEqual({
      ok: false,
      reason: 'not_envelope',
    });
  });

  it('writes one canonical form with the optional keys left out', () => {
    const dm = sealPayload({
      plaintext: '',
      scope: 'd',
      key: CONV_KEY,
      info: DM_INFO,
    });
    expect(Object.keys(JSON.parse(dm))).toEqual(['e2e', 's', 'n', 'c']);
    const group = sealGroup('x', {
      expiryDurationMs: 0,
      expiresInMs: 60000,
    });
    expect(Object.keys(JSON.parse(group))).toEqual([
      'e2e',
      's',
      'kn',
      'kf',
      'n',
      'c',
      'expiryDurationMs',
      'expiresInMs',
    ]);
    expect(group).not.toMatch(/\s/);
    expect(isE2eEnvelope(dm)).toBe(true);
    expect(isE2eEnvelope(group)).toBe(true);
  });

  it('uses a new nonce for every seal', () => {
    const first = parseE2eEnvelope(sealGroup('same'));
    const second = parseE2eEnvelope(sealGroup('same'));
    expect(first.n).not.toBe(second.n);
    expect(first.c).not.toBe(second.c);
  });

  it('fails to open when any byte of the nonce or the ciphertext changes', () => {
    const text = sealGroup('a short message');
    const envelope = parseE2eEnvelope(text);
    for (const field of ['n', 'c'] as const) {
      const bytes = new Uint8Array(Buffer.from(envelope[field], 'base64'));
      for (let i = 0; i < bytes.length; i += 1) {
        const changed = bytes.slice();
        changed[i] ^= 0x01;
        const tampered = withField(text, { [field]: bytesToBase64(changed) });
        expect(isE2eEnvelope(tampered), `${field}[${i}]`).toBe(true);
        expect(
          openPayload(tampered, GROUP_KEY, GROUP_INFO),
          `${field}[${i}]`
        ).toEqual({ ok: false, reason: 'failed' });
      }
    }
  });

  it('fails to open with another event ID, author, channel, type, group or scope', () => {
    const text = sealGroup('bound to its event');
    const others: Array<Partial<GroupEventInfo>> = [
      { eventId: 'another-event' },
      { authorAddress: 'QTestAddressC' },
      { channelId: 'other-channel' },
      { channelId: undefined },
      { eventType: 'edit' },
      { groupId: 1235 },
    ];
    for (const change of others) {
      expect(
        openPayload(text, GROUP_KEY, { ...GROUP_INFO, ...change }),
        JSON.stringify(change)
      ).toEqual({ ok: false, reason: 'failed' });
    }
    // The same key relabelled from the group key to the admin key.
    expect(
      openPayload(withField(text, { s: 'a' }), GROUP_KEY, GROUP_INFO)
    ).toEqual({ ok: false, reason: 'failed' });
    // The admin key where the group key was used.
    expect(openPayload(text, ADMIN_KEY, GROUP_INFO)).toEqual({
      ok: false,
      reason: 'key_mismatch',
    });
    expect(
      openPayload(
        withField(text, { kf: keyFingerprint(ADMIN_KEY) }),
        ADMIN_KEY,
        GROUP_INFO
      )
    ).toEqual({ ok: false, reason: 'failed' });

    const dm = sealDm('bound to its DM');
    for (const change of [
      { conversationId: 'c'.repeat(64) },
      { eventId: 'another-event' },
      { senderAddress: 'QTestAddressC' },
      { eventType: 'edit' },
    ]) {
      expect(
        openPayload(dm, CONV_KEY, { ...DM_INFO, ...change }),
        JSON.stringify(change)
      ).toEqual({ ok: false, reason: 'failed' });
    }
  });

  it('reports the wrong kind of info, a bad key, bad info and bad text', () => {
    const group = sealGroup('x');
    const dm = sealDm('x');
    expect(openPayload(group, GROUP_KEY, DM_INFO)).toEqual({
      ok: false,
      reason: 'wrong_kind',
    });
    expect(openPayload(dm, CONV_KEY, GROUP_INFO)).toEqual({
      ok: false,
      reason: 'wrong_kind',
    });
    expect(openPayload(dm, new Uint8Array(31), DM_INFO)).toEqual({
      ok: false,
      reason: 'bad_key',
    });
    expect(openPayload(dm, new Uint8Array(32), DM_INFO)).toEqual({
      ok: false,
      reason: 'bad_key',
    });
    expect(openPayload(dm, CONV_KEY, { ...DM_INFO, eventId: '' })).toEqual({
      ok: false,
      reason: 'bad_info',
    });
    expect(
      openPayload(group, GROUP_KEY, { ...GROUP_INFO, groupId: '007' })
    ).toEqual({ ok: false, reason: 'bad_info' });

    // Bytes that aren't UTF-8, sealed under the right key.
    const nonce = nacl.randomBytes(24);
    const notText = serializeE2eEnvelope({
      e2e: 1,
      s: 'd',
      n: bytesToBase64(nonce),
      c: bytesToBase64(
        nacl.secretbox(
          Uint8Array.of(0xff, 0xfe, 0x80),
          nonce,
          dmEventKey(CONV_KEY, DM_INFO)
        )
      ),
    });
    expect(openPayload(notText, CONV_KEY, DM_INFO)).toEqual({
      ok: false,
      reason: 'bad_plaintext',
    });
  });

  it('refuses to seal with missing or mismatched key details', () => {
    expect(() =>
      sealPayload({
        plaintext: 'x',
        scope: 'd',
        key: CONV_KEY,
        keyNumber: 1,
        info: DM_INFO,
      })
    ).toThrow(TypeError);
    expect(() => sealGroup('x', { keyNumber: undefined })).toThrow(TypeError);
    for (const keyNumber of [0, -1, 1.5, 1e9, 2 ** 53]) {
      expect(() => sealGroup('x', { keyNumber }), String(keyNumber)).toThrow(
        TypeError
      );
    }
    expect(() =>
      sealGroup('x', { keyFingerprint: keyFingerprint(ADMIN_KEY) })
    ).toThrow(TypeError);
    expect(
      isE2eEnvelope(
        sealGroup('x', { keyFingerprint: keyFingerprint(GROUP_KEY) })
      )
    ).toBe(true);
    expect(() =>
      sealGroup('x', { info: { ...GROUP_INFO, scope: 'a' } as GroupEventInfo })
    ).toThrow(TypeError);
    expect(() => sealGroup('x', { info: DM_INFO })).toThrow(TypeError);
    expect(() => sealGroup('x', { key: new Uint8Array(32) })).toThrow(
      TypeError
    );
    expect(() => sealGroup('x', { expiresInMs: NaN })).toThrow(TypeError);
    expect(() => sealGroup('x', { expiryDurationMs: Infinity })).toThrow(
      TypeError
    );
    expect(() => sealGroup('x', { scope: 'x' as 'g' })).toThrow(TypeError);
  });

  it('writes expiry fields only as whole, non-negative milliseconds', () => {
    for (const value of [-5, -1, 0.5, 60000.5, 1e21, 2 ** 53, '60000']) {
      for (const field of ['expiryDurationMs', 'expiresInMs'] as const) {
        const label = `${field} ${String(value)}`;
        expect(
          () => sealGroup('x', { [field]: value as number }),
          label
        ).toThrow(TypeError);
        expect(
          () =>
            envelopeBytes(1, {
              scope: 'g',
              keyNumber: 1,
              [field]: value,
            } as Parameters<typeof envelopeBytes>[1]),
          label
        ).toThrow(TypeError);
      }
    }
    const sealed = sealGroup('x', {
      expiryDurationMs: 0,
      expiresInMs: Number.MAX_SAFE_INTEGER,
    });
    expect(parseE2eEnvelope(sealed)).toMatchObject({
      expiryDurationMs: 0,
      expiresInMs: Number.MAX_SAFE_INTEGER,
    });
  });

  it('reports a long canonical ciphertext that does not open, without throwing', () => {
    // 4,800,000 base64 characters (3,600,000 bytes): past the length where a
    // regex that repeats a group of four runs out of stack.
    const long = withField(sealGroup('x'), { c: 'A'.repeat(4_800_000) });
    expect(parseE2eEnvelope(long)).not.toBeNull();
    expect(isE2eEnvelope(long)).toBe(true);
    expect(openPayload(long, GROUP_KEY, GROUP_INFO)).toEqual({
      ok: false,
      reason: 'failed',
    });
  }, 120_000);

  it('opens a payload of several MB that it sealed', () => {
    const plaintext = JSON.stringify({ messageText: 'y'.repeat(3_500_000) });
    expect(openPayload(sealGroup(plaintext), GROUP_KEY, GROUP_INFO)).toEqual({
      ok: true,
      plaintext,
    });
  }, 120_000);

  it('refuses text that UTF-8 would change, and keeps every other text', () => {
    for (const plaintext of [
      '{"messageText":"a\uD800b"}',
      'a\uDC00',
      '\uDBFF',
      '\uDC00\uD800',
    ]) {
      expect(() => sealGroup(plaintext), JSON.stringify(plaintext)).toThrow(
        TypeError
      );
    }
    for (const plaintext of [
      '👋 \uD83D\uDE00 é',
      '\u2028\u0000',
      '',
      '\uFEFF{"messageText":"a"}',
      '\uFEFF',
    ]) {
      expect(
        openPayload(sealGroup(plaintext), GROUP_KEY, GROUP_INFO),
        JSON.stringify(plaintext)
      ).toEqual({ ok: true, plaintext });
    }
    // A leading U+FEFF is part of the text, as Node's Buffer reads it.
    const withBom = '\uFEFF{"messageText":"a"}';
    const fields = parseE2eEnvelope(sealDm(withBom));
    const opened = nacl.secretbox.open(
      new Uint8Array(Buffer.from(fields.c, 'base64')),
      new Uint8Array(Buffer.from(fields.n, 'base64')),
      dmEventKey(CONV_KEY, DM_INFO)
    );
    expect(Buffer.from(opened).toString('utf8')).toBe(withBom);
  });
});

describe('reticulum-e2e isE2eEnvelope', () => {
  const valid = sealGroup('x', { expiresInMs: 60000 });
  const validDm = sealDm('x');
  const fields = parseE2eEnvelope(valid);

  it('is false for plain payloads and the delete marker', () => {
    const negatives: unknown[] = [
      PLAIN_GROUP_PAYLOAD,
      PLAIN_DM_PAYLOAD,
      JSON.stringify({
        message: '',
        type: 'delete',
        targetEventId: 'target',
        specialId: 'abc',
        version: 3,
      }),
      JSON.stringify({ deleted: true, eventId: 'event-1' }),
      JSON.stringify({
        deleted: true,
        eventId: 'event-1',
        deletedEventId: 'event-0',
      }),
      JSON.stringify({ messageText: '{"e2e":1,"s":"g"}' }),
      '',
      'hello',
      null,
      undefined,
      42,
      { e2e: 1 },
    ];
    for (const text of negatives) {
      expect(isE2eEnvelope(text), String(text)).toBe(false);
    }
  });

  it('is false for near-misses of a real envelope', () => {
    const { kn, kf, n, c } = fields;
    const nearMisses: Record<string, string> = {
      reordered: `{"e2e":1,"kn":${kn},"s":"g","kf":"${kf}","n":"${n}","c":"${c}","expiresInMs":60000}`,
      'nonce last': `{"e2e":1,"s":"g","kn":${kn},"kf":"${kf}","c":"${c}","n":"${n}","expiresInMs":60000}`,
      'space after colon': valid.replace('"s":"g"', '"s": "g"'),
      'space after comma': valid.replace(',"kn"', ', "kn"'),
      'leading space': ` ${valid}`,
      'trailing newline': `${valid}\n`,
      'extra key': valid.replace('}', ',"x":1}'),
      'duplicate key': valid.replace('"s":"g"', '"s":"a","s":"g"'),
      'escaped scope': valid.replace('"s":"g"', '"s":"\\u0067"'),
      'version 2': valid.replace('"e2e":1', '"e2e":2'),
      'version as text': valid.replace('"e2e":1', '"e2e":"1"'),
      'unknown scope': valid.replace('"s":"g"', '"s":"x"'),
      'key number as text': valid.replace(`"kn":${kn}`, `"kn":"${kn}"`),
      'key number with a fraction': valid.replace(`"kn":${kn}`, '"kn":1.5'),
      'key number written as 3.0': valid.replace(`"kn":${kn}`, '"kn":3.0'),
      'key number past safe integers': valid.replace(
        `"kn":${kn}`,
        '"kn":9007199254740993'
      ),
      'fingerprint in capitals': valid.replace(kf, kf.toUpperCase()),
      'short fingerprint': valid.replace(kf, kf.slice(1)),
      'no fingerprint': valid.replace(`"kf":"${kf}",`, ''),
      'no key number': valid.replace(`"kn":${kn},`, ''),
      'expiry as text': valid.replace(
        '"expiresInMs":60000',
        '"expiresInMs":"60000"'
      ),
      'expiry null': valid.replace('"expiresInMs":60000', '"expiresInMs":null'),
      'cut short': valid.slice(0, -1),
      'key number written as -0': valid.replace(`"kn":${kn}`, '"kn":-0'),
      'expiry in exponent form': valid.replace(
        '"expiresInMs":60000',
        '"expiresInMs":6e4'
      ),
      'a __proto__ key': valid.replace('}', ',"__proto__":{}}'),
    };
    for (const [name, text] of Object.entries(nearMisses)) {
      expect(isE2eEnvelope(text), name).toBe(false);
    }
  });

  it('is false for DM envelopes with group fields and bad base64', () => {
    const dm = parseE2eEnvelope(validDm);
    const nonce23 = bytesToBase64(new Uint8Array(23));
    const nonce25 = bytesToBase64(new Uint8Array(25));
    // 16 bytes with the unused bits of the last character set.
    const tag = bytesToBase64(new Uint8Array(16));
    const loose = `${tag.slice(0, -3)}B==`;
    const cases: Record<string, string> = {
      'DM with key number': serializeE2eEnvelope({ ...dm, kn: 1 }),
      'DM with fingerprint': serializeE2eEnvelope({
        ...dm,
        kf: '0123456789abcdef',
      }),
      '23-byte nonce': serializeE2eEnvelope({ ...dm, n: nonce23 }),
      '25-byte nonce': serializeE2eEnvelope({ ...dm, n: nonce25 }),
      'ciphertext shorter than its tag': serializeE2eEnvelope({
        ...dm,
        c: bytesToBase64(new Uint8Array(15)),
      }),
      'empty ciphertext': serializeE2eEnvelope({ ...dm, c: '' }),
      'URL-safe alphabet': serializeE2eEnvelope({
        ...dm,
        c: dm.c.replace(/[+/]/g, '-') + (/[+/]/.test(dm.c) ? '' : '-AAA'),
      }),
      'unpadded ciphertext': serializeE2eEnvelope({
        ...dm,
        c: bytesToBase64(new Uint8Array(17)).replace(/=+$/, ''),
      }),
      'ciphertext with loose bits': serializeE2eEnvelope({ ...dm, c: loose }),
      'padding inside the ciphertext': serializeE2eEnvelope({
        ...dm,
        c: `AA==${bytesToBase64(new Uint8Array(15))}`,
      }),
      'three padding characters': serializeE2eEnvelope({
        ...dm,
        c: `${'A'.repeat(21)}===`,
      }),
    };
    expect(Buffer.from(loose, 'base64')).toEqual(Buffer.alloc(16));
    for (const [name, text] of Object.entries(cases)) {
      expect(isE2eEnvelope(text), name).toBe(false);
    }
    expect(isE2eEnvelope(validDm)).toBe(true);
    expect(
      isE2eEnvelope(
        serializeE2eEnvelope({ ...dm, c: bytesToBase64(new Uint8Array(16)) })
      )
    ).toBe(true);
  });
});

describe('reticulum-e2e key list entries', () => {
  const key = bytesToBase64(GROUP_KEY);

  it('accepts key numbers 1 to 999999999 written without leading zeros', () => {
    for (const number of ['1', '7', '10', '999999999', 1, 42]) {
      expect(isValidGroupKeyNumber(number), String(number)).toBe(true);
      expect(validGroupKeyEntry(number, { messageKey: key })).toBe(true);
    }
    for (const number of [
      '007',
      '0',
      '-1',
      '1.5',
      ' 1',
      '1000000000',
      '9007199254740993',
      '',
      0,
      1.5,
      1e9,
      2 ** 53,
      null,
    ]) {
      expect(isValidGroupKeyNumber(number), String(number)).toBe(false);
      expect(
        validGroupKeyEntry(number, { messageKey: key }),
        String(number)
      ).toBe(false);
    }
  });

  it('accepts only a messageKey of exactly 32 bytes that are not all zero', () => {
    const cases: Array<[unknown, boolean]> = [
      [{ messageKey: key }, true],
      [{ messageKey: bytesToBase64(new Uint8Array(randomBytes(31))) }, false],
      [{ messageKey: bytesToBase64(new Uint8Array(randomBytes(33))) }, false],
      [{ messageKey: bytesToBase64(new Uint8Array(32)) }, false],
      [{ messageKey: key.replace(/=$/, '') }, true],
      [{ messageKey: `${key} ` }, true],
      [{ messageKey: '' }, false],
      [{ messageKey: 42 }, false],
      [{}, false],
      [null, false],
      ['text', false],
      [[key], false],
    ];
    for (const [entry, expected] of cases) {
      expect(validGroupKeyEntry('1', entry), JSON.stringify(entry)).toBe(
        expected
      );
    }
  });

  it('reads messageKey as Hub reads key files today, with atob', () => {
    const alphabet =
      'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
    const unpadded = key.replace(/=+$/, '');
    // The 43rd character carries 4 key bits and 2 unused ones.
    const looseBits = `${key.slice(0, 42)}${alphabet[alphabet.indexOf(key[42]) | 1]}=`;
    const readByAtob = [
      key,
      unpadded,
      key.replace(/(.{8})/g, '$1\n'),
      key.replace(/(.{4})/g, '$1\r\n'),
      ` ${key}\r\n`,
      `\t${unpadded}\f`,
      `${key.slice(0, 20)} ${key.slice(20)}`,
      looseBits,
    ];
    const refusedByAtob = [
      `${key}=`,
      `${unpadded}==`,
      `${unpadded}===`,
      `${key.slice(0, 10)}=${key.slice(10)}`,
      `-${key.slice(1)}`,
      `_${key.slice(1)}`,
      key.slice(0, 41),
      `${key.slice(0, 20)}\v${key.slice(20)}`,
      `${key.slice(0, 20)}\u00a0${key.slice(20)}`,
      `${key.slice(0, 20)}\u2003${key.slice(20)}`,
    ];
    const atobBytes = (text: string) => {
      try {
        return Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
      } catch {
        return null;
      }
    };
    for (const messageKey of readByAtob) {
      const label = JSON.stringify(messageKey);
      expect(atobBytes(messageKey), label).toEqual(GROUP_KEY);
      expect(groupKeyFromEntry({ messageKey }), label).toEqual(GROUP_KEY);
      expect(validGroupKeyEntry('1', { messageKey }), label).toBe(true);
    }
    for (const messageKey of refusedByAtob) {
      const label = JSON.stringify(messageKey);
      expect(atobBytes(messageKey), label).toBeNull();
      expect(groupKeyFromEntry({ messageKey }), label).toBeNull();
    }
    // atob reads these, but they aren't 32 bytes.
    for (const messageKey of [`${unpadded}A`, unpadded.slice(0, 42)]) {
      expect(atobBytes(messageKey)?.length).not.toBe(32);
      expect(groupKeyFromEntry({ messageKey })).toBeNull();
    }
    // Random keys, padded and not.
    for (let round = 0; round < 50; round += 1) {
      const bytes = new Uint8Array(randomBytes(32));
      const padded = bytesToBase64(bytes);
      for (const text of [padded, padded.replace(/=+$/, '')]) {
        expect(groupKeyFromEntry({ messageKey: text }), text).toEqual(bytes);
      }
    }
  });

  it('keeps valid entries whole and reports the others without their keys', () => {
    const oldEntry = { messageKey: key, nonce: 'bm9uY2Utb2YtMjAyNA==' };
    const newEntry = {
      messageKey: bytesToBase64(ADMIN_KEY),
      recipients: ['QTestAddressA', 'QTestAddressB'],
    };
    const onInvalid = vi.fn();
    const valid = validGroupKeyEntries(
      {
        '1': oldEntry,
        '2': newEntry,
        '007': { messageKey: key },
        '3': { messageKey: bytesToBase64(new Uint8Array(32)) },
      },
      onInvalid
    );
    expect(Object.keys(valid)).toEqual(['1', '2']);
    expect(valid['1']).toBe(oldEntry);
    expect(valid['1'].nonce).toBe('bm9uY2Utb2YtMjAyNA==');
    expect(valid['2']).toBe(newEntry);
    expect(valid['2'].recipients).toEqual(['QTestAddressA', 'QTestAddressB']);
    expect(onInvalid.mock.calls).toEqual([
      ['3', 'entry'],
      ['007', 'number'],
    ]);
    expect(validGroupKeyEntries(null, onInvalid)).toEqual({});
    expect(validGroupKeyEntries([{ messageKey: key }], onInvalid)).toEqual({});

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      validGroupKeyEntries({ '0': { messageKey: key } });
      expect(warn).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(warn.mock.calls)).not.toContain(key);
    } finally {
      warn.mockRestore();
    }
  });
});

describe('reticulum-e2e envelope size', () => {
  it('matches the sealed envelope for every scope and size', () => {
    const sizes = [0, 1, 2, 3, 4, 5, 100, 1000, 2000, 20000, 32 * 1024];
    const variants: Array<Parameters<typeof envelopeBytes>[1]> = [
      { scope: 'd' },
      { scope: 'd', expiryDurationMs: 86400000 },
      { scope: 'g', keyNumber: 3 },
      { scope: 'g', keyNumber: 999999999, expiresInMs: 2592000000 },
      { scope: 'a', keyNumber: 12, expiryDurationMs: 0, expiresInMs: 60000 },
    ];
    for (const size of sizes) {
      for (const fields of variants) {
        const plaintext =
          'é'.repeat(Math.floor(size / 2)) + 'x'.repeat(size % 2);
        expect(utf8(plaintext).length).toBe(size);
        const sealed =
          fields.scope === 'd'
            ? sealPayload({
                plaintext,
                scope: 'd',
                key: CONV_KEY,
                info: DM_INFO,
                expiryDurationMs: fields.expiryDurationMs,
              })
            : sealPayload({
                plaintext,
                scope: fields.scope,
                key: GROUP_KEY,
                keyNumber: fields.keyNumber,
                info: GROUP_INFO,
                expiryDurationMs: fields.expiryDurationMs,
                expiresInMs: fields.expiresInMs,
              });
        expect(
          envelopeBytes(size, fields),
          `${size} ${JSON.stringify(fields)}`
        ).toBe(Buffer.byteLength(sealed, 'utf8'));
      }
    }
  });

  it('refuses sizes and fields it cannot measure', () => {
    expect(() => envelopeBytes(-1, { scope: 'd' })).toThrow(RangeError);
    expect(() => envelopeBytes(1.5, { scope: 'd' })).toThrow(RangeError);
    expect(() => envelopeBytes(1, { scope: 'g' })).toThrow(TypeError);
    expect(() => envelopeBytes(1, { scope: 'x' as 'd' })).toThrow(TypeError);
  });
});

describe('reticulum-e2e file chunks', () => {
  const fileKey = new Uint8Array(randomBytes(32));
  const noncePrefix = new Uint8Array(randomBytes(16));

  function sealFile(file: Uint8Array): Uint8Array[] {
    const count = fileChunkCount(file.length);
    const chunks: Uint8Array[] = [];
    for (let index = 0; index < count; index += 1) {
      chunks.push(
        sealFileChunk({
          fileKey,
          noncePrefix,
          index,
          last: index === count - 1,
          plaintext: file.subarray(
            index * FILE_PLAIN_CHUNK,
            (index + 1) * FILE_PLAIN_CHUNK
          ),
        })
      );
    }
    return chunks;
  }

  /** Opens chunks the way a reader would: the final one is the last it has. */
  function openFile(chunks: Uint8Array[]): Uint8Array | null {
    const parts: Uint8Array[] = [];
    for (let index = 0; index < chunks.length; index += 1) {
      const part = openFileChunk({
        fileKey,
        noncePrefix,
        index,
        last: index === chunks.length - 1,
        ciphertext: chunks[index],
      });
      if (!part) return null;
      parts.push(part);
    }
    return Uint8Array.from(Buffer.concat(parts));
  }

  it('round-trips files of every shape', () => {
    for (const size of [
      0,
      1,
      FILE_PLAIN_CHUNK - 1,
      FILE_PLAIN_CHUNK,
      FILE_PLAIN_CHUNK + 1,
      FILE_PLAIN_CHUNK * 2 + 12345,
    ]) {
      const file = new Uint8Array(randomBytes(size));
      const chunks = sealFile(file);
      expect(chunks.length).toBe(fileChunkCount(size));
      expect(chunks.reduce((total, chunk) => total + chunk.length, 0)).toBe(
        encryptedFileSize(size)
      );
      chunks
        .slice(0, -1)
        .forEach((chunk) => expect(chunk.length).toBe(FILE_CIPHER_CHUNK));
      expect(openFile(chunks), String(size)).toEqual(file);
    }
    expect(FILE_CIPHER_CHUNK).toBe(65536);
    expect(fileChunkCount(0)).toBe(1);
    expect(encryptedFileSize(0)).toBe(E2E_BOX_OVERHEAD_BYTES);
    expect(fileChunkCount(FILE_PLAIN_CHUNK * 16)).toBe(16);
    expect(encryptedFileSize(FILE_PLAIN_CHUNK * 16)).toBe(1024 * 1024);
  });

  it('fails to open a file cut short at a chunk boundary', () => {
    const file = new Uint8Array(randomBytes(FILE_PLAIN_CHUNK * 2 + 10));
    const chunks = sealFile(file);
    expect(openFile(chunks.slice(0, 2))).toBeNull();
    expect(openFile(chunks.slice(0, 1))).toBeNull();
    expect(
      openFileChunk({
        fileKey,
        noncePrefix,
        index: 1,
        last: true,
        ciphertext: chunks[1],
      })
    ).toBeNull();
  });

  it('fails to open chunks in the wrong order or at the wrong place', () => {
    const file = new Uint8Array(randomBytes(FILE_PLAIN_CHUNK * 3));
    const chunks = sealFile(file);
    expect(openFile([chunks[1], chunks[0], chunks[2]])).toBeNull();
    expect(openFile([chunks[0], chunks[0], chunks[2]])).toBeNull();
    expect(
      openFileChunk({
        fileKey,
        noncePrefix,
        index: 2,
        last: false,
        ciphertext: chunks[1],
      })
    ).toBeNull();
    // Another file's prefix or key.
    expect(
      openFileChunk({
        fileKey,
        noncePrefix: new Uint8Array(randomBytes(16)),
        index: 0,
        last: false,
        ciphertext: chunks[0],
      })
    ).toBeNull();
    expect(
      openFileChunk({
        fileKey: new Uint8Array(randomBytes(32)),
        noncePrefix,
        index: 0,
        last: false,
        ciphertext: chunks[0],
      })
    ).toBeNull();
    const changed = chunks[0].slice();
    changed[100] ^= 1;
    expect(
      openFileChunk({
        fileKey,
        noncePrefix,
        index: 0,
        last: false,
        ciphertext: changed,
      })
    ).toBeNull();
  });

  it('checks chunk sizes and never throws when opening', () => {
    expect(() =>
      sealFileChunk({
        fileKey,
        noncePrefix,
        index: 0,
        last: false,
        plaintext: new Uint8Array(10),
      })
    ).toThrow(RangeError);
    expect(() =>
      sealFileChunk({
        fileKey,
        noncePrefix,
        index: 0,
        last: true,
        plaintext: new Uint8Array(FILE_PLAIN_CHUNK + 1),
      })
    ).toThrow(RangeError);
    expect(() =>
      sealFileChunk({
        fileKey: new Uint8Array(31),
        noncePrefix,
        index: 0,
        last: true,
        plaintext: new Uint8Array(1),
      })
    ).toThrow(TypeError);
    expect(() => fileChunkNonce(noncePrefix, -1, false)).toThrow(RangeError);
    expect(() => fileChunkNonce(noncePrefix, 1.5, false)).toThrow(RangeError);
    expect(() => fileChunkNonce(new Uint8Array(15), 0, false)).toThrow(
      TypeError
    );
    const short = sealFileChunk({
      fileKey,
      noncePrefix,
      index: 0,
      last: true,
      plaintext: new Uint8Array(10),
    });
    for (const options of [
      { fileKey: new Uint8Array(31), noncePrefix, index: 0 },
      { fileKey, noncePrefix: new Uint8Array(15), index: 0 },
      { fileKey, noncePrefix, index: -1 },
      { fileKey, noncePrefix, index: Number.NaN },
    ]) {
      expect(
        openFileChunk({ ...options, last: true, ciphertext: short })
      ).toBeNull();
    }
    // A short chunk can only be the last one, even when it was sealed with
    // a chunk nonce that isn't the last one's.
    expect(
      openFileChunk({
        fileKey,
        noncePrefix,
        index: 0,
        last: false,
        ciphertext: short,
      })
    ).toBeNull();
    const shortMiddle = nacl.secretbox(
      new Uint8Array(10),
      fileChunkNonce(noncePrefix, 0, false),
      fileKey
    );
    expect(
      openFileChunk({
        fileKey,
        noncePrefix,
        index: 0,
        last: false,
        ciphertext: shortMiddle,
      })
    ).toBeNull();
    // Likewise a last chunk longer than a full one.
    const longLast = nacl.secretbox(
      new Uint8Array(FILE_PLAIN_CHUNK + 1),
      fileChunkNonce(noncePrefix, 0, true),
      fileKey
    );
    expect(
      openFileChunk({
        fileKey,
        noncePrefix,
        index: 0,
        last: true,
        ciphertext: longLast,
      })
    ).toBeNull();
    expect(
      openFileChunk({
        fileKey,
        noncePrefix,
        index: 0,
        last: true,
        ciphertext: new Uint8Array(15),
      })
    ).toBeNull();
  });
});
