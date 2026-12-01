import { getDefaultStore } from 'jotai';
import { groupE2eKeyStatesAtom } from '../atoms/groupE2eKeys';
import {
  sendingEntry,
  type GroupKeyScope,
  type GroupKeyUnionEntry,
} from '../components/Group/groupKeyUnion';
import {
  loadGroupKeyUnion,
  type GroupKeyFileCache,
  type GroupKeyUnionStatus,
} from '../components/Group/groupKeyUnionLoader';
import { getGroupSendingKey } from '../lib/reticulum/e2eGroupKeys';

/**
 * A group's merged key list for Q-Apps' `ENCRYPT_QORTAL_GROUP_DATA` and
 * `DECRYPT_QORTAL_GROUP_DATA`: every current admin's key file and the files
 * this account kept, kept a while per account.
 *
 * - One load per list at a time: requests that come while it runs share it.
 * - Files already opened (by version) aren't downloaded or opened again.
 * - A list loaded as `ok` is kept 20 minutes; any other answer a minute.
 * - A publish of a new key from this Hub drops the list at once; a newer key
 *   this Hub's group key loader holds, found in a current admin's file (also
 *   while chat's sending key is withheld) or was told of (a validated notice)
 *   has the list read again before anything is sealed.
 * - Data none of a kept list's keys opens has the list read again once, when
 *   it was read a minute ago or more: another admin may have published a key
 *   since, also under a number the list already holds.
 *
 * Requests pass the background's `groupSecretkeys` as `owner`: sign-out
 * replaces that object, and with it everything kept here goes (opened keys
 * included).
 */

export type QappGroupKeys = {
  status: GroupKeyUnionStatus;
  /** Every key this account can open, whatever the status. */
  entries: GroupKeyUnionEntry[];
  /** The newest current admin's file's own list, when it opened. */
  newestFileKeys?: Record<string, unknown>;
};

export const QAPP_GROUP_KEYS_TTL_MS = 20 * 60_000;
/** A list that didn't load as `ok` is kept this long before a new try. */
export const QAPP_GROUP_KEYS_FAILED_TTL_MS = 60_000;
/**
 * When a read still lacked a key number data named, or a newer key the Hub
 * knows of: not read again for this long, so data from elsewhere can't make
 * every call download every key file again.
 */
export const QAPP_GROUP_KEYS_REREAD_MS = 60_000;
/** Opened files kept (by account and file version) at most. */
const OPENED_FILES_MAX = 512;

type HeldList = { account: string; union: QappGroupKeys; at: number };
type Store = {
  lists: Map<string, HeldList>;
  files: GroupKeyFileCache;
  rereadAt: Map<string, number>;
  /** Bumped when a list is dropped: loads started before don't keep it. */
  generations: Map<string, number>;
  inFlight: Map<string, Promise<QappGroupKeys>>;
};

const newStore = (): Store => ({
  lists: new Map(),
  files: new Map(),
  rereadAt: new Map(),
  generations: new Map(),
  inFlight: new Map(),
});

let current: Store = newStore();
let currentOwner: unknown;

/** This sign-in's store: a new one once `owner` is another object. */
const store = (owner?: unknown): Store => {
  if (owner !== undefined && owner !== currentOwner) {
    current = newStore();
    currentOwner = owner;
  }
  return current;
};

/** Forgets every list and opened file (sign-out, tests). */
export function clearQappGroupKeys() {
  current = newStore();
}

const listOf = (groupId: number, scope: GroupKeyScope) => `${scope}|${groupId}`;

/**
 * Drops a group's list (every account's): a new key was just published from
 * this Hub, so the next request reads the list again.
 */
export function dropQappGroupKeys(groupId: number, scope: GroupKeyScope) {
  const { lists, generations, rereadAt } = store();
  const list = listOf(groupId, scope);
  generations.set(list, (generations.get(list) ?? 0) + 1);
  for (const key of [...lists.keys()])
    if (key.endsWith(`|${list}`)) lists.delete(key);
  for (const key of [...rereadAt.keys()])
    if (key.includes(`|${list}|`)) rereadAt.delete(key);
}

/**
 * A key a validated notice (or this Hub's own publish) named that the group
 * key loader is waiting for (0: none, or the wait ran out): new data waits
 * for it, as chat does, for at most that wait.
 */
export function awaitedGroupKey(
  account: string,
  groupId: number,
  scope: GroupKeyScope,
  now = Date.now()
): number {
  try {
    const states = getDefaultStore().get(groupE2eKeyStatesAtom);
    const awaiting =
      states?.account === account
        ? states.states?.[String(groupId)]?.[scope]?.awaitingKey
        : undefined;
    return awaiting &&
      awaiting.until > now &&
      Number.isSafeInteger(awaiting.keyNumber)
      ? awaiting.keyNumber
      : 0;
  } catch {
    return 0;
  }
}

/**
 * The highest key a current admin's file holds, by this Hub's group key
 * loader's last load of the list (0: not known). It is named while chat's
 * sending key is withheld too, so it stands in for that key here.
 * Never the higher key only a former admin's kept file holds (`keyNumber`):
 * no list's key for sealing reaches it.
 */
const loaderCurrentGroupKey = (
  account: string,
  groupId: number,
  scope: GroupKeyScope
): number => {
  try {
    const states = getDefaultStore().get(groupE2eKeyStatesAtom);
    const keyNumber =
      states?.account === account
        ? states.states?.[String(groupId)]?.[scope]?.currentKeyNumber
        : undefined;
    return typeof keyNumber === 'number' &&
      Number.isSafeInteger(keyNumber) &&
      keyNumber > 0
      ? keyNumber
      : 0;
  } catch {
    return 0;
  }
};

/**
 * The highest key number this Hub's group key loader holds, knows a current
 * admin's file holds, or waits for in the list (0: none): its sending key
 * (a current admin's key), the state's `currentKeyNumber`, or
 * `awaitedGroupKey`. A list whose sending key is below it is read again
 * before anything is sealed.
 */
export function newerGroupKeyNamed(
  account: string,
  groupId: number,
  scope: GroupKeyScope,
  now = Date.now()
): number {
  let newest = Math.max(
    awaitedGroupKey(account, groupId, scope, now),
    loaderCurrentGroupKey(account, groupId, scope)
  );
  const sending = getGroupSendingKey({ account, groupId, scope });
  if (sending) {
    newest = Math.max(newest, sending.keyNumber);
    sending.key.fill(0);
  }
  return newest;
}

const rereadAllowed = (rereadAt: Map<string, number>, key: string) =>
  Date.now() - (rereadAt.get(key) ?? -Infinity) >= QAPP_GROUP_KEYS_REREAD_MS;

const noteReread = (rereadAt: Map<string, number>, key: string) => {
  if (rereadAt.size > 256) rereadAt.clear();
  rereadAt.set(key, Date.now());
};

/**
 * The list for a Q-App's request. `keyNumber`: the number the data names
 * (read again when the list lacks it). `forSealing`: read again when this
 * Hub knows of a key above the list's sending key. `notOpened`: none of the
 * keys of the list this returned before opened the data: read again when
 * the list kept here was read a minute ago or more (so data from elsewhere
 * can't make every call download every key file again).
 */
export async function loadQappGroupKeys({
  account,
  groupId,
  scope,
  refresh = false,
  keyNumber,
  forSealing = false,
  notOpened = false,
  owner,
}: {
  account: string;
  groupId: number;
  scope: GroupKeyScope;
  refresh?: boolean;
  keyNumber?: number;
  forSealing?: boolean;
  notOpened?: boolean;
  /** The background's `groupSecretkeys` (replaced at sign-out). */
  owner?: unknown;
}): Promise<QappGroupKeys> {
  const state = store(owner);
  const list = listOf(groupId, scope);
  const key = `${account}|${list}`;
  const held = state.lists.get(key);
  const now = Date.now();
  const missingMark = keyNumber === undefined ? '' : `${key}|n${keyNumber}`;
  const lacksNumber = (union: QappGroupKeys) =>
    keyNumber !== undefined &&
    !union.entries.some((item) => item.keyNumber === keyNumber);
  const newer = forSealing ? newerGroupKeyNamed(account, groupId, scope) : 0;
  const newerMark = `${key}|s${newer}`;
  const belowNewer = (union: QappGroupKeys) =>
    newer > 0 &&
    union.status === 'ok' &&
    (sendingEntry(union.entries)?.keyNumber ?? 0) < newer;

  const fresh =
    !!held &&
    held.account === account &&
    now - held.at <
      (held.union.status === 'ok'
        ? QAPP_GROUP_KEYS_TTL_MS
        : QAPP_GROUP_KEYS_FAILED_TTL_MS);
  if (
    !refresh &&
    fresh &&
    !(lacksNumber(held.union) && rereadAllowed(state.rereadAt, missingMark)) &&
    !(belowNewer(held.union) && rereadAllowed(state.rereadAt, newerMark)) &&
    !(notOpened && now - held.at >= QAPP_GROUP_KEYS_REREAD_MS)
  )
    return held.union;

  const generation = state.generations.get(list) ?? 0;
  const flightKey = `${key}|${generation}`;
  let flight = state.inFlight.get(flightKey);
  if (!flight) {
    flight = (async () => {
      if (state.files.size > OPENED_FILES_MAX) state.files.clear();
      const union = await loadGroupKeyUnion(groupId, scope, {
        account,
        cache: state.files,
      });
      const keys: QappGroupKeys = {
        status: union.status,
        entries: union.entries,
        ...(union.newestFileKeys
          ? { newestFileKeys: union.newestFileKeys }
          : {}),
      };
      // A publish since this load started dropped the list: not kept.
      if ((state.generations.get(list) ?? 0) === generation)
        state.lists.set(key, { account, union: keys, at: Date.now() });
      return keys;
    })();
    state.inFlight.set(flightKey, flight);
    const forget = () => {
      if (state.inFlight.get(flightKey) === flight)
        state.inFlight.delete(flightKey);
    };
    flight.then(forget, forget);
  }
  const union = await flight;
  if (lacksNumber(union)) noteReread(state.rereadAt, missingMark);
  if (belowNewer(union)) noteReread(state.rereadAt, newerMark);
  return union;
}
