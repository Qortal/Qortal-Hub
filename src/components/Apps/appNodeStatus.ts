import { atom } from 'jotai';
import { isAppRenderSegment } from './appRenderUrl';

/**
 * Core's statuses for an app whose files are all on the node: it opens
 * without downloading anything. DOWNLOADED and BUILDING are only unpacked
 * into a folder first, which Core does as the app opens.
 */
const ON_NODE = new Set(['READY', 'DOWNLOADED', 'BUILDING']);

/** Whether the library shows Open for the app, rather than Download. */
export const isAppOnNode = (app: any): boolean =>
  ON_NODE.has(app?.status?.status);

/**
 * Core's own answer for an app, asked when its tab is up. Core's app list
 * (/arbitrary/resources/search?includestatus=true) gives a copy of each
 * status that Core saves when it's asked for the status, not when an app
 * is opened (/render), and reloads into the list every 30 minutes: an app
 * opened since can be listed as PUBLISHED or BUILDING while it's READY.
 */
export type CheckedAppStatus = {
  /** The node asked: its answers are dropped when Hub changes node. */
  node: string;
  status: { status: string; id: string; title: string; description: string };
  /** The version the app list showed when Core was asked, if any. */
  signature: string | null;
  /** The status the app list showed then: the answer replaces only that. */
  listedStatus: string | null;
  /** When it was asked (performance.now): of two answers, the later one. */
  at: number;
};

/** Core's answers for the node in use, by appStatusKey. */
export const checkedAppStatusesAtom = atom<Record<string, CheckedAppStatus>>(
  {}
);

export const appStatusKey = (service: unknown, name: unknown): string =>
  `${String(service ?? '').toUpperCase()}|${String(name ?? '').toLowerCase()}`;

/** null, '', 'null' and 'default' all name the default resource. */
const isDefaultResource = (identifier: unknown): boolean =>
  identifier == null ||
  identifier === '' ||
  identifier === 'null' ||
  identifier === 'default';

const listedStatusOf = (app: any): string | null =>
  typeof app?.status?.status === 'string' ? app.status.status : null;

/**
 * An answer that still applies to this listed app: while the list shows the
 * version and the status it showed when Core was asked. Anything else in
 * the list is newer than the answer.
 */
const answerFor = (
  app: any,
  checked: Record<string, CheckedAppStatus>
): CheckedAppStatus | null => {
  if (!app?.name || !isDefaultResource(app?.identifier)) return null;
  const answer = checked?.[appStatusKey(app.service, app.name)];
  if (!answer || listedStatusOf(app) !== answer.listedStatus) return null;
  if (
    answer.signature &&
    app.latestSignature &&
    app.latestSignature !== answer.signature
  )
    return null;
  return answer;
};

/** The app with Core's newer answer as its status; the same object if none. */
export const withCheckedStatus = <T>(
  app: T,
  checked: Record<string, CheckedAppStatus>
): T => {
  const answer = answerFor(app, checked);
  if (!answer || (app as any)?.status?.status === answer.status.status)
    return app;
  return { ...app, status: answer.status };
};

/** The apps with Core's newer answers; the same array if none applies. */
export const withCheckedStatuses = <T>(
  apps: T[],
  checked: Record<string, CheckedAppStatus>
): T[] => {
  if (!Array.isArray(apps) || !checked || Object.keys(checked).length === 0)
    return apps;
  let changed = false;
  const next = apps.map((app) => {
    const shown = withCheckedStatus(app, checked);
    if (shown !== app) changed = true;
    return shown;
  });
  return changed ? next : apps;
};

const STATUS_PATTERN = /^[A-Z_]{1,40}$/;

/**
 * Asks Core for the default resource's status (not built, so nothing is
 * started) and returns it with what the list showed, or null when the
 * answer can't be read: a failed read is never taken as an answer.
 */
export const fetchAppStatus = async ({
  node,
  service,
  name,
  signature,
  listedStatus,
  fetchImpl = fetch,
  now = () => performance.now(),
}: {
  node: string;
  service: unknown;
  name: unknown;
  signature?: string | null;
  listedStatus?: string | null;
  fetchImpl?: typeof fetch;
  now?: () => number;
}): Promise<CheckedAppStatus | null> => {
  const shownService = String(service ?? '').toUpperCase();
  if (shownService !== 'APP' && shownService !== 'WEBSITE') return null;
  if (!node || !isAppRenderSegment(name)) return null;
  const at = now();
  try {
    const response = await fetchImpl(
      `${node}/arbitrary/resource/status/${shownService}/${encodeURIComponent(name)}`
    );
    if (!response?.ok) return null;
    const body = await response.json();
    const status = body?.status;
    if (typeof status !== 'string' || !STATUS_PATTERN.test(status)) return null;
    const text = (value: unknown) =>
      typeof value === 'string' ? value : status;
    return {
      node,
      status: {
        status,
        id: text(body.id),
        title: text(body.title),
        description: text(body.description),
      },
      signature: typeof signature === 'string' ? signature : null,
      listedStatus: typeof listedStatus === 'string' ? listedStatus : null,
      at,
    };
  } catch {
    return null;
  }
};

/** Keeps the answer unless one asked later is already there. */
export const withAnswer = (
  checked: Record<string, CheckedAppStatus>,
  key: string,
  answer: CheckedAppStatus
): Record<string, CheckedAppStatus> => {
  const kept = checked?.[key];
  if (kept && kept.node === answer.node && kept.at > answer.at) return checked;
  return { ...checked, [key]: answer };
};

/** Only the answers from this node; the same record if all are. */
export const answersFromNode = (
  checked: Record<string, CheckedAppStatus>,
  node: string
): Record<string, CheckedAppStatus> => {
  const entries = Object.entries(checked ?? {});
  const kept = entries.filter(([, answer]) => answer?.node === node);
  return kept.length === entries.length ? checked : Object.fromEntries(kept);
};

/** Whether a tab's app is one the app list holds: a named default APP or WEBSITE. */
export const isListedKindOfApp = (app: any): boolean => {
  const service = String(app?.service ?? '').toUpperCase();
  return (
    (service === 'APP' || service === 'WEBSITE') &&
    isAppRenderSegment(app?.name) &&
    isDefaultResource(app?.identifier) &&
    !app?.isPreview &&
    !app?.isPrivate &&
    !app?.privateAppProperties
  );
};
