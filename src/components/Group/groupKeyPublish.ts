import { getDefaultStore } from 'jotai';
import type { GroupKeyEntry } from '../../../electron/src/reticulum-e2e';
import {
  groupE2eKeyStatesAtom,
  groupKeyAdminRemovalsAtom,
} from '../../atoms/groupE2eKeys';
import { getSaveWallet } from '../../background/background.ts';
import { executeEvent } from '../../utils/events';
import { GROUP_KEY_PUBLISHED_EVENT } from './groupKeyEvents';
import { queueGroupKeyUpdateNotice } from './groupKeyUpdateNotice';
import { dropQappGroupKeys } from '../../qortal/qappGroupKeys';
import { sendGroupKeyNotice } from '../../lib/reticulum/e2eKeysBridge';
import type { GroupKeyScope, GroupKeyUnionEntry } from './groupKeyUnion';
import {
  loadGroupKeyUnion,
  type GroupKeyFileCache,
  type GroupKeyUnionResult,
  type LoadGroupKeyUnionOptions,
} from './groupKeyUnionLoader';

/**
 * Publishing a group's key (`g`) or admin key (`a`): the one action behind
 * the admin panel, the key prompt and the chat's "Turn on encryption".
 *
 * Every publish adds a key on the merged key list (every current admin's key
 * file and the files this account kept), read again right before publishing:
 * a failed read stops it, and is never taken for "no key yet". The new key is
 * numbered one above the highest known (below a former admin's kept keys
 * when that would pass the highest number allowed: `publishBase`) and lists
 * the addresses it is sealed for. A first key is made only when every
 * search succeeded and found no key file and no kept key, whatever this
 * PC's record of the group says: in a
 * group that encrypts, messages wait for a key, and an admin can make it.
 * After the publish, a signed key notice goes out over Reticulum
 * (the legacy notices are sent by the publish itself).
 */

const MAX_GROUP_KEY_NUMBER = 999_999_999;

export type GroupKeyPublishFailure =
  /** The merged list or the group's record couldn't be read. */
  | 'check_failed'
  /** No admin has a registered name: there is no key file to start from. */
  | 'no_admin_names'
  /** The newest key file holds no copy for this account: another admin must. */
  | 'not_covered'
  /** Every key number up to the highest allowed is taken: no key can be added. */
  | 'key_number_limit'
  /**
   * This account is already publishing this list's key, or the list read
   * doesn't hold its last key yet: one at a time.
   */
  | 'busy'
  /** Another account signed in before the publish: nothing is published. */
  | 'account_changed'
  /** The publish itself failed (the node, the fee, the admin check). */
  | 'publish_failed'
  /** Only a first key was asked for, and this list already has keys. */
  | 'key_exists'
  /**
   * Something else threw (the background didn't answer in time, or a bug):
   * logged with the group and list, shown as the generic failure.
   */
  | 'unexpected';

/** The message (i18n key) for a publish that didn't happen. */
export const groupKeyPublishFailureKey = (code: string): string => {
  switch (code) {
    // No admin with a registered name: there is nothing to check against,
    // which people see as "couldn't check" (never as "no key").
    case 'check_failed':
    case 'no_admin_names':
      return 'group:chat_keys.check_failed';
    case 'key_number_limit':
      return 'group:message.error.key_number_limit';
    case 'not_covered':
      return 'group:message.error.key_not_covered';
    case 'busy':
      return 'group:message.error.key_publish_busy';
    case 'account_changed':
      return 'question:message.error.account_changed';
    default:
      return 'auth:message.error.reencrypt_secret_key';
  }
};

export type GroupKeyPublishResult =
  | {
      ok: true;
      /** The account that published (the signed-in one). */
      account: string;
      groupId: number;
      scope: GroupKeyScope;
      keyNumber: number;
      fingerprint: string;
      memberCount: number;
      /** The group's (or admin key's) first key. */
      first: boolean;
      /** The publish's own answer (its transaction), for the task list. */
      response: Record<string, unknown>;
      notice: { ok: boolean; error?: string };
      /**
       * Current admins whose files didn't read twice: the new key went on
       * the list without their keys (the newest current admin's file opened).
       */
      unreadPublishers?: string[];
    }
  | { ok: false; code: GroupKeyPublishFailure; message?: string };

export type GroupKeyPublishRequest = {
  /** The account that asked: the background publishes for it only. */
  account: string;
  groupId: number;
  scope: GroupKeyScope;
  /** The merged key list (renumbered), or null for a first key. */
  previousData: Record<string, GroupKeyEntry> | null;
  /** The newest admin file's own list, for the legacy new-key notice. */
  legacyNoticeKeys: Record<string, unknown> | null;
};

export type GroupKeyPublishDeps = {
  load?: (
    groupId: number,
    scope: GroupKeyScope,
    options: LoadGroupKeyUnionOptions
  ) => Promise<GroupKeyUnionResult>;
  publish?: (request: GroupKeyPublishRequest) => Promise<any>;
  sendNotice?: typeof sendGroupKeyNotice;
};

/** The window's publish: the background case for the scope. */
const publishThroughBackground = (request: GroupKeyPublishRequest) =>
  window.sendMessage(
    request.scope === 'a'
      ? 'encryptAndPublishSymmetricKeyGroupChatForAdmins'
      : 'encryptAndPublishSymmetricKeyGroupChat',
    {
      account: request.account,
      groupId: request.groupId,
      previousData: request.previousData,
      legacyNoticeKeys: request.legacyNoticeKeys,
    }
  );

/**
 * A key `keyListForPublish` would move above the highest known needs a number
 * past the highest allowed: `keyListForPublishAtLimit` may still find room.
 */
export class KeyNumberPastTopError extends Error {
  constructor() {
    super('A moved key needs a number past the highest allowed');
    this.name = 'KeyNumberPastTopError';
  }
}

/** No number is left for the new key: `key_number_limit`. */
export class KeyNumberExhaustedError extends Error {
  constructor() {
    super('No key number is left');
    this.name = 'KeyNumberExhaustedError';
  }
}

/**
 * The keys carried don't end right below the new key (none is numbered below
 * it), so there is no list the background would number as asked: not a
 * number limit, so it isn't answered as one.
 */
export class KeyCarryMismatchError extends Error {
  constructor() {
    super('The carried keys do not end right below the new key');
    this.name = 'KeyCarryMismatchError';
  }
}

/**
 * The merged entries as one key list to publish. Each key is carried over
 * exactly as the newest current admin's file holds it (a key only kept files
 * hold, as the newest of them does), so the file older Hubs read keeps every
 * key they read today as it is. Two different keys under one number are both
 * kept: the one a current admin's file holds (the newest such file) keeps the
 * number, the others are numbered above the highest (lowest number first,
 * then oldest file first), so the next key, added above them, is the highest.
 * A key already in the list under another number (moved by an earlier
 * publish) isn't added again. Throws KeyNumberPastTopError when a moved key
 * would need a number above the highest allowed.
 */
export function keyListForPublish(entries: GroupKeyUnionEntry[]): {
  keys: Record<string, GroupKeyEntry>;
  renumbered: { from: number; to: number; fingerprint: string }[];
  highest: number;
} {
  const byNumber = new Map<number, GroupKeyUnionEntry[]>();
  for (const item of entries) {
    const list = byNumber.get(item.keyNumber) ?? [];
    list.push(item);
    byNumber.set(item.keyNumber, list);
  }
  const carried = (item: GroupKeyUnionEntry): GroupKeyEntry => ({
    ...(item.published ?? item.entry),
  });
  const keys: Record<string, GroupKeyEntry> = {};
  const moved: GroupKeyUnionEntry[] = [];
  const placed = new Set<string>();
  let highest = 0;
  for (const [keyNumber, list] of byNumber) {
    const ordered = [...list].sort(
      (a, b) =>
        Number(b.current === true) - Number(a.current === true) ||
        b.publishedAt - a.publishedAt ||
        a.fingerprint.localeCompare(b.fingerprint)
    );
    keys[String(keyNumber)] = carried(ordered[0]);
    placed.add(ordered[0].fingerprint);
    moved.push(...ordered.slice(1));
    highest = Math.max(highest, keyNumber);
  }
  moved.sort(
    (a, b) =>
      a.keyNumber - b.keyNumber ||
      a.publishedAt - b.publishedAt ||
      a.fingerprint.localeCompare(b.fingerprint)
  );
  const renumbered: { from: number; to: number; fingerprint: string }[] = [];
  for (const item of moved) {
    if (placed.has(item.fingerprint)) continue;
    highest += 1;
    if (highest >= MAX_GROUP_KEY_NUMBER) throw new KeyNumberPastTopError();
    keys[String(highest)] = carried(item);
    placed.add(item.fingerprint);
    renumbered.push({
      from: item.keyNumber,
      to: highest,
      fingerprint: item.fingerprint,
    });
  }
  return { keys, renumbered, highest };
}

/** One number's keys, the one that keeps the number first. */
const keysByNumber = (entries: GroupKeyUnionEntry[]) => {
  const byNumber = new Map<number, GroupKeyUnionEntry[]>();
  for (const item of entries) {
    const list = byNumber.get(item.keyNumber) ?? [];
    list.push(item);
    byNumber.set(item.keyNumber, list);
  }
  for (const [keyNumber, list] of byNumber)
    byNumber.set(
      keyNumber,
      [...list].sort(
        (a, b) =>
          Number(b.current === true) - Number(a.current === true) ||
          b.publishedAt - a.publishedAt ||
          a.fingerprint.localeCompare(b.fingerprint)
      )
    );
  return byNumber;
};

/**
 * The key list to publish when the usual numbering (one above every number
 * known, the moved keys included) would pass the highest number allowed.
 * Starting above the highest key a current admin's file holds (none: 0), the
 * keys `keyListForPublish` would move (the second key of a shared number)
 * and then the new key each take the next number that no known key uses.
 * Keys numbered below the new key are carried as `keyListForPublish` carries
 * them; the kept keys numbered above it (only a former admin's kept file
 * holds them) are left out of the new file, and stay in the kept files.
 * Throws KeyNumberExhaustedError when no number fits (a current admin's file
 * holds the top number, or a current admin's key would have to move past it),
 * and KeyCarryMismatchError when nothing would be carried (no known key is
 * numbered below the new key).
 */
export function keyListForPublishAtLimit(entries: GroupKeyUnionEntry[]): {
  keys: Record<string, GroupKeyEntry>;
  renumbered: { from: number; to: number; fingerprint: string }[];
  /** The number the new key gets: one above the highest carried. */
  newKeyNumber: number;
  /** The kept keys left out, numbered above the new key. */
  leftOut: { keyNumber: number; fingerprint: string }[];
} {
  const byNumber = keysByNumber(entries);
  const known = new Set(byNumber.keys());
  let highestCurrent = 0;
  for (const item of entries)
    if (item.current === true)
      highestCurrent = Math.max(highestCurrent, item.keyNumber);
  const carried = (item: GroupKeyUnionEntry): GroupKeyEntry => ({
    ...(item.published ?? item.entry),
  });
  // The numbers carried grow with the new key's number (a shared number it
  // passes moves a key too), until they no longer change.
  let carriedUpTo = highestCurrent;
  for (;;) {
    const keys: Record<string, GroupKeyEntry> = {};
    const placed = new Set<string>();
    const moved: GroupKeyUnionEntry[] = [];
    const numbers = [...known]
      .filter((keyNumber) => keyNumber <= carriedUpTo)
      .sort((a, b) => a - b);
    for (const keyNumber of numbers) {
      const ordered = byNumber.get(keyNumber);
      keys[String(keyNumber)] = carried(ordered[0]);
      placed.add(ordered[0].fingerprint);
      moved.push(...ordered.slice(1));
    }
    moved.sort(
      (a, b) =>
        a.keyNumber - b.keyNumber ||
        a.publishedAt - b.publishedAt ||
        a.fingerprint.localeCompare(b.fingerprint)
    );
    const taken = new Set(known);
    const nextFree = (after: number) => {
      let keyNumber = after + 1;
      while (taken.has(keyNumber)) keyNumber += 1;
      if (keyNumber > MAX_GROUP_KEY_NUMBER) throw new KeyNumberExhaustedError();
      taken.add(keyNumber);
      return keyNumber;
    };
    const renumbered: { from: number; to: number; fingerprint: string }[] = [];
    let last = highestCurrent;
    for (const item of moved) {
      if (placed.has(item.fingerprint)) continue;
      last = nextFree(last);
      keys[String(last)] = carried(item);
      placed.add(item.fingerprint);
      renumbered.push({
        from: item.keyNumber,
        to: last,
        fingerprint: item.fingerprint,
      });
    }
    const newKeyNumber = nextFree(last);
    if (newKeyNumber - 1 !== carriedUpTo) {
      carriedUpTo = newKeyNumber - 1;
      continue;
    }
    // The background numbers the new key one above the highest carried,
    // and never starts a list from nothing here (that would be a first key).
    const carriedNumbers = Object.keys(keys).map(Number);
    if (
      carriedNumbers.length === 0 ||
      Math.max(...carriedNumbers) + 1 !== newKeyNumber
    )
      throw new KeyCarryMismatchError();
    // Only kept keys are above the new key: it is above every current key.
    const leftOut = entries
      .filter((item) => item.keyNumber > newKeyNumber)
      .map(({ keyNumber, fingerprint }) => ({ keyNumber, fingerprint }));
    return { keys, renumbered, newKeyNumber, leftOut };
  }
}

/**
 * The key list to publish, or why there is none. The new key goes one above
 * the highest number known. When that, or a key moved above the highest,
 * would pass the highest number allowed, it goes above the highest current
 * admin's key instead, below the kept keys a former admin's file holds
 * (`keyListForPublishAtLimit`). Where a current admin's file holds the top
 * number, no number is left above it: refused (`key_number_limit`). Any other
 * error (KeyCarryMismatchError) goes to the caller, which answers
 * `unexpected`.
 */
const publishBase = (
  entries: GroupKeyUnionEntry[]
):
  | { ok: true; keys: Record<string, GroupKeyEntry> }
  | { ok: false; code: GroupKeyPublishFailure } => {
  try {
    const { keys, highest } = keyListForPublish(entries);
    if (highest < MAX_GROUP_KEY_NUMBER) return { ok: true, keys };
  } catch (error) {
    if (!(error instanceof KeyNumberPastTopError)) throw error;
  }
  try {
    const { keys, leftOut } = keyListForPublishAtLimit(entries);
    console.warn(
      'Group key update: kept keys above the new key left out of the file',
      leftOut.map((item) => item.keyNumber)
    );
    return { ok: true, keys };
  } catch (error) {
    if (error instanceof KeyNumberExhaustedError)
      return { ok: false, code: 'key_number_limit' };
    throw error;
  }
};

const signedInAccount = async (): Promise<string> => {
  const wallet = await getSaveWallet().catch(() => null);
  return typeof wallet?.address0 === 'string' ? wallet.address0 : '';
};

/**
 * The publishes running now, by account, group and list: two publishes of one
 * list at once would both read the same list, give two keys one number, and
 * the later file would replace the earlier on QDN.
 */
const publishesRunning = new Set<string>();

/** How long a list's next publish waits for this account's last key in it. */
export const GROUP_KEY_PUBLISH_PENDING_MS = 10 * 60_000;

/**
 * This account's last key per group and list, until a read of the list holds
 * it (by fingerprint, under any number) or GROUP_KEY_PUBLISH_PENDING_MS
 * passes: a key file's new version reaches the search only once its
 * transaction is confirmed, and a publish before that would read the list
 * without it, give the next key the same number, and its file would replace
 * the first on QDN.
 */
const publishedPending = new Map<string, { fingerprint: string; at: number }>();

/** Forgets the keys published here that are waited for (tests). */
export function clearPendingGroupKeyPublishes() {
  publishedPending.clear();
}

/**
 * After an admin key update: when the admin key it replaced (`replaced`, the
 * list read for it) was sealed for an address the new key isn't
 * (`sealedFor`: an admin removed), and the group key's newest file, as this
 * account's key loader last loaded it, is no newer than that admin key's,
 * that file time is recorded for the group (`groupKeyAdminRemovalsAtom`): the
 * key prompt keeps asking for the group key until a newer group key file is
 * loaded. The prompt records the same when it shows the removal, but it is
 * shown only in the group's chat, and once the new admin key no longer lists
 * the removed admin nothing else would ask for the group key. A key from an
 * older Hub lists no addresses: its sealed-for count, as the prompt does.
 */
function rememberAdminRemoval(
  account: string,
  groupId: number,
  replaced: GroupKeyUnionResult | null,
  sealedFor: unknown
) {
  if (!replaced || !Array.isArray(sealedFor)) return;
  const sealed = new Set(sealedFor);
  const removed = replaced.recipients?.length
    ? replaced.recipients.some((address) => !sealed.has(address))
    : typeof replaced.memberCount === 'number' &&
      replaced.memberCount > sealed.size;
  if (!removed) return;
  try {
    const store = getDefaultStore();
    const states = store.get(groupE2eKeyStatesAtom);
    const groupPublishedAt =
      states.account === account
        ? states.states[String(groupId)]?.g?.newestPublishedAt
        : undefined;
    // No group key file loaded yet, or one newer than the admin key replaced
    // (the group key was updated after the removal): nothing to ask for.
    if (
      typeof groupPublishedAt !== 'number' ||
      groupPublishedAt > (replaced.newestPublishedAt ?? 0)
    )
      return;
    store.set(groupKeyAdminRemovalsAtom, (previous) => ({
      account,
      groups: {
        ...(previous.account === account ? previous.groups : {}),
        [String(groupId)]: groupPublishedAt,
      },
    }));
  } catch (error) {
    console.warn('Group key update: admin removal not recorded', error);
  }
}

/**
 * Whether, as this account's key loader last loaded it, the list's newest key
 * was held only in a file no current admin publishes (chat's sending key
 * withheld): the new key's note says so.
 */
function keyWithheldBeforePublish(
  account: string,
  groupId: number,
  scope: GroupKeyScope
): boolean {
  try {
    const states = getDefaultStore().get(groupE2eKeyStatesAtom);
    return (
      states.account === account &&
      states.states[String(groupId)]?.[scope]?.sendingKeyWithheld ===
        'newest_key_not_current'
    );
  } catch {
    return false;
  }
}

/**
 * Publishes a new key for the group (`g`) or its admins (`a`) on the merged
 * list read now, then sends the key notice. One at a time per account, group
 * and list, and not again until the list read holds this account's last key
 * for it (another answers `busy`). An admin key that leaves out an admin the
 * key it replaces lists keeps the group key asked for (`rememberAdminRemoval`).
 * Never throws.
 */
export async function publishGroupKeyUpdate(
  input: {
    groupId: number;
    scope: GroupKeyScope;
    account?: string;
    /**
     * Publish only the list's first key: when the read finds keys (a file,
     * or keys this account kept), nothing is published (`key_exists`).
     */
    firstOnly?: boolean;
  },
  deps: GroupKeyPublishDeps = {}
): Promise<GroupKeyPublishResult> {
  const groupId = Number(input?.groupId);
  const scope = input?.scope === 'a' ? 'a' : 'g';
  if (!Number.isSafeInteger(groupId) || groupId <= 0)
    return { ok: false, code: 'check_failed' };
  let account = '';
  try {
    account = input.account || (await signedInAccount());
  } catch {
    account = '';
  }
  if (!account) return { ok: false, code: 'check_failed' };
  const running = `${account}|${groupId}|${scope}`;
  if (publishesRunning.has(running)) return { ok: false, code: 'busy' };
  publishesRunning.add(running);
  try {
    return await publishOnce(
      groupId,
      scope,
      account,
      deps,
      input.firstOnly === true
    );
  } finally {
    publishesRunning.delete(running);
  }
}

async function publishOnce(
  groupId: number,
  scope: GroupKeyScope,
  account: string,
  deps: GroupKeyPublishDeps,
  firstOnly = false
): Promise<GroupKeyPublishResult> {
  const load = deps.load ?? loadGroupKeyUnion;
  const publish = deps.publish ?? publishThroughBackground;
  const sendNotice = deps.sendNotice ?? sendGroupKeyNotice;
  try {
    // The files opened by the first read, for a second one: only what didn't
    // read is downloaded again.
    const files: GroupKeyFileCache = new Map();
    const read = () =>
      load(groupId, scope, { account, cache: files }).catch(() => null);
    let union = await read();
    // A current admin's file (not the newest) didn't read: read once more.
    // If it still doesn't, the new key goes on what opened: the newest
    // current admin's file did, and a file that can't be had now can't make
    // every key update wait for it (its keys can't be carried by anyone who
    // can't read it either). The new key is numbered above the highest known.
    if (union?.partial === true && union.keptUnread !== true)
      union = await read();
    // A file this account kept didn't open: its keys would be dropped or
    // renumbered over. It is tried again on the next publish.
    if (union?.keptUnread === true) return { ok: false, code: 'check_failed' };
    const unreadPublishers =
      union?.partial === true && union.unreadPublishers?.length
        ? [...union.unreadPublishers]
        : undefined;
    if (unreadPublishers)
      console.warn(
        `Group ${groupId} key update: no key file read from`,
        unreadPublishers
      );
    let previousData: Record<string, GroupKeyEntry> | null;
    const status =
      union?.status === 'no_file' && union.entries?.length > 0
        ? // No current admin's file, but keys this account kept (their only
          // publisher stopped being an admin): a new key goes on top of them.
          'ok'
        : union?.status;
    // A first key only: any read but "no key at all" publishes nothing (keys
    // found, or a read that failed: never over a file that may exist).
    if (firstOnly && status !== 'no_file') {
      if (status === 'ok' || status === 'not_in_file')
        return { ok: false, code: 'key_exists' };
      return {
        ok: false,
        code: status === 'no_admin_names' ? 'no_admin_names' : 'check_failed',
      };
    }
    switch (status) {
      case 'ok': {
        // An opened file with no valid key: never taken for "no key yet".
        if (!union.entries?.length) return { ok: false, code: 'check_failed' };
        const base = publishBase(union.entries);
        if (base.ok === false) return { ok: false, code: base.code };
        previousData = base.keys;
        break;
      }
      case 'no_file':
        // Every search succeeded and found no key file, and this account
        // keeps no key of the list: the first key, whatever this PC records
        // about the group (in a group that encrypts, messages wait for it).
        // A failed or partial read never gets here: a first key never goes
        // over a file that may exist.
        previousData = null;
        break;
      case 'not_in_file': {
        // The newest current admin's file doesn't hold this account, but a
        // newer file it kept (its publisher is no longer found among the
        // admins) holds the highest key known: this account holds every key
        // that file had, and carries them all into the new file.
        if (union.newerKeptFile !== true || !union.entries?.length)
          return { ok: false, code: 'not_covered' };
        const base = publishBase(union.entries);
        if (base.ok === false) return { ok: false, code: base.code };
        previousData = base.keys;
        break;
      }
      case 'no_admin_names':
        return { ok: false, code: 'no_admin_names' };
      default:
        return { ok: false, code: 'check_failed' };
    }

    // This account's last key for the list isn't in it yet: its file is on
    // its way, and a key added now would take its number.
    const slot = `${account}|${groupId}|${scope}`;
    const pending = publishedPending.get(slot);
    if (pending) {
      const now = Date.now();
      if (
        union?.entries?.some(
          (item) => item.fingerprint === pending.fingerprint
        ) ||
        now < pending.at ||
        now - pending.at >= GROUP_KEY_PUBLISH_PENDING_MS
      )
        publishedPending.delete(slot);
      else return { ok: false, code: 'busy' };
    }
    // The list was read for `account`: another account signed in meanwhile
    // would publish it under its own name and pay for it.
    if ((await signedInAccount()) !== account)
      return { ok: false, code: 'account_changed' };
    const response = await publish({
      account,
      groupId,
      scope,
      previousData,
      legacyNoticeKeys:
        scope === 'g' && previousData ? (union.newestFileKeys ?? null) : null,
    });
    const groupKey = response?.groupKey;
    if (!response || response.error || !groupKey) {
      return {
        ok: false,
        code: 'publish_failed',
        ...(typeof (response?.message || response?.error) === 'string'
          ? { message: response.message || response.error }
          : {}),
      };
    }
    publishedPending.set(slot, {
      fingerprint: String(groupKey.fingerprint),
      at: Date.now(),
    });
    if (scope === 'a')
      rememberAdminRemoval(account, groupId, union, groupKey.recipients);
    const first = previousData === null;
    // Q-Apps' copy of the list now lacks the new key: read again next time.
    dropQappGroupKeys(groupId, scope);
    const notice = await sendNotice({
      groupId,
      scope,
      keyNumber: groupKey.keyNumber,
      fingerprint: groupKey.fingerprint,
      memberCount: groupKey.memberCount,
      kind: first ? 'f' : 'n',
    }).catch(() => ({ ok: false, error: 'ipc_failed' }));
    const { groupKey: _groupKey, ...transaction } = response;
    // The note the group's chat posts once the key is held: who it added and
    // left out (groupKeyUpdateNotice.ts).
    queueGroupKeyUpdateNotice({
      account,
      groupId,
      scope,
      keyNumber: groupKey.keyNumber,
      first,
      recipients: Array.isArray(groupKey.recipients)
        ? groupKey.recipients.filter(
            (address: unknown): address is string =>
              typeof address === 'string' && address.length > 0
          )
        : [],
      previousRecipients:
        !first && union?.recipients?.length ? [...union.recipients] : null,
      previousPublishedAt:
        !first && typeof union?.newestPublishedAt === 'number'
          ? union.newestPublishedAt
          : null,
      notCurrent: keyWithheldBeforePublish(account, groupId, scope),
      at: Date.now(),
    });
    executeEvent(GROUP_KEY_PUBLISHED_EVENT, {
      account,
      groupId,
      scope,
      keyNumber: groupKey.keyNumber,
    });
    return {
      ok: true,
      account,
      groupId,
      scope,
      keyNumber: groupKey.keyNumber,
      fingerprint: groupKey.fingerprint,
      memberCount: groupKey.memberCount,
      first,
      response: transaction,
      notice: {
        ok: notice?.ok === true,
        ...(notice?.error ? { error: notice.error } : {}),
      },
      ...(unreadPublishers ? { unreadPublishers } : {}),
    };
  } catch (error) {
    // Nothing above is meant to throw (the background answers its own
    // failures): log it, and show the generic failure, never its text.
    console.error('Group key update failed unexpectedly', {
      groupId,
      scope,
      error,
    });
    return { ok: false, code: 'unexpected' };
  }
}
