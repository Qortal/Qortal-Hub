import {
  Box,
  ButtonBase,
  Collapse,
  CircularProgress,
  Typography,
  useTheme,
} from '@mui/material';
import { alpha } from '@mui/material/styles';
import { useVirtualizer } from '@tanstack/react-virtual';
import { useAtom, useAtomValue } from 'jotai';
import {
  useCallback,
  useEffect,
  useEffectEvent,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useTranslation } from 'react-i18next';
import {
  quitterDashboardFeedCacheAtom,
  userInfoAtom,
} from '../../atoms/global';
import { useAccountShownName } from '../../hooks/useAccountNames';
import type { WidgetDisplayMode } from './DashboardWidgetFrame';
import {
  QAppWidgetContainer,
  QAppWidgetStatePanel,
} from './QAppWidgetContainer';
import { QuitterFeedCard } from './quitter/QuitterFeedCard';
import { TorqComposer } from './quitter/TorqComposer';
import {
  TORQ_APP_NAME,
  fetchTorqHiddenUsers,
  hiddenUserKey,
  openTorqPost,
  torqFeedItems,
} from './quitter/torqFeed';
import {
  fetchQuitterFeedPage,
  fetchQuitterFollowedNames,
} from './quitter/quitterFeedApi';
import type {
  QuitterDashboardFeedCache,
  QuitterDashboardInitialFeedState,
  QuitterFeedItem,
  QuitterFeedPage,
  QuitterFollowingEmptyReason,
} from './quitter/quitterFeedTypes';

type QuitterFeedWidgetProps = {
  batchSize?: number;
  displayMode?: WidgetDisplayMode;
  initialBatchSize?: number;
  onRefreshStateChange?: (refreshing: boolean) => void;
  refreshToken?: number;
  searchLimit?: number;
};

type QuitterFeedMode = 'following' | 'general';

const QUITTER_FEED_MODE_STORAGE_PREFIX = 'quitter_dashboard_feed_mode:';

const emptyCacheForKey = (feedKey: string): QuitterDashboardFeedCache => ({
  error: null,
  feedKey,
  followingEmptyReason: null,
  initialFeedState: 'loading',
  items: [],
  lastFullFetchAt: 0,
  lastPollAt: null,
  pendingItems: [],
});

const parseStoredQuitterFeedMode = (
  raw: string | null
): QuitterFeedMode | null =>
  raw === 'general' || raw === 'following' ? raw : null;

const readQuitterFeedMode = (storageKey: string): QuitterFeedMode => {
  if (typeof localStorage === 'undefined') return 'following';
  try {
    return (
      parseStoredQuitterFeedMode(localStorage.getItem(storageKey)) ??
      'following'
    );
  } catch {
    return 'following';
  }
};

const writeQuitterFeedMode = (storageKey: string, mode: QuitterFeedMode) => {
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(storageKey, mode);
  } catch {
    // ignore quota / private mode
  }
};

const NO_FEED_ITEMS: QuitterFeedItem[] = [];

const FOLLOWING_LOAD_TIMEOUT_MS = 40_000;
const FEED_POLL_INTERVAL_MS = 90_000;
const NEW_POST_REVEAL_DURATION_MS = 420;

class FeedLoadTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FeedLoadTimeoutError';
  }
}

const runAbortableTaskWithTimeout = async <T,>(
  signal: AbortSignal,
  timeoutMs: number,
  task: (signal: AbortSignal) => Promise<T>,
  timeoutMessage: string
) => {
  const controller = new AbortController();
  let didTimeout = false;

  const handleAbort = () => {
    controller.abort();
  };

  if (signal.aborted) {
    controller.abort();
  } else {
    signal.addEventListener('abort', handleAbort, { once: true });
  }

  const timeoutId = window.setTimeout(() => {
    didTimeout = true;
    controller.abort();
  }, timeoutMs);

  try {
    return await task(controller.signal);
  } catch (error) {
    if (didTimeout) {
      throw new FeedLoadTimeoutError(timeoutMessage);
    }

    throw error;
  } finally {
    window.clearTimeout(timeoutId);
    signal.removeEventListener('abort', handleAbort);
  }
};

const prependUniqueFeedItems = (
  incomingItems: QuitterFeedItem[],
  existingItems: QuitterFeedItem[]
) => {
  const mergedItems: QuitterFeedItem[] = [];
  const seenIds = new Set<string>();

  for (const item of incomingItems) {
    if (seenIds.has(item.id)) {
      continue;
    }

    seenIds.add(item.id);
    mergedItems.push(item);
  }

  for (const item of existingItems) {
    if (seenIds.has(item.id)) {
      continue;
    }

    seenIds.add(item.id);
    mergedItems.push(item);
  }

  return mergedItems;
};

/**
 * Following shows Your own posts too, so a post from the composer appears
 * there. Your name goes first, where a long follow list can't push it out of
 * the search.
 */
const followingFeedAuthors = (followedNames: string[], userName: string) => [
  userName,
  ...followedNames.filter(
    (name) => name.trim().toLowerCase() !== userName.toLowerCase()
  ),
];

export const QuitterFeedWidget = ({
  batchSize = 4,
  displayMode = 'compact',
  initialBatchSize = 6,
  onRefreshStateChange,
  refreshToken = 0,
  searchLimit = 8,
}: QuitterFeedWidgetProps) => {
  const theme = useTheme();
  const { t } = useTranslation('core');
  const userInfo = useAtomValue(userInfoAtom);
  const [feedCache, setFeedCache] = useAtom(quitterDashboardFeedCacheAtom);
  const isCompact = displayMode === 'compact';
  // Torq follows and hides for the name chosen in the account panel.
  const shownName = useAccountShownName();
  const currentUserName = shownName || null;
  // The composer is the account's: a draft stays when it switches names.
  const composerAccount =
    currentUserName != null ? (userInfo?.address ?? null) : null;
  const feedModeStorageKey = useMemo(() => {
    const addr =
      typeof userInfo?.address === 'string' &&
      userInfo.address.trim().length > 0
        ? userInfo.address.trim()
        : 'anonymous';
    return `${QUITTER_FEED_MODE_STORAGE_PREFIX}${addr}`;
  }, [userInfo?.address]);
  const [feedMode, setFeedMode] = useState<QuitterFeedMode>('following');
  // Torq's feed leaves out the users this account hides in Torq.
  const [torqHiddenKeys, setTorqHiddenKeys] = useState<Set<string>>(
    () => new Set()
  );
  const [isInitialLoading, setIsInitialLoading] = useState(true);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [revealedItemIds, setRevealedItemIds] = useState<string[]>([]);
  const [reloadToken, setReloadToken] = useState(0);
  // The composer is open for this name only: another account starts closed.
  const [composerOpenFor, setComposerOpenFor] = useState<string | null>(null);
  const [publishedPostToken, setPublishedPostToken] = useState(0);
  const itemsRef = useRef<QuitterFeedItem[]>([]);
  const pendingItemsRef = useRef<QuitterFeedItem[]>([]);
  const feedKeyRef = useRef('');
  const feedCacheRef = useRef<QuitterDashboardFeedCache | null>(null);
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const previousRefreshTokenRef = useRef(refreshToken);
  const hiddenUsersRefreshTokenRef = useRef(refreshToken);
  const activeFeedRequestIdRef = useRef(0);
  const activeUpdateRequestIdRef = useRef(0);
  const isUpdateCheckInFlightRef = useRef(false);
  const feedKey = `${feedMode}:${currentUserName ?? ''}`;
  const isComposing =
    composerAccount != null && composerOpenFor === composerAccount;

  const cacheMatches = feedCache?.feedKey === feedKey;
  const feedItems = cacheMatches ? feedCache.items : NO_FEED_ITEMS;
  const feedPendingItems = cacheMatches
    ? feedCache.pendingItems
    : NO_FEED_ITEMS;
  // Torq publishes posts as Quitter does, so the feed loads them the same
  // way, then shows them as Torq does (torqFeed.ts).
  const items = useMemo(
    () => torqFeedItems(feedItems, torqHiddenKeys),
    [feedItems, torqHiddenKeys]
  );
  const pendingItems = useMemo(
    () => torqFeedItems(feedPendingItems, torqHiddenKeys),
    [feedPendingItems, torqHiddenKeys]
  );

  // Torq's hidden users for this account. A manual refresh also picks up the
  // users hidden in Torq since.
  useEffect(() => {
    if (!currentUserName) {
      setTorqHiddenKeys((prev) => (prev.size === 0 ? prev : new Set()));
      return undefined;
    }
    const force = hiddenUsersRefreshTokenRef.current !== refreshToken;
    hiddenUsersRefreshTokenRef.current = refreshToken;
    const controller = new AbortController();
    void fetchTorqHiddenUsers(currentUserName, {
      force,
      signal: controller.signal,
    }).then((names) => {
      if (controller.signal.aborted) return;
      const keys = new Set(names.map(hiddenUserKey));
      setTorqHiddenKeys((prev) =>
        prev.size === keys.size && [...keys].every((key) => prev.has(key))
          ? prev
          : keys
      );
    });
    return () => controller.abort();
  }, [currentUserName, refreshToken]);
  const followingEmptyReason = cacheMatches
    ? feedCache.followingEmptyReason
    : null;
  const initialFeedState: QuitterDashboardInitialFeedState = cacheMatches
    ? feedCache.initialFeedState
    : 'loading';
  const error = cacheMatches ? feedCache.error : null;

  const isFollowingFeed = feedMode === 'following';
  const loadedPostLabel = useMemo(
    () => t('quitter_feed.posts_showing', { count: items.length }),
    [items.length, t]
  );
  const pendingPostLabel = useMemo(
    () => t('quitter_feed.new_posts', { count: pendingItems.length }),
    [pendingItems.length, t]
  );
  const revealedItemIdSet = useMemo(
    () => new Set(revealedItemIds),
    [revealedItemIds]
  );

  const rowGapPx = isCompact ? 9 : 12;
  const scrollListBottomPadPx = 10;

  const rowVirtualizer = useVirtualizer({
    count: items.length,
    getItemKey: useCallback(
      (index: number) => items[index]?.id ?? String(index),
      [items]
    ),
    getScrollElement: () => scrollerRef.current,
    estimateSize: useCallback(() => (isCompact ? 220 : 285), [isCompact]),
    overscan: 6,
  });

  useEffect(() => {
    feedKeyRef.current = feedKey;
  }, [feedKey]);

  useEffect(() => {
    feedCacheRef.current = feedCache;
  }, [feedCache]);

  useEffect(() => {
    if (feedCache?.feedKey === feedKey) {
      itemsRef.current = feedCache.items;
      pendingItemsRef.current = feedCache.pendingItems;
    }
  }, [feedCache, feedKey]);

  useEffect(() => {
    setFeedMode(readQuitterFeedMode(feedModeStorageKey));
  }, [feedModeStorageKey]);

  const commitVisibleItems = useCallback(
    (nextItems: QuitterFeedItem[]) => {
      itemsRef.current = nextItems;
      setFeedCache((prev) => {
        const key = feedKeyRef.current;
        const next: QuitterDashboardFeedCache =
          prev?.feedKey === key
            ? { ...prev, items: nextItems }
            : { ...emptyCacheForKey(key), items: nextItems };
        feedCacheRef.current = next;
        return next;
      });
    },
    [setFeedCache]
  );

  const commitPendingItems = useCallback(
    (nextItems: QuitterFeedItem[]) => {
      pendingItemsRef.current = nextItems;
      setFeedCache((prev) => {
        const key = feedKeyRef.current;
        const next: QuitterDashboardFeedCache =
          prev?.feedKey === key
            ? { ...prev, pendingItems: nextItems }
            : { ...emptyCacheForKey(key), pendingItems: nextItems };
        feedCacheRef.current = next;
        return next;
      });
    },
    [setFeedCache]
  );

  useEffect(() => {
    onRefreshStateChange?.(isRefreshing);
  }, [isRefreshing, onRefreshStateChange]);

  useEffect(
    () => () => {
      onRefreshStateChange?.(false);
    },
    [onRefreshStateChange]
  );

  useEffect(() => {
    if (revealedItemIds.length === 0) {
      return undefined;
    }

    const timeoutId = window.setTimeout(() => {
      setRevealedItemIds([]);
    }, NEW_POST_REVEAL_DURATION_MS);

    return () => {
      window.clearTimeout(timeoutId);
    };
  }, [revealedItemIds]);

  const fetchFeedPageForMode = useEffectEvent(
    async (
      signal: AbortSignal,
      options: {
        feedMode?: QuitterFeedMode;
        itemLimit?: number;
      } = {}
    ) => {
      const resolvedFeedMode = options.feedMode ?? feedMode;
      const requestedItemLimit = options.itemLimit ?? initialBatchSize;

      if (resolvedFeedMode === 'following' && currentUserName) {
        return runAbortableTaskWithTimeout(
          signal,
          FOLLOWING_LOAD_TIMEOUT_MS,
          async (timedSignal) => {
            const followedNames = await fetchQuitterFollowedNames(
              currentUserName,
              timedSignal
            );

            if (timedSignal.aborted) {
              return {
                hasMore: false,
                items: [],
                nextOffset: 0,
              };
            }

            return fetchQuitterFeedPage({
              allowedAuthors: followingFeedAuthors(
                followedNames,
                currentUserName
              ),
              itemLimit: requestedItemLimit,
              offset: 0,
              searchLimit,
              signal: timedSignal,
            });
          },
          t('quitter_feed.error_timeout')
        );
      }

      if (resolvedFeedMode === 'following') {
        return {
          hasMore: false,
          items: [],
          nextOffset: 0,
        };
      }

      return fetchQuitterFeedPage({
        itemLimit: requestedItemLimit,
        offset: 0,
        searchLimit,
        signal,
      });
    }
  );

  const loadFeed = useEffectEvent(
    async (
      signal: AbortSignal,
      options: {
        feedMode?: QuitterFeedMode;
      } = {}
    ) => {
      const requestId = activeFeedRequestIdRef.current + 1;
      const resolvedFeedMode = options.feedMode ?? feedMode;
      const requestFeedKey = feedKeyRef.current;

      activeFeedRequestIdRef.current = requestId;
      activeUpdateRequestIdRef.current = 0;
      isUpdateCheckInFlightRef.current = false;

      setFeedCache(() => {
        const next = emptyCacheForKey(requestFeedKey);
        feedCacheRef.current = next;
        return next;
      });
      setIsInitialLoading(true);
      setIsRefreshing(false);

      try {
        let nextPage: QuitterFeedPage;
        let nextFollowingEmptyReason: QuitterFollowingEmptyReason = null;

        if (resolvedFeedMode === 'following') {
          if (!currentUserName) {
            nextPage = {
              hasMore: false,
              items: [],
              nextOffset: 0,
            };
            nextFollowingEmptyReason = 'no-name';
          } else {
            const followingResult = await runAbortableTaskWithTimeout(
              signal,
              FOLLOWING_LOAD_TIMEOUT_MS,
              async (timedSignal) => {
                const followedNames = await fetchQuitterFollowedNames(
                  currentUserName,
                  timedSignal
                );

                if (timedSignal.aborted) {
                  return {
                    followedCount: followedNames.length,
                    page: {
                      hasMore: false,
                      items: [],
                      nextOffset: 0,
                    },
                  };
                }

                const page = await fetchQuitterFeedPage({
                  allowedAuthors: followingFeedAuthors(
                    followedNames,
                    currentUserName
                  ),
                  itemLimit: initialBatchSize,
                  offset: 0,
                  searchLimit,
                  signal: timedSignal,
                });

                return {
                  followedCount: followedNames.length,
                  page,
                };
              },
              t('quitter_feed.error_timeout')
            );

            nextPage = followingResult.page;
            nextFollowingEmptyReason =
              followingResult.followedCount === 0
                ? 'no-following'
                : followingResult.page.items.length === 0
                  ? 'no-posts'
                  : null;
          }
        } else {
          nextPage = await fetchFeedPageForMode(signal, {
            feedMode: resolvedFeedMode,
            itemLimit: initialBatchSize,
          });
        }

        if (
          signal.aborted ||
          activeFeedRequestIdRef.current !== requestId ||
          feedKeyRef.current !== requestFeedKey
        ) {
          return;
        }

        const nextCache: QuitterDashboardFeedCache = {
          error: null,
          feedKey: requestFeedKey,
          followingEmptyReason: nextFollowingEmptyReason,
          initialFeedState: 'success',
          items: nextPage.items,
          lastFullFetchAt: Date.now(),
          lastPollAt: null,
          pendingItems: [],
        };
        setFeedCache(nextCache);
        feedCacheRef.current = nextCache;
        itemsRef.current = nextPage.items;
        pendingItemsRef.current = [];
      } catch (error) {
        if (
          signal.aborted ||
          activeFeedRequestIdRef.current !== requestId ||
          feedKeyRef.current !== requestFeedKey
        ) {
          return;
        }

        console.error('Failed to load Quitter feed widget', error);
        const message =
          error instanceof FeedLoadTimeoutError
            ? error.message
            : resolvedFeedMode === 'following'
              ? t('quitter_feed.error_following', { app: TORQ_APP_NAME })
              : t('quitter_feed.error_generic', { app: TORQ_APP_NAME });
        const nextCache: QuitterDashboardFeedCache = {
          ...emptyCacheForKey(requestFeedKey),
          error: message,
          initialFeedState: 'error',
        };
        setFeedCache(nextCache);
        feedCacheRef.current = nextCache;
        itemsRef.current = [];
        pendingItemsRef.current = [];
      } finally {
        if (activeFeedRequestIdRef.current === requestId) {
          setIsInitialLoading(false);
        }
      }
    }
  );

  const checkForNewPosts = useEffectEvent(
    async (
      signal: AbortSignal,
      options: {
        feedMode?: QuitterFeedMode;
        showRefreshIndicator?: boolean;
        /** Show new posts at the top right away, not behind "N new posts". */
        showNow?: boolean;
      } = {}
    ) => {
      if (isInitialLoading) {
        return;
      }

      if (isUpdateCheckInFlightRef.current) {
        return;
      }

      const requestId = activeUpdateRequestIdRef.current + 1;
      const resolvedFeedMode = options.feedMode ?? feedMode;
      const pollFeedKey = feedKeyRef.current;
      const showRefreshIndicator = !!options.showRefreshIndicator;
      const pollItemLimit = Math.min(
        Math.max(initialBatchSize, batchSize) +
          Math.min(pendingItemsRef.current.length, 6) +
          2,
        18
      );

      activeUpdateRequestIdRef.current = requestId;
      isUpdateCheckInFlightRef.current = true;

      if (showRefreshIndicator) {
        setIsRefreshing(true);
      }

      try {
        const nextPage = await fetchFeedPageForMode(signal, {
          feedMode: resolvedFeedMode,
          itemLimit: pollItemLimit,
        });

        if (signal.aborted || activeUpdateRequestIdRef.current !== requestId) {
          return;
        }

        const knownIds = new Set([
          ...itemsRef.current.map((item) => item.id),
          ...pendingItemsRef.current.map((item) => item.id),
        ]);
        const currentTopItemId = itemsRef.current[0]?.id ?? null;
        const firstKnownIndex = nextPage.items.findIndex((item) =>
          knownIds.has(item.id)
        );
        const currentTopIndex = currentTopItemId
          ? nextPage.items.findIndex((item) => item.id === currentTopItemId)
          : -1;
        const cutoffIndex =
          currentTopIndex >= 0
            ? currentTopIndex
            : firstKnownIndex >= 0
              ? firstKnownIndex
              : nextPage.items.length;
        const nextPendingItems = nextPage.items
          .slice(0, cutoffIndex)
          .filter((item) => !knownIds.has(item.id));

        // A feed that shows nothing has no "N new posts" above its posts:
        // what comes in shows at once.
        if (options.showNow || items.length === 0) {
          const freshItems = prependUniqueFeedItems(
            nextPendingItems,
            pendingItemsRef.current
          );
          if (freshItems.length === 0) {
            return;
          }
          commitPendingItems([]);
          commitVisibleItems(
            prependUniqueFeedItems(freshItems, itemsRef.current)
          );
          setRevealedItemIds(freshItems.map((item) => item.id));
          if (scrollerRef.current) {
            scrollerRef.current.scrollTop = 0;
          }
          return;
        }

        if (nextPendingItems.length === 0) {
          return;
        }

        commitPendingItems(
          prependUniqueFeedItems(nextPendingItems, pendingItemsRef.current)
        );
      } catch (error) {
        if (signal.aborted || activeUpdateRequestIdRef.current !== requestId) {
          return;
        }

        console.error('Failed to refresh Quitter feed widget', error);
      } finally {
        if (activeUpdateRequestIdRef.current === requestId) {
          isUpdateCheckInFlightRef.current = false;

          if (showRefreshIndicator) {
            setIsRefreshing(false);
          }

          setFeedCache((prev) => {
            if (!prev || prev.feedKey !== pollFeedKey) {
              return prev;
            }
            const next = { ...prev, lastPollAt: Date.now() };
            feedCacheRef.current = next;
            return next;
          });
        }
      }
    }
  );

  useEffect(() => {
    const controller = new AbortController();

    previousRefreshTokenRef.current = refreshToken;
    const key = feedKey;
    feedKeyRef.current = key;

    const snapshot = feedCacheRef.current;
    const canReuse =
      snapshot != null &&
      snapshot.feedKey === key &&
      snapshot.initialFeedState === 'success';

    if (canReuse) {
      itemsRef.current = snapshot.items;
      pendingItemsRef.current = snapshot.pendingItems;
      setIsInitialLoading(false);
      setRevealedItemIds([]);
      return () => {
        controller.abort();
      };
    }

    setRevealedItemIds([]);
    void loadFeed(controller.signal, {
      feedMode,
    });

    return () => {
      controller.abort();
    };
  }, [feedKey, feedMode, reloadToken]);

  useEffect(() => {
    if (refreshToken <= previousRefreshTokenRef.current) {
      return undefined;
    }

    previousRefreshTokenRef.current = refreshToken;

    if (isInitialLoading || initialFeedState === 'loading') {
      return undefined;
    }

    if (itemsRef.current.length === 0) {
      handleRetryInitialFeed();
      return undefined;
    }

    const controller = new AbortController();

    void checkForNewPosts(controller.signal, {
      feedMode,
      showRefreshIndicator: true,
    });

    return () => {
      controller.abort();
    };
  }, [feedMode, initialFeedState, isInitialLoading, refreshToken]);

  // Every 90 s, also while the feed is empty: a first post shows up too.
  useEffect(() => {
    if (initialFeedState !== 'success') {
      return undefined;
    }

    let isCancelled = false;
    let timeoutId: number | null = null;
    let activeController: AbortController | null = null;
    const pollKey = feedKey;

    const scheduleNextPoll = () => {
      if (isCancelled) {
        return;
      }

      const lastPollAt =
        feedCacheRef.current?.feedKey === pollKey
          ? feedCacheRef.current.lastPollAt
          : null;
      const now = Date.now();
      const delay =
        lastPollAt == null
          ? FEED_POLL_INTERVAL_MS
          : Math.max(0, FEED_POLL_INTERVAL_MS - (now - lastPollAt));

      timeoutId = window.setTimeout(() => {
        if (isCancelled) {
          return;
        }

        activeController = new AbortController();

        void checkForNewPosts(activeController.signal, {
          feedMode,
        }).finally(() => {
          activeController = null;
          scheduleNextPoll();
        });
      }, delay);
    };

    scheduleNextPoll();

    return () => {
      isCancelled = true;

      if (timeoutId != null) {
        window.clearTimeout(timeoutId);
      }

      activeController?.abort();
    };
  }, [feedMode, feedKey, initialFeedState]);

  const handleOpenPost = useCallback((item: QuitterFeedItem) => {
    openTorqPost(item.author, item.identifier);
  }, []);

  const handleApplyPendingPosts = useCallback(() => {
    const nextPendingItems = pendingItemsRef.current;

    if (nextPendingItems.length === 0) {
      return;
    }

    const scrollNode = scrollerRef.current;
    const previousScrollTop = scrollNode?.scrollTop ?? 0;
    const previousScrollHeight = scrollNode?.scrollHeight ?? 0;
    const shouldPreserveViewport = previousScrollTop > 24;
    const nextVisibleItems = prependUniqueFeedItems(
      nextPendingItems,
      itemsRef.current
    );
    const nextRevealedIds = nextPendingItems.map((item) => item.id);

    commitPendingItems([]);
    commitVisibleItems(nextVisibleItems);
    setRevealedItemIds(nextRevealedIds);

    if (
      shouldPreserveViewport &&
      typeof window !== 'undefined' &&
      typeof window.requestAnimationFrame === 'function'
    ) {
      window.requestAnimationFrame(() => {
        const nextScrollNode = scrollerRef.current;

        if (!nextScrollNode) {
          return;
        }

        const scrollDelta = nextScrollNode.scrollHeight - previousScrollHeight;
        nextScrollNode.scrollTop = previousScrollTop + Math.max(scrollDelta, 0);
      });
    }
  }, [commitPendingItems, commitVisibleItems]);

  const showInitialLoadingState = isInitialLoading && items.length === 0;
  const showInitialErrorState =
    !isInitialLoading && initialFeedState === 'error' && items.length === 0;
  const showEmptyState =
    !isInitialLoading && initialFeedState === 'success' && items.length === 0;

  const handleRetryInitialFeed = useCallback(() => {
    setFeedCache(() => {
      const key = feedKeyRef.current;
      const next = emptyCacheForKey(key);
      feedCacheRef.current = next;
      return next;
    });
    setIsInitialLoading(true);
    setReloadToken((value) => value + 1);
  }, [setFeedCache]);

  const handleComposerOpenChange = useCallback(
    (open: boolean) => {
      setComposerOpenFor(open ? composerAccount : null);
    },
    [composerAccount]
  );

  const handlePostPublished = useCallback(() => {
    setPublishedPostToken((value) => value + 1);
  }, []);

  // After a post from the composer, load what is new and show it at the top.
  const reloadAfterPublish = useEffectEvent((signal: AbortSignal) => {
    if (isInitialLoading || initialFeedState === 'loading') {
      return;
    }

    if (itemsRef.current.length === 0) {
      handleRetryInitialFeed();
      return;
    }

    void checkForNewPosts(signal, {
      feedMode,
      showNow: true,
      showRefreshIndicator: true,
    });
  });

  useEffect(() => {
    if (publishedPostToken === 0) {
      return undefined;
    }

    const controller = new AbortController();
    reloadAfterPublish(controller.signal);

    return () => {
      controller.abort();
    };
  }, [publishedPostToken]);

  const handleSelectFollowingFeed = useCallback(() => {
    if (feedMode === 'following') {
      return;
    }

    setFeedMode('following');
    writeQuitterFeedMode(feedModeStorageKey, 'following');
  }, [feedMode, feedModeStorageKey]);

  const handleSelectGeneralFeed = useCallback(() => {
    setFeedMode('general');
    writeQuitterFeedMode(feedModeStorageKey, 'general');
  }, [feedModeStorageKey]);

  const loadingLabel = useMemo(
    () =>
      isFollowingFeed
        ? t('quitter_feed.loading_following')
        : t('quitter_feed.loading_general'),
    [isFollowingFeed, t]
  );

  const errorTitle = useMemo(
    () =>
      isFollowingFeed
        ? t('quitter_feed.error_title_following')
        : t('quitter_feed.error_title_general'),
    [isFollowingFeed, t]
  );

  const emptyTitle = useMemo(() => {
    if (!isFollowingFeed) {
      return t('quitter_feed.empty_title_general');
    }
    if (followingEmptyReason === 'no-name') {
      return t('quitter_feed.empty_title_no_name');
    }
    if (followingEmptyReason === 'no-following') {
      return t('quitter_feed.empty_title_no_following');
    }
    return t('quitter_feed.empty_title_no_posts');
  }, [followingEmptyReason, isFollowingFeed, t]);

  const emptyMessage = useMemo(() => {
    if (!isFollowingFeed) {
      return null;
    }
    if (followingEmptyReason === 'no-name') {
      return t('quitter_feed.empty_message_no_name');
    }
    if (followingEmptyReason === 'no-following') {
      return t('quitter_feed.empty_message_no_following', {
        app: TORQ_APP_NAME,
      });
    }
    return t('quitter_feed.empty_message_no_posts', { app: TORQ_APP_NAME });
  }, [followingEmptyReason, isFollowingFeed, t]);
  const showStatePanel =
    showInitialLoadingState || showInitialErrorState || showEmptyState;
  const segmentedToggleSx = {
    alignItems: 'center',
    borderRadius: '999px',
    display: 'inline-flex',
    fontSize: '0.69rem',
    fontWeight: 700,
    minHeight: '28px',
    px: 1.25,
    transition:
      'background-color 140ms ease, border-color 140ms ease, color 140ms ease',
    whiteSpace: 'nowrap',
  } as const;
  const segmentedGroupSx = {
    alignItems: 'center',
    backgroundColor:
      theme.palette.mode === 'dark'
        ? alpha(theme.palette.common.white, 0.04)
        : alpha(theme.palette.text.primary, 0.04),
    border: `1px solid ${alpha(
      theme.palette.border.main,
      theme.palette.mode === 'dark' ? 0.16 : 0.1
    )}`,
    borderRadius: '999px',
    display: 'inline-flex',
    gap: '4px',
    p: '2px',
  } as const;
  const segmentSx = (active: boolean) => ({
    ...segmentedToggleSx,
    backgroundColor: active
      ? alpha(theme.palette.primary.main, 0.18)
      : 'transparent',
    border: `1px solid ${alpha(
      theme.palette.border.main,
      active ? (theme.palette.mode === 'dark' ? 0.28 : 0.18) : 0
    )}`,
    color: active ? theme.palette.text.primary : theme.palette.text.secondary,
  });

  return (
    <>
      <QAppWidgetContainer hasContent>
        <Box
          sx={{
            display: 'flex',
            flex: '1 1 auto',
            flexDirection: 'column',
            height: '100%',
            minHeight: 0,
          }}
        >
          <Box
            sx={{
              display: 'flex',
              // Open, the composer comes first and scrolls when space is short.
              flex: isComposing ? '0 1 auto' : '0 0 auto',
              flexDirection: 'column',
              mb: '11px',
              minHeight: 0,
            }}
          >
            <TorqComposer
              key={composerAccount ?? ''}
              open={isComposing}
              onOpenChange={handleComposerOpenChange}
              onPublished={handlePostPublished}
            />
          </Box>

          <Box
            sx={{
              alignItems: 'center',
              display: isComposing ? 'none' : 'flex',
              flexShrink: 0,
              gap: '8px',
              justifyContent: 'space-between',
              mt: '-3px',
              pb: '8px',
            }}
          >
            <Box sx={segmentedGroupSx}>
              <ButtonBase
                aria-pressed={feedMode === 'general'}
                disableRipple
                onClick={handleSelectGeneralFeed}
                sx={segmentSx(feedMode === 'general')}
              >
                {t('quitter_feed.tab_general')}
              </ButtonBase>
              <ButtonBase
                aria-pressed={feedMode === 'following'}
                disableRipple
                onClick={handleSelectFollowingFeed}
                sx={segmentSx(feedMode === 'following')}
              >
                {t('quitter_feed.tab_following')}
              </ButtonBase>
            </Box>
            <Typography
              sx={{
                color: theme.palette.text.secondary,
                fontSize: '0.67rem',
                fontWeight: 600,
                letterSpacing: '0.01em',
                whiteSpace: 'nowrap',
              }}
            >
              {feedMode === 'following'
                ? t('quitter_feed.subtitle_personalized')
                : t('quitter_feed.subtitle_public')}
            </Typography>
          </Box>

          {!isComposing && !showStatePanel && items.length > 0 ? (
            <Collapse in={pendingItems.length > 0} mountOnEnter unmountOnExit>
              <Box
                sx={{
                  display: 'flex',
                  justifyContent: 'center',
                  mb: '26px',
                  mt: '-15px',
                  width: '100%',
                }}
              >
                <ButtonBase
                  disableRipple
                  onClick={(event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    handleApplyPendingPosts();
                  }}
                  sx={{
                    alignItems: 'center',
                    animation:
                      'quitterNewPostsThresholdFade 5.8s ease-in-out infinite',
                    display: 'inline-flex',
                    gap: '9px',
                    maxWidth: '100%',
                    position: 'relative',
                    px: '4px',
                    py: '2px',
                    zIndex: 1,
                    '@keyframes quitterNewPostsThresholdFade': {
                      '0%, 100%': {
                        opacity: 0.84,
                      },
                      '50%': {
                        opacity: 1,
                      },
                    },
                    '&:hover': {
                      opacity: 1,
                    },
                  }}
                >
                  <Box
                    sx={{
                      background: `linear-gradient(90deg, ${alpha(theme.palette.primary.main, 0)} 0%, ${alpha(theme.palette.primary.main, 0.07)} 100%)`,
                      flexShrink: 0,
                      height: '1px',
                      width: '26px',
                    }}
                  />
                  <Typography
                    sx={{
                      alignItems: 'center',
                      color: alpha(theme.palette.text.primary, 0.9),
                      display: 'inline-flex',
                      flexShrink: 0,
                      fontSize: '0.73rem',
                      fontWeight: 760,
                      gap: '7px',
                      justifyContent: 'center',
                      letterSpacing: '0.01em',
                      lineHeight: 1.2,
                    }}
                  >
                    <Box
                      component="span"
                      sx={{
                        animation:
                          'quitterNewPostsDotBreathe 4.4s ease-in-out infinite',
                        bgcolor: alpha(theme.palette.primary.main, 0.96),
                        borderRadius: '50%',
                        display: 'inline-block',
                        flexShrink: 0,
                        height: 6,
                        width: 6,
                        '@keyframes quitterNewPostsDotBreathe': {
                          '0%, 100%': {
                            opacity: 0.86,
                            transform: 'scale(0.86)',
                          },
                          '50%': {
                            opacity: 1,
                            transform: 'scale(1.12)',
                          },
                        },
                      }}
                    />
                    {pendingPostLabel}
                  </Typography>
                  <Box
                    sx={{
                      background: `linear-gradient(90deg, ${alpha(theme.palette.primary.main, 0.07)} 0%, ${alpha(theme.palette.primary.main, 0)} 100%)`,
                      flexShrink: 0,
                      height: '1px',
                      width: '26px',
                    }}
                  />
                </ButtonBase>
              </Box>
            </Collapse>
          ) : null}

          {showStatePanel ? (
            <Box
              sx={{
                display: 'flex',
                flex: '1 1 0',
                flexDirection: 'column',
                minHeight: 0,
                overflow: 'hidden',
              }}
            >
              <QAppWidgetStatePanel
                description={
                  showInitialErrorState
                    ? error
                    : showEmptyState
                      ? emptyMessage
                      : null
                }
                loadingLabel={
                  showInitialLoadingState ? loadingLabel : undefined
                }
                onRetry={
                  showInitialErrorState ? handleRetryInitialFeed : undefined
                }
                onSecondaryAction={
                  (showInitialErrorState || showEmptyState) && isFollowingFeed
                    ? handleSelectGeneralFeed
                    : undefined
                }
                retryLabel={
                  isFollowingFeed
                    ? t('quitter_feed.retry_following')
                    : t('quitter_feed.retry_general')
                }
                secondaryActionLabel={
                  (showInitialErrorState || showEmptyState) && isFollowingFeed
                    ? t('quitter_feed.return_to_general')
                    : undefined
                }
                title={
                  showInitialLoadingState
                    ? loadingLabel
                    : showInitialErrorState
                      ? errorTitle
                      : emptyTitle
                }
              />
            </Box>
          ) : (
            <>
              <Box
                ref={scrollerRef}
                sx={{
                  // Takes the room left: an open composer comes first.
                  flex: '1 1 0',
                  minHeight: 0,
                  // Avoid browser scroll anchoring fighting virtual row layout / height totals.
                  overflowAnchor: 'none',
                  overflowY: 'auto',
                  pr: '2px',
                  scrollbarColor: `${alpha(theme.palette.text.secondary, 0.3)} transparent`,
                  scrollbarWidth: 'thin',
                  '&::-webkit-scrollbar': {
                    width: '10px',
                  },
                  '&::-webkit-scrollbar-thumb': {
                    backgroundClip: 'padding-box',
                    backgroundColor: alpha(theme.palette.text.secondary, 0.24),
                    border: '3px solid transparent',
                    borderRadius: '999px',
                  },
                }}
              >
                <Box
                  sx={{
                    height:
                      rowVirtualizer.getTotalSize() + scrollListBottomPadPx,
                    position: 'relative',
                    width: '100%',
                  }}
                >
                  <Box
                    sx={{
                      left: 0,
                      position: 'absolute',
                      top: 0,
                      width: '100%',
                    }}
                  >
                    {rowVirtualizer.getVirtualItems().map((virtualRow) => {
                      const item = items[virtualRow.index];
                      if (!item) {
                        return null;
                      }

                      const revealSx = revealedItemIdSet.has(item.id)
                        ? {
                            '@keyframes quitterFeedInsert': {
                              '0%': {
                                opacity: 0,
                                transform: 'translateY(-6px)',
                              },
                              '100%': {
                                opacity: 1,
                                transform: 'translateY(0)',
                              },
                            },
                            animation: 'quitterFeedInsert 280ms ease both',
                          }
                        : undefined;

                      return (
                        <Box
                          key={virtualRow.key}
                          data-index={virtualRow.index}
                          ref={rowVirtualizer.measureElement}
                          sx={{
                            boxSizing: 'border-box',
                            left: 0,
                            paddingBottom:
                              virtualRow.index < items.length - 1
                                ? `${rowGapPx}px`
                                : 0,
                            position: 'absolute',
                            top: 0,
                            transform: `translate3d(0, ${virtualRow.start}px, 0)`,
                            width: '100%',
                          }}
                        >
                          <Box sx={revealSx}>
                            <QuitterFeedCard
                              displayMode={displayMode}
                              item={item}
                              onOpen={() => {
                                handleOpenPost(item);
                              }}
                            />
                          </Box>
                        </Box>
                      );
                    })}
                  </Box>
                </Box>
              </Box>
              {items.length > 0 && !isComposing && (
                <Box
                  data-quitters-footer="true"
                  sx={{
                    alignItems: 'center',
                    borderTop: `1px solid ${alpha(
                      theme.palette.border.main,
                      theme.palette.mode === 'dark' ? 0.18 : 0.1
                    )}`,
                    display: 'flex',
                    flexShrink: 0,
                    gap: '8px',
                    justifyContent: 'flex-start',
                    mx: '-8px',
                    mb: '-8px',
                    mt: 0,
                    pb: '10px',
                    pt: '10px',
                    px: '8px',
                  }}
                >
                  <Box
                    sx={{
                      alignItems: 'center',
                      display: 'inline-flex',
                      gap: '7px',
                      minWidth: 0,
                    }}
                  >
                    {isRefreshing ? (
                      <CircularProgress
                        size={13}
                        sx={{
                          color: theme.palette.text.secondary,
                          flexShrink: 0,
                        }}
                      />
                    ) : (
                      <Box
                        sx={{
                          bgcolor: alpha(theme.palette.primary.main, 0.68),
                          borderRadius: '50%',
                          flexShrink: 0,
                          height: 6,
                          width: 6,
                        }}
                      />
                    )}
                    <Typography
                      sx={{
                        color: isRefreshing
                          ? theme.palette.text.primary
                          : theme.palette.text.secondary,
                        fontSize: '0.7rem',
                        fontWeight: 600,
                        letterSpacing: '0.01em',
                        minWidth: 0,
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      {loadedPostLabel}
                    </Typography>
                  </Box>
                </Box>
              )}
            </>
          )}
        </Box>
      </QAppWidgetContainer>
    </>
  );
};
