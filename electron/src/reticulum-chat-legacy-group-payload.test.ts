/**
 * Older private-group payloads (`encryptSingle`, before 5673f3ca), opened in
 * main. The payloads come from Hub's own `encryptSingle` where it still
 * writes the shape, and are checked against Hub's own `decryptSingle` where
 * it doesn't (the string shapes), so the reader here follows the real format.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import nacl from 'tweetnacl';
import {
  decryptSingle,
  encryptSingle,
} from '../../src/qdn/encryption/group-encryption';
import {
  isLegacyGroupPayload,
  LEGACY_GROUP_PAYLOAD_MAX_CHARS,
  legacyGroupPayloadKeyNumber,
  openLegacyGroupPayload,
  parseLegacyGroupPayload,
  type LegacyGroupKey,
} from './reticulum-chat-legacy-group-payload';
import {
  bytesToBase64,
  forgivingBase64ToBytes,
  sealPayload,
} from './reticulum-e2e';

// The real decoder, watched: the shape test's work is counted by its calls.
vi.mock('./reticulum-e2e', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./reticulum-e2e')>();
  return {
    ...actual,
    forgivingBase64ToBytes: vi.fn(actual.forgivingBase64ToBytes),
  };
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.mocked(forgivingBase64ToBytes).mockClear();
});

const MESSAGE = { message: '<p>older private message</p>', version: 3 };
const MESSAGE_JSON = JSON.stringify(MESSAGE);

function randomBytes(length: number): Uint8Array {
  return nacl.randomBytes(length);
}

function utf8Base64(text: string): string {
  return bytesToBase64(new TextEncoder().encode(text));
}

function entry(key: Uint8Array, nonce?: Uint8Array) {
  return {
    messageKey: bytesToBase64(key),
    ...(nonce ? { nonce: bytesToBase64(nonce) } : {}),
  };
}

function storeKey(
  keyNumber: number,
  key: Uint8Array,
  nonce?: Uint8Array
): LegacyGroupKey {
  return {
    keyNumber,
    key,
    ...(nonce ? { nonce: bytesToBase64(nonce) } : {}),
  };
}

/** What `decryptSingle` gives back for a Reticulum payload (no outer base64). */
async function legacyRead(
  payload: string,
  secretKeyObject: Record<string, unknown>,
  skipDecodeBase64 = true
): Promise<string> {
  const opened = await decryptSingle({
    data64: payload,
    secretKeyObject,
    skipDecodeBase64,
  });
  return new TextDecoder().decode(
    Uint8Array.from(atob(opened), (c) => c.charCodeAt(0))
  );
}

/** The `001` and no-type shapes, which `encryptSingle` no longer writes. */
function stringShapePayload(
  keyNumber: number,
  key: Uint8Array,
  typeNumber: string | null,
  nonce = randomBytes(24)
): string {
  const box = nacl.secretbox(
    new Uint8Array(new TextEncoder().encode(MESSAGE_JSON)),
    nonce,
    key
  );
  const inner =
    String(keyNumber).padStart(10, '0') +
    (typeNumber ?? '') +
    bytesToBase64(nonce) +
    bytesToBase64(box);
  return btoa(inner);
}

describe('older private-group payloads', () => {
  it("opens encryptSingle's byte shape, for the type numbers chat used", async () => {
    const key = randomBytes(32);
    // 2: messages (the default); 102: reactions.
    for (const typeNumber of [2, 102]) {
      const secretKeyObject = { 3: entry(key) };
      const payload = await encryptSingle({
        data64: utf8Base64(MESSAGE_JSON),
        secretKeyObject,
        typeNumber,
      });
      expect(parseLegacyGroupPayload(payload)?.keyNumber).toBe(3);
      expect(openLegacyGroupPayload(payload, [storeKey(3, key)])).toBe(
        MESSAGE_JSON
      );
      expect(await legacyRead(payload, secretKeyObject)).toBe(MESSAGE_JSON);
    }
  });

  it('reads type 001 as decryptSingle does: as the string shape', async () => {
    // encryptSingle with type number 1 writes bytes, which decryptSingle reads
    // as the string shape and can't open; chat never wrote type 1.
    const key = randomBytes(32);
    const secretKeyObject = { 3: entry(key) };
    const payload = await encryptSingle({
      data64: utf8Base64(MESSAGE_JSON),
      secretKeyObject,
      typeNumber: 1,
    });
    await expect(legacyRead(payload, secretKeyObject)).rejects.toThrow();
    expect(openLegacyGroupPayload(payload, [storeKey(3, key)])).toBeNull();
  });

  it("opens a 2024 entry's payload with the entry's own nonce", async () => {
    const key = randomBytes(32);
    const nonce = randomBytes(24);
    const secretKeyObject = { 7: entry(key, nonce) };
    const payload = await encryptSingle({
      data64: utf8Base64(MESSAGE_JSON),
      secretKeyObject,
    });
    expect(await legacyRead(payload, secretKeyObject)).toBe(MESSAGE_JSON);
    expect(openLegacyGroupPayload(payload, [storeKey(7, key, nonce)])).toBe(
      MESSAGE_JSON
    );
    // Without the entry's nonce nothing opens it.
    expect(openLegacyGroupPayload(payload, [storeKey(7, key)])).toBeNull();
  });

  it('opens the string shapes decryptSingle reads (type 001, no type)', async () => {
    const key = randomBytes(32);
    const secretKeyObject = { 5: entry(key) };
    for (const typeNumber of ['001', null]) {
      // A no-type payload whose nonce's base64 starts with three digits reads
      // as typed (the next test), so this nonce's first character is a letter.
      const nonce = randomBytes(24);
      nonce[0] &= 0x7f;
      const payload = stringShapePayload(5, key, typeNumber, nonce);
      expect(await legacyRead(payload, secretKeyObject)).toBe(MESSAGE_JSON);
      expect(openLegacyGroupPayload(payload, [storeKey(5, key)])).toBe(
        MESSAGE_JSON
      );
    }
  });

  it('reads a no-type payload whose nonce starts with three digits as decryptSingle does', async () => {
    const key = randomBytes(32);
    // base64 of these bytes starts with three digits other than 001, so
    // decryptSingle takes them for a type number and reads bytes.
    let nonce = randomBytes(24);
    while (!/^(?!001)\d{3}/.test(bytesToBase64(nonce))) {
      nonce = randomBytes(24);
    }
    const payload = stringShapePayload(4, key, null, nonce);
    await expect(legacyRead(payload, { 4: entry(key) })).rejects.toThrow();
    expect(openLegacyGroupPayload(payload, [storeKey(4, key)])).toBeNull();
  });

  it('opens a payload base64-encoded once more, as decryptSingle reads it by default', async () => {
    const key = randomBytes(32);
    const secretKeyObject = { 2: entry(key) };
    const inner = await encryptSingle({
      data64: utf8Base64(MESSAGE_JSON),
      secretKeyObject,
    });
    const payload = btoa(inner);
    expect(await legacyRead(payload, secretKeyObject, false)).toBe(
      MESSAGE_JSON
    );
    expect(openLegacyGroupPayload(payload, [storeKey(2, key)])).toBe(
      MESSAGE_JSON
    );
  });

  it('tries every key with the named number first, then the rest', async () => {
    const right = randomBytes(32);
    const payload = await encryptSingle({
      data64: utf8Base64(MESSAGE_JSON),
      secretKeyObject: { 6: entry(right) },
    });
    // Two keys share number 6 after two admins published at once.
    expect(
      openLegacyGroupPayload(payload, [
        storeKey(6, randomBytes(32)),
        storeKey(9, randomBytes(32)),
        storeKey(6, right),
      ])
    ).toBe(MESSAGE_JSON);
    // The entry was renumbered (collision rule): still found among the rest.
    expect(
      openLegacyGroupPayload(payload, [
        storeKey(6, randomBytes(32)),
        storeKey(8, right),
      ])
    ).toBe(MESSAGE_JSON);
  });

  it('opens nothing with keys that are not the one', async () => {
    const payload = await encryptSingle({
      data64: utf8Base64(MESSAGE_JSON),
      secretKeyObject: { 1: entry(randomBytes(32)) },
    });
    expect(
      openLegacyGroupPayload(payload, [
        storeKey(1, randomBytes(32)),
        storeKey(2, randomBytes(32), randomBytes(24)),
      ])
    ).toBeNull();
    expect(openLegacyGroupPayload(payload, [])).toBeNull();
  });

  it('never takes plain payloads, envelopes or other text for one', () => {
    const key = randomBytes(32);
    const envelope = sealPayload({
      plaintext: MESSAGE_JSON,
      scope: 'g',
      key,
      keyNumber: 1,
      info: {
        groupId: 1,
        channelId: 'general',
        eventId: 'e1',
        authorAddress: 'Qauthor',
        eventType: 'message',
      },
    });
    for (const text of [
      MESSAGE_JSON,
      envelope,
      '{"messageText":"hi","version":3}',
      'hello',
      '',
      // Base64, but no key number in front.
      btoa('x'.repeat(80)),
      // Key number 0 is no key list number.
      btoa('0000000000' + bytesToBase64(randomBytes(40))),
      // Digits, but nothing that could be a box.
      btoa('0000000003'),
      undefined,
      42,
    ]) {
      expect(isLegacyGroupPayload(text)).toBe(false);
      expect(openLegacyGroupPayload(text, [storeKey(1, key)])).toBeNull();
    }
  });
});

/**
 * A payload of the 001 shape whose bytes also read as the byte shape, the
 * no-type shape and a 2024 entry's shape: the most boxes one payload can
 * hold, so the most work a member can ask of every other member's Hub.
 */
function everyShapePayload(keyNumber: number, plaintextLength: number) {
  // A box whose base64 has no padding keeps every string reading valid.
  let length = plaintextLength;
  while ((length + 16) % 3 !== 0) length += 1;
  const box = nacl.secretbox(
    randomBytes(length),
    randomBytes(24),
    randomBytes(32)
  );
  return btoa(
    String(keyNumber).padStart(10, '0') +
      '001' +
      bytesToBase64(randomBytes(24)) +
      bytesToBase64(box)
  );
}

describe('older private-group payloads: what reading them costs', () => {
  it('tries each key once, and an entry with its own nonce twice', () => {
    const payload = everyShapePayload(5, 3_000);
    const open = vi.spyOn(nacl.secretbox, 'open');
    const keys = [1, 2, 3, 4, 5, 6].map((n) => storeKey(n, randomBytes(32)));
    expect(openLegacyGroupPayload(payload, keys)).toBeNull();
    expect(open).toHaveBeenCalledTimes(keys.length);
    open.mockClear();
    const withNonces = keys.map((key) => ({
      ...key,
      nonce: bytesToBase64(randomBytes(24)),
    }));
    expect(openLegacyGroupPayload(payload, withNonces)).toBeNull();
    expect(open).toHaveBeenCalledTimes(2 * keys.length);
  });

  it('reads nothing longer than any older chat payload was', async () => {
    const key = randomBytes(32);
    const secretKeyObject = { 2: entry(key) };
    const sealedOf = (characters: number) =>
      encryptSingle({
        data64: utf8Base64(
          JSON.stringify({ message: 'x'.repeat(characters), version: 3 })
        ),
        secretKeyObject,
      });
    // Nine times the 4,000 characters Hub let a private message hold.
    const large = await sealedOf(36_000);
    expect(large.length).toBeLessThanOrEqual(LEGACY_GROUP_PAYLOAD_MAX_CHARS);
    expect(isLegacyGroupPayload(large)).toBe(true);
    expect(openLegacyGroupPayload(large, [storeKey(2, key)])).toContain(
      '"version":3'
    );
    const tooLarge = await sealedOf(60_000);
    expect(tooLarge.length).toBeGreaterThan(LEGACY_GROUP_PAYLOAD_MAX_CHARS);
    expect(parseLegacyGroupPayload(tooLarge)).toBeNull();
    expect(isLegacyGroupPayload(tooLarge)).toBe(false);
    expect(openLegacyGroupPayload(tooLarge, [storeKey(2, key)])).toBeNull();
  });

  it('decodes a payload once for the shape test, however often it is asked', () => {
    const payload = everyShapePayload(7, 2_000);
    const decode = vi.mocked(forgivingBase64ToBytes);
    decode.mockClear();
    expect(isLegacyGroupPayload(payload)).toBe(true);
    const firstCalls = decode.mock.calls.length;
    expect(firstCalls).toBeGreaterThan(0);
    for (let i = 0; i < 5; i += 1) {
      expect(isLegacyGroupPayload(payload)).toBe(true);
      // An equal string from elsewhere (another copy of the event).
      expect(isLegacyGroupPayload(payload.slice(0))).toBe(true);
    }
    expect(decode.mock.calls.length).toBe(firstCalls);
    // Plain JSON never gets as far as the decoder.
    decode.mockClear();
    expect(isLegacyGroupPayload(MESSAGE_JSON)).toBe(false);
    expect(decode).not.toHaveBeenCalled();
  });

  it('names the key number an older payload asks for', async () => {
    const payload = await encryptSingle({
      data64: utf8Base64(MESSAGE_JSON),
      secretKeyObject: { 12: entry(randomBytes(32)) },
    });
    expect(legacyGroupPayloadKeyNumber(payload)).toBe(12);
    expect(legacyGroupPayloadKeyNumber(MESSAGE_JSON)).toBeNull();
  });
});
