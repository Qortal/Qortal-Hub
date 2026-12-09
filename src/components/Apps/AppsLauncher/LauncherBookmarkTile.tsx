import { type ComponentProps, useCallback } from 'react';
import BookmarkIcon from '@mui/icons-material/Bookmark';
import { executeEvent } from '../../../utils/events';
import type { AppBookmark } from '../AppBookmarks/bookmarkTypes';
import {
  isPrivateAppBookmark,
  privateAppOfBookmark,
} from '../AppBookmarks/privateAppBookmarks';
import { inLauncherTab, useLauncherTabId } from '../launcherTabs';
import { LauncherPinIcon, useOpenLauncherPin } from './LauncherPinTile';
import { LauncherAppIcon, LauncherTile } from './LauncherTile';

/**
 * Opens a bookmarked page in a tab: in the launcher tab it was chosen in, if
 * it was. A private app's bookmark is no page: `useOpenLauncherBookmark`
 * opens those.
 */
export const openLauncherBookmark = (
  bookmark: AppBookmark,
  launcherTabId?: string | null
) => {
  executeEvent('addTab', {
    data: inLauncherTab(
      {
        service: bookmark.service,
        name: bookmark.appName,
        identifier: bookmark.identifier,
        path: bookmark.path,
      },
      launcherTabId
    ),
  });
  executeEvent('open-apps-mode', {});
};

/**
 * Opens a bookmark: a page in a tab, or a private app decrypted, as its pin
 * opens. The promise tells whether it opened.
 */
export const useOpenLauncherBookmark = () => {
  const openPin = useOpenLauncherPin();
  const launcherTabId = useLauncherTabId();
  return useCallback(
    async (bookmark: AppBookmark): Promise<boolean> => {
      if (isPrivateAppBookmark(bookmark)) {
        // One that doesn't name its app opens nothing, never a page.
        const app = privateAppOfBookmark(bookmark);
        return app ? openPin(app) : false;
      }
      openLauncherBookmark(bookmark, launcherTabId);
      return true;
    },
    [launcherTabId, openPin]
  );
};

/**
 * The picture of a bookmark: its app's picture, with a bookmark mark. A
 * private app's shows the app as its pin does.
 */
export const LauncherBookmarkIcon = ({
  bookmark,
}: {
  bookmark: AppBookmark;
}) =>
  isPrivateAppBookmark(bookmark) ? (
    <LauncherPinIcon app={privateAppOfBookmark(bookmark)} />
  ) : (
    <LauncherAppIcon
      appName={bookmark.appName}
      badge={<BookmarkIcon sx={{ fontSize: 12 }} />}
    />
  );

type LauncherBookmarkTileProps = {
  bookmark: AppBookmark;
  /** Called after the page was asked to open. */
  onOpened?: () => void;
} & Omit<ComponentProps<typeof LauncherTile>, 'icon' | 'label' | 'onClick'>;

/** A bookmark as a tile, with the bookmark's name. A click opens it. */
export const LauncherBookmarkTile = ({
  bookmark,
  onOpened,
  ...tileProps
}: LauncherBookmarkTileProps) => {
  const openBookmark = useOpenLauncherBookmark();
  return (
    <LauncherTile
      {...tileProps}
      icon={<LauncherBookmarkIcon bookmark={bookmark} />}
      label={bookmark.name || bookmark.appName}
      onClick={async () => {
        if (await openBookmark(bookmark)) onOpened?.();
      }}
    />
  );
};
