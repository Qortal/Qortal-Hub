import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useAtomValue } from 'jotai';
import { groupsPropertiesAtom, userInfoAtom } from '../../atoms/global';
import { groupE2eKeyStatesAtom } from '../../atoms/groupE2eKeys';
import { appLockedAtom } from '../../atoms/presence';
import { qchatE2eGroupSend } from '../../constants/featureFlags';
import { subscribeGroupSendingKeys } from '../../lib/reticulum/e2eGroupKeys';
import {
  decideGroupSend,
  groupEncrypts,
  type GroupSendDecision,
  type GroupSendWaitReason,
} from '../Chat/groupE2eSendPolicy';
import { canPublishNewKey } from '../Chat/groupE2eUi';

const WAIT_TEXT_KEYS: Record<GroupSendWaitReason, string> = {
  privacy_unknown: 'group:qland_e2e.waiting.privacy_unknown',
  checking: 'group:qland_e2e.waiting.checking',
  check_failed: 'group:qland_e2e.waiting.check_failed',
  no_file: 'group:qland_e2e.waiting.no_file_member',
  not_covered: 'group:qland_e2e.waiting.not_covered',
  awaiting_key: 'group:qland_e2e.waiting.awaiting_key',
  no_admin_key: 'group:qland_e2e.waiting.no_admin_key',
  newest_key_not_current: 'group:qland_e2e.waiting.newest_key_not_current',
  locked: 'group:qland_e2e.waiting.locked',
};

/**
 * The i18n key of what Q-Land chat says while a send would wait. Where no
 * key file was found, an admin is told they can make the group key;
 * where the newest key is no longer published by a current admin, an admin
 * who can make a new key is told so. Members, and an admin without
 * a registered name (a key is published under one), are told the admins need
 * to.
 */
export function qortalLandWaitTextKey(
  reason: GroupSendWaitReason,
  role: {
    isAdmin?: boolean;
    canUpdateKey?: boolean;
    hasRegisteredName?: boolean | null;
  } = {}
): string {
  const canMakeKey = role.isAdmin === true && role.hasRegisteredName !== false;
  if (reason === 'no_file' && canMakeKey)
    return 'group:qland_e2e.waiting.no_file';
  if (
    reason === 'newest_key_not_current' &&
    canMakeKey &&
    role.canUpdateKey === true
  )
    return 'group:qland_e2e.waiting.newest_key_not_current_admin';
  return WAIT_TEXT_KEYS[reason] ?? WAIT_TEXT_KEYS.checking;
}

/** Whether the group is private: null until Core's properties are in. */
export function qortalLandGroupIsPrivate(
  groupId: number,
  properties: unknown
): boolean | null {
  if (groupId === 0) return false;
  const property =
    properties && typeof properties === 'object'
      ? (properties as Record<string, { isOpen?: unknown } | undefined>)[
          String(groupId)
        ]
      : undefined;
  if (property?.isOpen === true) return false;
  if (property?.isOpen === false) return true;
  return null;
}

/**
 * How Q-Land chat sends in this group (the same rules as the group's chat):
 * `decide()` for a send (a sealing decision carries a key copy the caller
 * hands to the publisher, which zeroes it), and what a send would do now for
 * the chat panel: whether the group encrypts, and why a send would wait.
 */
export function useQortalLandGroupSend(groupId: number, myAddress: string) {
  const keyStates = useAtomValue(groupE2eKeyStatesAtom);
  const properties = useAtomValue(groupsPropertiesAtom);
  const locked = useAtomValue(appLockedAtom);
  const isPrivate = qortalLandGroupIsPrivate(groupId, properties);
  const keyState =
    keyStates?.account && keyStates.account === myAddress
      ? (keyStates.states?.[String(groupId)] ?? null)
      : null;
  const inputsRef = useRef({ isPrivate, keyState, locked });
  inputsRef.current = { isPrivate, keyState, locked };

  const [keysVersion, setKeysVersion] = useState(0);
  useEffect(
    () => subscribeGroupSendingKeys(() => setKeysVersion((v) => v + 1)),
    []
  );

  const decide = useCallback(
    (now = Date.now()): GroupSendDecision =>
      decideGroupSend({
        sendSwitchOn: qchatE2eGroupSend,
        isPrivate: inputsRef.current.isPrivate,
        keyState: inputsRef.current.keyState,
        wantScope: 'g',
        account: myAddress,
        groupId,
        locked: inputsRef.current.locked,
        now,
      }),
    [groupId, myAddress]
  );

  // An awaited key's wait ends at `until`: look again then.
  const awaitingUntil = keyState?.g?.awaitingKey?.until;
  const [clock, setClock] = useState(0);
  useEffect(() => {
    if (!Number.isFinite(awaitingUntil)) return undefined;
    const delay = (awaitingUntil as number) - Date.now();
    if (delay < 0) return undefined;
    const timer = setTimeout(() => setClock((v) => v + 1), delay + 50);
    return () => clearTimeout(timer);
  }, [awaitingUntil]);

  const waitReason = useMemo((): GroupSendWaitReason | null => {
    const decision = decide();
    if (decision.mode === 'seal') decision.key.key.fill(0);
    return decision.mode === 'wait' ? decision.reason : null;
    // The inputs are read through the ref; keysVersion and clock stand for
    // the registry and the time, which aren't React state.
  }, [decide, isPrivate, keyState, locked, keysVersion, clock]);

  const encrypts =
    groupEncrypts({
      sendSwitchOn: qchatE2eGroupSend,
      isPrivate,
      keyState,
    }) === true;

  // Hub's key loader keeps an admin key slot only for the groups this
  // account administers.
  const adminKeyLoaded = !!keyState?.a;
  // Whether this account may put a new group key on top (an admin's action
  // where the newest key is no longer published by a current admin).
  const canUpdateGroupKey = canPublishNewKey(keyState?.g);
  // Whether this account has a registered name to publish a key under
  // (null: not known yet).
  const userInfo = useAtomValue(userInfoAtom);
  const hasRegisteredName =
    myAddress && userInfo?.address === myAddress ? !!userInfo?.name : null;

  return {
    decide,
    waitReason,
    encrypts,
    adminKeyLoaded,
    canUpdateGroupKey,
    hasRegisteredName,
  };
}
