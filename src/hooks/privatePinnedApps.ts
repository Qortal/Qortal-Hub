import { resourceKey } from '../components/Apps/resourceKey';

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
 * Pins a private app, or refreshes it in place when it is already pinned, so
 * re-accessing or updating an app never adds a duplicate. The pin keeps its
 * place and its name, service and identifier as written there: its key
 * (`getPinnedAppKey`) stays, and with it what the launcher and the apps bar
 * keep by that key. Another pin of the same app, as an older Hub could leave,
 * goes.
 */
export const upsertPrivatePinnedApp = <T>(
  pinnedApps: T[] | null | undefined,
  entry: PinnedApp
): T[] => {
  const apps = pinnedApps ?? [];
  const isThisApp = (app: T) => {
    const pinned = app as PinnedApp;
    return (
      !!pinned?.isPrivate &&
      isSamePrivateApp(pinned.privateAppProperties, entry.privateAppProperties)
    );
  };
  const index = apps.findIndex(isThisApp);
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
