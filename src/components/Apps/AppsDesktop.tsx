import {
  createRef,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';

import { flushSync } from 'react-dom';

import type { ReactNode } from 'react';
import {
  closestCenter,
  type CollisionDetection,
  DndContext,
  DragEndEvent,
  PointerSensor,
  useSensor,
  useSensors,
} from '@dnd-kit/core';
import {
  horizontalListSortingStrategy,
  SortableContext,
} from '@dnd-kit/sortable';
import { isLauncherSubPage } from './AppsLauncher';
import { AppsDevModeHome } from './AppsDevModeHome';
import { Spacer } from '../../common/Spacer';
import { getBaseApiReact } from '../../App';
import {
  executeEvent,
  subscribeToEvent,
  unsubscribeFromEvent,
} from '../../utils/events';
import { clearSessionPermissionsByTabId } from '../../qortal/qortal-requests';
import {
  APPS_HORIZONTAL_TAB_HEIGHT_PX,
  AppsHorizontalTabAddButton,
  AppsHorizontalTabBar,
  AppsHorizontalTabScrollArea,
  AppsHorizontalTabScroller,
  AppsParent,
} from './Apps-styles';
import AppViewerContainer from './AppViewerContainer';
import TabComponent from './TabComponent';
import ShortUniqueId from 'short-unique-id';
import {
  RatingsCacheInitializer,
  useAppRatings,
} from '../../hooks/useAppRatings';
import { PendingVotesWatcher } from './AppPage/PendingVotesWatcher';
import { QAppContextMenu } from './QAppContextMenu/QAppContextMenu';
import { QAppSavesNotice } from './QAppContextMenu/QAppSavesNotice';
import AddRoundedIcon from '@mui/icons-material/AddRounded';
import { CustomizedSnackbars } from '../Snackbar/Snackbar';
import {
  Box,
  Button,
  Dialog,
  DialogActions,
  DialogContent,
  DialogContentText,
  DialogTitle,
  useTheme,
} from '@mui/material';
import { alpha } from '@mui/material/styles';
import {
  appsSubPageCanGoBackAtom,
  enabledDevModeAtom,
  navigationControllerAtom,
  isNewTabWindowAtom,
  userInfoAtom,
} from '../../atoms/global';
import { allQappsAtom, availableQappsAtom } from '../../atoms/appsAtoms';
import { useCheckedStatusesFollowNode } from './useAppStatusCheck';
import {
  isPinnedApp,
  pinnedAppOfTab,
  usePinnedAppsList,
  useTogglePinnedApp,
} from '../../hooks/usePinnedApps';
import { useAtom, useAtomValue, useSetAtom } from 'jotai';
import { useTranslation } from 'react-i18next';
import {
  TIME_MINUTES_2_IN_MILLISECONDS,
  TIME_MINUTES_20_IN_MILLISECONDS,
} from '../../constants/constants';
import { appChromeOffsetPx } from '../Desktop/CustomTitleBar';
import { extractComponents } from '../Chat/MessageDisplay';
import { QORTAL_PROTOCOL } from '../../constants/constants';
import { QCHAT_INTERNAL_TAB_ID } from '../../utils/openQChatTab';
import {
  dialogActionsSx,
  dialogContentSx,
  dialogContentTextSx,
  dialogTitleSx,
  getDialogDangerButtonSx,
  getDialogPaperSx,
  getDialogSecondaryButtonSx,
} from '../App/dialogSurface';

import {
  keptOpenNoteKey,
  otherTabIds,
  pickNextTabFromMru,
  staysOpenWithOthers,
  tabIdsToTheRight,
  tabToShowAfterClose,
} from './tabSelection';
import { useHiddenAppsLoader } from './AppPage/useHiddenApps';
import { namesOwnResources } from './libraryResources';
import {
  isPinnedTab,
  moveTabWithinGroup,
  pinnedFirst,
  setTabPinned,
} from './tabPinning';
import {
  layoutTabStrip,
  PINNED_TAB_WIDTH_PX,
  scrollLeftToShow,
  TAB_IDEAL_WIDTH_PX,
  TAB_STRIP_GAP_PX,
  wheelScrollPx,
} from './tabStripLayout';
import {
  createTabSessionWriter,
  isPrivateTabToReopen,
  loadTabSession,
  reportedAppPath,
  restoredTab,
  serializeTabSession,
  tabFlags,
  type TabSession,
  type TabSessionWriter,
} from './tabSession';
import { useHandlePrivateApps } from '../../hooks/useHandlePrivateApps';
import { isSamePrivateApp } from '../../hooks/privatePinnedApps';
import { isSameResourceIdentifier } from './resourceIdentifier';
import {
  canGoBackInLauncher,
  isLauncherTab,
  keepOpenLauncherStates,
  launcherPageBack,
  launcherTabToShow,
  type LauncherTabState,
  newLauncherTab,
  newLauncherTabState,
  restartLauncher,
  showAppInfo,
  showCategory,
} from './launcherTabs';
import { LauncherTabView } from './LauncherTabView';
import { forgetTabActivity, isTabBusy } from './tabActivity';
import {
  holdsAnApp,
  MAX_OPEN_APP_TABS,
  tabAtItsPage,
  tabsToPutToSleep,
} from './tabSleep';

import { useTabShortcuts } from './useTabShortcuts';

const uid = new ShortUniqueId({ length: 8 });
/** A launcher tab's page until it has one of its own. */
const INITIAL_LAUNCHER_TAB_STATE = newLauncherTabState();
const MIN_LIBRARY_APPS_BEFORE_SLOW_POLL = 10;
/** Bounded MRU stack (tab ids only) for "last visited" after closing the active tab */
const MAX_TAB_MRU_DEPTH = 64;

/** A restored private app being downloaded and decrypted again. */
type PrivateReopenRequest = { tabId: string; address: string };

type CloseTabsOptions = {
  /**
   * The tab was closed on its own: its ×, a middle click, Ctrl+W. A pinned
   * tab closes too, and a locked one asks first. Otherwise (Close all tabs,
   * Close other tabs, Close tabs to the right) pinned and locked tabs stay
   * open, and a note says so.
   */
  direct?: boolean;
  /** The close of a locked tab was confirmed. */
  confirmed?: boolean;
  /**
   * Closed with the mouse on the strip: the tabs keep their widths until the
   * pointer leaves it, so the next tab's × comes where the last one was.
   */
  holdWidths?: boolean;
  /**
   * The tab whose menu closed them: it shows if the tab on screen closes,
   * as in a browser.
   */
  showTabId?: string;
};

const SIDEBAR_CHROME_TRANSITION = '200ms cubic-bezier(0.2, 0, 0, 1)';

const restrictTabsToHorizontalAxis = ({ transform }) => ({
  ...transform,
  y: 0,
});

const restrictTabsToStrip = ({
  activeNodeRect,
  containerNodeRect,
  transform,
}) => {
  if (!activeNodeRect || !containerNodeRect) {
    return {
      ...transform,
      y: 0,
    };
  }

  const minX = containerNodeRect.left - activeNodeRect.left;
  const maxX = containerNodeRect.right - activeNodeRect.right;

  return {
    ...transform,
    x: Math.min(Math.max(transform.x, minX), maxX),
    y: 0,
  };
};

function normalizeQortalInput(value: string) {
  const trimmed = (value || '').trim();
  if (!trimmed) return '';
  if (/^qortal:\/\//i.test(trimmed)) return trimmed;
  return `${QORTAL_PROTOCOL}${trimmed}`;
}

/** Local dev / preview iframe tab (not a published Q-App); has no `service` (Q-Chat uses INTERNAL). */
function isLocalDevTab(tab: { service?: string } | null | undefined) {
  return !!tab && !tab.service;
}

const DEV_MODE_SIDEBAR_SAFE_INSET_PX = 88;

type InternalTabVisibilityArgs = {
  isVisible: boolean;
  tab: any;
};

type RenderInternalTabArgs = {
  hide: boolean;
  isSelected: boolean;
  tab: any;
};

type AppsDesktopProps = {
  mode: string;
  setMode: (mode: string) => void;
  devMode: string;
  setDevMode: (mode: string) => void;
  desktopViewMode: string;
  setDesktopViewMode: (mode: string) => void;
  onInternalTabVisibilityChange?: (args: InternalTabVisibilityArgs) => void;
  renderInternalTab?: (args: RenderInternalTabArgs) => ReactNode;
  show: boolean;
};

export const AppsDesktop = ({
  mode,
  setMode,
  devMode,
  setDevMode,
  desktopViewMode,
  setDesktopViewMode,
  onInternalTabVisibilityChange,
  renderInternalTab,
  show,
}: AppsDesktopProps) => {
  const theme = useTheme();
  const navigationController = useAtomValue(navigationControllerAtom);
  const userInfo = useAtomValue(userInfoAtom);
  const myName = userInfo?.name;
  const myAddress = userInfo?.address;
  // Apps their publishers hid stay out of the library (appHidden.ts).
  useHiddenAppsLoader(myAddress, myName);
  // Core's answers about apps opened since are for the node in use.
  useCheckedStatusesFollowNode();
  const [availableQapps, setAvailableQapps] = useAtom(availableQappsAtom);
  // Hidden from the library too: pins keep their details.
  const allQapps = useAtomValue(allQappsAtom);
  const availableQappsCountRef = useRef(0);
  const [tabs, setTabs] = useState([]);
  const [viewerTabOrder, setViewerTabOrder] = useState<string[]>([]);
  const [selectedTab, setSelectedTab] = useState(null);
  const selectedTabRef = useRef(selectedTab);
  selectedTabRef.current = selectedTab;
  // Each launcher tab's page (launcherTabs.ts), by tab id.
  const [launcherTabStates, setLauncherTabStates] = useState<
    Record<string, LauncherTabState>
  >({});
  // Only Dev Mode's own new tab page sets it now: the launcher is a tab.
  const [isNewTabWindow, setIsNewTabWindow] = useAtom(isNewTabWindowAtom);
  const [categories, setCategories] = useState([]);
  const iframeRefs = useRef({});
  const tabsTokenRef = useRef(0);
  const { refreshRatings } = useAppRatings();
  const [showCloseTabDialog, setShowCloseTabDialog] = useState(false);
  const [pendingTabToRemove, setPendingTabToRemove] = useState(null);
  const [openSnack, setOpenSnack] = useState(false);
  const [infoSnack, setInfoSnack] = useState<{
    message: string;
    type: 'warning' | 'error' | 'success' | 'info';
  } | null>(null);
  const [sidebarOffsetPx, setSidebarOffsetPx] = useState(0);
  const [enteringTabIds, setEnteringTabIds] = useState<string[]>([]);
  const [tabWidthPx, setTabWidthPx] = useState(TAB_IDEAL_WIDTH_PX);
  // While tabs are closed with the mouse, the others keep the width they had
  // (null when they don't): the tab that moves up comes with its × under the
  // pointer, as in a browser. They still shrink to fit, in a narrower
  // window for one, but they never grow until the hold ends.
  const [heldTabWidthPx, setHeldTabWidthPx] = useState<number | null>(null);
  const shownTabWidthPx =
    heldTabWidthPx === null ? tabWidthPx : Math.min(heldTabWidthPx, tabWidthPx);
  // The tab on screen after a close with the mouse: it waits for the hold to
  // end before it scrolls into view. A tab chosen meanwhile doesn't wait.
  const heldShownTabIdRef = useRef<string | null>(null);
  const tabScrollerRef = useRef<HTMLDivElement | null>(null);
  const tabScrollAreaRef = useRef<HTMLDivElement | null>(null);
  const tabAddButtonRef = useRef<HTMLButtonElement | null>(null);
  const tabsToNavTimeoutRef = useRef<number | null>(null);
  const tabEntryCleanupTimeoutRef = useRef<number | null>(null);
  // Updates sent a moment after a tab changes: none may come once this view
  // is gone (a sign-out, the window closing).
  const lateEventTimersRef = useRef(new Set<number>());
  const sendLater = useCallback((send: () => void, delayMs: number) => {
    const timer = window.setTimeout(() => {
      lateEventTimersRef.current.delete(timer);
      send();
    }, delayMs);
    lateEventTimersRef.current.add(timer);
  }, []);
  const recentTabIdsRef = useRef<string[]>([]);
  const tabPointerUnlockTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null
  );
  const tabInteractionLockedRef = useRef(false);
  // The account whose open tabs are kept (tabSession.ts), once they are read.
  const [sessionAddress, setSessionAddress] = useState<string | null>(null);
  const storedSessionRef = useRef<TabSession | null>(null);
  const sessionWriterRef = useRef<TabSessionWriter | null>(null);
  // The tabs whose app is loaded (awake). A restored tab loads the first time
  // it is selected. Past MAX_AWAKE_APP_TABS apps, the one viewed least
  // recently goes to sleep (tabSleep.ts), and loads again when selected.
  const [shownTabIds, setShownTabIds] = useState<Set<string>>(() => new Set());
  const shownTabIdsRef = useRef(shownTabIds);
  shownTabIdsRef.current = shownTabIds;
  const { openApp: openPrivateApp } = useHandlePrivateApps();
  // The hook hands out a new `openApp` on every render: keep the latest.
  const openPrivateAppRef = useRef(openPrivateApp);
  openPrivateAppRef.current = openPrivateApp;
  // Restored private apps being downloaded and decrypted again, by tab.
  const reopenRequestsRef = useRef<Map<string, PrivateReopenRequest>>(
    new Map()
  );
  // What a request is checked against when it ends: the tabs and the account
  // as last drawn, and whether this view is still there (signing out removes
  // it, and the next account gets a new one).
  const tabsRef = useRef(tabs);
  tabsRef.current = tabs;
  const myAddressRef = useRef(myAddress);
  myAddressRef.current = myAddress;
  const navigationControllerRef = useRef(navigationController);
  navigationControllerRef.current = navigationController;
  const isMountedRef = useRef(true);
  const sensors = useSensors(
    useSensor(PointerSensor, {
      activationConstraint: {
        distance: 8,
      },
    })
  );
  const { t } = useTranslation(['auth', 'core', 'group', 'question']);

  // The open tabs come back after a restart: once, when the account is first
  // known, and never over tabs already opened in this run.
  useEffect(() => {
    if (!myAddress || sessionAddress) return;
    const saved = loadTabSession(myAddress, MAX_OPEN_APP_TABS);
    storedSessionRef.current = saved;
    if (tabs.length === 0 && saved.tabs.length > 0) {
      setTabs(pinnedFirst(saved.tabs.map(restoredTab)));
      // Hub starts on Home and its Apps button opens the launcher, so no
      // restored tab is selected, and none loads, until one is chosen. The
      // one that was selected is the first Hub falls back to.
      recentTabIdsRef.current = saved.selectedTabId
        ? [saved.selectedTabId]
        : [];
    }
    setSessionAddress(myAddress);
  }, [myAddress, sessionAddress, tabs.length]);

  useEffect(() => {
    if (!sessionAddress) return;
    const writer = createTabSessionWriter(sessionAddress, {
      saved: storedSessionRef.current ?? undefined,
    });
    sessionWriterRef.current = writer;
    const flush = () => writer.flush();
    window.addEventListener('pagehide', flush);
    window.addEventListener('beforeunload', flush);
    return () => {
      window.removeEventListener('pagehide', flush);
      window.removeEventListener('beforeunload', flush);
      writer.flush();
      sessionWriterRef.current = null;
    };
  }, [sessionAddress]);

  // Saves the tabs, their order, the selected one (or, while none is, the
  // last one selected) and where each app is. Launcher tabs are not kept, so
  // while one shows, the tab kept as selected is the last other one viewed.
  useEffect(() => {
    if (!sessionAddress || myAddress !== sessionAddress) return;
    const selectedTabId =
      (isLauncherTab(selectedTab) ? null : selectedTab?.tabId) ??
      pickNextTabFromMru(
        tabs.filter((tab) => !isLauncherTab(tab)),
        recentTabIdsRef.current
      )?.tabId;
    sessionWriterRef.current?.update(
      serializeTabSession(tabs, selectedTabId, MAX_OPEN_APP_TABS, (tab) =>
        reportedAppPath(tab, navigationController?.[tab.tabId]?.currentLink)
      )
    );
  }, [
    myAddress,
    navigationController,
    selectedTab?.tabId,
    sessionAddress,
    tabs,
  ]);

  // An app keeps its tab awake while it waits for Hub or saves a file
  // (tabActivity.ts), and while its webview says sound is playing.
  const isTabKeptAwake = useCallback((tab) => {
    if (isTabBusy(tab?.tabId)) return true;
    try {
      return !!iframeRefs.current[tab?.tabId]?.current?.isCurrentlyAudible?.();
    } catch {
      return false;
    }
  }, []);

  // The tab selected loads. If that makes more apps loaded than
  // MAX_AWAKE_APP_TABS, the ones viewed least recently that can sleep go to
  // sleep, each keeping the page its app was on to load at when selected.
  // An app that takes the place of the launcher tab on screen keeps its tab
  // id, so this runs again when the tab on screen starts holding an app.
  const selectedHoldsAnApp = holdsAnApp(selectedTab);
  useEffect(() => {
    const tabId = selectedTab?.tabId;
    if (!tabId) return;
    // Closed tabs leave the set.
    const open = new Set(tabsRef.current.map((tab) => tab?.tabId));
    const awake = new Set(
      [...shownTabIdsRef.current].filter((id) => open.has(id))
    ).add(tabId);
    // A private app still waiting to be reopened has nothing loaded yet.
    const waiting = new Set(
      tabsRef.current.filter(isPrivateTabToReopen).map((tab) => tab.tabId)
    );
    const sleepers = tabsToPutToSleep({
      awakeTabIds: new Set([...awake].filter((id) => !waiting.has(id))),
      isBusy: isTabKeptAwake,
      recentTabIds: [...recentTabIdsRef.current, tabId],
      shownTabId: tabId,
      tabs: tabsRef.current,
    });
    if (sleepers.length > 0) {
      const asleep = new Set(sleepers);
      const links = navigationControllerRef.current;
      sleepers.forEach((id) => awake.delete(id));
      setTabs((prev) => {
        let changed = false;
        const next = prev.map((tab) => {
          if (!asleep.has(tab?.tabId)) return tab;
          const atItsPage = tabAtItsPage(tab, links?.[tab.tabId]?.currentLink);
          if (atItsPage !== tab) changed = true;
          return atItsPage;
        });
        return changed ? next : prev;
      });
    }
    const current = shownTabIdsRef.current;
    if (
      awake.size !== current.size ||
      [...awake].some((id) => !current.has(id))
    ) {
      setShownTabIds(awake);
    }
  }, [isTabKeptAwake, selectedHoldsAnApp, selectedTab?.tabId]);

  useEffect(() => {
    isMountedRef.current = true;
    const requests = reopenRequestsRef.current;
    return () => {
      isMountedRef.current = false;
      requests.clear();
    };
  }, []);

  // A request still counts while this view shows the account that made it
  // and its tab is still in the strip, waiting for its app.
  const isReopenWanted = useCallback(
    (request: PrivateReopenRequest) =>
      isMountedRef.current &&
      myAddressRef.current === request.address &&
      reopenRequestsRef.current.get(request.tabId) === request &&
      tabsRef.current.some(
        (tab) => tab?.tabId === request.tabId && isPrivateTabToReopen(tab)
      ),
    []
  );

  // The reopened app takes its tab's place and keeps the tab's marks. The
  // selection stays as it is: the app shows only if its tab is selected.
  const finishReopen = useCallback(
    (request: PrivateReopenRequest, appTab) => {
      if (!isReopenWanted(request)) return;
      const waiting = tabsRef.current.find(
        (tab) => tab?.tabId === request.tabId
      );
      const reopened = {
        ...tabFlags(waiting),
        ...appTab,
        tabId: request.tabId,
      };
      setTabs((prev) =>
        prev.map((tab) =>
          tab?.tabId === request.tabId && isPrivateTabToReopen(tab)
            ? reopened
            : tab
        )
      );
      setSelectedTab((selected) =>
        selected?.tabId === request.tabId ? reopened : selected
      );
    },
    [isReopenWanted]
  );

  // A restored private app is downloaded and decrypted again when its tab is
  // selected. The request belongs to that tab and to the account that made
  // it: closing the tab, or signing out, drops it.
  const reopenPrivateTab = useCallback(
    (tab) => {
      if (!isPrivateTabToReopen(tab)) return;
      const address = myAddressRef.current;
      const requests = reopenRequestsRef.current;
      if (!address || requests.has(tab.tabId)) return;
      const request: PrivateReopenRequest = { tabId: tab.tabId, address };
      requests.set(tab.tabId, request);
      Promise.resolve()
        .then(() =>
          openPrivateAppRef.current(
            tab.privateAppProperties,
            false,
            undefined,
            {
              isWanted: () => isReopenWanted(request),
              openTab: (appTab) => finishReopen(request, appTab),
            }
          )
        )
        .catch((error) => console.error(error))
        .finally(() => {
          if (requests.get(tab.tabId) === request) {
            requests.delete(tab.tabId);
          }
        });
    },
    [finishReopen, isReopenWanted]
  );

  useEffect(() => {
    if (isPrivateTabToReopen(selectedTab)) reopenPrivateTab(selectedTab);
  }, [reopenPrivateTab, selectedTab]);

  const myApp = useMemo(() => {
    return availableQapps.find(
      (app) => app.name === myName && app.service === 'APP'
    );
  }, [myName, availableQapps]);

  const myWebsite = useMemo(() => {
    return availableQapps.find(
      (app) => app.name === myName && app.service === 'WEBSITE'
    );
  }, [myName, availableQapps]);

  useEffect(() => {
    setViewerTabOrder((prev) => {
      const nextIds = tabs
        .map((tab) => tab?.tabId)
        .filter((tabId): tabId is string => !!tabId);
      const nextIdSet = new Set(nextIds);
      const kept = prev.filter((tabId) => nextIdSet.has(tabId));
      const keptSet = new Set(kept);
      const appended = nextIds.filter((tabId) => !keptSet.has(tabId));
      const next = [...kept, ...appended];

      if (
        next.length === prev.length &&
        next.every((tabId, index) => tabId === prev[index])
      ) {
        return prev;
      }

      return next;
    });
  }, [tabs]);

  const tabsById = useMemo(() => {
    const byId = new Map<string, any>();
    tabs.forEach((tab) => {
      if (tab?.tabId) {
        byId.set(tab.tabId, tab);
      }
    });
    return byId;
  }, [tabs]);

  const viewerTabs = useMemo(() => {
    return viewerTabOrder.map((tabId) => tabsById.get(tabId)).filter(Boolean);
  }, [tabsById, viewerTabOrder]);

  // `tabs` keeps the pinned tabs first; they sit apart from the others,
  // which scroll once they are at their narrowest.
  const pinnedTabs = useMemo(() => tabs.filter(isPinnedTab), [tabs]);
  const unpinnedTabs = useMemo(
    () => tabs.filter((tab) => !isPinnedTab(tab)),
    [tabs]
  );
  const pinnedTabIds = useMemo(
    () => new Set(pinnedTabs.map((tab) => tab.tabId)),
    [pinnedTabs]
  );

  useEffect(() => {
    if (tabsToNavTimeoutRef.current !== null) {
      window.clearTimeout(tabsToNavTimeoutRef.current);
    }
    tabsTokenRef.current += 1;
    const tabsToken = tabsTokenRef.current;
    tabsToNavTimeoutRef.current = window.setTimeout(() => {
      executeEvent('setTabsToNav', {
        data: {
          tabs: tabs,
          selectedTab: selectedTab,
          isNewTabWindow: isNewTabWindow,
          tabsToken,
        },
      });
    }, 100);
    return () => {
      if (tabsToNavTimeoutRef.current !== null) {
        window.clearTimeout(tabsToNavTimeoutRef.current);
        tabsToNavTimeoutRef.current = null;
      }
    };
  }, [show, tabs, selectedTab, isNewTabWindow]);

  useEffect(() => {
    if (desktopViewMode !== 'dev' || devMode !== 'home' || isNewTabWindow) {
      return;
    }

    if (selectedTab) {
      setSelectedTab(null);
    }

    tabsTokenRef.current += 1;
    const tabsToken = tabsTokenRef.current;
    executeEvent('setTabsToNav', {
      data: {
        tabs,
        selectedTab: null,
        isNewTabWindow: false,
        tabsToken,
      },
    });
    executeEvent('forceNavClear', { data: { tabsToken } });
    executeEvent('clearNavInput', {});
  }, [desktopViewMode, devMode, isNewTabWindow, selectedTab, tabs]);

  useEffect(() => {
    const id = selectedTab?.tabId;
    if (!id) return;
    const prev = recentTabIdsRef.current;
    const filtered = prev.filter((x) => x !== id);
    filtered.push(id);
    recentTabIdsRef.current =
      filtered.length > MAX_TAB_MRU_DEPTH
        ? filtered.slice(-MAX_TAB_MRU_DEPTH)
        : filtered;
  }, [selectedTab?.tabId]);

  useEffect(() => {
    const lateEventTimers = lateEventTimersRef.current;
    return () => {
      if (tabEntryCleanupTimeoutRef.current !== null) {
        window.clearTimeout(tabEntryCleanupTimeoutRef.current);
      }
      if (tabPointerUnlockTimerRef.current !== null) {
        clearTimeout(tabPointerUnlockTimerRef.current);
        tabPointerUnlockTimerRef.current = null;
      }
      lateEventTimers.forEach((timer) => window.clearTimeout(timer));
      lateEventTimers.clear();
      tabInteractionLockedRef.current = false;
    };
  }, []);

  useEffect(() => {
    onInternalTabVisibilityChange?.({
      isVisible:
        !!show &&
        !isNewTabWindow &&
        selectedTab?.internal === QCHAT_INTERNAL_TAB_ID,
      tab: selectedTab,
    });
  }, [isNewTabWindow, onInternalTabVisibilityChange, selectedTab, show]);

  // Tabs stay at their ideal width while they fit, then shrink evenly down to
  // a minimum, after which they scroll (tabStripLayout.ts).
  const updateTabStripLayout = useCallback(() => {
    const scroller = tabScrollerRef.current;
    if (!scroller || unpinnedTabs.length === 0) {
      setTabWidthPx(TAB_IDEAL_WIDTH_PX);
      return;
    }
    if (!show || scroller.clientWidth < 32) {
      return;
    }
    const cs = getComputedStyle(scroller);
    const padL = parseFloat(cs.paddingLeft) || 0;
    const padR = parseFloat(cs.paddingRight) || 0;
    const { tabWidthPx: nextTabWidthPx } = layoutTabStrip({
      addButtonPx: tabAddButtonRef.current?.offsetWidth ?? 36,
      availablePx: Math.floor(scroller.clientWidth - padL - padR),
      gapPx: parseFloat(cs.columnGap) || TAB_STRIP_GAP_PX,
      pinnedCount: pinnedTabs.length,
      unpinnedCount: unpinnedTabs.length,
    });
    setTabWidthPx(nextTabWidthPx);
  }, [show, pinnedTabs.length, unpinnedTabs.length]);

  useLayoutEffect(() => {
    updateTabStripLayout();
    const id = window.requestAnimationFrame(() => updateTabStripLayout());
    return () => window.cancelAnimationFrame(id);
  }, [updateTabStripLayout, sidebarOffsetPx]);

  useLayoutEffect(() => {
    const scroller = tabScrollerRef.current;
    const addBtn = tabAddButtonRef.current;
    if (!scroller) return;
    const ro = new ResizeObserver(() => updateTabStripLayout());
    ro.observe(scroller);
    if (addBtn) {
      ro.observe(addBtn);
    }
    return () => ro.disconnect();
  }, [updateTabStripLayout]);

  // The hold on the tab widths ends once the strip is out of sight, and when
  // a tab opens: the tabs fit the strip again, the new one included.
  const tabCountRef = useRef(tabs.length);
  useLayoutEffect(() => {
    if (!show || tabs.length > tabCountRef.current) {
      setHeldTabWidthPx(null);
    }
    tabCountRef.current = tabs.length;
  }, [show, tabs.length]);

  // Keeps the selected tab in view when the tabs scroll, a new one included.
  // Not the tab shown after a close with the mouse, while the widths are held:
  // scrolling would move the tabs under the pointer, so it comes into view
  // after. Any tab chosen meanwhile comes into view at once.
  useLayoutEffect(() => {
    const area = tabScrollAreaRef.current;
    const selectedTabId = selectedTab?.tabId;
    if (!area || !selectedTabId) return;
    if (
      heldTabWidthPx !== null &&
      selectedTabId === heldShownTabIdRef.current
    ) {
      return;
    }
    heldShownTabIdRef.current = null;
    const tabElement = Array.from(
      area.querySelectorAll<HTMLElement>('[data-tab-id]')
    ).find((element) => element.dataset.tabId === selectedTabId);
    if (!tabElement) return;
    const nextScrollLeft = scrollLeftToShow({
      endPx: tabElement.offsetLeft + tabElement.offsetWidth,
      scrollLeft: area.scrollLeft,
      startPx: tabElement.offsetLeft,
      viewPx: area.clientWidth,
    });
    if (nextScrollLeft !== area.scrollLeft) {
      area.scrollLeft = nextScrollLeft;
    }
  }, [
    heldTabWidthPx,
    pinnedTabs.length,
    selectedTab?.tabId,
    show,
    shownTabWidthPx,
    unpinnedTabs.length,
  ]);

  // A mouse wheel over the strip moves the scrolling tabs sideways. The
  // listener is not passive, so the page underneath doesn't scroll too.
  useEffect(() => {
    const scroller = tabScrollerRef.current;
    if (!scroller) return;
    const handleWheel = (event: WheelEvent) => {
      const area = tabScrollAreaRef.current;
      if (!area || event.ctrlKey) return;
      const maxScrollLeft = area.scrollWidth - area.clientWidth;
      if (maxScrollLeft <= 0) return;
      // A sideways swipe over the tabs already scrolls them.
      const sideways = Math.abs(event.deltaX) > Math.abs(event.deltaY);
      if (sideways && area.contains(event.target as Node)) return;
      event.preventDefault();
      const nextScrollLeft = Math.min(
        maxScrollLeft,
        Math.max(0, area.scrollLeft + wheelScrollPx(event, area.clientWidth))
      );
      if (nextScrollLeft !== area.scrollLeft) {
        area.scrollLeft = nextScrollLeft;
      }
    };
    scroller.addEventListener('wheel', handleWheel, { passive: false });
    return () => scroller.removeEventListener('wheel', handleWheel);
  }, []);

  // A new launcher tab fades in where the + is.
  const animateTabEntry = useCallback((tabId: string) => {
    if (tabEntryCleanupTimeoutRef.current !== null) {
      window.clearTimeout(tabEntryCleanupTimeoutRef.current);
    }
    setEnteringTabIds([tabId]);
    tabEntryCleanupTimeoutRef.current = window.setTimeout(() => {
      tabEntryCleanupTimeoutRef.current = null;
      setEnteringTabIds([]);
    }, 220);
  }, []);

  const getCategories = useCallback(async () => {
    try {
      const url = `${getBaseApiReact()}/arbitrary/categories`;

      const response = await fetch(url, {
        method: 'GET',
        headers: {
          'Content-Type': 'application/json',
        },
      });
      if (!response?.ok) return;
      const responseData = await response.json();

      setCategories(responseData);
    } catch (error) {
      console.log(error);
    }
  }, []);

  const getQapps = useCallback(async () => {
    try {
      let apps = [];
      let websites = [];
      const url = `${getBaseApiReact()}/arbitrary/resources/search?service=APP&default=true&mode=ALL&limit=0&includestatus=true&includemetadata=true`;

      const response = await fetch(url, {
        method: 'GET',
        headers: {
          'Content-Type': 'application/json',
        },
      });

      if (!response?.ok) return;
      const responseData = await response.json();
      const urlWebsites = `${getBaseApiReact()}/arbitrary/resources/search?service=WEBSITE&default=true&mode=ALL&limit=0&includestatus=true&includemetadata=true`;

      const responseWebsites = await fetch(urlWebsites, {
        method: 'GET',
        headers: {
          'Content-Type': 'application/json',
        },
      });

      if (!responseWebsites?.ok) return;
      const responseDataWebsites = await responseWebsites.json();

      apps = responseData;
      websites = responseDataWebsites;
      const combine = [...apps, ...websites];
      const nextAvailableQapps = namesOwnResources(combine);
      availableQappsCountRef.current = nextAvailableQapps.length;
      setAvailableQapps(nextAvailableQapps);
    } catch (error) {
      console.log(error);
    }
  }, []);
  useEffect(() => {
    getCategories();
  }, [getCategories]);

  useEffect(() => {
    let isMounted = true;
    let timeoutId: ReturnType<typeof setTimeout> | null = null;

    const scheduleNextFetch = () => {
      if (!isMounted) {
        return;
      }

      const delay =
        availableQappsCountRef.current < MIN_LIBRARY_APPS_BEFORE_SLOW_POLL
          ? TIME_MINUTES_2_IN_MILLISECONDS
          : TIME_MINUTES_20_IN_MILLISECONDS;

      timeoutId = setTimeout(() => {
        void fetchAndSchedule();
      }, delay);
    };

    const fetchAndSchedule = async () => {
      await getQapps();
      scheduleNextFetch();
    };

    void fetchAndSchedule();

    return () => {
      isMounted = false;
      if (timeoutId) {
        clearTimeout(timeoutId);
      }
    };
  }, [getQapps]);

  const updateLauncherTab = useCallback(
    (tabId: string, change: (state: LauncherTabState) => LauncherTabState) => {
      setLauncherTabStates((prev) => {
        const current = prev[tabId] ?? newLauncherTabState();
        const next = change(current);
        return next === prev[tabId] ? prev : { ...prev, [tabId]: next };
      });
    },
    []
  );

  // A closed launcher tab, or one an app took the place of, leaves its page.
  useEffect(() => {
    setLauncherTabStates((prev) => keepOpenLauncherStates(prev, tabs));
  }, [tabs]);

  // A category, and an app's details opened from one, open in the launcher
  // tab on screen: only that one can be clicked. (What opens in a tab says
  // where it came from: addTabFunc. An app's page itself: showAppPage.)
  useEffect(() => {
    const showInLauncherTab = (
      change: (state: LauncherTabState) => LauncherTabState
    ) => {
      const tab = selectedTabRef.current;
      if (isLauncherTab(tab)) updateLauncherTab(tab.tabId, change);
    };
    const onAppInfoFromCategory = (e) =>
      showInLauncherTab((state) => showAppInfo(state, e.detail?.data, true));
    const onCategory = (e) =>
      showInLauncherTab((state) => showCategory(state, e.detail?.data));

    subscribeToEvent('selectedAppInfoCategory', onAppInfoFromCategory);
    subscribeToEvent('selectedCategory', onCategory);

    return () => {
      unsubscribeFromEvent('selectedAppInfoCategory', onAppInfoFromCategory);
      unsubscribeFromEvent('selectedCategory', onCategory);
    };
  }, [updateLauncherTab]);

  // A launcher tab whose publish form holds input that is not published yet
  // is locked: it asks before it closes, as a Q-App's locked tab does. The
  // ids are also kept here as they are told, for an app that arrives after
  // the click that opened it (a private app is decrypted first): it does not
  // take the place of such a tab.
  const unsavedLauncherTabIdsRef = useRef(new Set<string>());
  const setLauncherTabUnsaved = useCallback(
    (tabId: string, hasUnsavedInput: boolean) => {
      if (hasUnsavedInput) unsavedLauncherTabIdsRef.current.add(tabId);
      else unsavedLauncherTabIdsRef.current.delete(tabId);
      setTabs((prev) => {
        const index = prev.findIndex((tab) => tab?.tabId === tabId);
        const tab = prev[index];
        if (!isLauncherTab(tab) || !!tab.lock === hasUnsavedInput) {
          return prev;
        }
        const { lock: _lock, ...unlocked } = tab;
        const next = [...prev];
        next[index] = hasUnsavedInput ? { ...unlocked, lock: true } : unlocked;
        return next;
      });
    },
    []
  );

  const navigateBackFunc = useCallback(() => {
    if (desktopViewMode === 'dev') {
      if (
        [
          'category',
          'appInfo-from-category',
          'appInfo',
          'library',
          'publish',
        ].includes(devMode)
      ) {
        if (devMode === 'category') {
          setDevMode('library');
        } else if (devMode === 'appInfo-from-category') {
          setDevMode('category');
        } else if (devMode === 'appInfo') {
          setDevMode('library');
        } else if (devMode === 'library') {
          if (isNewTabWindow) {
            setDevMode('viewer');
          } else {
            setDevMode('home');
          }
        } else if (devMode === 'publish') {
          setDevMode('library');
        }
      } else if (selectedTab?.tabId) {
        executeEvent(`navigateBackApp-${selectedTab.tabId}`, {});
      }
      return;
    }

    // A launcher tab goes back among its own pages.
    if (isLauncherTab(selectedTab)) {
      updateLauncherTab(selectedTab.tabId, launcherPageBack);
    } else if (selectedTab?.tabId) {
      executeEvent(`navigateBackApp-${selectedTab.tabId}`, {});
    }
  }, [
    desktopViewMode,
    devMode,
    isNewTabWindow,
    selectedTab,
    setDevMode,
    updateLauncherTab,
  ]);

  useEffect(() => {
    subscribeToEvent('navigateBack', navigateBackFunc);

    return () => {
      unsubscribeFromEvent('navigateBack', navigateBackFunc);
    };
  }, [navigateBackFunc]);

  useEffect(() => {
    subscribeToEvent('devModeNavigateBack', navigateBackFunc);

    return () => {
      unsubscribeFromEvent('devModeNavigateBack', navigateBackFunc);
    };
  }, [navigateBackFunc]);

  const setAppsSubPageCanGoBack = useSetAtom(appsSubPageCanGoBackAtom);

  useEffect(() => {
    // In Apps mode the launcher's pages are in launcher tabs.
    const isSubPage =
      desktopViewMode === 'apps'
        ? isLauncherTab(selectedTab) &&
          canGoBackInLauncher(launcherTabStates[selectedTab.tabId])
        : desktopViewMode === 'dev' &&
          !selectedTab &&
          (isLauncherSubPage(devMode) || devMode === 'library');
    setAppsSubPageCanGoBack(isSubPage);
  }, [
    desktopViewMode,
    devMode,
    launcherTabStates,
    selectedTab,
    setAppsSubPageCanGoBack,
  ]);

  useEffect(() => {
    return () => setAppsSubPageCanGoBack(false);
  }, [setAppsSubPageCanGoBack]);

  /** Shows a tab that is already in the strip, where it is. */
  const showTabInPlace = (tab) => {
    setEnteringTabIds((prev) => prev.filter((id) => id !== tab.tabId));
    setSelectedTab(tab);
    setMode('viewer');
    setDesktopViewMode('apps');
    setIsNewTabWindow(false);
  };

  const noteTabLimit = () => {
    setInfoSnack({
      message: t('core:app_tab.limit_reached', {
        postProcess: 'capitalizeFirstChar',
      }),
      type: 'warning',
    });
    setOpenSnack(true);
  };

  /**
   * `tabs` with `newTab` after the tab `afterTabId`, else before the tab
   * `beforeTabId`, else at the end.
   */
  const withTabAfter = (
    prev,
    newTab,
    afterTabId?: string,
    beforeTabId?: string
  ) => {
    const sourceIndex = afterTabId
      ? prev.findIndex((tab) => tab?.tabId === afterTabId)
      : -1;
    const nextIndex =
      sourceIndex === -1 && beforeTabId
        ? prev.findIndex((tab) => tab?.tabId === beforeTabId)
        : -1;
    if (sourceIndex === -1 && nextIndex === -1) return [...prev, newTab];
    const nextTabs = [...prev];
    nextTabs.splice(
      sourceIndex === -1 ? nextIndex : sourceIndex + 1,
      0,
      newTab
    );
    return pinnedFirst(nextTabs);
  };

  /**
   * What the strip's + does: a new launcher tab, with `query` searched. False
   * at the tab limit, where only the note shows.
   */
  const openNewLauncherTab = ({
    afterTabId,
    beforeTabId,
    query = '',
    state,
  }: {
    afterTabId?: string;
    beforeTabId?: string;
    query?: string;
    /** Its first page, when it is not the launcher with `query`. */
    state?: LauncherTabState;
  } = {}): boolean => {
    if (tabs.length >= MAX_OPEN_APP_TABS) {
      noteTabLimit();
      return false;
    }
    const newTab = newLauncherTab(uid.rnd());
    setTabs((prev) => withTabAfter(prev, newTab, afterTabId, beforeTabId));
    setLauncherTabStates((prev) => ({
      ...prev,
      [newTab.tabId]: state ?? newLauncherTabState(query),
    }));
    setSelectedTab(newTab);
    setMode('viewer');
    setDesktopViewMode('apps');
    setIsNewTabWindow(false);
    animateTabEntry(newTab.tabId);
    return true;
  };

  /**
   * The launcher, from an Apps button or a library search: the launcher tab
   * on screen, else the one viewed last, else a new one. A search (`query`,
   * '' included) starts it over with the search, but never over a publish
   * form holding unsaved input: the search gets a new launcher tab instead.
   */
  const showLauncherTab = (query?: string) => {
    const target = launcherTabToShow(
      tabs,
      selectedTab?.tabId,
      recentTabIdsRef.current
    );
    const isSearch = typeof query === 'string';
    if (!target || (isSearch && target.lock)) {
      // At the tab limit the tab viewed last shows, under the note, rather
      // than an empty page.
      if (!openNewLauncherTab({ query })) setMode('viewer');
      return;
    }
    if (isSearch) {
      updateLauncherTab(target.tabId, (state) => restartLauncher(state, query));
    }
    showTabInPlace(target);
  };

  /**
   * An app's or website's page. A link in a page's text names the launcher
   * tab it is in (`fromLauncherTabId`), and the new page takes that page's
   * place. Anything else takes a launcher tab only from its launcher page:
   * the library's cards, from the launcher tab on screen, and a page link
   * from elsewhere (as from chat), which goes to the launcher tab viewed
   * last. An app's page, a category or a publish form another launcher tab
   * holds is left as it is, and the page gets a new launcher tab instead.
   */
  const showAppPage = (data) => {
    if (!data) return;
    const { fromLauncherTabId, ...app } = data;
    const launcherTabs = tabs.filter(isLauncherTab);
    const fromTab = fromLauncherTabId
      ? launcherTabs.find((tab) => tab.tabId === fromLauncherTabId)
      : null;
    const target =
      fromTab ??
      launcherTabToShow(
        launcherTabs.filter(
          (tab) =>
            (launcherTabStates[tab.tabId] ?? INITIAL_LAUNCHER_TAB_STATE)
              .page === 'launcher'
        ),
        selectedTab?.tabId,
        recentTabIdsRef.current
      );
    if (!target || target.lock) {
      const state = showAppInfo(newLauncherTabState(), app);
      // At the tab limit the tab viewed last shows, under the note.
      if (!openNewLauncherTab({ state })) setMode('viewer');
      return;
    }
    updateLauncherTab(target.tabId, (state) => showAppInfo(state, app));
    showTabInPlace(target);
  };

  const addTabFunc = (e) => {
    const { fromLauncherTabId, ...data } = e.detail?.data ?? {};
    // A launcher tab reopened (Ctrl+Shift+T) is a new one: nothing it held
    // was kept.
    if (isLauncherTab(data)) {
      openNewLauncherTab({
        afterTabId: data.afterTabId,
        beforeTabId: data.beforeTabId,
      });
      return;
    }
    if (data?.internal) {
      const existingInternalTab = tabs.find(
        (tab) => tab?.internal === data.internal
      );
      if (existingInternalTab) {
        showTabInPlace(existingInternalTab);
        return;
      }
    }
    // A private app opened from elsewhere (its list, a pinned app) takes the
    // place of its restored tab, and keeps that tab's marks.
    if (data?.isPrivate && !isPrivateTabToReopen(data)) {
      const waiting = tabs.filter(
        (tab) =>
          isPrivateTabToReopen(tab) &&
          isSamePrivateApp(tab.privateAppProperties, data.privateAppProperties)
      );
      const restored =
        waiting.find((tab) => reopenRequestsRef.current.has(tab.tabId)) ??
        waiting[0];
      if (restored) {
        const reopened = {
          ...tabFlags(restored),
          ...data,
          tabId: restored.tabId,
        };
        setTabs((prev) =>
          prev.map((tab) => (tab?.tabId === restored.tabId ? reopened : tab))
        );
        showTabInPlace(reopened);
        return;
      }
    }
    if (data?.navigateIfAlreadyOpen) {
      const { navigateIfAlreadyOpen, path, ...tabIdentity } = data;
      // The same resource only: without an identifier, the name's default
      // resource, not a tab of another resource of it.
      const existingTab = tabs.find(
        (tab) =>
          tab.service === tabIdentity.service &&
          tab.name?.toLowerCase() === tabIdentity.name?.toLowerCase() &&
          isSameResourceIdentifier(tab.identifier, tabIdentity.identifier)
      );

      if (existingTab) {
        flushSync(() => {
          setDesktopViewMode('apps');
          setSelectedTab(existingTab);
          setMode('viewer');
          setIsNewTabWindow(false);
        });

        sendLater(() => {
          executeEvent(`navigateToPath-${existingTab.tabId}`, {
            path: path || '',
          });
        }, 200);

        return;
      }
    }

    // Only the tab menu pins a tab: a tab opened any other way starts
    // unpinned, a duplicate of a pinned tab too. `beforeTabId` only places a
    // reopened tab (Ctrl+Shift+T): the tab doesn't keep it.
    const { pinned: _pinned, beforeTabId, ...tabData } = data;

    // Opened from inside a launcher tab: the app takes that tab's place, as
    // a page opened from a browser's new tab does, unless the tab's publish
    // form holds unsaved input by now. Opened any other way, it gets a tab
    // of its own.
    const launcherTab =
      fromLauncherTabId &&
      !unsavedLauncherTabIdsRef.current.has(fromLauncherTabId)
        ? tabs.find(
            (tab) => tab?.tabId === fromLauncherTabId && isLauncherTab(tab)
          )
        : null;
    if (launcherTab) {
      const appTab = { ...tabData, tabId: launcherTab.tabId };
      setTabs((prev) =>
        prev.map((tab) => (tab?.tabId === appTab.tabId ? appTab : tab))
      );
      showTabInPlace(appTab);
      return;
    }

    // Only a new tab needs a free slot: an open one is reused above.
    if (tabs.length >= MAX_OPEN_APP_TABS) {
      noteTabLimit();
      return;
    }

    const newTab = {
      ...tabData,
      tabId: uid.rnd(),
    };
    setTabs((prev) => withTabAfter(prev, newTab, data.afterTabId, beforeTabId));
    setSelectedTab(newTab);
    setMode('viewer');
    setDesktopViewMode('apps');
    setIsNewTabWindow(false);
  };

  useEffect(() => {
    subscribeToEvent('addTab', addTabFunc);

    return () => {
      unsubscribeFromEvent('addTab', addTabFunc);
    };
  }, [tabs]);

  const addDevTabFunc = (e) => {
    const data = e.detail?.data;
    if (tabs.length >= MAX_OPEN_APP_TABS) {
      noteTabLimit();
      return;
    }
    const newTab = {
      ...data,
      tabId: uid.rnd(),
    };
    setTabs((prev) => [...prev, newTab]);
    setSelectedTab(newTab);
    setDevMode('viewer');
    setDesktopViewMode('dev');
    setIsNewTabWindow(false);
  };

  useEffect(() => {
    subscribeToEvent('appsDevModeAddTab', addDevTabFunc);

    return () => {
      unsubscribeFromEvent('appsDevModeAddTab', addDevTabFunc);
    };
  }, [tabs]);

  const updateDevTabFunc = (e) => {
    const data = e.detail?.data;
    if (!data.tabId) return;
    const findIndexTab = tabs.findIndex((tab) => tab?.tabId === data?.tabId);
    if (findIndexTab === -1) return;
    const copyTabs = [...tabs];
    const newTab = {
      ...copyTabs[findIndexTab],
      url: data.url,
    };
    copyTabs[findIndexTab] = newTab;

    setTabs(copyTabs);
    setSelectedTab(newTab);
    setDevMode('viewer');
    setDesktopViewMode('dev');
    setIsNewTabWindow(false);
  };

  useEffect(() => {
    subscribeToEvent('appsDevModeUpdateTab', updateDevTabFunc);

    return () => {
      unsubscribeFromEvent('appsDevModeUpdateTab', updateDevTabFunc);
    };
  }, [tabs]);

  const updateAppUrlFunc = useCallback((e) => {
    const { tabId, url } = e.detail ?? {};
    if (!tabId || !url) return;

    setTabs((currentTabs) =>
      currentTabs.map((tab) => (tab?.tabId === tabId ? { ...tab, url } : tab))
    );
    setSelectedTab((currentTab) =>
      currentTab?.tabId === tabId ? { ...currentTab, url } : currentTab
    );
  }, []);

  useEffect(() => {
    subscribeToEvent('updateAppUrl', updateAppUrlFunc);

    return () => {
      unsubscribeFromEvent('updateAppUrl', updateAppUrlFunc);
    };
  }, [updateAppUrlFunc]);

  const setSelectedTabFunc = (e) => {
    const data = e.detail?.data;
    const isDev = e.detail?.isDevMode;

    setEnteringTabIds((prev) => prev.filter((id) => id !== data?.tabId));
    setSelectedTab(data);
    // Choosing it again retries a private app that could not be reopened.
    reopenPrivateTab(data);
    if (isDev) {
      setDesktopViewMode('dev');
      setDevMode('viewer');
    } else {
      setDesktopViewMode('apps');
      setMode('viewer');
    }
    tabsTokenRef.current += 1;
    const tabsToken = tabsTokenRef.current;
    sendLater(() => {
      executeEvent('setTabsToNav', {
        data: {
          tabs: tabs,
          selectedTab: data,
          isNewTabWindow: isNewTabWindow,
          tabsToken,
        },
      });
    }, 100);
    setIsNewTabWindow(false);
  };

  useEffect(() => {
    subscribeToEvent('setSelectedTab', setSelectedTabFunc);

    return () => {
      unsubscribeFromEvent('setSelectedTab', setSelectedTabFunc);
    };
  }, [tabs, isNewTabWindow]);

  const addLockFunc = (e) => {
    const data = e.detail?.data;
    const { tabId, lockMessage = '' } = data;

    setTabs((prevTabs) =>
      prevTabs.map((tab) =>
        tab?.tabId === tabId ? { ...tab, lock: true, lockMessage } : tab
      )
    );
  };

  useEffect(() => {
    subscribeToEvent('addLock', addLockFunc);

    return () => {
      unsubscribeFromEvent('addLock', addLockFunc);
    };
  }, []);

  const removeLockFunc = (e) => {
    const data = e.detail?.data;
    const { tabId } = data;

    setTabs((prevTabs) =>
      prevTabs.map((tab) => {
        if (tab?.tabId === tabId) {
          const { lock, lockMessage, ...rest } = tab;
          return rest;
        }
        return tab;
      })
    );
  };

  useEffect(() => {
    subscribeToEvent('removeLock', removeLockFunc);

    return () => {
      unsubscribeFromEvent('removeLock', removeLockFunc);
    };
  }, []);

  /**
   * Every way of closing tabs ends here: a tab's ×, a middle click, Ctrl+W,
   * Dev Mode's tabs and the tab menu's Close other tabs, Close tabs to the
   * right and Close all tabs.
   */
  const closeTabs = (
    tabIds: readonly string[],
    {
      confirmed = false,
      direct = false,
      holdWidths = false,
      showTabId,
    }: CloseTabsOptions = {}
  ) => {
    const named = tabs.filter(
      (tab) => tab?.tabId && tabIds.includes(tab.tabId)
    );
    if (!named.length) return;

    // A locked tab closed on its own asks first, and closes once confirmed.
    const locked = direct && !confirmed && named.find((tab) => !!tab.lock);
    if (locked) {
      setPendingTabToRemove(locked);
      setShowCloseTabDialog(true);
      return;
    }

    // Closed along with others, pinned and locked tabs stay open.
    const kept = direct ? [] : named.filter(staysOpenWithOthers);
    if (kept.length > 0) {
      setInfoSnack({
        type: 'info',
        message: t(keptOpenNoteKey(kept), {
          postProcess: 'capitalizeFirstChar',
        }),
      });
      setOpenSnack(true);
    }
    const closingIds = new Set(
      named.filter((tab) => !kept.includes(tab)).map((tab) => tab.tabId)
    );
    if (closingIds.size === 0) return;

    closingIds.forEach((tabId) => {
      clearSessionPermissionsByTabId(tabId);
      forgetTabActivity(tabId);
    });
    recentTabIdsRef.current = recentTabIdsRef.current.filter(
      (id) => !closingIds.has(id)
    );
    setEnteringTabIds((prev) => prev.filter((id) => !closingIds.has(id)));
    const remainingTabs = tabs.filter((tab) => !closingIds.has(tab?.tabId));
    setHeldTabWidthPx(
      holdWidths && remainingTabs.length > 0 ? shownTabWidthPx : null
    );

    if (remainingTabs.length === 0) {
      recentTabIdsRef.current = [];
      setTabs([]);
      setSelectedTab(null);
      setIsNewTabWindow(false);
      tabsTokenRef.current += 1;
      const tabsToken = tabsTokenRef.current;
      executeEvent('setTabsToNav', {
        data: {
          tabs: [],
          selectedTab: null,
          isNewTabWindow: false,
          tabsToken,
        },
      });
      executeEvent('forceNavClear', { data: { tabsToken } });
      executeEvent('clearNavInput', {});
      setMode('home');
      setDevMode('home');
      returnFromAppsMode();
      window.setTimeout(() => {
        setMode('home');
        setDevMode('home');
      }, 0);
      return;
    }

    setTabs(remainingTabs);
    // When the tab on screen closed, the next one shows in its place.
    let shownTab = selectedTab;
    if (selectedTab?.tabId && closingIds.has(selectedTab.tabId)) {
      shownTab =
        remainingTabs.find((tab) => tab.tabId === showTabId) ??
        tabToShowAfterClose(
          tabs,
          remainingTabs,
          selectedTab.tabId,
          recentTabIdsRef.current
        );
      setSelectedTab(shownTab);
      if (isLocalDevTab(shownTab)) {
        setDesktopViewMode('dev');
        setDevMode('viewer');
      } else {
        setDesktopViewMode('apps');
        setMode('viewer');
      }
    }
    heldShownTabIdRef.current = holdWidths ? (shownTab?.tabId ?? null) : null;
    tabsTokenRef.current += 1;
    executeEvent('setTabsToNav', {
      data: {
        tabs: remainingTabs,
        selectedTab: shownTab,
        isNewTabWindow,
        tabsToken: tabsTokenRef.current,
      },
    });
  };

  // Ctrl+W and Dev Mode's tabs close a tab on its own, as its × does.
  const removeTabFunc = (e) => {
    const tabId = e.detail?.data?.tabId;
    if (tabId) closeTabs([tabId], { direct: true });
  };

  // A launcher tab whose publish form is done (a widget published from it,
  // that Home now offers to add): it closes without asking, as nothing in it
  // is left unpublished. Any other tab is left alone.
  const closeDoneLauncherTabFunc = (e) => {
    const tabId = e.detail?.data?.tabId;
    const tab = tabId ? tabs.find((item) => item?.tabId === tabId) : null;
    if (!isLauncherTab(tab)) return;
    closeTabs([tabId], { confirmed: true, direct: true });
  };

  const handleCloseTabDialogConfirm = () => {
    if (pendingTabToRemove) {
      closeTabs([pendingTabToRemove.tabId], { confirmed: true, direct: true });
    }
    setShowCloseTabDialog(false);
    setPendingTabToRemove(null);
  };

  const handleCloseTabDialogCancel = () => {
    setShowCloseTabDialog(false);
    setPendingTabToRemove(null);
  };

  // Closing goes by this render's tabs and selection. Selecting a tab
  // changes only the selection, so a listener subscribed with the tab list
  // would still see the tab that was on screen when the list last changed.
  const removeTabFuncRef = useRef(removeTabFunc);
  removeTabFuncRef.current = removeTabFunc;
  const closeDoneLauncherTabFuncRef = useRef(closeDoneLauncherTabFunc);
  closeDoneLauncherTabFuncRef.current = closeDoneLauncherTabFunc;

  useEffect(() => {
    const onRemoveTab = (e) => removeTabFuncRef.current(e);
    const onCloseDoneLauncherTab = (e) =>
      closeDoneLauncherTabFuncRef.current(e);
    subscribeToEvent('removeTab', onRemoveTab);
    subscribeToEvent('removeTabDevMode', onRemoveTab);
    subscribeToEvent('closeDoneLauncherTab', onCloseDoneLauncherTab);

    return () => {
      unsubscribeFromEvent('removeTab', onRemoveTab);
      unsubscribeFromEvent('removeTabDevMode', onRemoveTab);
      unsubscribeFromEvent('closeDoneLauncherTab', onCloseDoneLauncherTab);
    };
  }, []);

  // The launcher's events go by this render's tabs and selection, as closing
  // does: `newTabWindow` (the + and Ctrl+T) opens a new launcher tab, the Apps
  // buttons' `showLauncherTab` and a library search go to the one there is,
  // and an app's page (`selectedAppInfo`) shows in one.
  const launcherEventsRef = useRef({
    openNewLauncherTab,
    showAppPage,
    showLauncherTab,
  });
  launcherEventsRef.current = {
    openNewLauncherTab,
    showAppPage,
    showLauncherTab,
  };

  useEffect(() => {
    const onNewTab = () => launcherEventsRef.current.openNewLauncherTab();
    const onShowLauncher = () => launcherEventsRef.current.showLauncherTab();
    const onLibrarySearch = (e) =>
      launcherEventsRef.current.showLauncherTab(e.detail?.data?.query || '');
    const onAppInfo = (e) =>
      launcherEventsRef.current.showAppPage(e.detail?.data);

    subscribeToEvent('newTabWindow', onNewTab);
    subscribeToEvent('showLauncherTab', onShowLauncher);
    subscribeToEvent('openAppsLibrarySearch', onLibrarySearch);
    subscribeToEvent('selectedAppInfo', onAppInfo);

    return () => {
      unsubscribeFromEvent('newTabWindow', onNewTab);
      unsubscribeFromEvent('showLauncherTab', onShowLauncher);
      unsubscribeFromEvent('openAppsLibrarySearch', onLibrarySearch);
      unsubscribeFromEvent('selectedAppInfo', onAppInfo);
    };
  }, []);

  // Apps mode never opens on an empty page. Entered with no tab on screen
  // (the top bar's Apps button on Home, say, with no tab open or only the
  // restored ones), it shows the launcher, as the Apps buttons do: the
  // launcher tab there is, or a new one. Closing the last tab goes Home.
  const wasInAppsModeRef = useRef(desktopViewMode === 'apps');
  useLayoutEffect(() => {
    const inAppsMode = desktopViewMode === 'apps';
    const entered = inAppsMode && !wasInAppsModeRef.current;
    wasInAppsModeRef.current = inAppsMode;
    if (entered && !selectedTabRef.current && !isNewTabWindow) {
      launcherEventsRef.current.showLauncherTab();
    }
  }, [desktopViewMode, isNewTabWindow]);

  const devModeNewTabWindowFunc = () => {
    setIsNewTabWindow(true);
    setSelectedTab(null);
    setDevMode('viewer');
    setDesktopViewMode('dev');
  };

  useEffect(() => {
    subscribeToEvent('devModeNewTabWindow', devModeNewTabWindowFunc);

    return () => {
      unsubscribeFromEvent('devModeNewTabWindow', devModeNewTabWindowFunc);
    };
  }, []);

  useEffect(() => {
    const handleSidebarOverlayVisibility = (e: CustomEvent) => {
      const isVisible = !!e.detail?.data?.isVisible;
      const width = Number(e.detail?.data?.width || 0);
      setSidebarOffsetPx(isVisible ? width : 0);
    };

    subscribeToEvent(
      'sidebarOverlayVisibility',
      handleSidebarOverlayVisibility
    );

    return () => {
      unsubscribeFromEvent(
        'sidebarOverlayVisibility',
        handleSidebarOverlayVisibility
      );
    };
  }, []);

  const appsContentHeight = `calc(100vh - ${appChromeOffsetPx} - ${APPS_HORIZONTAL_TAB_HEIGHT_PX}px)`;

  const refreshLibrary = useCallback(async () => {
    await getQapps();
    refreshRatings();
  }, [getQapps, refreshRatings]);

  // The strip's + and Ctrl+T.
  const openNewTab = useCallback(
    () => launcherEventsRef.current.openNewLauncherTab(),
    []
  );

  useTabShortcuts({
    isNewTabWindow,
    maxTabs: MAX_OPEN_APP_TABS,
    openNewTab,
    selectedTab,
    show,
    tabs,
  });

  const returnFromAppsMode = useCallback(() => {
    executeEvent('return-from-apps-mode', {});
  }, []);

  const duplicateTab = useCallback(
    (tab) => {
      if (!tab) return;
      if (tab.internal) return;
      if (isLocalDevTab(tab)) return;

      const currentLink = tab?.tabId
        ? navigationController?.[tab.tabId]?.currentLink || ''
        : '';
      const parsedLink = currentLink
        ? extractComponents(normalizeQortalInput(currentLink))
        : null;

      executeEvent('addTab', {
        data: {
          afterTabId: tab?.tabId,
          ...tab,
          identifier: parsedLink?.identifier ?? tab?.identifier,
          name: parsedLink?.name ?? tab?.name,
          path: parsedLink?.path ?? tab?.path,
          service: parsedLink?.service ?? tab?.service,
        },
      });
      executeEvent('open-apps-mode', {});
    },
    [navigationController]
  );

  // A launcher tab has no Pin: it is a page on the way to an app. A tab
  // pinned or unpinned ends a hold on the widths, as a tab opening does.
  const toggleTabPinned = useCallback((tabId: string) => {
    setHeldTabWidthPx(null);
    setTabs((prev) => {
      const tab = prev.find((item) => item?.tabId === tabId);
      return tab && !isLauncherTab(tab)
        ? setTabPinned(prev, tabId, !isPinnedTab(tab))
        : prev;
    });
  }, []);

  // A locked tab asks before it closes, and a pinned tab closes only on its
  // own, so Close All keeps both open (closeTabs).
  const closeAllTabs = () => closeTabs(tabs.map((tab) => tab?.tabId));

  useEffect(() => {
    if (tabs.length === 0 && selectedTab) {
      setSelectedTab(null);
    }

    if (
      tabs.length === 0 &&
      !isNewTabWindow &&
      (mode === 'viewer' || devMode === 'viewer')
    ) {
      returnFromAppsMode();
      window.setTimeout(() => {
        setMode('home');
        setDevMode('home');
      }, 0);
    }
  }, [
    tabs.length,
    selectedTab,
    isNewTabWindow,
    mode,
    devMode,
    returnFromAppsMode,
    setMode,
    setDevMode,
  ]);

  useEffect(() => {
    const inViewer =
      desktopViewMode === 'dev' ? devMode === 'viewer' : mode === 'viewer';
    if (!inViewer || isNewTabWindow || tabs.length === 0) {
      return;
    }

    const selectedTabId = selectedTab?.tabId;
    const selectedTabStillExists =
      !!selectedTabId && tabs.some((tab) => tab?.tabId === selectedTabId);

    if (selectedTabStillExists) {
      return;
    }

    const fallbackTab =
      pickNextTabFromMru(tabs, recentTabIdsRef.current) ||
      tabs[tabs.length - 1] ||
      tabs[0];
    if (!fallbackTab) {
      return;
    }

    setSelectedTab(fallbackTab);
    if (isLocalDevTab(fallbackTab)) {
      setDesktopViewMode('dev');
      setDevMode('viewer');
    } else {
      setDesktopViewMode('apps');
      setMode('viewer');
    }
    tabsTokenRef.current += 1;
    const tabsToken = tabsTokenRef.current;
    sendLater(() => {
      executeEvent('setTabsToNav', {
        data: {
          tabs,
          selectedTab: fallbackTab,
          isNewTabWindow: false,
          tabsToken,
        },
      });
    }, 0);
  }, [
    isNewTabWindow,
    mode,
    devMode,
    desktopViewMode,
    selectedTab,
    tabs,
    sendLater,
    setDesktopViewMode,
    setDevMode,
    setMode,
  ]);

  const scheduleTabPointerUnlock = useCallback(() => {
    if (tabPointerUnlockTimerRef.current !== null) {
      clearTimeout(tabPointerUnlockTimerRef.current);
    }
    tabPointerUnlockTimerRef.current = setTimeout(() => {
      tabInteractionLockedRef.current = false;
      tabPointerUnlockTimerRef.current = null;
    }, 200);
  }, []);

  const handleTabDragStart = useCallback(() => {
    if (tabPointerUnlockTimerRef.current !== null) {
      clearTimeout(tabPointerUnlockTimerRef.current);
      tabPointerUnlockTimerRef.current = null;
    }
    tabInteractionLockedRef.current = true;
  }, []);

  const handleTabDragEnd = useCallback(
    (event: DragEndEvent) => {
      const { active, over } = event;
      if (over && active.id !== over.id) {
        setTabs((prev) =>
          moveTabWithinGroup(prev, String(active.id), String(over.id))
        );
      }
      scheduleTabPointerUnlock();
    },
    [scheduleTabPointerUnlock]
  );

  const handleTabDragCancel = useCallback(() => {
    scheduleTabPointerUnlock();
  }, [scheduleTabPointerUnlock]);

  // A dragged tab only trades places with tabs of its own group, pinned or
  // not.
  const tabCollisionDetection = useCallback<CollisionDetection>(
    (args) => {
      const draggingPinned = pinnedTabIds.has(String(args.active.id));
      return closestCenter({
        ...args,
        droppableContainers: args.droppableContainers.filter(
          (container) =>
            pinnedTabIds.has(String(container.id)) === draggingPinned
        ),
      });
    },
    [pinnedTabIds]
  );

  // Pin to bookmarks, in a tab's menu: for a Q-App's or website's tab, not
  // Hub's own (a launcher tab, a local dev preview).
  const pinnedApps = usePinnedAppsList();
  const togglePinnedApp = useTogglePinnedApp();
  const pinToBookmarksOf = (tab) => {
    const app = isLocalDevTab(tab) ? null : pinnedAppOfTab(tab);
    if (!app) return {};
    return {
      isPinnedToBookmarks: isPinnedApp(pinnedApps, app),
      onTogglePinToBookmarks: () => togglePinnedApp(app),
    };
  };

  // Close other tabs and Close tabs to the right, in a tab's menu: greyed
  // out (undefined) when they would close nothing. The menu's tab shows if
  // the tab on screen closes.
  const closingOf = (tabIds: string[], menuTabId: string) =>
    tabIds.length > 0
      ? () => closeTabs(tabIds, { showTabId: menuTabId })
      : undefined;

  // In Dev Mode a tab's hover card shows its page's memory (tabMemory.ts).
  const isDevModeOn = useAtomValue(enabledDevModeAtom);

  // A restored tab loads the first time it is selected; a private app's
  // waits until it is reopened. A tab put to sleep loads again when selected.
  const isTabLoaded = (tab) =>
    !isPrivateTabToReopen(tab) &&
    (shownTabIds.has(tab?.tabId) || tab?.tabId === selectedTab?.tabId);

  const renderTab = (tab) => (
    <TabComponent
      key={tab?.tabId}
      app={tab}
      isAsleep={
        holdsAnApp(tab) &&
        tab?.tabId !== selectedTab?.tabId &&
        !isTabLoaded(tab)
      }
      isDevApp={isLocalDevTab(tab)}
      isPinned={isPinnedTab(tab)}
      isSelected={tab?.tabId === selectedTab?.tabId}
      memoryView={
        isDevModeOn && holdsAnApp(tab)
          ? () => iframeRefs.current[tab.tabId]?.current
          : undefined
      }
      tabInteractionLockedRef={tabInteractionLockedRef}
      widthPx={isPinnedTab(tab) ? PINNED_TAB_WIDTH_PX : shownTabWidthPx}
      isEntering={enteringTabIds.includes(tab?.tabId)}
      onCloseAll={closeAllTabs}
      onCloseOthers={closingOf(otherTabIds(tabs, tab?.tabId), tab?.tabId)}
      onCloseToTheRight={closingOf(
        tabIdsToTheRight(tabs, tab?.tabId),
        tab?.tabId
      )}
      onDuplicate={() => duplicateTab(tab)}
      onTogglePin={
        isLauncherTab(tab) ? undefined : () => toggleTabPinned(tab?.tabId)
      }
      {...pinToBookmarksOf(tab)}
      onClose={(request) =>
        closeTabs([tab?.tabId], {
          direct: true,
          holdWidths: request?.byPointer === true,
        })
      }
      onSelect={() => {
        if (isLocalDevTab(tab)) {
          executeEvent('open-dev-mode', {});
          executeEvent('setSelectedTab', {
            data: tab,
            isDevMode: true,
          });
        } else {
          executeEvent('open-apps-mode', {});
          executeEvent('setSelectedTab', {
            data: tab,
          });
        }
      }}
    />
  );

  // A launcher tab is locked only while its publish form holds unsaved input.
  const closeTabNote = isLauncherTab(pendingTabToRemove)
    ? t('core:app_tab.unsaved_publish', { postProcess: 'capitalizeFirstChar' })
    : pendingTabToRemove?.lockMessage;

  const hasOpenTabs = tabs.length > 0;
  const hideAppsShellOffScreen = !show && hasOpenTabs;
  const appsShellPosition = hideAppsShellOffScreen ? 'absolute' : 'relative';

  return (
    <AppsParent
      aria-hidden={!show}
      sx={{
        display: hideAppsShellOffScreen || show ? 'flex' : 'none',
        flexDirection: 'row',
        height: '100%',
        left: hideAppsShellOffScreen ? '-200vw' : 0,
        maxWidth: '100vw',
        overflow: 'hidden',
        pointerEvents: show ? 'auto' : 'none',
        position: appsShellPosition,
        top: 0,
        width: '100%',
        ...(hideAppsShellOffScreen
          ? {
              zIndex: -1,
            }
          : {}),
      }}
    >
      <RatingsCacheInitializer />
      {/* A vote whose app page closed before the node had it. */}
      <PendingVotesWatcher />
      <Box
        sx={{
          display: 'flex',
          flexDirection: 'column',
          minWidth: 0,
          width: '100%',
        }}
      >
        <AppsHorizontalTabBar
          // Tabs closed with the mouse fit the strip again once it is left,
          // also for a tab's menu: it is on the page, outside the strip.
          onPointerOut={(event) => {
            const next = event.relatedTarget;
            if (next instanceof Node && event.currentTarget.contains(next)) {
              return;
            }
            setHeldTabWidthPx(null);
          }}
          sx={{
            transition: `opacity ${show ? '200ms ease-out' : '140ms ease-in'}, transform ${show ? '200ms ease-out' : '140ms ease-in'}`,
            opacity: show ? 1 : 0,
            transform: show ? 'translateY(0px)' : 'translateY(-10px)',
            willChange: 'opacity, transform',
            pointerEvents: show ? 'auto' : 'none',
          }}
        >
          <AppsHorizontalTabScroller
            ref={tabScrollerRef}
            sx={{
              gap: `${TAB_STRIP_GAP_PX}px`,
              paddingLeft: `calc(6px + ${sidebarOffsetPx}px)`,
              transition: `padding-left ${SIDEBAR_CHROME_TRANSITION}`,
            }}
          >
            <DndContext
              collisionDetection={tabCollisionDetection}
              modifiers={[restrictTabsToHorizontalAxis, restrictTabsToStrip]}
              onDragCancel={handleTabDragCancel}
              onDragEnd={handleTabDragEnd}
              onDragStart={handleTabDragStart}
              sensors={sensors}
            >
              {pinnedTabs.length > 0 && (
                <SortableContext
                  items={pinnedTabs.map((tab) => tab.tabId)}
                  strategy={horizontalListSortingStrategy}
                >
                  <Box
                    data-tab-group="pinned"
                    sx={{
                      display: 'flex',
                      flex: '0 0 auto',
                      gap: `${TAB_STRIP_GAP_PX}px`,
                    }}
                  >
                    {pinnedTabs.map(renderTab)}
                  </Box>
                </SortableContext>
              )}
              {unpinnedTabs.length > 0 && (
                <AppsHorizontalTabScrollArea
                  data-tab-group="unpinned"
                  ref={tabScrollAreaRef}
                >
                  <SortableContext
                    items={unpinnedTabs.map((tab) => tab.tabId)}
                    strategy={horizontalListSortingStrategy}
                  >
                    <Box
                      sx={{
                        display: 'flex',
                        gap: `${TAB_STRIP_GAP_PX}px`,
                        width: 'max-content',
                      }}
                    >
                      {unpinnedTabs.map(renderTab)}
                    </Box>
                  </SortableContext>
                </AppsHorizontalTabScrollArea>
              )}
            </DndContext>

            <AppsHorizontalTabAddButton
              ref={tabAddButtonRef}
              aria-label={t('core:app_tab.new_tab', {
                postProcess: 'capitalizeFirstChar',
              })}
              disableRipple
              onClick={openNewTab}
              sx={(theme) => ({
                '&:hover': {
                  backgroundColor:
                    theme.palette.mode === 'dark'
                      ? alpha(theme.palette.common.white, 0.08)
                      : alpha(theme.palette.common.black, 0.06),
                  color: theme.palette.text.primary,
                },
              })}
            >
              <AddRoundedIcon sx={{ fontSize: 20 }} />
            </AppsHorizontalTabAddButton>
          </AppsHorizontalTabScroller>
        </AppsHorizontalTabBar>

        <Box
          sx={{
            height: appsContentHeight,
            minHeight: 0,
            overflow: 'hidden',
            position: 'relative',
            width: '100%',
          }}
        >
          {desktopViewMode === 'dev' &&
            devMode === 'home' &&
            !isNewTabWindow && (
              <Box
                sx={{
                  boxSizing: 'border-box',
                  display: 'flex',
                  flexDirection: 'column',
                  height: appsContentHeight,
                  overflow: 'auto',
                  pl: `${DEV_MODE_SIDEBAR_SAFE_INSET_PX}px`,
                  pr: '24px',
                  width: '100%',
                }}
              >
                <Spacer height="30px" />

                <AppsDevModeHome
                  availableQapps={availableQapps}
                  myApp={null}
                  myName={myName}
                  myWebsite={null}
                  setMode={setDevMode}
                />
              </Box>
            )}

          {viewerTabs.map((tab) => {
            if (!isTabLoaded(tab)) return null;
            if (isLauncherTab(tab)) {
              return (
                <LauncherTabView
                  allQapps={allQapps}
                  availableQapps={availableQapps}
                  categories={categories}
                  contentHeight={appsContentHeight}
                  getQapps={refreshLibrary}
                  isShown={
                    show &&
                    desktopViewMode === 'apps' &&
                    tab.tabId === selectedTab?.tabId
                  }
                  key={tab.tabId}
                  myAddress={myAddress}
                  myApp={myApp}
                  myName={myName}
                  myWebsite={myWebsite}
                  onChange={updateLauncherTab}
                  onUnsavedPublishChange={setLauncherTabUnsaved}
                  state={
                    launcherTabStates[tab.tabId] ?? INITIAL_LAUNCHER_TAB_STATE
                  }
                  tabId={tab.tabId}
                />
              );
            }
            const hideContentForDevHome =
              desktopViewMode === 'dev' &&
              devMode === 'home' &&
              !isNewTabWindow;
            const internalTabContent = renderInternalTab?.({
              hide: isNewTabWindow,
              isSelected: tab?.tabId === selectedTab?.tabId,
              tab,
            });
            if (internalTabContent) {
              const isInternalTabActive =
                tab?.tabId === selectedTab?.tabId &&
                !isNewTabWindow &&
                !hideContentForDevHome;
              return (
                <Box
                  key={tab?.tabId}
                  sx={{
                    display: 'flex',
                    flexDirection: 'column',
                    height: '100%',
                    minHeight: 0,
                    overflow: 'hidden',
                    width: '100%',
                    ...(!isInternalTabActive
                      ? {
                          left: '-200vw',
                          position: 'absolute',
                          top: 0,
                        }
                      : {}),
                  }}
                >
                  {internalTabContent}
                </Box>
              );
            }
            if (!iframeRefs.current[tab.tabId]) {
              iframeRefs.current[tab.tabId] = createRef();
            }
            return (
              <AppViewerContainer
                app={tab}
                customHeight="100%"
                hide={isNewTabWindow || hideContentForDevHome}
                isDevMode={isLocalDevTab(tab)}
                isSelected={tab?.tabId === selectedTab?.tabId}
                key={tab?.tabId}
                ref={iframeRefs.current[tab.tabId]}
              />
            );
          })}

          {isNewTabWindow &&
            desktopViewMode === 'dev' &&
            devMode === 'viewer' && (
              <Box
                sx={{
                  display: 'flex',
                  flexDirection: 'column',
                  height: appsContentHeight,
                  overflow: 'auto',
                  width: '100%',
                }}
              >
                <Spacer height="30px" />

                <AppsDevModeHome
                  availableQapps={availableQapps}
                  myApp={null}
                  myName={myName}
                  myWebsite={null}
                  setMode={setDevMode}
                />
              </Box>
            )}
        </Box>
      </Box>

      <Dialog
        open={showCloseTabDialog}
        onClose={handleCloseTabDialogCancel}
        aria-labelledby="close-tab-dialog-title"
        aria-describedby="close-tab-dialog-description"
        PaperProps={{
          sx: getDialogPaperSx(theme, { maxWidth: 430 }),
        }}
      >
        <DialogTitle id="close-tab-dialog-title" sx={dialogTitleSx}>
          {t('question:permission.close_tab_confirmation', {
            postProcess: 'capitalizeFirstChar',
          })}
        </DialogTitle>
        <DialogContent sx={dialogContentSx}>
          <DialogContentText
            id="close-tab-dialog-description"
            sx={dialogContentTextSx}
          >
            {t('question:permission.close_tab_permission', {
              postProcess: 'capitalizeFirstChar',
            })}
          </DialogContentText>
          {closeTabNote && (
            <DialogContentText
              sx={{
                ...dialogContentTextSx,
                color: 'rgba(246,248,252,0.9)',
                fontWeight: 600,
                marginTop: 1.4,
              }}
            >
              {closeTabNote}
            </DialogContentText>
          )}
        </DialogContent>
        <DialogActions sx={dialogActionsSx}>
          <Button
            onClick={handleCloseTabDialogCancel}
            variant="outlined"
            sx={getDialogSecondaryButtonSx(theme)}
          >
            {t('core:action.cancel', {
              postProcess: 'capitalizeFirstChar',
            })}
          </Button>
          <Button
            onClick={handleCloseTabDialogConfirm}
            variant="contained"
            autoFocus
            sx={getDialogDangerButtonSx()}
          >
            {t('question:permission.close_tab', {
              postProcess: 'capitalizeFirstChar',
            })}
          </Button>
        </DialogActions>
      </Dialog>

      <CustomizedSnackbars
        open={openSnack}
        setOpen={setOpenSnack}
        info={infoSnack}
        setInfo={setInfoSnack}
      />
      <QAppContextMenu />
      <QAppSavesNotice />
    </AppsParent>
  );
};
