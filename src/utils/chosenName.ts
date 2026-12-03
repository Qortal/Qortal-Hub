/**
 * The name an account uses in Hub: one of its registered names, chosen in the
 * account panel. Without a choice it is the account's primary name, as Core
 * reports it, and choosing the primary name goes back to that. Kept per
 * account on this device, with how often each name was chosen, so the names
 * someone uses come first in the panel.
 *
 * Q-Apps that ask Hub for the account's name (GET_PRIMARY_NAME) get the
 * chosen one, and publish under it when they give no name themselves. Before
 * that, Core is asked whether the account still owns it: a name sold, given
 * away or renamed while Hub runs is no longer used, and a choice stored by an
 * earlier run is used only once Core confirms it in this one.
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

// Choices storage couldn't keep, by account: they last until Hub restarts.
const unsavedChoices = new Map<string, StoredChoice>();

const readStored = (address: string): StoredChoice => {
  const unsaved = unsavedChoices.get(address);
  if (unsaved) return unsaved;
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
    unsavedChoices.delete(address);
  } catch {
    // Full or unavailable storage: the choice lasts until Hub restarts.
    unsavedChoices.set(address, value);
  }
};

const announce = (address: string) => {
  if (typeof document === 'undefined') return;
  document.dispatchEvent(
    new CustomEvent(CHOSEN_NAME_CHANGE_EVENT, { detail: { address } })
  );
};

/**
 * The names Core said each account owns in this run of Hub: its list of the
 * account's names, plus names it confirmed one by one since. A stored choice
 * is used only while it is among them.
 */
const knownOwnedNames = new Map<string, Set<string>>();

/** The name `address` chose, while Core says it is still one of its names. */
export const chosenNameFor = (
  address: string | null | undefined
): string | null => {
  if (!address) return null;
  const { chosen } = readStored(address);
  if (!chosen) return null;
  return knownOwnedNames.get(address)?.has(chosen) ? chosen : null;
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
  knownOwnedNames.set(address, owned);
  // Answers that gave the account a name it no longer has are out of date.
  const ownedKeys = new Set([...owned].map(nameKey));
  nameOwners.forEach((answer, key) => {
    if (answer.owner === address && !ownedKeys.has(key)) nameOwners.delete(key);
  });
  const stored = readStored(address);
  if (stored.chosen && !owned.has(stored.chosen)) {
    writeStored(address, { ...stored, chosen: null });
  }
  // Also when it confirms the choice: it is used from now on.
  announce(address);
};

/** Core's answers on who owns a name are trusted this long. */
export const NAME_OWNER_TTL_MS = 10 * 60 * 1000;

/**
 * Who owns `name`, as the node says: the owner's address, null when there is
 * no such name, undefined when the node couldn't say.
 */
export type NameOwnerOf = (name: string) => Promise<string | null | undefined>;

/** The owner in Core's answer to /names/{name} (see NameOwnerOf). */
export const ownerFromNameAnswer = async (
  response: Pick<Response, 'ok' | 'status' | 'json'>
): Promise<string | null | undefined> => {
  if (response.status === 404) return null;
  if (!response.ok) return undefined;
  try {
    const data = (await response.json()) as { owner?: unknown } | null;
    return typeof data?.owner === 'string' && data.owner
      ? data.owner
      : undefined;
  } catch {
    return undefined;
  }
};

const nameKey = (name: string) => name.toLocaleLowerCase();

// Core's answers by name (in any case): who owns it, and when that was read.
// A read that failed is not kept, so the next use asks again.
const nameOwners = new Map<string, { at: number; owner: string | null }>();
const ownerReads = new Map<string, Promise<string | null | undefined>>();

/**
 * Takes an answer Core gave elsewhere: `owner` holds `name` now. Kept only
 * for a name already asked about, so answers for any address don't pile up.
 */
const noteNameOwner = (name: string, owner: string) => {
  if (!isName(name) || !nameOwners.has(nameKey(name))) return;
  nameOwners.set(nameKey(name), { at: Date.now(), owner });
};

const readNameOwner = (
  name: string,
  nameOwnerOf: NameOwnerOf
): Promise<string | null | undefined> => {
  const key = nameKey(name);
  const cached = nameOwners.get(key);
  if (cached && Date.now() - cached.at <= NAME_OWNER_TTL_MS) {
    return Promise.resolve(cached.owner);
  }
  const pending = ownerReads.get(key);
  if (pending) return pending;
  const startedAt = Date.now();
  const read: Promise<string | null | undefined> = (async () => {
    let owner: string | null | undefined;
    try {
      owner = await nameOwnerOf(name);
    } catch {
      owner = undefined;
    }
    if (ownerReads.get(key) === read) ownerReads.delete(key);
    // Core answered about this name meanwhile: that answer is newer.
    const newer = nameOwners.get(key);
    if (newer && newer.at > startedAt) return newer.owner;
    if (owner !== undefined) nameOwners.set(key, { at: Date.now(), owner });
    return owner;
  })();
  ownerReads.set(key, read);
  return read;
};

/**
 * Whether Core says `address` owns `name` now; no when it couldn't say. A
 * name Core gives to another account or to no one stops being the
 * account's, and stops being its choice.
 */
const ownsName = async (
  address: string,
  name: string,
  nameOwnerOf: NameOwnerOf
): Promise<boolean> => {
  const owner = await readNameOwner(name, nameOwnerOf);
  if (owner === undefined) return false;
  const known = knownOwnedNames.get(address) ?? new Set<string>();
  if (owner === address) {
    if (!known.has(name)) {
      knownOwnedNames.set(address, known.add(name));
      announce(address);
    }
    return true;
  }
  known.delete(name);
  const stored = readStored(address);
  if (stored.chosen === name) {
    writeStored(address, { ...stored, chosen: null });
    announce(address);
  }
  return false;
};

/**
 * The name `address` chose, once Core confirms the account still owns it.
 * Null without a choice, and also while Core can't say (the primary name is
 * used then, and the choice kept for later).
 */
export const confirmedChosenName = async (
  address: string | null | undefined,
  nameOwnerOf: NameOwnerOf
): Promise<string | null> => {
  if (!address) return null;
  // Another name may be chosen while Core is asked: that one is checked then.
  for (let tries = 0; tries < 3; tries += 1) {
    const { chosen } = readStored(address);
    if (!chosen) return null;
    const owned = await ownsName(address, chosen, nameOwnerOf);
    if (readStored(address).chosen === chosen) return owned ? chosen : null;
  }
  return null;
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
 * Q-Apps shown outside the tab strip (Q-Manager in a group's chat, the
 * wallets app, Home widgets) while they are mounted, with how to reload
 * each. The account panel checks them with the strip's tabs.
 */
const appsOutsideStrip = new Map<
  symbol,
  { tabId: string; reload: () => void }
>();
let appTabIdsOutside: readonly string[] = [];
const outsideStripListeners = new Set<() => void>();

const appsOutsideStripChanged = () => {
  appTabIdsOutside = [
    ...new Set([...appsOutsideStrip.values()].map(({ tabId }) => tabId)),
  ];
  outsideStripListeners.forEach((listener) => listener());
};

/** Lists a Q-App shown outside the strip until the returned call. */
export const showAppOutsideStrip = (
  tabId: string | number,
  reload: () => void
): (() => void) => {
  const key = Symbol('app outside the strip');
  appsOutsideStrip.set(key, { tabId: String(tabId), reload });
  appsOutsideStripChanged();
  return () => {
    if (appsOutsideStrip.delete(key)) appsOutsideStripChanged();
  };
};

/** The tab ids of the Q-Apps shown outside the strip. */
export const appTabIdsOutsideStrip = (): readonly string[] => appTabIdsOutside;

export const subscribeToAppsOutsideStrip = (listener: () => void) => {
  outsideStripListeners.add(listener);
  return () => {
    outsideStripListeners.delete(listener);
  };
};

/** Reloads the Q-Apps shown outside the strip as `tabId`; false for none. */
export const reloadAppOutsideStrip = (tabId: string): boolean => {
  let found = false;
  appsOutsideStrip.forEach((app) => {
    if (app.tabId !== tabId) return;
    found = true;
    app.reload();
  });
  return found;
};

/**
 * The name a Q-App gets when it asks Hub for `address`'s name: for the
 * signed-in account the chosen name Core confirms, otherwise the primary name.
 */
export const nameForApp = async (
  address: unknown,
  {
    ownAddress,
    primaryNameOf,
    nameOwnerOf,
    tabId,
  }: {
    ownAddress: string | null | undefined;
    primaryNameOf: (address: string) => Promise<string>;
    nameOwnerOf: NameOwnerOf;
    tabId?: string | number | null;
  }
): Promise<string> => {
  if (typeof address !== 'string' || !address)
    return primaryNameOf(address as string);
  const primaryName = async () => {
    const name = await primaryNameOf(address);
    // Core gives that name to this address, so it is no one else's.
    if (typeof name === 'string') noteNameOwner(name, address);
    return name;
  };
  if (!ownAddress || address !== ownAddress) return primaryName();
  const name =
    (await confirmedChosenName(address, nameOwnerOf)) ||
    (await primaryName()) ||
    '';
  noteNameGivenToTab(address, tabId, name);
  return name;
};

/**
 * The name a nameless publish from Q-App tab `tabId` goes under: the name
 * the tab was given (the app shows it and reads its resources back under
 * it), while Core confirms the account still owns it; otherwise the chosen
 * name Core confirms. Null for the primary name.
 */
export const nameForNamelessPublish = async (
  address: string | null | undefined,
  tabId: string | number | null | undefined,
  nameOwnerOf: NameOwnerOf
): Promise<string | null> => {
  if (!address) return null;
  const given =
    tabId === null || tabId === undefined
      ? undefined
      : namesGivenToTabs.get(address)?.get(String(tabId));
  if (given && (await ownsName(address, given, nameOwnerOf))) return given;
  return confirmedChosenName(address, nameOwnerOf);
};

/** For tests: forgets the names and tabs this module keeps in memory. */
export const resetChosenNameMemory = () => {
  unsavedChoices.clear();
  knownOwnedNames.clear();
  nameOwners.clear();
  ownerReads.clear();
  namesGivenToTabs.clear();
};
