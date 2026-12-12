/**
 * Older private-group payloads: the `encryptSingle` format Hub wrote for
 * private groups' Reticulum chat before 5673f3ca (June 2026), and still
 * writes for Q-App group data. Reading only: nothing writes this format here.
 *
 * The payload names its key number in its first ten digits. Its other parts
 * come in the shapes `decryptSingle` (src/qdn/encryption/group-encryption.ts)
 * reads:
 *
 * - a 2024 key entry's fixed `nonce`, the rest base64 of the box;
 * - three digits of type number, then the nonce and box as bytes;
 * - type number `001`, then the nonce and box each as base64;
 * - no type number, then the nonce and box each as base64.
 *
 * `decryptSingle` picks one shape by the entry and the three characters after
 * the number. Here each key gets the same pick: the entry's own nonce when it
 * has one, and the shape the three characters name, so an entry with a nonce
 * is tried with and without it (secretbox's authenticator tells which one is
 * right). Every key with the named number is tried first, then the rest (an
 * older entry renumbered after a collision keeps its key).
 *
 * Each try is a full pass over the box, on main's thread: so a key costs at
 * most two passes, and nothing longer than LEGACY_GROUP_PAYLOAD_MAX_CHARS is
 * read.
 *
 * Imported by main and by the renderer (`isLegacyGroupPayload`), so it uses
 * only tweetnacl and plain JavaScript, like reticulum-e2e.ts.
 */

import nacl from 'tweetnacl';
import {
  E2E_BOX_OVERHEAD_BYTES,
  E2E_KEY_BYTES,
  E2E_NONCE_BYTES,
  forgivingBase64ToBytes,
  isValidGroupKeyNumber,
} from './reticulum-e2e';

/** Digits of the key number at the start of every older payload. */
const KEY_NUMBER_DIGITS = 10;
const TYPE_NUMBER_DIGITS = 3;
/** The nonce as base64 in the string shapes. */
const NONCE_BASE64_CHARS = 32;
/**
 * The shortest shape: ten digits and an empty box as base64 (24 characters),
 * all base64-encoded once more: 48 characters.
 */
const MIN_PAYLOAD_CHARS =
  4 *
  Math.ceil(
    (KEY_NUMBER_DIGITS + 4 * Math.ceil(E2E_BOX_OVERHEAD_BYTES / 3)) / 3
  );
/**
 * Nothing longer is read as an older payload (it stays plain, as on Hubs
 * without this reader). Hub capped a private message's sealed text at 4,000
 * characters (`MAX_SIZE_MESSAGE`) and sent its images as separate resources,
 * so no older chat payload came near this; a longer one could only be made
 * to cost every member's Hub a pass per key.
 */
export const LEGACY_GROUP_PAYLOAD_MAX_CHARS = 64 * 1024;
/** How many shape answers `isLegacyGroupPayload` remembers, and their size. */
const SHAPE_MEMO_MAX_ENTRIES = 512;
const SHAPE_MEMO_MAX_CHARS = 1_000_000;
const DIGITS = /^\d+$/;
const FIRST_CHAR = /^[A-Za-z0-9+/]/;

/** A nonce and box to try with each key. */
type LegacyBox = { nonce: Uint8Array; box: Uint8Array };

/** One reading of the payload: the named key number and its boxes. */
type LegacyLayer = {
  keyNumber: number;
  /**
   * The box whose nonce is in the payload, in the shape `decryptSingle`
   * reads for an entry without a nonce (picked by the three characters after
   * the number), or null when the payload holds no such box.
   */
  box: LegacyBox | null;
  /** The box when the nonce is the key entry's own (2024 entries). */
  entryNonceBox: Uint8Array | null;
};

export type LegacyGroupPayload = {
  /** The key number the payload names. */
  keyNumber: number;
  layers: LegacyLayer[];
};

/** A key that may open older payloads: its number, bytes and entry nonce. */
export type LegacyGroupKey = {
  keyNumber: number;
  key: Uint8Array;
  /** A 2024 entry's fixed nonce, as the key file holds it (base64). */
  nonce?: string;
};

function latin1(bytes: Uint8Array, start = 0, end = bytes.length): string {
  let out = '';
  for (let i = start; i < end; i += 1) out += String.fromCharCode(bytes[i]);
  return out;
}

function isBox(bytes: Uint8Array | null): bytes is Uint8Array {
  return !!bytes && bytes.length >= E2E_BOX_OVERHEAD_BYTES;
}

function isNonce(bytes: Uint8Array | null): bytes is Uint8Array {
  return !!bytes && bytes.length === E2E_NONCE_BYTES;
}

/**
 * The boxes one decoded reading (`decodeForNumber`) can hold: the one
 * `decryptSingle` picks for an entry without a nonce, and the one for an
 * entry with its own nonce.
 */
function layerFrom(inner: Uint8Array): LegacyLayer | null {
  if (inner.length < KEY_NUMBER_DIGITS) return null;
  const keyText = latin1(inner, 0, KEY_NUMBER_DIGITS);
  if (!DIGITS.test(keyText)) return null;
  const keyNumber = parseInt(keyText, 10);
  if (!isValidGroupKeyNumber(keyNumber)) return null;
  const text = latin1(inner);
  let box: LegacyBox | null = null;
  const typeText = text.slice(
    KEY_NUMBER_DIGITS,
    KEY_NUMBER_DIGITS + TYPE_NUMBER_DIGITS
  );
  if (typeText.length === TYPE_NUMBER_DIGITS && DIGITS.test(typeText)) {
    const start = KEY_NUMBER_DIGITS + TYPE_NUMBER_DIGITS;
    if (typeText === '001') {
      // Type 001: the nonce and box as base64.
      const nonce = forgivingBase64ToBytes(
        text.slice(start, start + NONCE_BASE64_CHARS)
      );
      const sealed = forgivingBase64ToBytes(
        text.slice(start + NONCE_BASE64_CHARS)
      );
      if (isNonce(nonce) && isBox(sealed)) box = { nonce, box: sealed };
    } else {
      // Any other type number: digits, type, nonce, box, as bytes.
      const nonce = inner.slice(start, start + E2E_NONCE_BYTES);
      const sealed = inner.slice(start + E2E_NONCE_BYTES);
      if (isNonce(nonce) && isBox(sealed)) box = { nonce, box: sealed };
    }
  } else {
    // No type number: the nonce and box as base64 right after the digits.
    const nonce = forgivingBase64ToBytes(
      text.slice(KEY_NUMBER_DIGITS, KEY_NUMBER_DIGITS + NONCE_BASE64_CHARS)
    );
    const sealed = forgivingBase64ToBytes(
      text.slice(KEY_NUMBER_DIGITS + NONCE_BASE64_CHARS)
    );
    if (isNonce(nonce) && isBox(sealed)) box = { nonce, box: sealed };
  }
  // A 2024 entry's own nonce: the rest is the box as base64.
  const entryNonceBox = forgivingBase64ToBytes(text.slice(KEY_NUMBER_DIGITS));
  const withEntryNonce = isBox(entryNonceBox) ? entryNonceBox : null;
  if (!box && !withEntryNonce) return null;
  return { keyNumber, box, entryNonceBox: withEntryNonce };
}

/**
 * The payload's readings when it is an older private-group payload, null for
 * anything else (plain JSON payloads, envelopes, other text).
 *
 * Read as `encryptSingle`'s output, and as that output base64-encoded once
 * more (`decryptSingle`'s default), as the two may meet in older data.
 */
export function parseLegacyGroupPayload(
  payload: unknown
): LegacyGroupPayload | null {
  if (
    typeof payload !== 'string' ||
    payload.length < MIN_PAYLOAD_CHARS ||
    payload.length > LEGACY_GROUP_PAYLOAD_MAX_CHARS ||
    !FIRST_CHAR.test(payload)
  ) {
    return null;
  }
  const outer = forgivingBase64ToBytes(payload);
  if (!outer) return null;
  const layers: LegacyLayer[] = [];
  const direct = layerFrom(outer);
  if (direct) layers.push(direct);
  const inner = forgivingBase64ToBytes(latin1(outer));
  const wrapped = inner ? layerFrom(inner) : null;
  if (wrapped) layers.push(wrapped);
  if (layers.length === 0) return null;
  return { keyNumber: layers[0].keyNumber, layers };
}

const shapeMemo = new Map<string, boolean>();
let shapeMemoChars = 0;

/**
 * Whether `payload` is an older private-group payload (no key needed). The
 * answer for a payload that needs decoding is remembered (a bounded set of
 * recent payloads), since the renderer asks for every copy of every event.
 */
export function isLegacyGroupPayload(payload: unknown): boolean {
  if (
    typeof payload !== 'string' ||
    payload.length < MIN_PAYLOAD_CHARS ||
    payload.length > LEGACY_GROUP_PAYLOAD_MAX_CHARS ||
    !FIRST_CHAR.test(payload)
  ) {
    return false;
  }
  const known = shapeMemo.get(payload);
  if (known !== undefined) return known;
  const answer = parseLegacyGroupPayload(payload) !== null;
  shapeMemo.set(payload, answer);
  shapeMemoChars += payload.length;
  while (
    shapeMemo.size > SHAPE_MEMO_MAX_ENTRIES ||
    shapeMemoChars > SHAPE_MEMO_MAX_CHARS
  ) {
    const oldest = shapeMemo.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    shapeMemo.delete(oldest);
    shapeMemoChars -= oldest.length;
  }
  return answer;
}

/**
 * The highest key number an older private-group payload names (one per
 * reading), or null for anything else.
 */
export function legacyGroupPayloadKeyNumber(payload: unknown): number | null {
  const parsed = parseLegacyGroupPayload(payload);
  if (!parsed) return null;
  return Math.max(...parsed.layers.map((layer) => layer.keyNumber));
}

function openWith(layer: LegacyLayer, key: LegacyGroupKey): Uint8Array | null {
  if (!(key.key instanceof Uint8Array) || key.key.length !== E2E_KEY_BYTES) {
    return null;
  }
  if (layer.entryNonceBox && typeof key.nonce === 'string') {
    const entryNonce = forgivingBase64ToBytes(key.nonce);
    if (isNonce(entryNonce)) {
      const opened = nacl.secretbox.open(
        layer.entryNonceBox,
        entryNonce,
        key.key
      );
      if (opened) return opened;
    }
  }
  if (!layer.box) return null;
  return nacl.secretbox.open(layer.box.box, layer.box.nonce, key.key) || null;
}

/**
 * Opens an older private-group payload with `keys`: every key with the number
 * it names first, then the rest. The opened text (the message's JSON, decoded
 * as the legacy readers decode it), or null when no key opens it.
 */
export function openLegacyGroupPayload(
  payload: unknown,
  keys: readonly LegacyGroupKey[]
): string | null {
  const parsed = parseLegacyGroupPayload(payload);
  return parsed ? openParsedLegacyGroupPayload(parsed, keys) : null;
}

/** As openLegacyGroupPayload, for a payload parseLegacyGroupPayload read. */
export function openParsedLegacyGroupPayload(
  parsed: LegacyGroupPayload,
  keys: readonly LegacyGroupKey[]
): string | null {
  if (!parsed || !Array.isArray(keys) || keys.length === 0) return null;
  for (const layer of parsed.layers) {
    const ordered = [
      ...keys.filter((key) => key?.keyNumber === layer.keyNumber),
      ...keys.filter((key) => key?.keyNumber !== layer.keyNumber),
    ];
    for (const key of ordered) {
      if (!key) continue;
      const opened = openWith(layer, key);
      if (!opened) continue;
      const text = new TextDecoder().decode(opened);
      opened.fill(0);
      return text;
    }
  }
  return null;
}
