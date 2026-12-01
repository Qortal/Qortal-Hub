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
};

export type E2eGroupMarkReason = 'recipients' | 'key_notice';

export type E2eMarkedGroupsResult =
  | { ok: true; groupIds: number[] }
  | { ok: false; error: string };

const MAX_GROUP_KEY_NUMBER = 999_999_999;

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
 * the highest it holds for that group's list. Main asks at most once per list
 * every 3 minutes, never while locked, and never for the admin key list of a
 * group this account isn't an admin of. Returns the unsubscribe.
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
    if (
      !isGroupId(groupId) ||
      (scope !== 'g' && scope !== 'a') ||
      !isKeyNumber(keyNumber)
    ) {
      return;
    }
    cb({ groupId, scope, keyNumber });
  });
  return typeof unsubscribe === 'function' ? unsubscribe : () => {};
}

/**
 * The groups this PC's database records as encrypting, keeping a failed read
 * apart from an empty list. Use this where "not marked" would lead to a
 * different action than "couldn't check".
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
    return { ok: true, groupIds: result.groupIds.filter(isGroupId) };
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
