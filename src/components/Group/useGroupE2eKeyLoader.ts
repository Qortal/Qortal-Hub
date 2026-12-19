import { useCallback, useEffect, useRef } from 'react';
import { useSetAtom } from 'jotai';
import {
  groupE2eKeyStatesAtom,
  groupKeyPromptHoldsAtom,
} from '../../atoms/groupE2eKeys';
import { qchatE2eGroupSend } from '../../constants/featureFlags';
import {
  getE2eMarkedGroupsResult,
  markE2eGroup,
  sendE2eKeysToMain,
  subscribeE2eKeysNeeded,
  subscribeE2eMainReady,
  subscribeGroupEnvelopeEvents,
  subscribeGroupKeyNotices,
} from '../../lib/reticulum/e2eKeysBridge';
import { subscribeToEvent, unsubscribeFromEvent } from '../../utils/events';
import { loadGroupKeyUnion } from './groupKeyUnionLoader';
import { GROUP_KEY_PUBLISHED_EVENT } from './groupKeyEvents';
import {
  GroupE2eKeyLoader,
  type GroupKeyLoaderGroup,
} from './groupE2eKeyLoader';

/** How long a notice about a newer key holds the admins' key prompt back. */
export const GROUP_KEY_PROMPT_HOLD_MS = 10 * 60_000;

/**
 * An event (detail `{ groupId }`) after which the group encrypts from now on
 * and its keys are loaded again. Nothing in Hub raises it: validated key
 * notices come from main through `subscribeGroupKeyNotices`, to the loader's
 * `groupKeyNotice`.
 */
export const GROUP_KEY_NOTICE_EVENT = 'qchatGroupKeyNotice';

/**
 * Runs the group key loader for `account` (none while `account` is empty):
 * every private group in `groups`, the admin key where `isAdmin`. A new
 * account, sign-out or unmount drops every key it held; a lock pauses it and
 * drops them too, and unlocking loads them again.
 *
 * Key notices main validated go to the loader; one about a key above the
 * highest held also holds the key prompt back for 10 minutes while the new
 * key file spreads. A sealed group event, and main becoming ready, make the
 * loader read main's record of encrypting groups again at once.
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
  const setHolds = useSetAtom(groupKeyPromptHoldsAtom);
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
      sendSwitchOn: qchatE2eGroupSend,
    });
    loader.setLocked(lockedRef.current);
    loaderRef.current = loader;
    const unsubscribeNeeded = subscribeE2eKeysNeeded((need) =>
      loader.keysNeeded(need)
    );
    // Main (started again) has no keys, and its record may have changed or
    // couldn't be read before: hand the keys over and read the record now.
    const unsubscribeReady = subscribeE2eMainReady(() => {
      void loader.resendKeys();
      void loader.refreshRecord();
    });
    // A sealed event means main records its group as `envelope_stored`.
    const unsubscribeEnvelopes = subscribeGroupEnvelopeEvents((groupId) =>
      loader.envelopeSeen(groupId)
    );
    const onKeyNotice = (event: CustomEvent<{ groupId?: unknown }>) => {
      const groupId = Number(event?.detail?.groupId);
      if (Number.isSafeInteger(groupId) && groupId > 0)
        void loader.keyNotice(groupId);
    };
    subscribeToEvent(GROUP_KEY_NOTICE_EVENT, onKeyNotice);
    setHolds({ account, holds: {} });
    // A hold already running isn't made longer by a later notice: notices
    // can't keep the prompt hidden.
    const hold = (groupId: number, scope: 'g' | 'a', keyNumber: number) => {
      const slot = `${groupId}:${scope}`;
      const now = Date.now();
      setHolds((previous) => {
        const holds = previous.account === account ? previous.holds : {};
        const earlier = holds[slot];
        const running = !!earlier && earlier.until > now;
        return {
          account,
          holds: {
            ...holds,
            [slot]: {
              keyNumber: Math.max(keyNumber, running ? earlier.keyNumber : 0),
              until: running ? earlier.until : now + GROUP_KEY_PROMPT_HOLD_MS,
            },
          },
        };
      });
    };
    const unsubscribeNotices = subscribeGroupKeyNotices((notice) => {
      if (loader.groupKeyNotice(notice))
        hold(notice.groupId, notice.scope, notice.keyNumber);
    });
    // This window published a key: new messages wait for it, its file is
    // looked for at once and until it is held, and the prompt is held back.
    const onPublished = (
      event: CustomEvent<{
        account?: unknown;
        groupId?: unknown;
        scope?: unknown;
        keyNumber?: unknown;
      }>
    ) => {
      const detail = event?.detail;
      const groupId = Number(detail?.groupId);
      const keyNumber = Number(detail?.keyNumber);
      const scope = detail?.scope === 'a' ? 'a' : 'g';
      if (detail?.account !== account) return;
      if (!Number.isSafeInteger(groupId) || groupId <= 0) return;
      if (!Number.isSafeInteger(keyNumber) || keyNumber <= 0) return;
      hold(groupId, scope, keyNumber);
      loader.ownPublish({ groupId, scope, keyNumber });
    };
    subscribeToEvent(GROUP_KEY_PUBLISHED_EVENT, onPublished);
    return () => {
      unsubscribeNeeded();
      unsubscribeReady();
      unsubscribeEnvelopes();
      unsubscribeNotices();
      unsubscribeFromEvent(GROUP_KEY_NOTICE_EVENT, onKeyNotice);
      unsubscribeFromEvent(GROUP_KEY_PUBLISHED_EVENT, onPublished);
      loader.dispose();
      if (loaderRef.current === loader) loaderRef.current = null;
      setStates({ account: '', states: {} });
      setHolds({ account: '', holds: {} });
    };
  }, [account, setHolds, setStates]);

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
