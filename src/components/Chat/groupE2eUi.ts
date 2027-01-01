import { useAtomValue } from 'jotai';
import {
  isReticulumChatDatabaseBusyError,
  RETICULUM_CHAT_DATABASE_BUSY_ERROR,
} from '../../../electron/src/reticulum-chat-shared';
import { memberGroupsAtom, userInfoAtom } from '../../atoms/global';
import { groupE2eKeyStatesAtom } from '../../atoms/groupE2eKeys';
import type { GroupKeyStateInfo } from '../Group/groupE2eKeyLoader';
import {
  groupComposerE2eState,
  type GroupComposerWaitReason,
  type GroupSendPreview,
} from './groupE2eSend';
import type { GroupSendScope } from './groupE2eSendPolicy';

/**
 * Small readers shared by the group encryption notices
 * (docs/qchat-encryption.md, "Encrypted group messages").
 */

/** The name of one of the account's groups, '' when it isn't listed. */
export function useMemberGroupName(groupId: number): string {
  const memberGroups = useAtomValue(memberGroupsAtom) as unknown;
  if (!Array.isArray(memberGroups)) return '';
  const group = memberGroups.find(
    (item) => Number(item?.groupId) === Number(groupId)
  );
  return typeof group?.groupName === 'string' ? group.groupName : '';
}

/** The signed-in account's key states of one group (none for another account). */
export function useGroupKeyStatePair(groupId: number): {
  g?: GroupKeyStateInfo;
  a?: GroupKeyStateInfo;
} | null {
  const account = useAtomValue(userInfoAtom)?.address ?? '';
  const keyStates = useAtomValue(groupE2eKeyStatesAtom);
  if (!account || keyStates?.account !== account) return null;
  return keyStates.states?.[String(groupId)] ?? null;
}

/**
 * Whether the signed-in account has a registered name: a key file is
 * published under one, so an admin without one can't make a key (the
 * publish refuses) and is asked to ask an admin who has one, as the key
 * prompt does. Null while the account's info isn't in.
 */
export function useHasRegisteredName(): boolean | null {
  const userInfo = useAtomValue(userInfoAtom);
  if (typeof userInfo?.address !== 'string' || !userInfo.address) return null;
  return !!userInfo.name;
}

/**
 * Whether an admin may create the group's admin key: the group key covers
 * them (they hold its newest key) and no admin key file was found. An admin
 * the admin key doesn't cover, or whose check failed, can't start a new one.
 */
export function canCreateAdminKey(
  pair: { g?: GroupKeyStateInfo; a?: GroupKeyStateInfo } | null
): boolean {
  if (pair?.g?.state !== 'covered') return false;
  const a = pair.a;
  if (!a) return false;
  return (
    a.state === 'no_key' || (a.state === 'error' && a.errorReason === 'no_file')
  );
}

/**
 * Whether a search found no admin key file for the group (none was ever
 * made): "Turn on encryption" then makes it with the group key.
 */
export function adminKeyFileMissing(
  info: GroupKeyStateInfo | undefined | null
): boolean {
  return (
    info?.state === 'no_key' ||
    (info?.state === 'error' && info.errorReason === 'no_file')
  );
}

/**
 * Whether the group has an admin key file (held here or not): what only
 * admins see can then be sealed for them. False while that isn't known.
 */
export function adminKeyFileExists(
  info: GroupKeyStateInfo | undefined | null
): boolean {
  return info?.state === 'covered' || info?.state === 'not_covered';
}

/** Main's code for an event refused because its channel is admins only. */
export const CHANNEL_ADMINS_ONLY_ERROR = 'channel_admins_only';

/** Main's code for an admins-only event's notice that no admin's Hub took. */
export const ADMIN_NOTICE_UNDELIVERED_ERROR = 'admin_notice_undelivered';

/**
 * The message for a send main refused: its own text, except where that would
 * say why a channel is closed to this account (it was made admins only):
 * then only that the channel is no longer available, as for an archived one;
 * and except main's codes, which get a message of their own.
 */
export function groupPublishErrorMessage(
  result: { error?: unknown; code?: unknown } | null | undefined,
  t: (key: string, options?: Record<string, unknown>) => string
): string {
  if (
    result?.error === CHANNEL_ADMINS_ONLY_ERROR ||
    result?.code === CHANNEL_ADMINS_ONLY_ERROR
  ) {
    return t('group:chat_e2e.channel_unavailable');
  }
  // A code, not words: the generic failure.
  if (
    result?.error === ADMIN_NOTICE_UNDELIVERED_ERROR ||
    result?.code === ADMIN_NOTICE_UNDELIVERED_ERROR
  ) {
    return t('reticulum:chat_group.publish_failed');
  }
  if (
    result?.error === RETICULUM_CHAT_DATABASE_BUSY_ERROR ||
    isReticulumChatDatabaseBusyError(result?.error)
  ) {
    return t('core:message.error.chat_database_busy');
  }
  return typeof result?.error === 'string' && result.error
    ? result.error
    : t('reticulum:chat_group.publish_failed');
}

/** Main's answer; when it is that the database is busy, in words. */
export async function withDatabaseBusyMessage<T>(
  answer: Promise<T> | undefined,
  t: (key: string, options?: Record<string, unknown>) => string
): Promise<T | undefined> {
  try {
    return await answer;
  } catch (error) {
    if (!isReticulumChatDatabaseBusyError(error)) throw error;
    throw new Error(groupPublishErrorMessage({ error }, t));
  }
}

/**
 * Whether an admin may put a new key on top of this list (the key publish
 * allows it): the newest current admin's file holds them, or a newer file
 * they kept holds every key they need to carry over. Elsewhere another admin
 * must, and the admin is asked to notify them.
 */
export function canPublishNewKey(info: GroupKeyStateInfo | undefined): boolean {
  if (!info) return false;
  return (
    info.state === 'covered' ||
    (info.state === 'not_covered' && info.newerKeptFile === true)
  );
}

/**
 * The key list a send waiting with `newest_key_not_current` waits on: the
 * scope given, else the list whose state says so (the group key first).
 */
export function withheldKeyScope(
  pair: { g?: GroupKeyStateInfo; a?: GroupKeyStateInfo } | null,
  scope?: GroupSendScope
): GroupSendScope {
  if (scope === 'g' || scope === 'a') return scope;
  if (pair?.g?.sendingKeyWithheld === 'newest_key_not_current') return 'g';
  if (pair?.a?.sendingKeyWithheld === 'newest_key_not_current') return 'a';
  return 'g';
}

/** A thread reply's encryption state, for the thread dialog's reply box. */
export type ThreadReplyE2e = {
  groupId: number;
  isAdmin: boolean;
  /** Why a reply would wait now (null: it wouldn't). */
  waitReason: GroupComposerWaitReason | null;
  /** The not-covered panel stands in for the reply box (switch on). */
  showsNotCoveredPanel: boolean;
  /** Sending is refused (the draft stays): any wait but a newer key's. */
  sendBlocked: boolean;
  /** The reply is sealed with the admin key: only admins will read it. */
  adminsOnly: boolean;
  /** The key list the reply goes with (`g`, or `a` under an admins-only root). */
  scope?: GroupSendScope;
  /** Loads the group's keys again (Retry). */
  onRetry?: () => void;
};

/**
 * What the thread dialog shows about encryption, from the preview of a reply
 * in its root's scope (the caller works it out as the reply's send does): the
 * same rules as the chat's composer (groupComposerE2eState), so a wait shows
 * its notice with the one action that helps, a member the group key leaves
 * out sees the not-covered panel, and an admins-only reply says so.
 */
export function threadReplyE2eState(input: {
  preview: GroupSendPreview | null | undefined;
  sendSwitchOn: boolean;
  /** Whether the group encrypts (groupEncrypts; null: can't be told). */
  encrypts?: boolean | null;
  groupId: number;
  isAdmin: boolean;
  /** The reply's key list (for the action of a wait on one list). */
  scope?: GroupSendScope;
  onRetry?: () => void;
}): ThreadReplyE2e {
  const preview: GroupSendPreview = input?.preview ?? { mode: 'plain' };
  const composer = groupComposerE2eState({
    sendSwitchOn: input?.sendSwitchOn === true,
    reticulumChatEnabled: true,
    isAdmin: input?.isAdmin === true,
    isPrivate: null,
    encrypts:
      input?.encrypts === true || input?.encrypts === false
        ? input.encrypts
        : null,
    adminKeyCreatable: false,
    channelAdminsOnly: false,
    composer: preview,
    admin: { mode: 'plain' },
  });
  return {
    groupId: Number(input?.groupId),
    isAdmin: input?.isAdmin === true,
    waitReason: composer.waitReason,
    showsNotCoveredPanel: composer.showsNotCoveredPanel,
    sendBlocked: composer.sendBlocked,
    adminsOnly: preview.mode === 'seal' && preview.scope === 'a',
    ...(input?.scope === 'g' || input?.scope === 'a'
      ? { scope: input.scope }
      : {}),
    ...(input?.onRetry ? { onRetry: input.onRetry } : {}),
  };
}
