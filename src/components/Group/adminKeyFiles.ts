/**
 * Rules shared by every search for a group's key files
 * (`symmetric-qchat-group-<id>` and `admins-symmetric-qchat-group-<id>`).
 *
 * A key file counts only when one of the group's admins published it, and
 * QDN finds an admin's files by their registered name. So each search names
 * the admins, and its results are checked against those names. When no admin
 * has a registered name there is nothing to search for: the search isn't
 * made, and callers get `NoAdminNames` back instead of a file.
 *
 * QDN's simple search matches names and identifiers by their start when it is
 * asked with `prefix=true` (`name=Alice` also finds `Alice Smith`), so the
 * searches leave `prefix` out, and the results are still checked here.
 */

export const NO_ADMIN_NAMES = 'no_admin_names';

export type NoAdminNames = { error: typeof NO_ADMIN_NAMES };

export const noAdminNames = (): NoAdminNames => ({ error: NO_ADMIN_NAMES });

export const isNoAdminNames = (value: unknown): value is NoAdminNames =>
  typeof value === 'object' &&
  value !== null &&
  (value as { error?: unknown }).error === NO_ADMIN_NAMES;

/** The names a search may use: the non-empty strings in the list. */
export const adminSearchNames = (admins: unknown): string[] =>
  Array.isArray(admins)
    ? admins.filter(
        (name): name is string => typeof name === 'string' && name.length > 0
      )
    : [];

type KeyFilePublish = {
  name?: unknown;
  identifier?: unknown;
  updated?: string | number;
  created?: string | number;
};

const publishTime = (publish: KeyFilePublish) =>
  (publish.updated
    ? new Date(publish.updated)
    : new Date(publish.created)
  ).getTime();

/**
 * The results that are the given key file published under one of the given
 * admin names, newest first. Names are compared exactly: a name that only
 * starts with an admin's name, or differs in case, isn't that admin.
 */
export const keepAdminKeyFiles = <T extends KeyFilePublish>(
  results: T[],
  adminNames: string[],
  identifier: string
): T[] => {
  const names = new Set(adminNames);
  return results
    .filter(
      (publish) =>
        publish?.identifier === identifier &&
        typeof publish.name === 'string' &&
        names.has(publish.name)
    )
    .sort((a, b) => publishTime(b) - publishTime(a));
};

/**
 * Whether a key file kept with the admin names it was searched with was
 * published under one of those names: a stored key is used only when it
 * passes the check its search would make now.
 */
export const isAdminKeyFile = (publish: unknown, adminNames: unknown) => {
  const name = (publish as KeyFilePublish | null | undefined)?.name;
  return (
    typeof name === 'string' && adminSearchNames(adminNames).includes(name)
  );
};
