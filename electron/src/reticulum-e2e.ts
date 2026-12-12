/**
 * End-to-end encryption for Reticulum Q-Chat: key derivations, the payload
 * envelope and file chunks.
 *
 * Imported by the Electron main process and by the renderer, so it uses only
 * tweetnacl (both sides have it) and plain JavaScript: no Node or browser
 * APIs beyond TextEncoder and TextDecoder. HMAC and HKDF are built on
 * tweetnacl's SHA-512 (`nacl.hash`). The formats are described in
 * docs/qchat-encryption.md, and reticulum-e2e.vectors.json holds fixed test
 * vectors for other clients.
 */

import nacl from 'tweetnacl';

export const E2E_FORMAT_VERSION = 1;
export const E2E_HKDF_SALT = 'qortal-rchat-e2e-v1';
export const E2E_KEY_FINGERPRINT_PREFIX = 'qortal-rchat-key-fp-v1';
export const E2E_KEY_BYTES = 32;
/**
 * A key as canonical, padded base64 of exactly 32 bytes (the unused bits
 * zero). Main's key store and IPC and the renderer check keys against this.
 */
export const E2E_KEY_BASE64_PATTERN = /^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]=$/;
export const E2E_NONCE_BYTES = 24;
/** secretbox adds a 16-byte authenticator to every plaintext. */
export const E2E_BOX_OVERHEAD_BYTES = 16;

/** Plaintext bytes in every file chunk but the last. */
export const FILE_PLAIN_CHUNK = 65520;
/** Encrypted bytes in every file chunk but the last. */
export const FILE_CIPHER_CHUNK = FILE_PLAIN_CHUNK + E2E_BOX_OVERHEAD_BYTES;
export const FILE_NONCE_PREFIX_BYTES = 16;

const INFO_DM_CONVERSATION = 'rchat-dm-conv-v1';
const INFO_DM_EVENT = 'rchat-dm-event-v1';
const INFO_GROUP_EVENT = 'rchat-group-event-v1';
const INFO_MENTION = 'rchat-mention-v1';

const SHA512_BLOCK_BYTES = 128;
const SHA512_BYTES = 64;
const HKDF_MAX_OUTPUT_BYTES = 255 * SHA512_BYTES;
const DEFAULT_CHANNEL_ID = 'general';
const ENVELOPE_PREFIX = '{"e2e":1,';
const GROUP_KEY_NUMBER_PATTERN = /^[1-9][0-9]{0,8}$/;
const FINGERPRINT_PATTERN = /^[0-9a-f]{16}$/;

/** `d` a DM, `g` the group key, `a` the group's admin key. */
export type E2eScope = 'd' | 'g' | 'a';
export type E2eGroupScope = 'g' | 'a';

export type E2eEnvelope = {
  e2e: 1;
  s: E2eScope;
  kn?: number;
  kf?: string;
  n: string;
  c: string;
  expiryDurationMs?: number;
  expiresInMs?: number;
};

export type DmEventInfo = {
  conversationId: string;
  eventId: string;
  senderAddress: string;
  eventType: string;
};

export type GroupEventInfo = {
  groupId: number | string;
  /** Normalised here the way Hub signs it; `general` when none is given. */
  channelId?: string | null;
  eventId: string;
  authorAddress: string;
  eventType: string;
};

export type GroupEventKeyInfo = GroupEventInfo & { scope: E2eGroupScope };

export type MentionKeyInfo = {
  groupId: number | string;
  eventId: string;
};

export type SealPayloadOptions = {
  plaintext: string;
  scope: E2eScope;
  /** The conversation key for `d`; key number `keyNumber` of the list for `g` and `a`. */
  key: Uint8Array;
  keyNumber?: number;
  /** Checked against `key` when given; worked out from `key` otherwise. */
  keyFingerprint?: string;
  /** DmEventInfo for `d`, GroupEventInfo for `g` and `a`. */
  info: DmEventInfo | GroupEventInfo;
  expiryDurationMs?: number;
  expiresInMs?: number;
};

export type OpenPayloadFailure =
  | 'not_envelope'
  | 'wrong_kind'
  | 'bad_key'
  | 'bad_info'
  | 'key_mismatch'
  | 'failed'
  | 'bad_plaintext';

export type OpenPayloadResult =
  | { ok: true; plaintext: string }
  | { ok: false; reason: OpenPayloadFailure };

export type EnvelopeSizeFields = {
  scope: E2eScope;
  keyNumber?: number;
  expiryDurationMs?: number;
  expiresInMs?: number;
};

export type GroupKeyEntry = Record<string, unknown> & { messageKey: string };

// ---------------------------------------------------------------------------
// Bytes, text, base64 and hex
// ---------------------------------------------------------------------------

const textEncoder = new TextEncoder();

function utf8(value: string): Uint8Array {
  // Copy into this realm's Uint8Array: tweetnacl checks `instanceof`.
  return new Uint8Array(textEncoder.encode(value));
}

function decodeUtf8Strict(bytes: Uint8Array): string | null {
  try {
    // ignoreBOM keeps a leading U+FEFF, which the decoder drops by default.
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
      bytes
    );
  } catch {
    return null;
  }
}

function asBytes(value: unknown): Uint8Array | null {
  if (value instanceof Uint8Array) return value;
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  return null;
}

function requireBytes(value: unknown, length: number, what: string) {
  const bytes = asBytes(value);
  if (!bytes || bytes.length !== length) {
    throw new TypeError(`${what} must be ${length} bytes`);
  }
  return bytes;
}

function isAllZero(bytes: Uint8Array): boolean {
  let bits = 0;
  for (let i = 0; i < bytes.length; i += 1) bits |= bytes[i];
  return bits === 0;
}

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  let length = 0;
  for (const part of parts) length += part.length;
  const out = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

const BASE64_ALPHABET =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const BASE64_VALUES = (() => {
  const values = new Int16Array(128).fill(-1);
  for (let i = 0; i < BASE64_ALPHABET.length; i += 1) {
    values[BASE64_ALPHABET.charCodeAt(i)] = i;
  }
  return values;
})();
// One character class and a length check, not groups of four: a regex that
// repeats a group runs out of stack on a few MB of base64.
const PADDED_BASE64_PATTERN = /^[A-Za-z0-9+/]*={0,2}$/;

function isPaddedBase64(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length % 4 === 0 &&
    PADDED_BASE64_PATTERN.test(value)
  );
}

export function bytesToBase64(bytes: Uint8Array): string {
  let out = '';
  let i = 0;
  for (; i + 2 < bytes.length; i += 3) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
    out +=
      BASE64_ALPHABET[(n >> 18) & 63] +
      BASE64_ALPHABET[(n >> 12) & 63] +
      BASE64_ALPHABET[(n >> 6) & 63] +
      BASE64_ALPHABET[n & 63];
  }
  const rest = bytes.length - i;
  if (rest === 1) {
    const n = bytes[i] << 16;
    out += BASE64_ALPHABET[(n >> 18) & 63] + BASE64_ALPHABET[(n >> 12) & 63];
    out += '==';
  } else if (rest === 2) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8);
    out +=
      BASE64_ALPHABET[(n >> 18) & 63] +
      BASE64_ALPHABET[(n >> 12) & 63] +
      BASE64_ALPHABET[(n >> 6) & 63];
    out += '=';
  }
  return out;
}

/** Standard padded base64 only; `null` for anything else. */
function base64ToBytesPadded(value: string): Uint8Array | null {
  if (!isPaddedBase64(value)) return null;
  const padding = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0;
  const out = new Uint8Array((value.length / 4) * 3 - padding);
  let o = 0;
  for (let i = 0; i < value.length; i += 4) {
    const a = BASE64_VALUES[value.charCodeAt(i)];
    const b = BASE64_VALUES[value.charCodeAt(i + 1)];
    const c = value[i + 2] === '=' ? 0 : BASE64_VALUES[value.charCodeAt(i + 2)];
    const d = value[i + 3] === '=' ? 0 : BASE64_VALUES[value.charCodeAt(i + 3)];
    const n = (a << 18) | (b << 12) | (c << 6) | d;
    if (o < out.length) out[o++] = (n >> 16) & 255;
    if (o < out.length) out[o++] = (n >> 8) & 255;
    if (o < out.length) out[o++] = n & 255;
  }
  return out;
}

const ASCII_WHITESPACE = /[\t\n\f\r ]/g;
const UNPADDED_BASE64_PATTERN = /^[A-Za-z0-9+/]*$/;

/**
 * Base64 decoded the way `atob` does (WHATWG forgiving-base64): ASCII
 * whitespace skipped, padding optional, unused bits ignored, standard
 * alphabet only; `null` where `atob` throws. Hub's key file readers decode
 * `messageKey` with `atob`, so a key list entry gives the same key bytes here.
 */
export function forgivingBase64ToBytes(value: string): Uint8Array | null {
  if (typeof value !== 'string') return null;
  let data = value.replace(ASCII_WHITESPACE, '');
  if (data.length % 4 === 0) {
    if (data.endsWith('==')) data = data.slice(0, -2);
    else if (data.endsWith('=')) data = data.slice(0, -1);
  }
  if (data.length % 4 === 1 || !UNPADDED_BASE64_PATTERN.test(data)) {
    return null;
  }
  const out = new Uint8Array(Math.floor((data.length * 3) / 4));
  let buffer = 0;
  let bits = 0;
  let o = 0;
  for (let i = 0; i < data.length; i += 1) {
    buffer = (buffer << 6) | BASE64_VALUES[data.charCodeAt(i)];
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[o++] = (buffer >> bits) & 255;
      buffer &= (1 << bits) - 1;
    }
  }
  return out;
}

/**
 * Length in bytes of canonical base64 `value` (standard alphabet, padded,
 * unused bits zero), or -1 when it isn't canonical. Doesn't decode.
 */
function canonicalBase64Length(value: string): number {
  if (!isPaddedBase64(value)) return -1;
  if (value.endsWith('==')) {
    if (BASE64_VALUES[value.charCodeAt(value.length - 3)] & 0x0f) return -1;
    return (value.length / 4) * 3 - 2;
  }
  if (value.endsWith('=')) {
    if (BASE64_VALUES[value.charCodeAt(value.length - 2)] & 0x03) return -1;
    return (value.length / 4) * 3 - 1;
  }
  return (value.length / 4) * 3;
}

export function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) {
    out += (bytes[i] < 16 ? '0' : '') + bytes[i].toString(16);
  }
  return out;
}

// ---------------------------------------------------------------------------
// HMAC-SHA-512 and HKDF-SHA-512 (RFC 2104, RFC 5869)
// ---------------------------------------------------------------------------

export function hmacSha512(key: Uint8Array, message: Uint8Array): Uint8Array {
  let keyBytes = asBytes(key);
  const data = asBytes(message);
  if (!keyBytes || !data) {
    throw new TypeError('HMAC key and message must be bytes');
  }
  if (keyBytes.length > SHA512_BLOCK_BYTES) keyBytes = nacl.hash(keyBytes);
  const inner = new Uint8Array(SHA512_BLOCK_BYTES + data.length);
  const outer = new Uint8Array(SHA512_BLOCK_BYTES + SHA512_BYTES);
  for (let i = 0; i < SHA512_BLOCK_BYTES; i += 1) {
    const k = i < keyBytes.length ? keyBytes[i] : 0;
    inner[i] = k ^ 0x36;
    outer[i] = k ^ 0x5c;
  }
  inner.set(data, SHA512_BLOCK_BYTES);
  outer.set(nacl.hash(inner), SHA512_BLOCK_BYTES);
  inner.fill(0);
  const mac = nacl.hash(outer);
  outer.fill(0);
  return mac;
}

export function hkdfSha512(
  ikm: Uint8Array,
  salt: Uint8Array,
  info: Uint8Array,
  length: number
): Uint8Array {
  if (
    !Number.isInteger(length) ||
    length < 1 ||
    length > HKDF_MAX_OUTPUT_BYTES
  ) {
    throw new RangeError('HKDF output length out of range');
  }
  const saltBytes = asBytes(salt);
  const infoBytes = asBytes(info);
  if (!saltBytes || !infoBytes) {
    throw new TypeError('HKDF salt and info must be bytes');
  }
  // An empty salt and RFC 5869's 64 zero bytes give the same HMAC key.
  const prk = hmacSha512(saltBytes, ikm);
  const out = new Uint8Array(length);
  let previous: Uint8Array = new Uint8Array(0);
  let offset = 0;
  for (let counter = 1; offset < length; counter += 1) {
    previous = hmacSha512(
      prk,
      concatBytes(previous, infoBytes, Uint8Array.of(counter))
    );
    out.set(
      previous.subarray(0, Math.min(previous.length, length - offset)),
      offset
    );
    offset += previous.length;
  }
  prk.fill(0);
  previous.fill(0);
  return out;
}

/** UTF-8 of JSON.stringify(list), every element a string. */
export function e2eInfo(list: string[]): Uint8Array {
  if (!Array.isArray(list) || list.some((item) => typeof item !== 'string')) {
    throw new TypeError('HKDF info must be a list of strings');
  }
  return utf8(JSON.stringify(list));
}

/** HKDF-SHA-512 with the Q-Chat salt, 32-byte output. */
export function deriveE2eKey(ikm: Uint8Array, infoList: string[]): Uint8Array {
  return hkdfSha512(ikm, utf8(E2E_HKDF_SALT), e2eInfo(infoList), E2E_KEY_BYTES);
}

// ---------------------------------------------------------------------------
// Key derivations (docs/qchat-encryption.md, "Keys")
// ---------------------------------------------------------------------------

function requireText(value: unknown, what: string): string {
  if (typeof value !== 'string' || !value) {
    throw new TypeError(`${what} must be a non-empty string`);
  }
  return value;
}

/** A group ID as the decimal string the derivations use. */
function groupIdText(value: unknown): string {
  const text =
    typeof value === 'number'
      ? String(value)
      : typeof value === 'string'
        ? value
        : '';
  const number = Number(text);
  if (
    !/^[1-9][0-9]*$/.test(text) ||
    !Number.isSafeInteger(number) ||
    String(number) !== text
  ) {
    throw new TypeError('groupId must be a positive integer');
  }
  return text;
}

function requireKey(value: unknown, what: string): Uint8Array {
  const key = requireBytes(value, E2E_KEY_BYTES, what);
  if (isAllZero(key)) throw new TypeError(`${what} must not be all zero`);
  return key;
}

/**
 * The channel ID as Hub signs it: the same rule as main's
 * normalizeReticulumChatChannelId (reticulum-chat-db.ts), copied here so the
 * renderer can use it without the database module.
 */
export function normalizeE2eChannelId(value: unknown): string {
  if (typeof value !== 'string') return DEFAULT_CHANNEL_ID;
  const normalized = value.trim().toLowerCase();
  return /^[a-z0-9][a-z0-9-]{0,38}[a-z0-9]$/.test(normalized) ||
    normalized === DEFAULT_CHANNEL_ID
    ? normalized
    : DEFAULT_CHANNEL_ID;
}

/** K_conv from the X25519 shared secret of the two accounts. */
export function conversationKey(
  sharedSecret: Uint8Array,
  conversationId: string
): Uint8Array {
  return deriveE2eKey(requireKey(sharedSecret, 'shared secret'), [
    INFO_DM_CONVERSATION,
    requireText(conversationId, 'conversationId'),
  ]);
}

export function dmEventKey(convKey: Uint8Array, info: DmEventInfo): Uint8Array {
  return deriveE2eKey(requireKey(convKey, 'conversation key'), [
    INFO_DM_EVENT,
    requireText(info?.conversationId, 'conversationId'),
    requireText(info?.eventId, 'eventId'),
    requireText(info?.senderAddress, 'senderAddress'),
    requireText(info?.eventType, 'eventType'),
  ]);
}

function requireGroupScope(value: unknown): E2eGroupScope {
  if (value !== 'g' && value !== 'a') {
    throw new TypeError('scope must be g or a');
  }
  return value;
}

export function groupEventKey(
  groupKey: Uint8Array,
  info: GroupEventKeyInfo
): Uint8Array {
  return deriveE2eKey(requireKey(groupKey, 'group key'), [
    INFO_GROUP_EVENT,
    groupIdText(info?.groupId),
    normalizeE2eChannelId(info?.channelId),
    requireText(info?.eventId, 'eventId'),
    requireText(info?.authorAddress, 'authorAddress'),
    requireText(info?.eventType, 'eventType'),
    requireGroupScope(info?.scope),
  ]);
}

export function mentionKey(
  groupKey: Uint8Array,
  info: MentionKeyInfo
): Uint8Array {
  return deriveE2eKey(requireKey(groupKey, 'group key'), [
    INFO_MENTION,
    groupIdText(info?.groupId),
    requireText(info?.eventId, 'eventId'),
  ]);
}

/** First 32 bytes of HMAC-SHA-512(K_mention, address), 64 lowercase hex. */
export function keyedMentionHash(
  mentionKeyBytes: Uint8Array,
  address: string
): string {
  const key = requireBytes(mentionKeyBytes, E2E_KEY_BYTES, 'mention key');
  return bytesToHex(
    hmacSha512(key, utf8(requireText(address, 'address'))).subarray(0, 32)
  );
}

/** First 8 bytes of SHA-512("qortal-rchat-key-fp-v1" ‖ key), 16 lowercase hex. */
export function keyFingerprint(key: Uint8Array): string {
  const keyBytes = requireBytes(key, E2E_KEY_BYTES, 'key');
  return bytesToHex(
    nacl
      .hash(concatBytes(utf8(E2E_KEY_FINGERPRINT_PREFIX), keyBytes))
      .subarray(0, 8)
  );
}

// ---------------------------------------------------------------------------
// Key lists (the group key file's entries)
// ---------------------------------------------------------------------------

/** A key number a key list may use: 1 to 999999999, no leading zero. */
export function isValidGroupKeyNumber(value: unknown): boolean {
  const text =
    typeof value === 'number'
      ? Number.isSafeInteger(value)
        ? String(value)
        : ''
      : typeof value === 'string'
        ? value
        : '';
  return GROUP_KEY_NUMBER_PATTERN.test(text);
}

/**
 * The 32 key bytes of an entry, or null when its messageKey isn't one.
 * `messageKey` is read as Hub's key file readers read it (`atob`).
 */
export function groupKeyFromEntry(entry: unknown): Uint8Array | null {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
  const messageKey = (entry as Record<string, unknown>).messageKey;
  if (typeof messageKey !== 'string') return null;
  const key = forgivingBase64ToBytes(messageKey);
  if (!key || key.length !== E2E_KEY_BYTES || isAllZero(key)) return null;
  return key;
}

export function validGroupKeyEntry(
  number: unknown,
  entry: unknown
): entry is GroupKeyEntry {
  return isValidGroupKeyNumber(number) && groupKeyFromEntry(entry) !== null;
}

export type InvalidGroupKeyEntryHandler = (
  number: string,
  reason: 'number' | 'entry'
) => void;

function logInvalidGroupKeyEntry(number: string, reason: 'number' | 'entry') {
  // The number only, cut short: never the entry, which may hold a key.
  console.warn('[reticulum-e2e] ignored a group key list entry', {
    number: number.slice(0, 24),
    reason,
  });
}

/**
 * The valid entries of a key list, each kept whole (a 2024 entry's `nonce`
 * and a newer entry's `recipients` stay). Every other entry is left out and
 * reported to `onInvalid` (logged by default).
 */
export function validGroupKeyEntries(
  list: unknown,
  onInvalid: InvalidGroupKeyEntryHandler = logInvalidGroupKeyEntry
): Record<string, GroupKeyEntry> {
  const valid: Record<string, GroupKeyEntry> = {};
  if (!list || typeof list !== 'object' || Array.isArray(list)) return valid;
  for (const number of Object.keys(list)) {
    const entry = (list as Record<string, unknown>)[number];
    if (!isValidGroupKeyNumber(number)) {
      onInvalid(number, 'number');
    } else if (!validGroupKeyEntry(number, entry)) {
      onInvalid(number, 'entry');
    } else {
      valid[number] = entry;
    }
  }
  return valid;
}

// ---------------------------------------------------------------------------
// The envelope
// ---------------------------------------------------------------------------

function isOptionalNumber(value: unknown): boolean {
  return value === undefined || typeof value === 'number';
}

/** The envelope in its one canonical form. Doesn't check the fields. */
export function serializeE2eEnvelope(envelope: E2eEnvelope): string {
  const ordered: Record<string, unknown> = {
    e2e: envelope.e2e,
    s: envelope.s,
  };
  if (envelope.kn !== undefined) ordered.kn = envelope.kn;
  if (envelope.kf !== undefined) ordered.kf = envelope.kf;
  ordered.n = envelope.n;
  ordered.c = envelope.c;
  if (envelope.expiryDurationMs !== undefined) {
    ordered.expiryDurationMs = envelope.expiryDurationMs;
  }
  if (envelope.expiresInMs !== undefined) {
    ordered.expiresInMs = envelope.expiresInMs;
  }
  return JSON.stringify(ordered);
}

/**
 * The envelope's fields when `text` is an envelope in its canonical form,
 * null otherwise (plain payloads, the delete marker, near-misses).
 */
export function parseE2eEnvelope(text: unknown): E2eEnvelope | null {
  if (typeof text !== 'string' || !text.startsWith(ENVELOPE_PREFIX)) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return null;
  }
  const fields = parsed as Record<string, unknown>;
  if (fields.e2e !== 1) return null;
  if (fields.s !== 'd' && fields.s !== 'g' && fields.s !== 'a') return null;
  if (fields.s === 'd') {
    if (fields.kn !== undefined || fields.kf !== undefined) return null;
  } else if (
    !Number.isSafeInteger(fields.kn) ||
    typeof fields.kf !== 'string' ||
    !FINGERPRINT_PATTERN.test(fields.kf)
  ) {
    return null;
  }
  if (canonicalBase64Length(fields.n as string) !== E2E_NONCE_BYTES) {
    return null;
  }
  if (canonicalBase64Length(fields.c as string) < E2E_BOX_OVERHEAD_BYTES) {
    return null;
  }
  if (
    !isOptionalNumber(fields.expiryDurationMs) ||
    !isOptionalNumber(fields.expiresInMs)
  ) {
    return null;
  }
  const envelope = fields as E2eEnvelope;
  // Extra keys, another order, spaces or escapes all fail here.
  return serializeE2eEnvelope(envelope) === text ? envelope : null;
}

export function isE2eEnvelope(text: unknown): boolean {
  return parseE2eEnvelope(text) !== null;
}

/**
 * What Hub writes into an envelope's expiry fields: a whole number of
 * milliseconds, 0 for none. (Reading accepts any number, as the format says.)
 */
function requireOptionalExpiry(value: unknown, what: string) {
  if (
    value !== undefined &&
    (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)
  ) {
    throw new TypeError(`${what} must be a whole number of milliseconds`);
  }
}

const LONE_SURROGATE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function isDmInfo(info: unknown): info is DmEventInfo {
  return (
    !!info &&
    typeof info === 'object' &&
    'conversationId' in info &&
    !('groupId' in info)
  );
}

function isGroupInfo(info: unknown): info is GroupEventInfo {
  return (
    !!info &&
    typeof info === 'object' &&
    'groupId' in info &&
    !('conversationId' in info)
  );
}

function eventKeyFor(
  scope: E2eScope,
  key: Uint8Array,
  info: DmEventInfo | GroupEventInfo
): Uint8Array {
  if (scope === 'd') return dmEventKey(key, info as DmEventInfo);
  const groupInfo = info as GroupEventInfo & { scope?: unknown };
  if (groupInfo.scope !== undefined && groupInfo.scope !== scope) {
    throw new TypeError('info.scope must match the envelope scope');
  }
  return groupEventKey(key, { ...groupInfo, scope });
}

/**
 * Seals `plaintext` (today's payload string, unchanged) for one event and
 * returns the canonical envelope. A new random nonce every time.
 */
export function sealPayload(options: SealPayloadOptions): string {
  const { plaintext, scope, key, keyNumber, info } = options;
  if (typeof plaintext !== 'string') {
    throw new TypeError('plaintext must be a string');
  }
  // UTF-8 can't carry a lone surrogate: sealing would change the text.
  if (LONE_SURROGATE.test(plaintext)) {
    throw new TypeError('plaintext must be well-formed text');
  }
  if (scope !== 'd' && scope !== 'g' && scope !== 'a') {
    throw new TypeError('scope must be d, g or a');
  }
  requireOptionalExpiry(options.expiryDurationMs, 'expiryDurationMs');
  requireOptionalExpiry(options.expiresInMs, 'expiresInMs');
  let fingerprint: string | undefined;
  if (scope === 'd') {
    if (keyNumber !== undefined || options.keyFingerprint !== undefined) {
      throw new TypeError('a DM envelope has no key number or fingerprint');
    }
    if (!isDmInfo(info)) throw new TypeError('a DM needs DM event info');
  } else {
    if (typeof keyNumber !== 'number' || !isValidGroupKeyNumber(keyNumber)) {
      throw new TypeError('keyNumber must be a valid key number');
    }
    if (!isGroupInfo(info))
      throw new TypeError('a group needs group event info');
    fingerprint = keyFingerprint(requireKey(key, 'group key'));
    if (
      options.keyFingerprint !== undefined &&
      options.keyFingerprint !== fingerprint
    ) {
      throw new TypeError('keyFingerprint does not match the key');
    }
  }
  const eventKey = eventKeyFor(scope, key, info);
  const nonce = nacl.randomBytes(E2E_NONCE_BYTES);
  const box = nacl.secretbox(utf8(plaintext), nonce, eventKey);
  eventKey.fill(0);
  return serializeE2eEnvelope({
    e2e: E2E_FORMAT_VERSION,
    s: scope,
    ...(scope === 'd' ? {} : { kn: keyNumber, kf: fingerprint }),
    n: bytesToBase64(nonce),
    c: bytesToBase64(box),
    ...(options.expiryDurationMs !== undefined
      ? { expiryDurationMs: options.expiryDurationMs }
      : {}),
    ...(options.expiresInMs !== undefined
      ? { expiresInMs: options.expiresInMs }
      : {}),
  });
}

/**
 * Opens an envelope with the conversation key (`d`) or the group or admin
 * key its `kn` names (`g`, `a`). Never throws.
 */
export function openPayload(
  text: unknown,
  key: Uint8Array,
  info: DmEventInfo | GroupEventInfo
): OpenPayloadResult {
  const envelope = parseE2eEnvelope(text);
  if (!envelope) return { ok: false, reason: 'not_envelope' };
  if (envelope.s === 'd' ? !isDmInfo(info) : !isGroupInfo(info)) {
    return { ok: false, reason: 'wrong_kind' };
  }
  const keyBytes = asBytes(key);
  if (!keyBytes || keyBytes.length !== E2E_KEY_BYTES || isAllZero(keyBytes)) {
    return { ok: false, reason: 'bad_key' };
  }
  if (envelope.s !== 'd' && keyFingerprint(keyBytes) !== envelope.kf) {
    return { ok: false, reason: 'key_mismatch' };
  }
  let eventKey: Uint8Array;
  try {
    eventKey = eventKeyFor(envelope.s, keyBytes, info);
  } catch {
    return { ok: false, reason: 'bad_info' };
  }
  const nonce = base64ToBytesPadded(envelope.n);
  const box = base64ToBytesPadded(envelope.c);
  const opened =
    nonce && box ? nacl.secretbox.open(box, nonce, eventKey) : null;
  eventKey.fill(0);
  if (!opened) return { ok: false, reason: 'failed' };
  const plaintext = decodeUtf8Strict(opened);
  opened.fill(0);
  if (plaintext === null) return { ok: false, reason: 'bad_plaintext' };
  return { ok: true, plaintext };
}

function base64Length(bytes: number): number {
  return Math.ceil(bytes / 3) * 4;
}

/**
 * The envelope's size in bytes for a payload of `plaintextBytes` UTF-8 bytes,
 * for the composers' size meters. Exact: every envelope character is ASCII.
 */
export function envelopeBytes(
  plaintextBytes: number,
  fields: EnvelopeSizeFields
): number {
  if (!Number.isSafeInteger(plaintextBytes) || plaintextBytes < 0) {
    throw new RangeError('plaintextBytes must be a whole number of bytes');
  }
  const scope = fields?.scope;
  if (scope !== 'd' && scope !== 'g' && scope !== 'a') {
    throw new TypeError('scope must be d, g or a');
  }
  requireOptionalExpiry(fields.expiryDurationMs, 'expiryDurationMs');
  requireOptionalExpiry(fields.expiresInMs, 'expiresInMs');
  if (scope !== 'd' && !isValidGroupKeyNumber(fields.keyNumber)) {
    throw new TypeError('keyNumber must be a valid key number');
  }
  return serializeE2eEnvelope({
    e2e: E2E_FORMAT_VERSION,
    s: scope,
    ...(scope === 'd' ? {} : { kn: fields.keyNumber, kf: '0'.repeat(16) }),
    n: 'A'.repeat(base64Length(E2E_NONCE_BYTES)),
    c: 'A'.repeat(base64Length(plaintextBytes + E2E_BOX_OVERHEAD_BYTES)),
    ...(fields.expiryDurationMs !== undefined
      ? { expiryDurationMs: fields.expiryDurationMs }
      : {}),
    ...(fields.expiresInMs !== undefined
      ? { expiresInMs: fields.expiresInMs }
      : {}),
  }).length;
}

// ---------------------------------------------------------------------------
// File chunks (docs/qchat-encryption.md, "Files")
// ---------------------------------------------------------------------------

/** Chunks in a file of `plainSize` bytes; an empty file is one empty last chunk. */
export function fileChunkCount(plainSize: number): number {
  if (!Number.isSafeInteger(plainSize) || plainSize < 0) {
    throw new RangeError('plainSize must be a whole number of bytes');
  }
  return Math.max(1, Math.ceil(plainSize / FILE_PLAIN_CHUNK));
}

export function encryptedFileSize(plainSize: number): number {
  return plainSize + fileChunkCount(plainSize) * E2E_BOX_OVERHEAD_BYTES;
}

/** The 16-byte prefix, then the chunk index as 8 bytes big-endian, top bit set on the last chunk. */
export function fileChunkNonce(
  noncePrefix: Uint8Array,
  index: number,
  last: boolean
): Uint8Array {
  const prefix = requireBytes(
    noncePrefix,
    FILE_NONCE_PREFIX_BYTES,
    'nonce prefix'
  );
  if (!Number.isSafeInteger(index) || index < 0) {
    throw new RangeError('chunk index must be a whole number');
  }
  const nonce = new Uint8Array(E2E_NONCE_BYTES);
  nonce.set(prefix, 0);
  const high = Math.floor(index / 0x1_0000_0000);
  const low = index % 0x1_0000_0000;
  nonce[16] = ((high >>> 24) & 0x7f) | (last ? 0x80 : 0);
  nonce[17] = (high >>> 16) & 255;
  nonce[18] = (high >>> 8) & 255;
  nonce[19] = high & 255;
  nonce[20] = (low >>> 24) & 255;
  nonce[21] = (low >>> 16) & 255;
  nonce[22] = (low >>> 8) & 255;
  nonce[23] = low & 255;
  return nonce;
}

export type FileChunkOptions = {
  fileKey: Uint8Array;
  noncePrefix: Uint8Array;
  index: number;
  last: boolean;
};

export function sealFileChunk(
  options: FileChunkOptions & { plaintext: Uint8Array }
): Uint8Array {
  const fileKey = requireBytes(options.fileKey, E2E_KEY_BYTES, 'file key');
  const plaintext = asBytes(options.plaintext);
  if (!plaintext) throw new TypeError('plaintext must be bytes');
  if (
    options.last
      ? plaintext.length > FILE_PLAIN_CHUNK
      : plaintext.length !== FILE_PLAIN_CHUNK
  ) {
    throw new RangeError('chunk size does not fit its place in the file');
  }
  const nonce = fileChunkNonce(
    options.noncePrefix,
    options.index,
    !!options.last
  );
  return nacl.secretbox(plaintext, nonce, fileKey);
}

/** The chunk's plaintext, or null when it doesn't open at this place. Never throws. */
export function openFileChunk(
  options: FileChunkOptions & { ciphertext: Uint8Array }
): Uint8Array | null {
  const fileKey = asBytes(options?.fileKey);
  const prefix = asBytes(options?.noncePrefix);
  const ciphertext = asBytes(options?.ciphertext);
  if (
    !fileKey ||
    fileKey.length !== E2E_KEY_BYTES ||
    !prefix ||
    prefix.length !== FILE_NONCE_PREFIX_BYTES ||
    !ciphertext ||
    !Number.isSafeInteger(options.index) ||
    options.index < 0
  ) {
    return null;
  }
  const sizeFits = options.last
    ? ciphertext.length >= E2E_BOX_OVERHEAD_BYTES &&
      ciphertext.length <= FILE_CIPHER_CHUNK
    : ciphertext.length === FILE_CIPHER_CHUNK;
  if (!sizeFits) return null;
  const nonce = fileChunkNonce(prefix, options.index, !!options.last);
  return nacl.secretbox.open(ciphertext, nonce, fileKey);
}
