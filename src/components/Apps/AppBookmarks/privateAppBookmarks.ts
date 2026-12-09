import type { PinnedApp } from '../../../utils/pinnedAppsSettings';
import { resourceKey } from '../resourceKey';
import type { AppBookmark, PrivateAppBookmark } from './bookmarkTypes';

/**
 * Bookmarks of private apps.
 *
 * A private app has no page to bookmark: it is an encrypted resource that Hub
 * downloads, decrypts with a group's key and builds. So its bookmark names
 * that resource (`service`, `appName` as the publisher's name, `identifier`)
 * and keeps the group (`privateApp.groupId`), and it opens the way the app's
 * pin does: decrypted, never as a page. A private app put into a folder gets
 * one, as a public app gets a bookmark of its start page.
 *
 * Hubs and GO versions that don't know `privateApp` would take such a
 * bookmark for a page, so it is never saved where they read bookmarks.
 */

/**
 * A group's id as decrypting takes it (`qappGroupIdOf` in qortal/get.ts): a
 * positive whole number, or one in digits. 0 is no group.
 */
const isGroupId = (value: unknown): value is number | string => {
  const id =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && /^\d{1,15}$/.test(value)
        ? Number(value)
        : NaN;
  return Number.isSafeInteger(id) && id > 0;
};

const textOf = (value: unknown) =>
  typeof value === 'string' && value.trim() !== '' ? value : null;

/**
 * Whether a bookmark is a private app's. Anything in `privateApp` makes it
 * one, so a damaged one is never opened as a page either.
 */
export const isPrivateAppBookmark = (
  bookmark: { privateApp?: unknown } | null | undefined
): boolean => !!bookmark?.privateApp;

/** A private app's part of a bookmark as found, or null when it can't be used. */
export const readPrivateAppBookmark = (
  value: unknown
): PrivateAppBookmark | null => {
  if (!value || typeof value !== 'object') return null;
  const { groupId } = value as { groupId?: unknown };
  return isGroupId(groupId) ? { groupId } : null;
};

/**
 * The key of a pinned private app, to find its bookmark by: its encrypted
 * resource's, as saved apps key the pin (`pinKeyOf`), so a bookmark finds its
 * app's pin again after a trip to QDN and back.
 */
export const privateAppKeyOfPin = (app: PinnedApp | null | undefined) => {
  const properties = app?.privateAppProperties;
  return resourceKey(
    properties?.service,
    properties?.name,
    properties?.identifier
  );
};

/** The key of the private app a bookmark is of: its pin's. */
export const privateAppKeyOfBookmark = (bookmark: {
  service?: unknown;
  appName?: unknown;
  identifier?: unknown;
}) => resourceKey(bookmark.service, bookmark.appName, bookmark.identifier);

/**
 * The private app a bookmark is of among the pinned apps, with its logo, or
 * null when it isn't pinned, or its pin doesn't name its resource and group
 * (`privateAppBookmarkTarget`): then the bookmark stands for itself.
 */
export const findPinnedPrivateApp = (
  pinnedApps: PinnedApp[] | null | undefined,
  bookmark: AppBookmark
): PinnedApp | null => {
  const key = privateAppKeyOfBookmark(bookmark);
  return (
    (pinnedApps ?? []).find(
      (app) =>
        !!app?.isPrivate &&
        privateAppKeyOfPin(app) === key &&
        !!privateAppBookmarkTarget(app.privateAppProperties)
    ) ?? null
  );
};

/** What a private app's bookmark points at, from its pin or its tab. */
export type PrivateAppBookmarkTarget = {
  service: string;
  appName: string;
  identifier: string;
  path: '';
  privateApp: PrivateAppBookmark;
};

/**
 * Where a bookmark of a private app points, from the app's properties: null
 * when its resource or its group isn't known, as no bookmark could open it.
 */
export const privateAppBookmarkTarget = (
  properties:
    | {
        name?: unknown;
        service?: unknown;
        identifier?: unknown;
        groupId?: unknown;
      }
    | null
    | undefined
): PrivateAppBookmarkTarget | null => {
  const service = textOf(properties?.service);
  const appName = textOf(properties?.name);
  const identifier = textOf(properties?.identifier);
  const groupId = properties?.groupId;
  if (!service || !appName || !identifier || !isGroupId(groupId)) return null;
  return { service, appName, identifier, path: '', privateApp: { groupId } };
};

/**
 * The private app a bookmark stands for, as a pin: what opens it, and what
 * shows it when it isn't pinned. Its logo comes back once it is opened. Null
 * when the bookmark doesn't name its resource and group, as nothing could
 * open it: it shows locked and opens nothing, never a page.
 */
export const privateAppOfBookmark = (
  bookmark: AppBookmark
): PinnedApp | null => {
  const target = privateAppBookmarkTarget({
    name: bookmark.appName,
    service: bookmark.service,
    identifier: bookmark.identifier,
    groupId: bookmark.privateApp?.groupId,
  });
  if (!target) return null;
  return {
    isPrivate: true,
    privateAppProperties: {
      name: target.appName,
      service: target.service,
      identifier: target.identifier,
      groupId: target.privateApp.groupId,
      appName: bookmark.name,
    },
  };
};
