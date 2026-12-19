import { base64ToUint8Array } from '../qdn/encryption/group-encryption';

// What may come before a JSON value: a UTF-8 byte order mark (TextDecoder
// drops it) and JSON's white space.
const BYTE_ORDER_MARK = [0xef, 0xbb, 0xbf];
const JSON_SPACE = new Set([0x09, 0x0a, 0x0d, 0x20]);
const JSON_SPACE_TEXT = /[\t\n\r ]/g;
const OPEN_BRACE = 0x7b;
const OPEN_BRACKET = 0x5b;
// Base64 characters decoded at a time while looking at the start of a
// decrypt (a multiple of 4), so a large one is never decoded whole for this.
const HEAD_CHARACTERS = 1024;

// Where a key list can start: an object, or an array, which Hub's key-file
// reader also takes (its entries are then numbered 0, 1, …).
const opensKeyList = (byte: number | undefined) =>
  byte === OPEN_BRACE || byte === OPEN_BRACKET;

const isBase64Character = (byte: number) =>
  (byte >= 0x41 && byte <= 0x5a) || // A-Z
  (byte >= 0x61 && byte <= 0x7a) || // a-z
  (byte >= 0x30 && byte <= 0x39) || // 0-9
  byte === 0x2b || // +
  byte === 0x2f; // /

const decodeBase64 = (base64: string): Uint8Array | null => {
  try {
    return base64ToUint8Array(base64);
  } catch {
    return null;
  }
};

const textOf = (bytes: Uint8Array | null) =>
  bytes ? new TextDecoder().decode(bytes) : '';

const parseJson = (bytes: Uint8Array | null): unknown => {
  if (!bytes) return undefined;
  try {
    return JSON.parse(textOf(bytes));
  } catch {
    return undefined;
  }
};

// The first byte of the data after a byte order mark and white space.
const firstByte = (base64: string): number | undefined => {
  for (let at = 0; at < base64.length; at += HEAD_CHARACTERS) {
    const bytes = decodeBase64(base64.slice(at, at + HEAD_CHARACTERS));
    if (!bytes) return undefined;
    let index =
      at === 0 && BYTE_ORDER_MARK.every((byte, n) => bytes[n] === byte)
        ? BYTE_ORDER_MARK.length
        : 0;
    for (; index < bytes.length; index++) {
      if (!JSON_SPACE.has(bytes[index])) return bytes[index];
    }
  }
  return undefined;
};

// An entry a key-file reader can take a key from: a key number naming an
// object with a string messageKey. It can carry more fields (older entries
// also a `nonce`).
const isKeyEntry = ([number, entry]: [string, unknown]) =>
  /^\d+$/.test(number) &&
  !!entry &&
  typeof entry === 'object' &&
  typeof (entry as { messageKey?: unknown }).messageKey === 'string';

/**
 * A group's key list, as a group's key file holds it:
 * `{"1": {"messageKey": "…"}, "2": {…}}`, or the same entries as an array,
 * which Hub's key-file reader takes as well. One key entry is enough, beside
 * any other fields or entries, since a reader that skips the entries it
 * can't use still takes that key. A list with no key entry holds no key.
 */
export const isGroupKeyList = (value: unknown): boolean =>
  !!value &&
  typeof value === 'object' &&
  Object.entries(value).some(isKeyEntry);

/**
 * Whether decrypted data, given as base64, is a group's key list: UTF-8 JSON,
 * or base64 text of it. Only data that starts like a JSON object or array, or
 * like base64 of one, is decoded whole.
 */
export const holdsGroupKeyList = (plaintextBase64: unknown): boolean => {
  if (typeof plaintextBase64 !== 'string' || !plaintextBase64) return false;
  const first = firstByte(plaintextBase64);
  if (opensKeyList(first)) {
    return isGroupKeyList(parseJson(decodeBase64(plaintextBase64)));
  }
  if (first === undefined || !isBase64Character(first)) return false;

  const head = textOf(
    decodeBase64(plaintextBase64.slice(0, HEAD_CHARACTERS))
  ).replace(JSON_SPACE_TEXT, '');
  const wholeQuads = head.slice(0, head.length - (head.length % 4));
  if (!opensKeyList(firstByte(wholeQuads))) return false;

  const inner = textOf(decodeBase64(plaintextBase64)).replace(
    JSON_SPACE_TEXT,
    ''
  );
  return isGroupKeyList(parseJson(decodeBase64(inner)));
};
