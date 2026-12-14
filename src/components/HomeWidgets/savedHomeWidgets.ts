import { atom } from 'jotai';
import { userInfoAtom } from '../../atoms/global';
import {
  homeLayoutStorageKey,
  isHomePanelShown,
  readHomeLayout,
} from '../Group/HomeDesktop/homeLayout';
import { normalizeSavedWidgets, type SavedHomeWidget } from './homeWidgets';

/**
 * The widgets in Home's Widgets window, kept per account like the rest of
 * Home's layout (the widgets in windows of their own are in it).
 *
 * Before, one list was kept for the whole PC, under this key: every account
 * showed the same widgets, and one whose Home hid the Widgets window had them
 * on Home without seeing them. An account starts from that list once, and
 * keeps its own from then on: the first account signed in after the update,
 * and any account that had a Home layout of its own here, as long as its Home
 * showed the Widgets window. A new account starts with none. The old list
 * stays for older Hubs.
 */
export const HOME_WIDGETS_DEVICE_STORAGE_KEY = 'home-dashboard-widgets-v1';

/** Set once the first account has started from the PC's list. */
export const HOME_WIDGETS_DEVICE_TAKEN_KEY = 'home-dashboard-widgets-v1-taken';

export const homeWidgetsStorageKey = (address: string) =>
  `${HOME_WIDGETS_DEVICE_STORAGE_KEY}:${address}`;

const parseStored = (raw: string | null): SavedHomeWidget[] => {
  try {
    return normalizeSavedWidgets(raw === null ? [] : JSON.parse(raw));
  } catch {
    return [];
  }
};

export const writeSavedHomeWidgets = (
  address: string,
  widgets: SavedHomeWidget[]
) => {
  try {
    window.localStorage.setItem(
      homeWidgetsStorageKey(address),
      JSON.stringify(normalizeSavedWidgets(widgets))
    );
  } catch (error) {
    console.warn('Unable to save the Home widgets.', error);
  }
};

/** What an account without a list of its own starts from (see above). */
const startingWidgets = (address: string): SavedHomeWidget[] => {
  try {
    const storage = window.localStorage;
    const first = storage.getItem(HOME_WIDGETS_DEVICE_TAKEN_KEY) === null;
    if (first) storage.setItem(HOME_WIDGETS_DEVICE_TAKEN_KEY, '1');
    const usedHere = storage.getItem(homeLayoutStorageKey(address)) !== null;
    if (!first && !usedHere) return [];
    if (!isHomePanelShown(readHomeLayout(address), 'widgets')) return [];
    return parseStored(storage.getItem(HOME_WIDGETS_DEVICE_STORAGE_KEY));
  } catch {
    return [];
  }
};

/**
 * The account's widgets. The first read of an account without a list of its
 * own saves the one it starts from, so it no longer follows the PC's list or
 * the Widgets window's switch.
 */
export const readSavedHomeWidgets = (
  address: string | null | undefined
): SavedHomeWidget[] => {
  if (!address || typeof window === 'undefined') return [];
  let raw: string | null;
  try {
    raw = window.localStorage.getItem(homeWidgetsStorageKey(address));
  } catch {
    return [];
  }
  if (raw !== null) return parseStored(raw);
  const start = startingWidgets(address);
  writeSavedHomeWidgets(address, start);
  return start;
};

// Bumped on each save, so the list is read again.
const savedWidgetsChangesAtom = atom(0);

// The address alone: other changes to the user's info don't read it again.
const addressAtom = atom(
  (get): string | undefined => get(userInfoAtom)?.address || undefined
);

/** The signed-in account's widgets on Home, with their places. */
export const savedHomeWidgetsAtom = atom(
  (get): SavedHomeWidget[] => {
    get(savedWidgetsChangesAtom);
    return readSavedHomeWidgets(get(addressAtom));
  },
  (
    get,
    set,
    update:
      | SavedHomeWidget[]
      | ((current: SavedHomeWidget[]) => SavedHomeWidget[])
  ) => {
    const address = get(addressAtom);
    // Signed out: there is no Home to change.
    if (!address) return;
    const current = get(savedHomeWidgetsAtom);
    const next = typeof update === 'function' ? update(current) : update;
    if (next === current) return;
    writeSavedHomeWidgets(address, next);
    set(savedWidgetsChangesAtom, (count) => count + 1);
  }
);
