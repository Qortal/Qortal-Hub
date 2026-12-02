/**
 * IPC that hands Q-Chat keys from Hub's own window to main, and the group
 * marker both ways (docs/qchat-encryption.md, "How a Hub gets its keys").
 *
 * - Only Hub's own window, and only its main frame, may call these.
 * - Everything it passes is checked and copied field by field; an entry with
 *   a wrong shape is left out and counted as rejected.
 * - Keys are taken only for an account registered (setLocalDmAddresses) in
 *   the current account lifecycle: after a sign-out, none until an account
 *   registers again.
 * - Main's requests for keys (`keysNeeded`) go to Hub's window only, and a
 *   request for the admin key list only while the account admins that group.
 * - A key handed over may say a current admin's file holds it
 *   (`heldByCurrentAdmin`): main keeps that in memory only, to choose which
 *   key a full list lets go.
 * - Key notices: Hub's window asks main to sign and send one for a key file it
 *   just published (`sendGroupKeyNotice`), and gets the notices main checked
 *   (`groupKeyNotice`), an admin-key notice only while it admins that group.
 * - When admins' Hubs send this Hub what only admins get while the window
 *   hasn't said the account administers that group, main asks the window to
 *   read the account's admin groups again (`adminGroupsStale`).
 */
import type {
  ReticulumChatE2eGroupKeyInput,
  ReticulumChatE2eKeysAdded,
  ReticulumChatE2eKeysInput,
} from './reticulum-chat-e2e-keys';
import {
  normalizeReticulumChatGroupKeyNoticeInput,
  type ReticulumChatGroupKeyNoticeEvent,
  type ReticulumChatGroupKeyNoticeSendResult,
} from './reticulum-chat-group-key-notice';

export const RETICULUM_CHAT_E2E_MAX_DM_KEYS_PER_CALL = 2_000;
export const RETICULUM_CHAT_E2E_MAX_GROUP_KEYS_PER_CALL = 8_192;

const MAX_GROUP_KEY_NUMBER = 999_999_999;
const ACCOUNT_PATTERN = /^[1-9A-HJ-NP-Za-km-z]{20,64}$/;
const CONVERSATION_ID_PATTERN = /^[0-9a-f]{64}$/;
/** Canonical, padded base64 of exactly 32 bytes (unused bits zero). */
const KEY_PATTERN = /^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]=$/;
const FINGERPRINT_PATTERN = /^[0-9a-f]{16}$/;
const MAX_NONCE_LENGTH = 256;

type GroupScope = 'g' | 'a';
type MarkReason = 'recipients' | 'key_notice';

export type ReticulumChatE2eIpcManager = {
  setE2eKeys(input: ReticulumChatE2eKeysInput & { account?: string }): {
    ok: boolean;
    reason?: string;
    added?: ReticulumChatE2eKeysAdded;
  };
  getE2eGroupIds(): number[];
  /** The same groups, and whether sealed events of each were stored here. */
  getE2eGroupRecords?(): Array<{ groupId: number; envelopeStored: boolean }>;
  markE2eGroup(
    groupId: number,
    reason: MarkReason
  ): { ok: boolean; reason?: string };
  isLocalGroupAdmin(groupId: number): boolean;
  isLocked(): boolean;
  sendGroupKeyNotice(
    notice: unknown
  ): Promise<ReticulumChatGroupKeyNoticeSendResult>;
};

export type ReticulumChatE2eIpcDeps = {
  /** Throws unless the call comes from Hub's own window, main frame. */
  assertHubMainFrame: (event: unknown) => void;
  getManager: () => ReticulumChatE2eIpcManager | null | undefined;
  /** The account lifecycle generation now. */
  accountGeneration: () => number;
  /** The generation an account was last registered in, or null. */
  registeredAccountGeneration: () => number | null;
  /** Whether Reticulum chat is on in the settings (notices go only then). */
  isChatEnabled: () => boolean | Promise<boolean>;
};

type IpcLike = {
  handle(
    channel: string,
    listener: (event: unknown, ...args: unknown[]) => unknown
  ): void;
};

export type ReticulumChatSetE2eKeysIpcResult = {
  success: boolean;
  error?: string;
  added?: {
    conversations: string[];
    groupScopes: Array<{ groupId: number; scope: GroupScope }>;
    rejected: number;
  };
};

export type ReticulumChatSendGroupKeyNoticeIpcResult = {
  success: boolean;
  error?: string;
  routed?: boolean;
  direct?: number;
};

export type ReticulumChatKeysNeeded = {
  groupId: number;
  scope: GroupScope;
  keyNumber: number;
  /**
   * Set when the number is at or below the highest main holds: the key the
   * envelope names (its `kf`), which main doesn't hold under that number.
   */
  fingerprint?: string;
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    (Object.getPrototypeOf(value) === Object.prototype ||
      Object.getPrototypeOf(value) === null)
  );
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

function dmKeyFrom(
  value: unknown
): { conversationId: string; key: string } | null {
  if (!isPlainObject(value)) return null;
  const { conversationId, key } = value;
  if (
    typeof conversationId !== 'string' ||
    !CONVERSATION_ID_PATTERN.test(conversationId) ||
    typeof key !== 'string' ||
    !KEY_PATTERN.test(key)
  ) {
    return null;
  }
  return { conversationId, key };
}

function groupKeyFrom(value: unknown): ReticulumChatE2eGroupKeyInput | null {
  if (!isPlainObject(value)) return null;
  const {
    groupId,
    scope,
    keyNumber,
    fingerprint,
    key,
    nonce,
    heldByCurrentAdmin,
  } = value;
  if (
    !isGroupId(groupId) ||
    (scope !== 'g' && scope !== 'a') ||
    !isKeyNumber(keyNumber) ||
    typeof key !== 'string' ||
    !KEY_PATTERN.test(key)
  ) {
    return null;
  }
  if (
    fingerprint !== undefined &&
    (typeof fingerprint !== 'string' || !FINGERPRINT_PATTERN.test(fingerprint))
  ) {
    return null;
  }
  if (
    nonce !== undefined &&
    (typeof nonce !== 'string' || nonce.length > MAX_NONCE_LENGTH)
  ) {
    return null;
  }
  if (
    heldByCurrentAdmin !== undefined &&
    typeof heldByCurrentAdmin !== 'boolean'
  ) {
    return null;
  }
  const copy: ReticulumChatE2eGroupKeyInput = {
    groupId,
    scope,
    keyNumber,
    key,
  };
  if (typeof fingerprint === 'string') copy.fingerprint = fingerprint;
  if (typeof nonce === 'string') copy.nonce = nonce;
  if (heldByCurrentAdmin === true) copy.heldByCurrentAdmin = true;
  return copy;
}

/**
 * Checks and copies a setE2eKeys call from the renderer. Null when the call
 * itself has the wrong shape (then nothing is taken); otherwise the entries
 * that have the right shape, and how many didn't.
 */
export function normalizeReticulumChatE2eKeysInput(input: unknown): {
  value: ReticulumChatE2eKeysInput & { account?: string };
  rejected: number;
} | null {
  if (!isPlainObject(input)) return null;
  const { account, dm, group } = input;
  if (
    account !== undefined &&
    (typeof account !== 'string' || !ACCOUNT_PATTERN.test(account))
  ) {
    return null;
  }
  if (dm !== undefined && !Array.isArray(dm)) return null;
  if (group !== undefined && !Array.isArray(group)) return null;
  const dmList = (dm as unknown[] | undefined) ?? [];
  const groupList = (group as unknown[] | undefined) ?? [];
  if (
    dmList.length > RETICULUM_CHAT_E2E_MAX_DM_KEYS_PER_CALL ||
    groupList.length > RETICULUM_CHAT_E2E_MAX_GROUP_KEYS_PER_CALL
  ) {
    return null;
  }
  let rejected = 0;
  const dmKeys: Array<{ conversationId: string; key: string }> = [];
  for (const entry of dmList) {
    const copy = dmKeyFrom(entry);
    if (copy) dmKeys.push(copy);
    else rejected += 1;
  }
  const groupKeys: ReticulumChatE2eGroupKeyInput[] = [];
  for (const entry of groupList) {
    const copy = groupKeyFrom(entry);
    if (copy) groupKeys.push(copy);
    else rejected += 1;
  }
  const value: ReticulumChatE2eKeysInput & { account?: string } = {
    dm: dmKeys,
    group: groupKeys,
  };
  if (typeof account === 'string') value.account = account;
  return { value, rejected };
}

/**
 * The keysNeeded request to pass to Hub's window, or null: never while
 * locked, never one with a bad shape, and never one for the admin key list of
 * a group the account doesn't admin. Copied field by field (the fingerprint
 * only when it is one).
 */
export function reticulumChatKeysNeededForRenderer(
  payload: unknown,
  manager: Pick<ReticulumChatE2eIpcManager, 'isLocalGroupAdmin' | 'isLocked'>
): ReticulumChatKeysNeeded | null {
  if (!isPlainObject(payload) || manager.isLocked()) return null;
  const { groupId, scope, keyNumber, fingerprint } = payload;
  if (
    !isGroupId(groupId) ||
    (scope !== 'g' && scope !== 'a') ||
    !isKeyNumber(keyNumber)
  ) {
    return null;
  }
  if (
    fingerprint !== undefined &&
    (typeof fingerprint !== 'string' || !FINGERPRINT_PATTERN.test(fingerprint))
  ) {
    return null;
  }
  if (scope === 'a' && !manager.isLocalGroupAdmin(groupId)) return null;
  return {
    groupId,
    scope,
    keyNumber,
    ...(typeof fingerprint === 'string' ? { fingerprint } : {}),
  };
}

/**
 * The key notice to pass to Hub's window, or null: never while locked, never
 * one with a bad shape, and never an admin-key notice for a group the account
 * doesn't admin. Copied field by field.
 */
export function reticulumChatGroupKeyNoticeForRenderer(
  payload: unknown,
  manager: Pick<ReticulumChatE2eIpcManager, 'isLocalGroupAdmin' | 'isLocked'>
): ReticulumChatGroupKeyNoticeEvent | null {
  if (!isPlainObject(payload) || manager.isLocked()) return null;
  const notice = normalizeReticulumChatGroupKeyNoticeInput({
    groupId: payload.groupId,
    scope: payload.scope,
    keyNumber: payload.keyNumber,
    fingerprint: payload.fingerprint,
    memberCount: payload.memberCount,
    kind: payload.kind,
  });
  const { signer, receivedAt } = payload;
  if (
    !notice ||
    typeof signer !== 'string' ||
    !ACCOUNT_PATTERN.test(signer) ||
    !Number.isSafeInteger(receivedAt) ||
    (receivedAt as number) < 0
  ) {
    return null;
  }
  if (notice.scope === 'a' && !manager.isLocalGroupAdmin(notice.groupId)) {
    return null;
  }
  return { ...notice, signer, receivedAt: receivedAt as number };
}

/**
 * Main's ask to read the account's admin groups again, for Hub's window, or
 * null: never while locked, never one with a bad shape.
 */
export function reticulumChatAdminGroupsStaleForRenderer(
  payload: unknown,
  manager: Pick<ReticulumChatE2eIpcManager, 'isLocked'>
): { groupId: number; account: string } | null {
  if (!isPlainObject(payload) || manager.isLocked()) return null;
  const { groupId, account } = payload;
  if (
    !isGroupId(groupId) ||
    typeof account !== 'string' ||
    !ACCOUNT_PATTERN.test(account)
  )
    return null;
  return { groupId, account };
}

/** Registers the key IPC handlers on `ipc` (ipcMain in setup.ts). */
export function registerReticulumChatE2eIpc(
  ipc: IpcLike,
  deps: ReticulumChatE2eIpcDeps
): void {
  const accountIsCurrent = (): boolean => {
    const registered = deps.registeredAccountGeneration();
    return registered !== null && registered === deps.accountGeneration();
  };

  ipc.handle(
    'reticulumChat:setE2eKeys',
    (event, input): ReticulumChatSetE2eKeysIpcResult => {
      deps.assertHubMainFrame(event);
      const normalized = normalizeReticulumChatE2eKeysInput(input);
      if (!normalized) return { success: false, error: 'invalid' };
      const manager = deps.getManager();
      if (!manager) return { success: false, error: 'not_running' };
      if (!accountIsCurrent()) {
        return { success: false, error: 'account_changed' };
      }
      const result = manager.setE2eKeys(normalized.value);
      if (!result?.ok) {
        return { success: false, error: result?.reason || 'refused' };
      }
      return {
        success: true,
        added: {
          conversations: [...(result.added?.conversations ?? [])],
          groupScopes: (result.added?.groupScopes ?? []).map(
            ({ groupId, scope }) => ({ groupId, scope })
          ),
          rejected: (result.added?.rejected ?? 0) + normalized.rejected,
        },
      };
    }
  );

  ipc.handle('reticulumChat:getE2eGroups', (event) => {
    deps.assertHubMainFrame(event);
    const manager = deps.getManager();
    if (!manager) {
      return { success: false, groupIds: [], error: 'not_running' };
    }
    try {
      // One read for both lists. A manager without the records (none in this
      // build) answers the IDs alone: the flag is then unknown.
      if (typeof manager.getE2eGroupRecords !== 'function') {
        return { success: true, groupIds: manager.getE2eGroupIds() };
      }
      const records = manager.getE2eGroupRecords();
      return {
        success: true,
        groupIds: records.map((record) => record.groupId),
        envelopeStoredGroupIds: records
          .filter((record) => record.envelopeStored)
          .map((record) => record.groupId),
      };
    } catch {
      return { success: false, groupIds: [], error: 'read_failed' };
    }
  });

  ipc.handle('reticulumChat:markE2eGroup', (event, groupId, reason) => {
    deps.assertHubMainFrame(event);
    if (
      !isGroupId(groupId) ||
      (reason !== 'recipients' && reason !== 'key_notice')
    ) {
      return { success: false, error: 'invalid' };
    }
    const manager = deps.getManager();
    if (!manager) return { success: false, error: 'not_running' };
    if (!accountIsCurrent()) {
      return { success: false, error: 'account_changed' };
    }
    try {
      const result = manager.markE2eGroup(groupId, reason);
      return result?.ok
        ? { success: true }
        : { success: false, error: result?.reason || 'refused' };
    } catch {
      return { success: false, error: 'write_failed' };
    }
  });

  ipc.handle(
    'reticulumChat:sendGroupKeyNotice',
    async (
      event,
      notice
    ): Promise<ReticulumChatSendGroupKeyNoticeIpcResult> => {
      deps.assertHubMainFrame(event);
      const input = normalizeReticulumChatGroupKeyNoticeInput(notice);
      if (!input) return { success: false, error: 'invalid' };
      let enabled = false;
      try {
        enabled = (await deps.isChatEnabled()) === true;
      } catch {
        enabled = false;
      }
      const manager = deps.getManager();
      if (!enabled || !manager) {
        return { success: false, error: 'not_running' };
      }
      if (manager.isLocked()) return { success: false, error: 'locked' };
      if (!accountIsCurrent()) return { success: false, error: 'no_account' };
      try {
        const result = await manager.sendGroupKeyNotice(input);
        if (result?.ok === true) {
          return {
            success: true,
            routed: result.routed === true,
            direct: Number.isSafeInteger(result.direct) ? result.direct : 0,
          };
        }
        return {
          success: false,
          error:
            result && result.ok === false && typeof result.error === 'string'
              ? result.error
              : 'error',
        };
      } catch {
        return { success: false, error: 'error' };
      }
    }
  );
}
