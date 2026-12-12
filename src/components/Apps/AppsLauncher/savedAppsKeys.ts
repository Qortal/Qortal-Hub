import type { PinnedApp } from '../../../utils/pinnedAppsSettings';
import { normalizeBookmarkPath } from '../AppBookmarks/bookmarkStorage';
import { keyPart, resourceKey } from '../resourceKey';

/**
 * The keys that tell saved apps apart across devices.
 *
 * - A pinned app: `SERVICE|name|identifier`.
 * - A bookmark: `SERVICE|name|identifier|path`.
 * - A private app's bookmark: `private|SERVICE|name|identifier`, its
 *   encrypted resource, which no page bookmark's key can be.
 *
 * The resource's part is `resourceKey`'s. A bookmark's path loses its
 * leading and trailing '/', its query and its fragment, and is written as
 * `keyPart` writes each part, so it can't run into the rest.
 */
export { resourceKey };

/** The key of a pinned app; a private app is its encrypted resource. */
export const pinKeyOf = (app: PinnedApp): string => {
  if (app?.isPrivate) {
    const properties = app.privateAppProperties;
    return resourceKey(
      properties?.service,
      properties?.name,
      properties?.identifier
    );
  }
  return resourceKey(app?.service, app?.name);
};

/** The key of a private app's bookmark: its resource, marked as the app. */
export const privateBookmarkKeyOf = (bookmark: {
  service?: unknown;
  appName?: unknown;
  identifier?: unknown;
}): string =>
  `private|${resourceKey(bookmark?.service, bookmark?.appName, bookmark?.identifier)}`;

/** The key of a bookmark: the page it opens. */
export const bookmarkKeyOf = (bookmark: {
  service?: unknown;
  appName?: unknown;
  identifier?: unknown;
  path?: unknown;
}): string =>
  `${resourceKey(bookmark?.service, bookmark?.appName, bookmark?.identifier)}|${keyPart(
    normalizeBookmarkPath(
      typeof bookmark?.path === 'string' ? bookmark.path : ''
    )
  )}`;
