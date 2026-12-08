import { isLegacyGroupPayload } from '../../electron/src/reticulum-chat-legacy-group-payload';
import { isE2eEnvelope } from '../../electron/src/reticulum-e2e';

/**
 * What main says about a Q-Chat event's payload (docs/qchat-encryption.md):
 * `plain` (read the payload string as it is), `opened` (an end-to-end
 * envelope main opened; its text is in `openedPayload`), `waiting_key` (an
 * envelope whose key isn't here yet) or `unreadable` (an envelope that can't
 * be opened here).
 */
export type ReticulumPayloadState =
  | 'plain'
  | 'opened'
  | 'waiting_key'
  | 'unreadable';

/**
 * Whether a payload is an older private-group payload, remembered for the
 * longer ones: the test decodes the whole text, and a chat asks again for
 * every shown event whenever a message comes in. Bounded by entries and by
 * characters held.
 */
const LEGACY_SHAPE_CACHE_MIN_CHARS = 256;
const LEGACY_SHAPE_CACHE_MAX_ENTRIES = 512;
const LEGACY_SHAPE_CACHE_MAX_CHARS = 8 * 1024 * 1024;
const legacyShapeCache = new Map<string, boolean>();
let legacyShapeCacheChars = 0;

const isLegacyGroupPayloadCached = (payload: unknown): boolean => {
  if (
    typeof payload !== 'string' ||
    payload.length < LEGACY_SHAPE_CACHE_MIN_CHARS ||
    payload.length > LEGACY_SHAPE_CACHE_MAX_CHARS
  )
    return isLegacyGroupPayload(payload);
  const known = legacyShapeCache.get(payload);
  if (known !== undefined) return known;
  const result = isLegacyGroupPayload(payload);
  while (
    legacyShapeCache.size >= LEGACY_SHAPE_CACHE_MAX_ENTRIES ||
    legacyShapeCacheChars + payload.length > LEGACY_SHAPE_CACHE_MAX_CHARS
  ) {
    const oldest = legacyShapeCache.keys().next();
    if (oldest.done) break;
    legacyShapeCache.delete(oldest.value);
    legacyShapeCacheChars -= oldest.value.length;
  }
  legacyShapeCache.set(payload, result);
  legacyShapeCacheChars += payload.length;
  return result;
};

type ReticulumPayloadCarrier = {
  openedPayload?: unknown;
  payloadState?: unknown;
};

/**
 * The payload's state for a renderer copy of an event. Only a payload that
 * is an envelope, or an older private-group payload (sealed with the group
 * key before Reticulum chat, which main opens too), can be anything but
 * `plain`, whatever the copy says. One without an opened text is waiting for
 * its key, unless main said it can't be opened here.
 */
export const reticulumPayloadState = (
  event: unknown,
  rawPayload: unknown
): ReticulumPayloadState => {
  if (!isE2eEnvelope(rawPayload) && !isLegacyGroupPayloadCached(rawPayload))
    return 'plain';
  const copy = event as ReticulumPayloadCarrier | null | undefined;
  if (copy?.payloadState === 'unreadable') return 'unreadable';
  if (
    copy?.payloadState === 'opened' &&
    typeof copy.openedPayload === 'string'
  ) {
    return 'opened';
  }
  return 'waiting_key';
};

/**
 * The payload text to parse, or null while it can't be read: today's string
 * for a plain payload, the opened text for an envelope main opened.
 */
export const reticulumReadablePayload = (
  event: unknown,
  rawPayload: unknown
): string | null => {
  const state = reticulumPayloadState(event, rawPayload);
  if (state === 'plain') {
    return typeof rawPayload === 'string' ? rawPayload : '';
  }
  return state === 'opened'
    ? ((event as ReticulumPayloadCarrier).openedPayload as string)
    : null;
};

/** A group event's readable payload (`encryptedPayload`), or null. */
export const reticulumGroupPayloadText = (event: unknown): string | null =>
  reticulumReadablePayload(
    event,
    (event as { encryptedPayload?: unknown } | null | undefined)
      ?.encryptedPayload
  );

/** A DM event's readable payload (`payload`), or null. */
export const reticulumDirectPayloadText = (event: unknown): string | null =>
  reticulumReadablePayload(
    event,
    (event as { payload?: unknown } | null | undefined)?.payload
  );

/**
 * Whether a newer copy of an event changes what can be read from it, so a
 * list holding the older copy must take the newer one. A copy without a
 * state counts as plain (the sender's own copy before main's arrives).
 */
export const reticulumPayloadFieldsChanged = (
  current: ReticulumPayloadCarrier | null | undefined,
  next: ReticulumPayloadCarrier | null | undefined
): boolean =>
  (current?.payloadState ?? 'plain') !== (next?.payloadState ?? 'plain') ||
  current?.openedPayload !== next?.openedPayload;
