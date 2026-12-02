/**
 * The name an account uses in Hub: one of its registered names, chosen in the
 * account panel. Without a choice it is the account's primary name, as Core
 * reports it, and choosing the primary name goes back to that. Kept per
 * account on this device, with how often each name was chosen, so the names
 * someone uses come first in the panel.
 *
 * Q-Apps that ask Hub for the account's name (GET_PRIMARY_NAME) get the
 * chosen one, and publish under it when they give no name themselves.
 */

export const CHOSEN_NAME_CHANGE_EVENT = 'chosen-name-change';

/** How often a name was chosen, and when last. */
export type NameUse = { count: number; lastAt: number };
export type NameUses = Record<string, NameUse>;

type StoredChoice = { chosen: string | null; uses: NameUses };

const STORAGE_PREFIX = 'chosen-name-v1:';
/** More names than anyone switches between; past it the least chosen go. */
export const MAX_NAME_USES = 200;

const storageKey = (address: string) => `${STORAGE_PREFIX}${address}`;

const isName = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0;

const readStored = (address: string): StoredChoice => {
  try {
    const parsed: unknown = JSON.parse(
      localStorage.getItem(storageKey(address)) || '{}'
    );
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { chosen: null, uses: {} };
    }
    const { chosen, uses } = parsed as Partial<Record<string, unknown>>;
    const keptUses: NameUses = {};
    if (uses && typeof uses === 'object' && !Array.isArray(uses)) {
      for (const [name, use] of Object.entries(uses)) {
        const count = Number((use as NameUse | null)?.count);
        const lastAt = Number((use as NameUse | null)?.lastAt);
        if (
          isName(name) &&
          Number.isFinite(count) &&
          count > 0 &&
          Number.isFinite(lastAt)
        ) {
          keptUses[name] = { count, lastAt };
        }
      }
    }
    return { chosen: isName(chosen) ? chosen : null, uses: keptUses };
  } catch {
    return { chosen: null, uses: {} };
  }
};

const writeStored = (address: string, value: StoredChoice) => {
  try {
    localStorage.setItem(storageKey(address), JSON.stringify(value));
  } catch {
    // Full or unavailable storage: the choice lasts until Hub restarts.
  }
};

const announce = (address: string) => {
  if (typeof document === 'undefined') return;
  document.dispatchEvent(
    new CustomEvent(CHOSEN_NAME_CHANGE_EVENT, { detail: { address } })
  );
};

/**
 * The account's names as Core last listed them on this device. A chosen
 * name missing from them is no longer the account's (sold, given away or
 * renamed), so it is no longer used.
 */
const accountNames = new Map<string, Set<string>>();

/** The name `address` chose, while it is still one of its names. */
export const chosenNameFor = (
  address: string | null | undefined
): string | null => {
  if (!address) return null;
  const { chosen } = readStored(address);
  if (!chosen) return null;
  const names = accountNames.get(address);
  return names && !names.has(chosen) ? null : chosen;
};

export const readNameUses = (address: string | null | undefined): NameUses =>
  address ? readStored(address).uses : {};

/**
 * Chooses `name` for `address`. The primary name clears the choice, so the
 * account follows Core's primary name again. Each choice counts as a use.
 */
export const chooseName = (
  address: string,
  name: string,
  primaryName: string | null | undefined,
  now = Date.now()
) => {
  if (!address || !isName(name)) return;
  const stored = readStored(address);
  const used = stored.uses[name];
  const others = Object.entries(stored.uses).filter(
    ([other]) => other !== name
  );
  const kept =
    others.length < MAX_NAME_USES
      ? others
      : others
          .sort(([, left], [, right]) => right.count - left.count)
          .slice(0, MAX_NAME_USES - 1);
  writeStored(address, {
    chosen: name === primaryName ? null : name,
    uses: Object.fromEntries([
      ...kept,
      [name, { count: (used?.count ?? 0) + 1, lastAt: now }],
    ]),
  });
  announce(address);
};

/**
 * Takes Core's list of the account's names. A chosen name that is not on it
 * is forgotten.
 */
export const rememberAccountNames = (address: string, names: string[]) => {
  if (!address) return;
  const owned = new Set(names.filter(isName));
  accountNames.set(address, owned);
  const stored = readStored(address);
  if (stored.chosen && !owned.has(stored.chosen)) {
    writeStored(address, { ...stored, chosen: null });
    announce(address);
  }
};

/**
 * Names for the picker: the most chosen first, then the most recently
 * chosen, then the primary name, then the rest alphabetically.
 */
export const sortNamesForPicker = (
  names: readonly string[],
  uses: NameUses,
  primaryName?: string | null
): string[] =>
  [...names].sort((left, right) => {
    const leftUse = uses[left];
    const rightUse = uses[right];
    const byCount = (rightUse?.count ?? 0) - (leftUse?.count ?? 0);
    if (byCount) return byCount;
    const byRecent = (rightUse?.lastAt ?? 0) - (leftUse?.lastAt ?? 0);
    if (byRecent) return byRecent;
    if (left === primaryName) return -1;
    if (right === primaryName) return 1;
    return left.localeCompare(right, undefined, { sensitivity: 'base' });
  });

/** Names containing `query`, in any case. */
export const filterNames = (names: readonly string[], query: string) => {
  const wanted = query.trim().toLocaleLowerCase();
  return wanted
    ? names.filter((name) => name.toLocaleLowerCase().includes(wanted))
    : [...names];
};

/**
 * The name each Q-App tab was last given for the account (GET_PRIMARY_NAME),
 * so the panel can offer to reload the apps still using an earlier choice.
 */
const namesGivenToTabs = new Map<string, Map<string, string>>();

export const noteNameGivenToTab = (
  address: string,
  tabId: string | number | null | undefined,
  name: string
) => {
  if (!address || tabId === null || tabId === undefined) return;
  const tabs = namesGivenToTabs.get(address) ?? new Map<string, string>();
  tabs.set(String(tabId), name);
  namesGivenToTabs.set(address, tabs);
};

/** The open tabs that were given another name than `name`. */
export const tabsGivenOtherName = (
  address: string | null | undefined,
  openTabIds: readonly string[],
  name: string
): string[] => {
  const tabs = address ? namesGivenToTabs.get(address) : undefined;
  if (!tabs) return [];
  return openTabIds.filter((tabId) => {
    const given = tabs.get(tabId);
    return given !== undefined && given !== name;
  });
};

/** Reloaded tabs ask for the name again. */
export const forgetNamesGivenToTabs = (
  address: string,
  tabIds: readonly string[]
) => {
  const tabs = namesGivenToTabs.get(address);
  tabIds.forEach((tabId) => tabs?.delete(tabId));
};

/**
 * The name a Q-App gets when it asks Hub for `address`'s name: for the
 * signed-in account the chosen name, otherwise the primary name.
 */
export const nameForApp = async (
  address: unknown,
  {
    ownAddress,
    primaryNameOf,
    tabId,
  }: {
    ownAddress: string | null | undefined;
    primaryNameOf: (address: string) => Promise<string>;
    tabId?: string | number | null;
  }
): Promise<string> => {
  if (typeof address !== 'string' || !address)
    return primaryNameOf(address as string);
  if (!ownAddress || address !== ownAddress) return primaryNameOf(address);
  const name = chosenNameFor(address) || (await primaryNameOf(address)) || '';
  noteNameGivenToTab(address, tabId, name);
  return name;
};

/** For tests: forgets the names and tabs this module keeps in memory. */
export const resetChosenNameMemory = () => {
  accountNames.clear();
  namesGivenToTabs.clear();
};
