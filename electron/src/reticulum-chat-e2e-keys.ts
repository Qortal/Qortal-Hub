/**
 * Main's copy of the keys that open Q-Chat envelopes, and the one place that
 * opens them (docs/qchat-encryption.md).
 *
 * - Keys are handed in by Hub's own window (DM conversation keys, the group
 *   key list and the admin key list). They live in memory only, for one local
 *   account, and are zeroed when dropped (lock, sign-out, account switch).
 * - Opened text is kept here, in a bounded cache, never on a stored event
 *   object: stored objects are served and sent whole. An entry is found by
 *   the event's kind and every signed field the key derivation reads, and is
 *   returned only for the exact payload string it was opened from.
 * - An envelope is looked up only in the list its scope names (`g` the group
 *   key list, `a` the admin key list, `d` the conversation key), by
 *   fingerprint first and key number second.
 */

import type { ReticulumChatEvent, ReticulumDmEvent } from './reticulum-chat';
import {
  E2E_KEY_BYTES,
  type E2eEnvelope,
  type E2eGroupScope,
  isValidGroupKeyNumber,
  keyFingerprint,
  keyedMentionHash,
  mentionKey,
  openPayload,
  parseE2eEnvelope,
} from './reticulum-e2e';
import {
  isLegacyGroupPayload,
  openParsedLegacyGroupPayload,
  parseLegacyGroupPayload,
} from './reticulum-chat-legacy-group-payload';

export type ReticulumChatPayloadState =
  | 'plain'
  | 'opened'
  | 'waiting_key'
  | 'unreadable';

export type ReticulumChatOpenedPayload = {
  state: ReticulumChatPayloadState;
  /** The payload to read: the plain payload, or the opened text. */
  text: string | null;
};

export type ReticulumChatE2eDmKeyInput = {
  conversationId: string;
  key: Uint8Array | string;
};

export type ReticulumChatE2eGroupKeyInput = {
  groupId: number;
  scope: E2eGroupScope;
  keyNumber: number;
  fingerprint?: string;
  key: Uint8Array | string;
  /** A 2024 entry's fixed nonce, kept whole for the older format. */
  nonce?: string;
  /**
   * A current admin's key file holds this key (the key that seals new data
   * is always one of them). Set by Hub's window when it hands a list over;
   * kept in memory only, to choose which key a full list lets go. It is
   * never sealed, sent, signed or stored.
   */
  heldByCurrentAdmin?: boolean;
};

export type ReticulumChatE2eKeysInput = {
  dm?: ReticulumChatE2eDmKeyInput[];
  group?: ReticulumChatE2eGroupKeyInput[];
};

export type ReticulumChatE2eKeysAdded = {
  /** Conversations that got a key they didn't have. */
  conversations: string[];
  /** Lists that got a key, or a key's entry nonce, they didn't have. */
  groupScopes: Array<{ groupId: number; scope: E2eGroupScope }>;
  rejected: number;
};

type GroupKeyRecord = {
  keyNumber: number;
  fingerprint: string;
  key: Uint8Array;
  nonce?: string;
  /** As the list's latest hand-over said (heldByCurrentAdmin). */
  heldByCurrentAdmin: boolean;
};

type OpenedCacheEntry = {
  /** The exact payload string the entry was opened from. */
  payload: string;
  /** `waiting_key` only for an older payload (with its `keysVersion`). */
  state: 'opened' | 'unreadable' | 'waiting_key';
  text: string | null;
  /**
   * For an older payload no key opened: the group key list's version then.
   * Keys added since may open it, so the entry counts only while it holds.
   */
  keysVersion?: number;
};

/**
 * Channel and category settings: older payloads of these stay plain, as on
 * Hubs without this change, so channel projection doesn't change.
 */
const LEGACY_METADATA_EVENT_PREFIXES = ['channel_', 'category_'];

const DEFAULT_MAX_OPENED_ENTRIES = 4_000;
/** Older payloads read while waiting for their key, kept to show again. */
const MAX_LEGACY_WAITING_EVENTS = 1_000;
const DEFAULT_MAX_OPENED_CHARS = 8_000_000;
const MAX_KEYS_PER_LIST = 1_024;
const MAX_DM_KEYS = 20_000;
const BASE64_KEY_PATTERN = /^[A-Za-z0-9+/]{43}=$/;
const FINGERPRINT_PATTERN = /^[0-9a-f]{16}$/;

function keyBytesFrom(value: unknown): Uint8Array | null {
  let bytes: Uint8Array | null = null;
  if (typeof value === 'string') {
    if (!BASE64_KEY_PATTERN.test(value)) return null;
    // A small Buffer comes from Node's shared pool: copy it out and zero the
    // pooled bytes (best effort: the string itself can't be zeroed).
    const decoded = Buffer.from(value, 'base64');
    bytes = new Uint8Array(decoded);
    decoded.fill(0);
  } else if (value instanceof Uint8Array || ArrayBuffer.isView(value)) {
    const view = value as ArrayBufferView;
    bytes = new Uint8Array(
      view.buffer.slice(view.byteOffset, view.byteOffset + view.byteLength)
    );
  }
  if (!bytes || bytes.length !== E2E_KEY_BYTES) return null;
  let bits = 0;
  for (let i = 0; i < bytes.length; i += 1) bits |= bytes[i];
  return bits === 0 ? null : bytes;
}

function groupListKey(groupId: number, scope: E2eGroupScope): string {
  return `${groupId}|${scope}`;
}

/** One key of a list: its number and fingerprint. */
function recordId(keyNumber: number, fingerprint: string): string {
  return `${keyNumber}|${fingerprint}`;
}

/**
 * The index of the key a full list lets go for a key it doesn't hold, or -1
 * to refuse that key.
 *
 * - Keys no current admin's file holds (as the list's latest hand-over said:
 *   a key that hand-over left out counts as one of them) go first, lowest
 *   number first: for a key a current admin's file holds, whatever its
 *   number; for any other key, only when numbered below it, so the list
 *   keeps the highest of those.
 * - Only when every key held is one a current admin's file holds does such
 *   a key go, the lowest, and only for such a key numbered above it.
 *
 * Hub's window hands each list over whole, at most MAX_KEYS_PER_LIST keys,
 * those a current admin's file holds first and the key that seals first of
 * all. So when a new key comes to a full list, the list holds a key that
 * hand-over left out, which goes first: a key a current admin's file holds
 * is never refused, and the key that seals is never let go. Only a call
 * handing over more than MAX_KEYS_PER_LIST such keys of one list (Hub's
 * window never does) keeps the highest of them.
 */
function keyToLetGo(
  list: GroupKeyRecord[],
  keyNumber: number,
  heldByCurrentAdmin: boolean
): number {
  let other = -1;
  let lowest = -1;
  for (let i = 0; i < list.length; i += 1) {
    const record = list[i];
    if (!record.heldByCurrentAdmin) {
      if (other < 0 || record.keyNumber < list[other].keyNumber) other = i;
    } else if (lowest < 0 || record.keyNumber < list[lowest].keyNumber) {
      lowest = i;
    }
  }
  if (other >= 0 && (heldByCurrentAdmin || list[other].keyNumber < keyNumber))
    return other;
  if (!heldByCurrentAdmin) return -1;
  return lowest >= 0 && list[lowest].keyNumber < keyNumber ? lowest : -1;
}

/**
 * The opened-text cache key of a group event: its kind and every signed field
 * the key derivation reads (the scope is in the payload, compared whole).
 */
function groupCacheKey(event: ReticulumChatEvent): string {
  return JSON.stringify([
    'group',
    event.groupId,
    event.channelId,
    event.eventId,
    event.authorAddress,
    event.eventType,
  ]);
}

/** The opened-text cache key of a DM event, as groupCacheKey. */
function directCacheKey(event: ReticulumDmEvent): string {
  return JSON.stringify([
    'dm',
    event.conversationId,
    event.eventId,
    event.senderAddress,
    event.eventType,
  ]);
}

function cacheEntrySize(
  cacheKey: string,
  payload: string,
  text: string | null
): number {
  return cacheKey.length + payload.length + (text?.length ?? 0);
}

function isValidGroupId(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) > 0;
}

/** A group event's envelope, or null for a plain payload. */
export function groupEventEnvelope(
  event: Pick<ReticulumChatEvent, 'encryptedPayload'> | null | undefined
): E2eEnvelope | null {
  return parseE2eEnvelope(event?.encryptedPayload);
}

/** A DM event's envelope, or null for a plain payload. */
export function directEventEnvelope(
  event: Pick<ReticulumDmEvent, 'payload'> | null | undefined
): E2eEnvelope | null {
  return parseE2eEnvelope(event?.payload);
}

/** The state of a payload when no key is held: plain, or waiting. */
export function openWithoutKeys(
  payload: string | null | undefined,
  expectedKind: 'group' | 'dm'
): ReticulumChatOpenedPayload {
  const envelope = parseE2eEnvelope(payload);
  if (!envelope) return { state: 'plain', text: String(payload ?? '') };
  return {
    state: envelopeKindMatches(envelope, expectedKind)
      ? 'waiting_key'
      : 'unreadable',
    text: null,
  };
}

function envelopeKindMatches(
  envelope: E2eEnvelope,
  kind: 'group' | 'dm'
): boolean {
  if (kind === 'dm') return envelope.s === 'd';
  if (envelope.s !== 'g' && envelope.s !== 'a') return false;
  return isValidGroupKeyNumber(envelope.kn);
}

export class ReticulumChatE2eKeyStore {
  private account: string | null = null;
  private readonly dmKeys = new Map<string, Uint8Array>();
  private readonly groupKeys = new Map<string, GroupKeyRecord[]>();
  private readonly opened = new Map<string, OpenedCacheEntry>();
  /** Bumped each time a group key list gets a key. */
  private readonly groupKeysVersions = new Map<string, number>();
  /**
   * Older payloads last read as waiting for their key: event ID to group ID,
   * oldest first. Envelopes have the database's pending list instead. Kept
   * when the keys are dropped (it holds no key or text), so what was read
   * before an account's first keys, or while locked, opens when they come.
   */
  private readonly legacyWaiting = new Map<string, number>();
  private openedChars = 0;
  private readonly maxOpenedEntries: number;
  private readonly maxOpenedChars: number;

  constructor(
    options: { maxOpenedEntries?: number; maxOpenedChars?: number } = {}
  ) {
    this.maxOpenedEntries =
      options.maxOpenedEntries ?? DEFAULT_MAX_OPENED_ENTRIES;
    this.maxOpenedChars = options.maxOpenedChars ?? DEFAULT_MAX_OPENED_CHARS;
  }

  /** The account the keys belong to, or null when none are held. */
  get keyAccount(): string | null {
    return this.account;
  }

  get openedCacheSize(): number {
    return this.opened.size;
  }

  /**
   * Adds keys for `account`. Keys for another account drop the old set first.
   * Keys are only ever added (old keys stay in the key files), except that a
   * full list (MAX_KEYS_PER_LIST) lets one key go for another (keyToLetGo:
   * never a key a current admin's file holds for one no such file holds, and
   * never the key that seals), and a key Hub's window hands over again may
   * bring its entry's nonce. A list a call hands over takes its word on
   * which keys a current admin's file holds (`heldByCurrentAdmin`; a key it
   * leaves out: none).
   */
  addKeys(
    account: string,
    input: ReticulumChatE2eKeysInput
  ): ReticulumChatE2eKeysAdded {
    const added: ReticulumChatE2eKeysAdded = {
      conversations: [],
      groupScopes: [],
      rejected: 0,
    };
    if (typeof account !== 'string' || !account) return added;
    if (this.account !== account) {
      this.drop();
      this.account = account;
    }
    const dm = Array.isArray(input?.dm) ? input.dm : [];
    for (const entry of dm) {
      const conversationId =
        typeof entry?.conversationId === 'string' ? entry.conversationId : '';
      const key = keyBytesFrom(entry?.key);
      if (!conversationId || conversationId.length > 256 || !key) {
        added.rejected += 1;
        continue;
      }
      const existing = this.dmKeys.get(conversationId);
      if (existing) {
        // A conversation key is derived, so it never changes.
        key.fill(0);
        continue;
      }
      if (this.dmKeys.size >= MAX_DM_KEYS) {
        key.fill(0);
        added.rejected += 1;
        continue;
      }
      this.dmKeys.set(conversationId, key);
      added.conversations.push(conversationId);
    }
    const group = Array.isArray(input?.group) ? input.group : [];
    const candidates: Array<{
      groupId: number;
      scope: E2eGroupScope;
      keyNumber: number;
      fingerprint: string;
      key: Uint8Array;
      nonce?: string;
      heldByCurrentAdmin: boolean;
    }> = [];
    for (const entry of group) {
      const groupId = entry?.groupId;
      const scope = entry?.scope;
      const keyNumber = entry?.keyNumber;
      const key = keyBytesFrom(entry?.key);
      if (
        !isValidGroupId(groupId) ||
        (scope !== 'g' && scope !== 'a') ||
        typeof keyNumber !== 'number' ||
        !isValidGroupKeyNumber(keyNumber) ||
        !key
      ) {
        key?.fill(0);
        added.rejected += 1;
        continue;
      }
      const fingerprint = keyFingerprint(key);
      if (
        entry.fingerprint !== undefined &&
        (typeof entry.fingerprint !== 'string' ||
          !FINGERPRINT_PATTERN.test(entry.fingerprint) ||
          entry.fingerprint !== fingerprint)
      ) {
        key.fill(0);
        added.rejected += 1;
        continue;
      }
      const nonce =
        typeof entry.nonce === 'string' && entry.nonce.length <= 256
          ? entry.nonce
          : undefined;
      candidates.push({
        groupId,
        scope,
        keyNumber,
        fingerprint,
        key,
        ...(nonce !== undefined ? { nonce } : {}),
        heldByCurrentAdmin: entry.heldByCurrentAdmin === true,
      });
    }
    // Per list, the keys this call hands over and whether a current admin's
    // file holds each (a key handed over twice: if either says so). Hub's
    // window hands a list over whole, so before a full list lets a key go,
    // every key held takes what this call says: one it leaves out counts as
    // a key no current admin's file holds.
    const handed = new Map<string, Map<string, boolean>>();
    for (const candidate of candidates) {
      const listKey = groupListKey(candidate.groupId, candidate.scope);
      const keys = handed.get(listKey) ?? new Map<string, boolean>();
      const id = recordId(candidate.keyNumber, candidate.fingerprint);
      keys.set(id, keys.get(id) === true || candidate.heldByCurrentAdmin);
      handed.set(listKey, keys);
    }
    for (const [listKey, keys] of handed) {
      for (const record of this.groupKeys.get(listKey) ?? []) {
        record.heldByCurrentAdmin =
          keys.get(recordId(record.keyNumber, record.fingerprint)) === true;
      }
    }
    const addedScopes = new Set<string>();
    for (const candidate of candidates) {
      const { groupId, scope, keyNumber, fingerprint, key, nonce } = candidate;
      const listKey = groupListKey(groupId, scope);
      const list = this.groupKeys.get(listKey) ?? [];
      const existing = list.find(
        (record) =>
          record.fingerprint === fingerprint && record.keyNumber === keyNumber
      );
      if (existing) {
        key.fill(0);
        // A 2024 entry's nonce that came after its key (from another file):
        // older payloads under that key need it.
        if (existing.nonce === undefined && nonce !== undefined) {
          existing.nonce = nonce;
          this.noteGroupKeysChanged(
            listKey,
            groupId,
            scope,
            added,
            addedScopes
          );
        }
        continue;
      }
      const heldByCurrentAdmin =
        handed.get(listKey)?.get(recordId(keyNumber, fingerprint)) === true;
      if (list.length >= MAX_KEYS_PER_LIST) {
        const index = keyToLetGo(list, keyNumber, heldByCurrentAdmin);
        if (index < 0) {
          key.fill(0);
          added.rejected += 1;
          continue;
        }
        const [evicted] = list.splice(index, 1);
        evicted.key.fill(0);
      }
      list.push({
        keyNumber,
        fingerprint,
        key,
        ...(nonce !== undefined ? { nonce } : {}),
        heldByCurrentAdmin,
      });
      this.groupKeys.set(listKey, list);
      this.noteGroupKeysChanged(listKey, groupId, scope, added, addedScopes);
    }
    return added;
  }

  /** A group key list changed: older payloads are tried with it again. */
  private noteGroupKeysChanged(
    listKey: string,
    groupId: number,
    scope: E2eGroupScope,
    added: ReticulumChatE2eKeysAdded,
    addedScopes: Set<string>
  ): void {
    this.groupKeysVersions.set(
      listKey,
      (this.groupKeysVersions.get(listKey) ?? 0) + 1
    );
    if (!addedScopes.has(listKey)) {
      addedScopes.add(listKey);
      added.groupScopes.push({ groupId, scope });
    }
  }

  /** Zeroes and forgets every key and every opened text. */
  drop(): void {
    for (const key of this.dmKeys.values()) key.fill(0);
    this.dmKeys.clear();
    for (const list of this.groupKeys.values()) {
      for (const record of list) record.key.fill(0);
    }
    this.groupKeys.clear();
    this.groupKeysVersions.clear();
    this.opened.clear();
    this.openedChars = 0;
    this.account = null;
  }

  /**
   * Zeroes and forgets one group key list (an admin key list once the account
   * is no longer an admin) and every text opened with it.
   */
  dropGroupScope(groupId: number, scope: E2eGroupScope): void {
    const listKey = groupListKey(groupId, scope);
    for (const record of this.groupKeys.get(listKey) ?? []) {
      record.key.fill(0);
    }
    this.groupKeys.delete(listKey);
    this.groupKeysVersions.delete(listKey);
    for (const [cacheKey, entry] of [...this.opened]) {
      let parts: unknown;
      try {
        parts = JSON.parse(cacheKey);
      } catch {
        continue;
      }
      if (
        !Array.isArray(parts) ||
        parts[0] !== 'group' ||
        parts[1] !== groupId ||
        parseE2eEnvelope(entry.payload)?.s !== scope
      ) {
        continue;
      }
      this.forget(cacheKey);
    }
  }

  hasGroupKeys(groupId: number, scope: E2eGroupScope): boolean {
    return (this.groupKeys.get(groupListKey(groupId, scope))?.length ?? 0) > 0;
  }

  /** Whether the list holds the key with this number and fingerprint. */
  holdsGroupKey(
    groupId: number,
    scope: E2eGroupScope,
    keyNumber: number,
    fingerprint: string
  ): boolean {
    return (this.groupKeys.get(groupListKey(groupId, scope)) ?? []).some(
      (record) =>
        record.keyNumber === keyNumber && record.fingerprint === fingerprint
    );
  }

  highestGroupKeyNumber(groupId: number, scope: E2eGroupScope): number {
    let highest = 0;
    for (const record of this.groupKeys.get(groupListKey(groupId, scope)) ??
      []) {
      highest = Math.max(highest, record.keyNumber);
    }
    return highest;
  }

  /**
   * Opens a group event's payload for `account`. Plain payloads come back as
   * they are; an envelope opens only with this account's keys, and so does an
   * older private-group payload (reticulum-chat-legacy-group-payload.ts),
   * with the group key list.
   */
  openGroupEvent(
    account: string | null | undefined,
    event: ReticulumChatEvent
  ): ReticulumChatOpenedPayload {
    const envelope = groupEventEnvelope(event);
    if (!envelope) {
      return (
        this.openLegacyGroupEvent(account, event) ?? {
          state: 'plain',
          text: String(event?.encryptedPayload ?? ''),
        }
      );
    }
    if (!envelopeKindMatches(envelope, 'group')) {
      return { state: 'unreadable', text: null };
    }
    if (!account || account !== this.account) {
      return { state: 'waiting_key', text: null };
    }
    const cacheKey = groupCacheKey(event);
    const cached = this.cachedOpen(cacheKey, event.encryptedPayload);
    if (cached) return cached;
    const candidates = this.groupKeyCandidates(
      event.groupId,
      envelope.s as E2eGroupScope,
      envelope
    );
    const info = {
      groupId: event.groupId,
      channelId: event.channelId,
      eventId: event.eventId,
      authorAddress: event.authorAddress,
      eventType: event.eventType,
    };
    let fingerprintMatched = false;
    for (const record of candidates) {
      const result = openPayload(event.encryptedPayload, record.key, info);
      if (result.ok === true) {
        return this.remember(
          cacheKey,
          event.encryptedPayload,
          'opened',
          result.plaintext
        );
      }
      if (record.fingerprint === envelope.kf) fingerprintMatched = true;
    }
    if (fingerprintMatched) {
      // The key the envelope names is held and it doesn't open: it never will.
      return this.remember(
        cacheKey,
        event.encryptedPayload,
        'unreadable',
        null
      );
    }
    return { state: 'waiting_key', text: null };
  }

  /** Opens a DM event's payload for `account`, as openGroupEvent does. */
  openDirectEvent(
    account: string | null | undefined,
    event: ReticulumDmEvent
  ): ReticulumChatOpenedPayload {
    const envelope = directEventEnvelope(event);
    if (!envelope)
      return { state: 'plain', text: String(event?.payload ?? '') };
    if (envelope.s !== 'd') return { state: 'unreadable', text: null };
    if (!account || account !== this.account) {
      return { state: 'waiting_key', text: null };
    }
    const cacheKey = directCacheKey(event);
    const cached = this.cachedOpen(cacheKey, event.payload);
    if (cached) return cached;
    const key = this.dmKeys.get(event.conversationId);
    if (!key) return { state: 'waiting_key', text: null };
    const result = openPayload(event.payload, key, {
      conversationId: event.conversationId,
      eventId: event.eventId,
      senderAddress: event.senderAddress,
      eventType: event.eventType,
    });
    if (result.ok === true) {
      return this.remember(cacheKey, event.payload, 'opened', result.plaintext);
    }
    return this.remember(cacheKey, event.payload, 'unreadable', null);
  }

  /**
   * The keyed mention hash of `address` for an encrypted group event, made
   * with the key that opens it; null when it doesn't open here.
   */
  groupMentionHash(
    account: string | null | undefined,
    event: ReticulumChatEvent,
    address: string
  ): string | null {
    const envelope = groupEventEnvelope(event);
    if (!envelope || !envelopeKindMatches(envelope, 'group')) return null;
    if (!account || account !== this.account) return null;
    if (this.openGroupEvent(account, event).state !== 'opened') return null;
    const record = this.groupKeyCandidates(
      event.groupId,
      envelope.s as E2eGroupScope,
      envelope
    ).find((candidate) => candidate.fingerprint === envelope.kf);
    if (!record) return null;
    const keyBytes = mentionKey(record.key, {
      groupId: event.groupId,
      eventId: event.eventId,
    });
    try {
      return keyedMentionHash(keyBytes, address);
    } catch {
      return null;
    } finally {
      keyBytes.fill(0);
    }
  }

  /**
   * An older private-group payload (the `encryptSingle` format from before
   * end-to-end envelopes), opened with the group key list: null when the
   * payload isn't one, or when it is channel or category settings. Waiting
   * while the list doesn't hold the number it names (or no list is held);
   * unreadable once it does and no key opens it. Keys are tried again when
   * the list gets more.
   */
  private openLegacyGroupEvent(
    account: string | null | undefined,
    event: ReticulumChatEvent
  ): ReticulumChatOpenedPayload | null {
    const payload = event?.encryptedPayload;
    if (
      typeof event?.eventType === 'string' &&
      LEGACY_METADATA_EVENT_PREFIXES.some((prefix) =>
        event.eventType.startsWith(prefix)
      )
    ) {
      return null;
    }
    // The shape test is remembered; the payload is decoded to open it only.
    if (!isLegacyGroupPayload(payload)) return null;
    const waiting = (): ReticulumChatOpenedPayload => {
      this.noteLegacyWaiting(event);
      return { state: 'waiting_key', text: null };
    };
    if (!isValidGroupId(event.groupId)) {
      return { state: 'waiting_key', text: null };
    }
    if (!account || account !== this.account) return waiting();
    const listKey = groupListKey(event.groupId, 'g');
    const list = this.groupKeys.get(listKey) ?? [];
    if (list.length === 0) return waiting();
    const keysVersion = this.groupKeysVersions.get(listKey) ?? 0;
    const cacheKey = groupCacheKey(event);
    const cached = this.cachedOpen(cacheKey, payload, keysVersion);
    if (cached) return cached.state === 'waiting_key' ? waiting() : cached;
    const legacy = parseLegacyGroupPayload(payload);
    if (!legacy) return null;
    const text = openParsedLegacyGroupPayload(legacy, list);
    if (text !== null) {
      this.legacyWaiting.delete(event.eventId);
      return this.remember(cacheKey, payload, 'opened', text);
    }
    const highest = this.highestGroupKeyNumber(event.groupId, 'g');
    if (legacy.layers.some((layer) => layer.keyNumber > highest)) {
      // The key it names isn't held yet: it may still come.
      this.remember(cacheKey, payload, 'waiting_key', null, keysVersion);
      return waiting();
    }
    this.legacyWaiting.delete(event.eventId);
    return this.remember(cacheKey, payload, 'unreadable', null, keysVersion);
  }

  private noteLegacyWaiting(event: ReticulumChatEvent): void {
    const eventId = event?.eventId;
    if (typeof eventId !== 'string' || !eventId) return;
    if (!isValidGroupId(event.groupId)) return;
    this.legacyWaiting.delete(eventId);
    this.legacyWaiting.set(eventId, event.groupId);
    while (this.legacyWaiting.size > MAX_LEGACY_WAITING_EVENTS) {
      const oldest = this.legacyWaiting.keys().next().value;
      if (oldest === undefined) break;
      this.legacyWaiting.delete(oldest);
    }
  }

  /**
   * The older payloads of `groupId` last read as waiting for their key,
   * forgotten here: open them again (those still waiting are noted again).
   */
  takeLegacyWaitingEvents(groupId: number): string[] {
    const eventIds: string[] = [];
    for (const [eventId, waitingGroupId] of this.legacyWaiting) {
      if (waitingGroupId === groupId) eventIds.push(eventId);
    }
    for (const eventId of eventIds) this.legacyWaiting.delete(eventId);
    return eventIds;
  }

  private groupKeyCandidates(
    groupId: number,
    scope: E2eGroupScope,
    envelope: E2eEnvelope
  ): GroupKeyRecord[] {
    const list = this.groupKeys.get(groupListKey(groupId, scope)) ?? [];
    const byFingerprint = list.filter(
      (record) => record.fingerprint === envelope.kf
    );
    const byNumber = list.filter(
      (record) =>
        record.keyNumber === envelope.kn && record.fingerprint !== envelope.kf
    );
    return [...byFingerprint, ...byNumber];
  }

  private cachedOpen(
    cacheKey: string,
    payload: string,
    keysVersion?: number
  ): ReticulumChatOpenedPayload | null {
    const entry = this.opened.get(cacheKey);
    if (!entry) return null;
    // Another payload under the same event: open it again (the entry is
    // replaced then), never hand out text opened from a different payload.
    if (entry.payload !== payload) return null;
    // An older payload no key opened: try again once the list has more keys.
    if (entry.keysVersion !== undefined && entry.keysVersion !== keysVersion) {
      return null;
    }
    // Most recently used last.
    this.opened.delete(cacheKey);
    this.opened.set(cacheKey, entry);
    return { state: entry.state, text: entry.text };
  }

  private remember(
    cacheKey: string,
    payload: string,
    state: OpenedCacheEntry['state'],
    text: string | null,
    keysVersion?: number
  ): ReticulumChatOpenedPayload {
    this.forget(cacheKey);
    const size = cacheEntrySize(cacheKey, payload, text);
    if (size <= this.maxOpenedChars) {
      this.opened.set(cacheKey, {
        payload,
        state,
        text,
        ...(keysVersion !== undefined ? { keysVersion } : {}),
      });
      this.openedChars += size;
      while (
        this.opened.size > this.maxOpenedEntries ||
        this.openedChars > this.maxOpenedChars
      ) {
        const oldest = this.opened.keys().next().value;
        if (oldest === undefined) break;
        this.forget(oldest);
      }
    }
    return { state, text };
  }

  private forget(cacheKey: string): void {
    const entry = this.opened.get(cacheKey);
    if (!entry) return;
    this.openedChars -= cacheEntrySize(cacheKey, entry.payload, entry.text);
    this.opened.delete(cacheKey);
  }
}
