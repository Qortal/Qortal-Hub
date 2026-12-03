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
};

export type ReticulumChatE2eKeysInput = {
  dm?: ReticulumChatE2eDmKeyInput[];
  group?: ReticulumChatE2eGroupKeyInput[];
};

export type ReticulumChatE2eKeysAdded = {
  /** Conversations that got a key they didn't have. */
  conversations: string[];
  /** `${groupId}|${scope}` lists that got a key they didn't have. */
  groupScopes: Array<{ groupId: number; scope: E2eGroupScope }>;
  rejected: number;
};

type GroupKeyRecord = {
  keyNumber: number;
  fingerprint: string;
  key: Uint8Array;
  nonce?: string;
};

type OpenedCacheEntry = {
  /** The exact payload string the entry was opened from. */
  payload: string;
  state: 'opened' | 'unreadable';
  text: string | null;
};

const DEFAULT_MAX_OPENED_ENTRIES = 4_000;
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
   * Keys are only ever added: old keys stay in the key files.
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
    const addedScopes = new Set<string>();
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
      const listKey = groupListKey(groupId, scope);
      const list = this.groupKeys.get(listKey) ?? [];
      if (
        list.some(
          (record) =>
            record.fingerprint === fingerprint && record.keyNumber === keyNumber
        )
      ) {
        key.fill(0);
        continue;
      }
      if (list.length >= MAX_KEYS_PER_LIST) {
        key.fill(0);
        added.rejected += 1;
        continue;
      }
      list.push({
        keyNumber,
        fingerprint,
        key,
        ...(typeof entry.nonce === 'string' && entry.nonce.length <= 256
          ? { nonce: entry.nonce }
          : {}),
      });
      this.groupKeys.set(listKey, list);
      if (!addedScopes.has(listKey)) {
        addedScopes.add(listKey);
        added.groupScopes.push({ groupId, scope });
      }
    }
    return added;
  }

  /** Zeroes and forgets every key and every opened text. */
  drop(): void {
    for (const key of this.dmKeys.values()) key.fill(0);
    this.dmKeys.clear();
    for (const list of this.groupKeys.values()) {
      for (const record of list) record.key.fill(0);
    }
    this.groupKeys.clear();
    this.opened.clear();
    this.openedChars = 0;
    this.account = null;
  }

  hasGroupKeys(groupId: number, scope: E2eGroupScope): boolean {
    return (this.groupKeys.get(groupListKey(groupId, scope))?.length ?? 0) > 0;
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
   * they are; an envelope opens only with this account's keys.
   */
  openGroupEvent(
    account: string | null | undefined,
    event: ReticulumChatEvent
  ): ReticulumChatOpenedPayload {
    const envelope = groupEventEnvelope(event);
    if (!envelope) {
      return { state: 'plain', text: String(event?.encryptedPayload ?? '') };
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
    payload: string
  ): ReticulumChatOpenedPayload | null {
    const entry = this.opened.get(cacheKey);
    if (!entry) return null;
    // Another payload under the same event: open it again (the entry is
    // replaced then), never hand out text opened from a different payload.
    if (entry.payload !== payload) return null;
    // Most recently used last.
    this.opened.delete(cacheKey);
    this.opened.set(cacheKey, entry);
    return { state: entry.state, text: entry.text };
  }

  private remember(
    cacheKey: string,
    payload: string,
    state: 'opened' | 'unreadable',
    text: string | null
  ): ReticulumChatOpenedPayload {
    this.forget(cacheKey);
    const size = cacheEntrySize(cacheKey, payload, text);
    if (size <= this.maxOpenedChars) {
      this.opened.set(cacheKey, { payload, state, text });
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
