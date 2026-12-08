import { useEffect, useRef, useSyncExternalStore } from 'react';

/**
 * Q-Apps shown outside the tab strip (Q-Manager in a group's chat, the
 * wallets app, Home widgets) while they are mounted, with how to reload
 * each. The account panel checks them with the strip's tabs.
 */
const appsOutsideStrip = new Map<
  symbol,
  { tabId: string; reload: () => void }
>();
let appTabIdsOutside: readonly string[] = [];
const outsideStripListeners = new Set<() => void>();

const appsOutsideStripChanged = () => {
  appTabIdsOutside = [
    ...new Set([...appsOutsideStrip.values()].map(({ tabId }) => tabId)),
  ];
  outsideStripListeners.forEach((listener) => listener());
};

/** Lists a Q-App shown outside the strip until the returned call. */
export const showAppOutsideStrip = (
  tabId: string | number,
  reload: () => void
): (() => void) => {
  const key = Symbol('app outside the strip');
  appsOutsideStrip.set(key, { tabId: String(tabId), reload });
  appsOutsideStripChanged();
  return () => {
    if (appsOutsideStrip.delete(key)) appsOutsideStripChanged();
  };
};

/** The tab ids of the Q-Apps shown outside the strip. */
export const appTabIdsOutsideStrip = (): readonly string[] => appTabIdsOutside;

export const subscribeToAppsOutsideStrip = (listener: () => void) => {
  outsideStripListeners.add(listener);
  return () => {
    outsideStripListeners.delete(listener);
  };
};

/** Reloads the Q-Apps shown outside the strip as `tabId`; false for none. */
export const reloadAppOutsideStrip = (tabId: string): boolean => {
  let found = false;
  appsOutsideStrip.forEach((app) => {
    if (app.tabId !== tabId) return;
    found = true;
    app.reload();
  });
  return found;
};

/**
 * For tests: forgets every app listed here and every listener, without
 * calling the listeners. A component still mounted hears of no change, and
 * reads the emptied list when it next renders; its own clean-ups, run when
 * it unmounts, find nothing left to remove. The chosen names are kept apart,
 * in chosenName.ts: resetChosenNameMemory empties its memory.
 */
export const resetAppsOutsideStrip = () => {
  appsOutsideStrip.clear();
  appTabIdsOutside = [];
  outsideStripListeners.clear();
};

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
