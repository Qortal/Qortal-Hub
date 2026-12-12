export type AppBookmarkFolder = {
  id: string;
  name: string;
  createdAt: number;
  updatedAt: number;
};

/**
 * What a private app's bookmark keeps besides the encrypted resource its
 * `service`, `appName` (the publisher's name) and `identifier` name: the
 * group whose key decrypts it. A private app put into a folder gets such a
 * bookmark, as a public app gets one of its start page.
 */
export type PrivateAppBookmark = { groupId: number | string };

export type AppBookmark = {
  id: string;
  name: string;
  service: string;
  appName: string;
  identifier?: string;
  path: string;
  link: string;
  folderId: string | null;
  createdAt: number;
  updatedAt: number;
  /** Only on a private app's bookmark: it opens decrypted, not as a page. */
  privateApp?: PrivateAppBookmark;
};

export type AppBookmarksForAddress = {
  folders: AppBookmarkFolder[];
  bookmarks: AppBookmark[];
  updatedAt: number;
};

export type AppBookmarksByAddress = Record<string, AppBookmarksForAddress>;

export type BookmarkableAppTab = {
  tabId?: string;
  name?: string;
  service?: string;
  identifier?: string;
  path?: string;
  internal?: string;
  /** A private app's tab: what decrypts it, and the app's own name. */
  isPrivate?: boolean;
  privateAppProperties?: {
    name?: string;
    service?: string;
    identifier?: string;
    groupId?: number | string;
    appName?: string;
  };
};
