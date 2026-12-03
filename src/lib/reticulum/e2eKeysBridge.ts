/**
 * The renderer's side of the IPC that hands Q-Chat keys to main
 * (docs/qchat-encryption.md, "How a Hub gets its keys").
 *
 * Main opens stored envelopes with copies of the keys the renderer holds: DM
 * conversation keys and the merged group and admin key lists. It keeps them in
 * memory for the signed-in account only, and drops them on lock, sign-out and
 * account switch. Only Hub's own window can hand them over.
 *
 * Every function here is safe without Reticulum chat (the browser dev server,
 * tests): it then does nothing and answers `unavailable`, `[]` or `false`.
 * While Hub is locked nothing is sent and no request for keys is passed on.
 */
import { parseE2eEnvelope } from '../../../electron/src/reticulum-e2e';
import { isHubLocked } from '../../atoms/presence';

export type E2eGroupScope = 'g' | 'a';

export type E2eGroupKeyForMain = {
  groupId: number;
  scope: E2eGroupScope;
  keyNumber: number;
  /** The key's fingerprint; main checks it against the key when given. */
  fingerprint?: string;
  /** Canonical base64 of the 32 key bytes. */
  key: string;
  /** A 2024 entry's nonce, kept whole for the older format. */
  nonce?: string;
  /**
   * A current admin's key file holds it (the key that seals among them):
   * main never lets such a key go for one no such file holds. IPC only: it
   * is never put in a key file, an envelope or a signed field.
   */
  heldByCurrentAdmin?: true;
};

export type E2eDmKeyForMain = {
  /** The hex conversation ID signed DM events carry. */
  conversationId: string;
  /** Canonical base64 of the 32-byte conversation key. */
  key: string;
};

export type E2eKeysNeeded = {
  groupId: number;
  scope: E2eGroupScope;
  keyNumber: number;
  /**
   * The key the envelope names, when main holds that number (or a higher
   * one) but not this key under it.
   */
  fingerprint?: string;
};

export type E2eGroupMarkReason = 'recipients' | 'key_notice';

export type E2eMarkedGroupsResult =
  | {
      ok: true;
      groupIds: number[];
      /**
       * The recorded groups whose sealed events this PC stored (absent when
       * main didn't say: unknown).
       */
      envelopeStoredGroupIds?: number[];
    }
  | { ok: false; error: string };

const MAX_GROUP_KEY_NUMBER = 999_999_999;
const FINGERPRINT_PATTERN = /^[0-9a-f]{16}$/;

function chatApi() {
  return typeof window === 'undefined' ? undefined : window.reticulumChat;
}

function isGroupId(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) > 0;
}

function isKeyNumber(value: unknown): value is number {
  return (
    Number.isSafeInteger(value) &&
    (value as number) >= 1 &&
    (value as number) <= MAX_GROUP_KEY_NUMBER
  );
}

/**
 * Hands keys to main for `account`, the signed-in account. Resolves
 * `{ ok: true }` once main has taken them, or `{ ok: false, error }`:
 * `unavailable` (no Reticulum chat here), `locked`, `no_account`, or main's
 * own refusal (`not_running`, `account_changed`, `invalid`, ...).
 */
export async function sendE2eKeysToMain(input: {
  account: string;
  dm?: E2eDmKeyForMain[];
  group?: E2eGroupKeyForMain[];
}): Promise<{ ok: boolean; error?: string }> {
  const setE2eKeys = chatApi()?.setE2eKeys;
  if (typeof setE2eKeys !== 'function') {
    return { ok: false, error: 'unavailable' };
  }
  if (isHubLocked()) return { ok: false, error: 'locked' };
  const account =
    typeof input?.account === 'string' ? input.account.trim() : '';
  if (!account) return { ok: false, error: 'no_account' };
  const dm = Array.isArray(input.dm) ? input.dm : [];
  const group = Array.isArray(input.group) ? input.group : [];
  if (dm.length === 0 && group.length === 0) return { ok: true };
  try {
    const result = await setE2eKeys({
      account,
      ...(dm.length > 0 ? { dm } : {}),
      ...(group.length > 0 ? { group } : {}),
    });
    if (result?.success === true) return { ok: true };
    return {
      ok: false,
      error:
        typeof result?.error === 'string' && result.error
          ? result.error
          : 'refused',
    };
  } catch {
    return { ok: false, error: 'ipc_failed' };
  }
}

/**
 * Calls `cb` when main has stored an envelope that names a key number above
 * the highest it holds for that group's list, or (with `fingerprint`) a key
 * it doesn't hold under a number at or below that. Main asks at most once
 * per list every 3 minutes for each of the two, never while locked, and
 * never for the admin key list of a group this account isn't an admin of.
 * Returns the unsubscribe.
 */
export function subscribeE2eKeysNeeded(
  cb: (need: E2eKeysNeeded) => void
): () => void {
  const onKeysNeeded = chatApi()?.onKeysNeeded;
  if (typeof onKeysNeeded !== 'function') return () => {};
  const unsubscribe = onKeysNeeded((need) => {
    if (isHubLocked()) return;
    const groupId = need?.groupId;
    const scope = need?.scope;
    const keyNumber = need?.keyNumber;
    const fingerprint = need?.fingerprint;
    if (
      !isGroupId(groupId) ||
      (scope !== 'g' && scope !== 'a') ||
      !isKeyNumber(keyNumber) ||
      (fingerprint !== undefined &&
        (typeof fingerprint !== 'string' ||
          !FINGERPRINT_PATTERN.test(fingerprint)))
    ) {
      return;
    }
    cb({
      groupId,
      scope,
      keyNumber,
      ...(typeof fingerprint === 'string' ? { fingerprint } : {}),
    });
  });
  return typeof unsubscribe === 'function' ? unsubscribe : () => {};
}

/**
 * The groups this PC's database records as encrypting, keeping a failed read
 * apart from an empty list. Use this where "not marked" would lead to a
 * different action than "couldn't check". `envelopeStoredGroupIds` lists
 * those whose sealed events were stored here (main's `envelope_stored`).
 */
export async function getE2eMarkedGroupsResult(): Promise<E2eMarkedGroupsResult> {
  const getE2eGroups = chatApi()?.getE2eGroups;
  if (typeof getE2eGroups !== 'function') {
    return { ok: false, error: 'unavailable' };
  }
  try {
    const result = await getE2eGroups();
    if (result?.success !== true || !Array.isArray(result.groupIds)) {
      return {
        ok: false,
        error:
          typeof result?.error === 'string' && result.error
            ? result.error
            : 'refused',
      };
    }
    const groupIds = result.groupIds.filter(isGroupId);
    const stored = (result as { envelopeStoredGroupIds?: unknown })
      .envelopeStoredGroupIds;
    if (!Array.isArray(stored)) return { ok: true, groupIds };
    return {
      ok: true,
      groupIds,
      envelopeStoredGroupIds: stored.filter(isGroupId),
    };
  } catch {
    return { ok: false, error: 'ipc_failed' };
  }
}

/**
 * The groups this PC's database records as encrypting. `[]` when it can't be
 * read (see getE2eMarkedGroupsResult to tell that apart).
 */
export async function getE2eMarkedGroups(): Promise<number[]> {
  const result = await getE2eMarkedGroupsResult();
  return result.ok ? result.groupIds : [];
}

/**
 * Records that a group encrypts: its merged key list has an entry with
 * `recipients`, or a validated key notice came for it. The record is never
 * removed. Resolves `true` once main has stored it.
 */
export async function markE2eGroup(
  groupId: number,
  reason: E2eGroupMarkReason
): Promise<boolean> {
  const mark = chatApi()?.markE2eGroup;
  if (typeof mark !== 'function') return false;
  if (!isGroupId(groupId)) return false;
  if (reason !== 'recipients' && reason !== 'key_notice') return false;
  try {
    const result = await mark(groupId, reason);
    return result?.success === true;
  } catch {
    return false;
  }
}

/**
 * Calls `cb` with the group's ID for each group event main hands the window
 * whose payload is a group envelope (scope `g` or `a`, the canonical form
 * main checks): main recorded that group as `envelope_stored` when it stored
 * the event. Returns the unsubscribe.
 */
export function subscribeGroupEnvelopeEvents(
  cb: (groupId: number) => void
): () => void {
  const onEvent = chatApi()?.onEvent;
  if (typeof onEvent !== 'function') return () => {};
  const unsubscribe = onEvent((payload) => {
    const event = payload?.event as
      | { groupId?: unknown; encryptedPayload?: unknown }
      | undefined;
    const groupId = event?.groupId;
    if (!isGroupId(groupId)) return;
    const text = event.encryptedPayload;
    if (typeof text !== 'string' || !text.startsWith('{"e2e":1,')) return;
    const scope = parseE2eEnvelope(text)?.s;
    if (scope === 'g' || scope === 'a') cb(groupId);
  });
  return typeof unsubscribe === 'function' ? unsubscribe : () => {};
}

/**
 * Calls `cb` each time Reticulum chat in main becomes ready. A manager that
 * starts again has no keys: hand them over again then. Returns the
 * unsubscribe.
 */
export function subscribeE2eMainReady(cb: () => void): () => void {
  const onReadinessChanged = chatApi()?.onReadinessChanged;
  if (typeof onReadinessChanged !== 'function') return () => {};
  const unsubscribe = onReadinessChanged((status) => {
    if (status?.state === 'ready') cb();
  });
  return typeof unsubscribe === 'function' ? unsubscribe : () => {};
}

export type E2eGroupKeyNoticeKind = 'f' | 'n';

/** What a publishing admin announces: `f` a first key, `n` a new key. */
export type E2eGroupKeyNoticeInput = {
  groupId: number;
  scope: E2eGroupScope;
  keyNumber: number;
  /** keyFingerprint() of the new key: 16 lowercase hex. */
  fingerprint: string;
  /** How many accounts the new key was sealed for. */
  memberCount: number;
  kind: E2eGroupKeyNoticeKind;
};

/** A notice main has validated: its signer is an admin of the group. */
export type E2eGroupKeyNotice = E2eGroupKeyNoticeInput & {
  /** The signing admin's address. */
  signer: string;
  receivedAt: number;
};

const FINGERPRINT_RE = /^[0-9a-f]{16}$/;

function isNoticeShape(value: unknown): value is E2eGroupKeyNoticeInput {
  const v = value as E2eGroupKeyNoticeInput;
  return (
    !!v &&
    isGroupId(v.groupId) &&
    (v.scope === 'g' || v.scope === 'a') &&
    isKeyNumber(v.keyNumber) &&
    typeof v.fingerprint === 'string' &&
    FINGERPRINT_RE.test(v.fingerprint) &&
    Number.isSafeInteger(v.memberCount) &&
    v.memberCount >= 0 &&
    (v.kind === 'f' || v.kind === 'n')
  );
}

/**
 * Asks main to sign and send a key notice for a key this account just
 * published. Resolves `{ ok: true, routed, direct }` once sent, or
 * `{ ok: false, error }`: `unavailable`, `locked`, `invalid`, or main's
 * refusal (`not_admin`, `rate_limited`, `not_running`, ...).
 */
export async function sendGroupKeyNotice(
  notice: E2eGroupKeyNoticeInput
): Promise<{ ok: boolean; error?: string; routed?: boolean; direct?: number }> {
  const send = chatApi()?.sendGroupKeyNotice;
  if (typeof send !== 'function') return { ok: false, error: 'unavailable' };
  if (isHubLocked()) return { ok: false, error: 'locked' };
  if (!isNoticeShape(notice)) return { ok: false, error: 'invalid' };
  try {
    const result = await send({
      groupId: notice.groupId,
      scope: notice.scope,
      keyNumber: notice.keyNumber,
      fingerprint: notice.fingerprint,
      memberCount: notice.memberCount,
      kind: notice.kind,
    });
    if (result?.success === true) {
      return {
        ok: true,
        routed: result.routed === true,
        direct: Number.isSafeInteger(result.direct) ? result.direct : 0,
      };
    }
    return {
      ok: false,
      error:
        typeof result?.error === 'string' && result.error
          ? result.error
          : 'refused',
    };
  } catch {
    return { ok: false, error: 'ipc_failed' };
  }
}

/**
 * Calls `cb` for each key notice main has validated (signer an admin of the
 * group per Core; admin-key notices only when this account is an admin).
 * Nothing is passed on while Hub is locked. Returns the unsubscribe.
 */
export function subscribeGroupKeyNotices(
  cb: (notice: E2eGroupKeyNotice) => void
): () => void {
  const onNotice = chatApi()?.onGroupKeyNotice;
  if (typeof onNotice !== 'function') return () => {};
  const unsubscribe = onNotice((notice) => {
    if (isHubLocked()) return;
    if (!isNoticeShape(notice)) return;
    const signer = typeof notice.signer === 'string' ? notice.signer : '';
    if (!signer) return;
    cb({
      groupId: notice.groupId,
      scope: notice.scope,
      keyNumber: notice.keyNumber,
      fingerprint: notice.fingerprint,
      memberCount: notice.memberCount,
      kind: notice.kind,
      signer,
      receivedAt: Number.isFinite(notice.receivedAt) ? notice.receivedAt : 0,
    });
  });
  return typeof unsubscribe === 'function' ? unsubscribe : () => {};
}
