import { resourceKey } from '../components/Apps/resourceKey';
import { isBrokenPinnedApp } from '../utils/pinnedAppsSettings';

type PrivateAppProperties = {
  name?: string;
  service?: string;
  identifier?: string;
};

type PinnedApp = {
  isPrivate?: boolean;
  isPreview?: boolean;
  privateAppProperties?: PrivateAppProperties;
};

const resourceOf = (properties: PrivateAppProperties) =>
  resourceKey(properties.service, properties.name, properties.identifier);

/**
 * Whether two private apps are the same encrypted resource, told apart as
 * saved apps tell them (`resourceKey`): the name's case and how the default
 * identifier is written don't make another app.
 */
export const isSamePrivateApp = (
  a: PrivateAppProperties | null | undefined,
  b: PrivateAppProperties | null | undefined
) => !!a && !!b && resourceOf(a) === resourceOf(b);

/**
 * Whether a pin is one of this private app. A pin that can be shown is
 * matched by `isSamePrivateApp`. One that can't (`isBrokenPinnedApp`: no
 * name, service or identifier) is matched only when written exactly as the
 * app, as before: the apps bar and the launcher never show it, so it must not
 * stand for the app.
 */
export const isPinOfPrivateApp = (
  pin: PinnedApp | null | undefined,
  app: PrivateAppProperties | null | undefined
) => {
  if (!pin?.isPrivate || !app) return false;
  const properties = pin.privateAppProperties;
  if (!isBrokenPinnedApp(pin)) return isSamePrivateApp(properties, app);
  return (
    !!properties &&
    properties.name === app.name &&
    properties.service === app.service &&
    properties.identifier === app.identifier
  );
};

/**
 * Pins a private app, or refreshes it in place when it is already pinned, so
 * re-accessing or updating an app never adds a duplicate. The pin keeps its
 * place and its name, service and identifier as written there: its key
 * (`getPinnedAppKey`) stays, and with it what the launcher and the apps bar
 * keep by that key. Another pin of the same app, as an older Hub could leave,
 * goes. Of the app's pins, the first that can be shown is the one refreshed.
 */
export const upsertPrivatePinnedApp = <T>(
  pinnedApps: T[] | null | undefined,
  entry: PinnedApp
): T[] => {
  const apps = pinnedApps ?? [];
  const isThisApp = (app: T) =>
    isPinOfPrivateApp(app as PinnedApp, entry.privateAppProperties);
  const shown = apps.findIndex(
    (app) => isThisApp(app) && !isBrokenPinnedApp(app as PinnedApp)
  );
  const index = shown === -1 ? apps.findIndex(isThisApp) : shown;
  if (index === -1) return [...apps, entry as T];
  const { name, service, identifier } = (apps[index] as PinnedApp)
    .privateAppProperties as PrivateAppProperties;
  const refreshed: PinnedApp = {
    ...entry,
    privateAppProperties: {
      ...entry.privateAppProperties,
      name,
      service,
      identifier,
    },
  };
  return apps.flatMap((app, i) =>
    i === index ? [refreshed as T] : isThisApp(app) ? [] : [app]
  );
};
