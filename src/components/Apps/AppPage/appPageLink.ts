import { QORTAL_PROTOCOL } from '../../../constants/constants';
import { executeEvent } from '../../../utils/events';
import { encodeQortalLinkName } from '../../../utils/qortalLink';
import { inLauncherTab } from '../launcherTabs';
import type { OpenQortalLinkOptions } from '../../../utils/qortalLink/openQortalLink';
import { normalizeAppIdentifier, normalizeAppService } from './appPageIds';

/**
 * `qortal://use-app-page/<SERVICE>/<name>` opens an app's or website's page
 * in the library (screenshots, ratings, reviews) instead of the app itself,
 * like the existing `qortal://use-group/...` links do for groups.
 *
 * `qortal://use-app-page/APP/<name>?identifier=<identifier>` opens the page
 * of the name's widget under that identifier (an APP tagged go-widget, see
 * docs/home-widgets.md), where it can be added to Home. Like every page, it
 * only shows: nothing is added until the user chooses to.
 */

const PAGE_LINK_PATTERN =
  /^qortal:\/\/use-app-page\/(app|website)\/([^/?#]+)\/?(?:\?identifier=([^&#]*))?$/i;

/** What a page link names: an app or website, or a widget (`identifier`). */
export type AppPageRef = {
  service: string;
  name: string;
  identifier?: string | null;
};

export const buildAppPageLink = (
  service: string,
  name: string,
  identifier?: string | null
) => {
  const widget =
    normalizeAppService(service) === 'APP'
      ? widgetIdentifierOf(identifier)
      : null;
  return `${QORTAL_PROTOCOL}use-app-page/${normalizeAppService(service)}/${encodeQortalLinkName(name)}${
    widget ? `?identifier=${encodeQortalLinkName(widget)}` : ''
  }`;
};

/**
 * The link of the page on screen, for the top bar: '' for a widget whose
 * identifier a link can't carry, rather than a link that opens something
 * else. That includes 'null': Core keeps it as an identifier of its own, but
 * a link reads it as the app.
 */
export const appPageLinkFor = (page: AppPageRef): string => {
  const identifier =
    normalizeAppService(page.service) === 'APP'
      ? normalizeAppIdentifier(page.identifier)
      : null;
  if (
    identifier &&
    (identifier === 'null' || !isLinkableWidgetIdentifier(identifier))
  ) {
    return '';
  }
  return buildAppPageLink(page.service, page.name, identifier);
};

export const buildAppOpenLink = (service: string, name: string) =>
  `${QORTAL_PROTOCOL}${normalizeAppService(service)}/${encodeQortalLinkName(name)}`;

// `value` without any of `marks` at its end, in one pass: a long run of them
// takes no longer than its length.
const withoutTrailing = (value: string, marks: string) => {
  let end = value.length;
  while (end > 0 && marks.includes(value[end - 1])) end -= 1;
  return value.slice(0, end);
};

const decodeName = (value: string): string | null => {
  try {
    const name = decodeURIComponent(value.replace(/\+/g, '%20')).trim();
    return name && name.length <= 128 ? name : null;
  } catch {
    return null;
  }
};

/**
 * A widget's identifier, or null for the name's default APP (no identifier,
 * '', 'null' or 'default'), which is the app itself.
 */
const widgetIdentifierOf = (identifier: unknown): string | null => {
  const value = normalizeAppIdentifier(identifier);
  return value && value !== 'null' ? value : null;
};

/**
 * Whether a page link can carry this widget identifier: one QDN identifier
 * (at most 64 characters) with no path parts, `;`, `?`, `#`, control
 * characters or dots alone. A widget under any other identifier has no link.
 */
export const isLinkableWidgetIdentifier = (identifier: string): boolean =>
  identifier.length > 0 &&
  identifier.length <= 64 &&
  identifier === identifier.trim() &&
  !/[/\\;?#\p{Cc}]/u.test(identifier) &&
  !/^\.+$/.test(identifier);

const decodeIdentifier = (value: string): string | null => {
  let identifier: string;
  try {
    identifier = decodeURIComponent(value.replace(/\+/g, '%20'));
  } catch {
    return null;
  }
  return isLinkableWidgetIdentifier(identifier) ? identifier : null;
};

export const parseAppPageLink = (
  input: string | null | undefined
): AppPageRef | null => {
  // Chat leaves a sentence's punctuation on a link: "…/Q-Blog," still opens.
  const text = String(input || '').trim();
  const link = withoutTrailing(text, '),.;!?');
  const match = link.match(PAGE_LINK_PATTERN);
  if (!match) return null;
  const name = decodeName(match[2]);
  if (!name) return null;
  const service = match[1].toUpperCase();
  if (match[3] === undefined) return { service, name };
  // An empty identifier is the app, as `default` and `null` are; but not one
  // left empty by taking punctuation off its end (`?identifier=..`).
  if (match[3] === '') {
    return service === 'APP' && link === text ? { service, name } : null;
  }
  // Only a Q-App has widgets; the default resource is the app itself.
  const identifier = decodeIdentifier(match[3]);
  if (service !== 'APP' || !identifier) return null;
  const widget = widgetIdentifierOf(identifier);
  return widget ? { service, name, identifier: widget } : { service, name };
};

/**
 * A widget's page asked for by a link, before the node has shown that it is
 * one: AppInfo shows it as WidgetLinkPage, which looks the widget up. The
 * lookup belongs to that page: its answer only fills it, and closing it drops
 * the lookup.
 */
export const WIDGET_LINK_KIND = 'widget-link';

export type WidgetLinkRef = {
  kind: typeof WIDGET_LINK_KIND;
  service: 'APP';
  name: string;
  identifier: string;
};

export const isWidgetLinkRef = (value: unknown): value is WidgetLinkRef =>
  !!value &&
  typeof value === 'object' &&
  (value as WidgetLinkRef).kind === WIDGET_LINK_KIND &&
  typeof (value as WidgetLinkRef).name === 'string' &&
  typeof (value as WidgetLinkRef).identifier === 'string';

/**
 * Opens the page of an app or website, from anywhere in Hub. The apps view
 * puts the page in front of any tab that was on screen. From a page in a
 * launcher tab (`launcherTabId`), the new page takes that one's place.
 *
 * With an `identifier`, that widget's page opens: at once, and it finds the
 * widget itself (WidgetLinkPage).
 */
export const openAppPage = (
  app: AppPageRef,
  launcherTabId: string | null = null
) => {
  const service = normalizeAppService(app.service);
  const identifier =
    service === 'APP' ? widgetIdentifierOf(app.identifier) : null;
  const data: WidgetLinkRef | { name: string; service: string } = identifier
    ? { kind: WIDGET_LINK_KIND, service: 'APP', name: app.name, identifier }
    : { name: app.name, service };
  executeEvent('open-apps-mode', {});
  // The apps view may only now be shown; give it a moment to listen.
  setTimeout(() => {
    executeEvent('selectedAppInfo', {
      data: inLauncherTab(data, launcherTabId),
    });
  }, 0);
};

export const openAppPageLink = (
  input: string | null | undefined,
  launcherTabId: string | null = null
) => {
  const app = parseAppPageLink(input);
  if (!app) return false;
  openAppPage(app, launcherTabId);
  return true;
};

/**
 * How links open from inside a launcher tab: a Q-App, website or app's page
 * takes the tab's place, as the page's Open does (openQortalLink's options).
 */
export const launcherTabLinkOptions = (
  launcherTabId: string | null
): OpenQortalLinkOptions => ({
  openResource: ({ service, name, identifier, path }) => {
    executeEvent('addTab', {
      data: inLauncherTab({ service, name, identifier, path }, launcherTabId),
    });
    executeEvent('open-apps-mode', {});
  },
  openPage: (page) => openAppPage(page, launcherTabId),
});

const LINK_PATTERN = /\b(?:https?:\/\/|qortal:\/\/)[^\s<>"'`]+/gi;

export type TextPart = { kind: 'text' | 'link'; value: string };

/** Text split around the http(s) and qortal:// links in it. */
export const splitTextLinks = (text: string): TextPart[] => {
  const parts: TextPart[] = [];
  let last = 0;
  for (const match of text.matchAll(LINK_PATTERN)) {
    // Sentence punctuation right after a link isn't part of it.
    const link = withoutTrailing(match[0], '.,;:!?)]');
    const start = match.index ?? 0;
    if (start > last)
      parts.push({ kind: 'text', value: text.slice(last, start) });
    parts.push({ kind: 'link', value: link });
    last = start + link.length;
  }
  if (last < text.length) parts.push({ kind: 'text', value: text.slice(last) });
  return parts;
};
