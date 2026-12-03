import { useCallback, useEffect, useRef } from 'react';
import { useSetAtom } from 'jotai';
import { groupE2eKeyStatesAtom } from '../../atoms/groupE2eKeys';
import {
  getE2eMarkedGroupsResult,
  markE2eGroup,
  sendE2eKeysToMain,
  subscribeE2eKeysNeeded,
  subscribeE2eMainReady,
} from '../../lib/reticulum/e2eKeysBridge';
import { subscribeToEvent, unsubscribeFromEvent } from '../../utils/events';
import { loadGroupKeyUnion } from './groupKeyUnionLoader';
import {
  GroupE2eKeyLoader,
  type GroupKeyLoaderGroup,
} from './groupE2eKeyLoader';

/**
 * The event a validated group key notice raises (detail `{ groupId }`): the
 * group encrypts from now on, and its keys are loaded again. Only Hub's own
 * code raises it, after checking the notice.
 */
export const GROUP_KEY_NOTICE_EVENT = 'qchatGroupKeyNotice';

/**
 * Runs the group key loader for `account` (none while `account` is empty):
 * every private group in `groups`, the admin key where `isAdmin`. A new
 * account, sign-out or unmount drops every key it held; a lock pauses it and
 * drops them too, and unlocking loads them again.
 */
export function useGroupE2eKeyLoader({
  account,
  groups,
  locked,
}: {
  account: string;
  groups: GroupKeyLoaderGroup[];
  locked: boolean;
}) {
  const setStates = useSetAtom(groupE2eKeyStatesAtom);
  const loaderRef = useRef<GroupE2eKeyLoader | null>(null);
  const lockedRef = useRef(locked);
  lockedRef.current = locked;
  const groupsKey = JSON.stringify(
    [...groups]
      .filter((group) => Number.isSafeInteger(group?.groupId))
      .sort((a, b) => a.groupId - b.groupId)
      .map((group) => [group.groupId, group.isAdmin ? 1 : 0])
  );

  useEffect(() => {
    if (!account) {
      setStates({ account: '', states: {} });
      return;
    }
    const loader = new GroupE2eKeyLoader({
      account,
      load: loadGroupKeyUnion,
      sendKeys: sendE2eKeysToMain,
      getMarked: getE2eMarkedGroupsResult,
      mark: markE2eGroup,
      onStates: (states) => setStates({ account, states }),
    });
    loader.setLocked(lockedRef.current);
    loaderRef.current = loader;
    const unsubscribeNeeded = subscribeE2eKeysNeeded((need) =>
      loader.keysNeeded(need)
    );
    const unsubscribeReady = subscribeE2eMainReady(() => {
      void loader.resendKeys();
    });
    const onKeyNotice = (event: CustomEvent<{ groupId?: unknown }>) => {
      const groupId = Number(event?.detail?.groupId);
      if (Number.isSafeInteger(groupId) && groupId > 0)
        void loader.keyNotice(groupId);
    };
    subscribeToEvent(GROUP_KEY_NOTICE_EVENT, onKeyNotice);
    return () => {
      unsubscribeNeeded();
      unsubscribeReady();
      unsubscribeFromEvent(GROUP_KEY_NOTICE_EVENT, onKeyNotice);
      loader.dispose();
      if (loaderRef.current === loader) loaderRef.current = null;
      setStates({ account: '', states: {} });
    };
  }, [account, setStates]);

  useEffect(() => {
    loaderRef.current?.setLocked(locked);
  }, [account, locked]);

  useEffect(() => {
    const parsed = JSON.parse(groupsKey) as [number, number][];
    loaderRef.current?.setGroups(
      parsed.map(([groupId, isAdmin]) => ({ groupId, isAdmin: isAdmin === 1 }))
    );
  }, [account, groupsKey]);

  /** Loads a group's keys again now (the Retry button). */
  const reload = useCallback((groupId: number) => {
    loaderRef.current?.reload(groupId);
  }, []);

  return { reload };
}
