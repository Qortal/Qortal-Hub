import { atom } from 'jotai';
import { atomWithReset } from 'jotai/utils';
import type { AppRatingData } from '../types/ratings';
import { compareByWeightedRating } from '../utils/appRatingScore';
import {
  type HiddenApps,
  withoutHiddenApps,
} from '../components/Apps/AppPage/appHidden';
import {
  checkedAppStatusesAtom,
  isAppOnNode,
  withCheckedStatuses,
} from '../components/Apps/appNodeStatus';

// Types
export type SortOption =
  | 'alphabetical'
  | 'newest'
  | 'oldest'
  | 'highest_rated'
  | 'most_rated'
  | 'recently_updated';

export type StatusFilterOption = 'all' | 'installed' | 'not_installed';

// Filter atoms
// Best rated first: the newest publishes are often tests.
export const appSortAtom = atomWithReset<SortOption>('highest_rated');
export const appCategoryFilterAtom = atomWithReset<string>('all');
export const appStatusFilterAtom = atomWithReset<StatusFilterOption>('all');
export const appSearchQueryAtom = atomWithReset<string>('');

/** Every published Q-App and website (default resources), as listed. */
const libraryQappsAtom = atom<any[]>([]);

/**
 * The list with Core's newer status for the apps opened since: the list's
 * own is a copy Core saves when asked and reloads every 30 minutes
 * (appNodeStatus.ts).
 */
const libraryQappsWithStatusAtom = atom((get) =>
  withCheckedStatuses(get(libraryQappsAtom), get(checkedAppStatusesAtom))
);

/**
 * The apps their publishers hid from the library (appHidden.ts), and the
 * names the user publishes under, whose own apps stay listed for them.
 */
export const hiddenAppsAtom = atom<HiddenApps>({
  hidden: new Set<string>(),
  ownNames: [],
});

export const HIDE_HIDDEN_APPS_STORAGE_KEY = 'launcher-hide-hidden-apps-v1';

/** The stored choice: hidden apps stay out unless the user chose them. */
export const readHideHiddenApps = (): boolean => {
  try {
    return localStorage.getItem(HIDE_HIDDEN_APPS_STORAGE_KEY) !== 'show';
  } catch {
    return true;
  }
};

// 'unset' rather than null: without strictNullChecks, atom(null) would match
// atom's read-only overload.
const chosenHideHiddenAppsAtom = atom<boolean | 'unset'>('unset');

/**
 * Whether the library leaves out the apps their publishers hid: yes unless the
 * user turned it off (the library's eye button), one choice per device.
 */
export const hideHiddenAppsAtom = atom(
  (get) => {
    const chosen = get(chosenHideHiddenAppsAtom);
    return chosen === 'unset' ? readHideHiddenApps() : chosen;
  },
  (_get, set, next: boolean) => {
    set(chosenHideHiddenAppsAtom, next);
    try {
      localStorage.setItem(
        HIDE_HIDDEN_APPS_STORAGE_KEY,
        next ? 'hide' : 'show'
      );
    } catch {
      // Without storage the choice lasts this session.
    }
  }
);

/**
 * Every published Q-App and website (default resources), as the Q-Apps
 * library loads them, without the ones their publishers hid while the user
 * leaves those out. The top bar suggests from it too.
 */
export const availableQappsAtom = atom(
  (get) => {
    const apps = get(libraryQappsWithStatusAtom);
    if (!get(hideHiddenAppsAtom)) return apps;
    const { hidden, ownNames } = get(hiddenAppsAtom);
    return withoutHiddenApps(apps, hidden, ownNames);
  },
  (_get, set, apps: any[]) => {
    set(libraryQappsAtom, apps);
  }
);

/**
 * Every published Q-App and website, hidden ones too: for finding a named app
 * (an exact name typed in the top bar, a widget's app, a pin's details). The
 * lists people browse read availableQappsAtom.
 */
export const allQappsAtom = atom((get) => get(libraryQappsWithStatusAtom));

type ShownAppPage = {
  service: string;
  name: string;
  /** A widget's page: its APP identifier. */
  identifier?: string | null;
} | null;

/**
 * The Q-App, website or widget whose page is on screen, if any. While it
 * shows, the top bar shows the page's own link (qortal://use-app-page/…).
 * The `null as` keeps it writable for TypeScript: without strictNullChecks, a
 * plain null would match atom's read-only overload.
 */
export const shownAppPageAtom = atom<ShownAppPage>(null as ShownAppPage);

// Current tab atom
export type AppsLibraryTab =
  | 'categories'
  | 'community'
  | 'my-apps'
  | 'official';
export const currentAppsTabAtom = atomWithReset<AppsLibraryTab>('official');

// When opening AppPublish from "Update" on a published app card, pass name + service
export type PublishEditTarget = {
  name: string;
  service: 'APP' | 'WEBSITE';
};
export const publishEditTargetAtom = atomWithReset<PublishEditTarget | null>(
  null
);

// Helper function to filter and sort apps
export const filterAndSortApps = (
  apps: any[],
  options: {
    sort: SortOption;
    category: string;
    status: StatusFilterOption;
    search: string;
    installedApps?: Set<string>;
    ratingsMap?: Map<string, AppRatingData>;
  }
) => {
  const {
    sort,
    category,
    status,
    search,
    installedApps = new Set(),
    ratingsMap,
  } = options;
  // Derive cache key the same way getCacheKey does (service-name, lowercased)
  const getRatingKey = (app: any) =>
    `${(app.service ?? '').toLowerCase()}-${(app.name ?? '').toLowerCase()}`;

  let filtered = [...apps];

  // Filter by search
  if (search) {
    const lowerSearch = search.toLowerCase();
    filtered = filtered.filter(
      (app) =>
        app.name.toLowerCase().includes(lowerSearch) ||
        app?.metadata?.title?.toLowerCase().includes(lowerSearch) ||
        app?.metadata?.description?.toLowerCase().includes(lowerSearch)
    );
  }

  // Filter by category
  if (category && category !== 'all') {
    filtered = filtered.filter((app) => app?.metadata?.category === category);
  }

  // Filter by status
  if (status !== 'all') {
    filtered = filtered.filter((app) => {
      const isInstalled = isAppOnNode(app);
      return status === 'installed' ? isInstalled : !isInstalled;
    });
  }

  // Sort
  switch (sort) {
    case 'newest':
      filtered.sort((a, b) => (b.created || 0) - (a.created || 0));
      break;
    case 'oldest':
      filtered.sort((a, b) => (a.created || 0) - (b.created || 0));
      break;
    case 'alphabetical':
      filtered.sort((a, b) => {
        const nameA = a?.metadata?.title || a.name || '';
        const nameB = b?.metadata?.title || b.name || '';
        return nameA.localeCompare(nameB);
      });
      break;
    case 'highest_rated':
      // Weighted by the number of votes, so one 5-star vote does not outrank
      // an app that many people rated well.
      filtered.sort((a, b) =>
        compareByWeightedRating(
          ratingsMap?.get(getRatingKey(a)) ?? a,
          ratingsMap?.get(getRatingKey(b)) ?? b
        )
      );
      break;
    case 'most_rated':
      filtered.sort((a, b) => {
        const votesA =
          ratingsMap?.get(getRatingKey(a))?.totalVotes ??
          a.totalVotes ??
          a.ratingCount ??
          0;
        const votesB =
          ratingsMap?.get(getRatingKey(b))?.totalVotes ??
          b.totalVotes ??
          b.ratingCount ??
          0;
        return votesB - votesA;
      });
      break;
    case 'recently_updated':
      filtered.sort((a, b) => (b.updated || 0) - (a.updated || 0));
      break;
    default:
      break;
  }

  return filtered;
};

// Derived atom for filtered apps count
export const filteredAppsCountAtom = atom((get) => {
  // This is a placeholder - actual filtering happens in components
  // with access to the full app list
  return 0;
});
