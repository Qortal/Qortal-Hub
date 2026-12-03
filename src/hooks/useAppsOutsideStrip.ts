import { useEffect, useRef, useSyncExternalStore } from 'react';
import {
  appTabIdsOutsideStrip,
  showAppOutsideStrip,
  subscribeToAppsOutsideStrip,
} from '../utils/chosenName';

/**
 * Lists a Q-App shown outside the tab strip while this is mounted (`tabId`
 * null: none), so the account panel can offer to reload it after a name
 * switch. `reload` loads the app again.
 */
export const useAppOutsideStrip = (
  tabId: string | number | null | undefined,
  reload: () => void
) => {
  const reloadRef = useRef(reload);
  useEffect(() => {
    reloadRef.current = reload;
  });
  useEffect(() => {
    if (tabId === null || tabId === undefined) return;
    return showAppOutsideStrip(tabId, () => reloadRef.current());
  }, [tabId]);
};

const NO_TAB_IDS: readonly string[] = [];

/** The tab ids of the Q-Apps shown outside the tab strip. */
export const useAppTabIdsOutsideStrip = (): readonly string[] =>
  useSyncExternalStore(
    subscribeToAppsOutsideStrip,
    appTabIdsOutsideStrip,
    () => NO_TAB_IDS
  );
