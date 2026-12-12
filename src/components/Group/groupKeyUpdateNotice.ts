import { getDefaultStore, atom } from 'jotai';
import { primaryName, readCore, shortAddress } from './groupAccessCore';
import { parseGroupMemberRows, type GroupMemberRow } from './groupKeyWaiting';
import type { GroupKeyScope } from './groupKeyUnion';

/**
 * The note an admin's Hub posts in a group's general channel after it updated
 * the group key or the admin key: who updated which key, why, who it added and
 * who it left out (and why they are out: left, kicked, banned, or no longer an
 * admin). Posted as a chat message like the automatic welcome: its text, in
 * English, is what Hubs that don't know the note show; updated Hubs draw it
 * from `qchatSystem` in the reader's language, and only from an admin.
 */

export type GroupKeyUpdateReason =
  /** The group's (or the admins') first key. */
  | 'first_key'
  | 'members_joined'
  | 'members_left'
  | 'admins_added'
  | 'admins_removed'
  /** The newest key was in a file no current admin publishes any more. */
  | 'not_current'
  /** A new key with the same people in it. */
  | 'refresh';

export type GroupKeyUpdateRemovedWhy = 'left' | 'kicked' | 'banned' | 'demoted';

export type GroupKeyUpdatePerson = { address: string; name: string };

export type GroupKeyUpdateSystem = {
  type: 'group-key-update';
  groupId: number;
  scope: GroupKeyScope;
  keyNumber: number;
  updatedBy: string;
  updatedByName: string;
  reasons: GroupKeyUpdateReason[];
  added: GroupKeyUpdatePerson[];
  removed: (GroupKeyUpdatePerson & { why: GroupKeyUpdateRemovedWhy | null })[];
};

/** What a key publish leaves for the note (kept until it is posted). */
export type PendingGroupKeyUpdate = {
  account: string;
  groupId: number;
  scope: GroupKeyScope;
  keyNumber: number;
  first: boolean;
  /** Who the new key was sealed for. */
  recipients: string[];
  /** Who the key it replaced was sealed for; null when its file didn't say. */
  previousRecipients: string[] | null;
  /** When the key it replaced was published (ms). */
  previousPublishedAt: number | null;
  /** The newest key was held only in a file no current admin publishes. */
  notCurrent: boolean;
  at: number;
};

/** A pending note older than this isn't posted any more. */
export const GROUP_KEY_UPDATE_NOTICE_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const STORAGE_PREFIX = 'qortal-group-key-update-notices-v1-';
const KICK_SEARCH_LIMIT = 50;

/** Bumped when the pending notes change, so the chat looks again. */
export const groupKeyUpdateNoticesRevisionAtom = atom(0);

const isAddress = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0;

const noticeId = (item: {
  groupId: number;
  scope: GroupKeyScope;
  keyNumber: number;
}) => `${item.groupId}:${item.scope}:${item.keyNumber}`;

function readPending(account: string): PendingGroupKeyUpdate[] {
  try {
    const raw = window.localStorage.getItem(`${STORAGE_PREFIX}${account}`);
    const parsed = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(parsed)) return [];
    const now = Date.now();
    return parsed.filter(
      (item) =>
        item &&
        item.account === account &&
        Number.isSafeInteger(item.groupId) &&
        (item.scope === 'g' || item.scope === 'a') &&
        Number.isSafeInteger(item.keyNumber) &&
        Array.isArray(item.recipients) &&
        typeof item.at === 'number' &&
        now - item.at < GROUP_KEY_UPDATE_NOTICE_MAX_AGE_MS
    );
  } catch {
    return [];
  }
}

function writePending(account: string, items: PendingGroupKeyUpdate[]) {
  try {
    window.localStorage.setItem(
      `${STORAGE_PREFIX}${account}`,
      JSON.stringify(items)
    );
  } catch {
    // Storage full or blocked: the note is lost, the key isn't.
  }
  try {
    getDefaultStore().set(groupKeyUpdateNoticesRevisionAtom, (n) => n + 1);
  } catch {
    // No store (tests without one): nothing to wake.
  }
}

/** Keeps a published key's note until the group's chat posts it. */
export function queueGroupKeyUpdateNotice(item: PendingGroupKeyUpdate) {
  if (!isAddress(item?.account)) return;
  const items = readPending(item.account).filter(
    (other) => noticeId(other) !== noticeId(item)
  );
  writePending(item.account, [...items, item]);
}

/** The notes waiting to be posted in a group, oldest first. */
export function pendingGroupKeyUpdateNotices(
  account: string,
  groupId: number
): PendingGroupKeyUpdate[] {
  if (!isAddress(account)) return [];
  return readPending(account)
    .filter((item) => item.groupId === groupId)
    .sort((x, y) => x.at - y.at);
}

/** A note posted (or found already posted): it goes. */
export function dropGroupKeyUpdateNotice(
  account: string,
  item: { groupId: number; scope: GroupKeyScope; keyNumber: number }
) {
  if (!isAddress(account)) return;
  writePending(
    account,
    readPending(account).filter((other) => noticeId(other) !== noticeId(item))
  );
}

/** Whether a loaded message is this account's note for that key. */
export function isPostedGroupKeyUpdate(
  message: any,
  account: string,
  item: { groupId: number; scope: GroupKeyScope; keyNumber: number }
): boolean {
  const system = message?.qchatSystem || message?.decryptedData?.qchatSystem;
  return (
    system?.type === 'group-key-update' &&
    message?.sender === account &&
    Number(system.groupId) === item.groupId &&
    system.scope === item.scope &&
    Number(system.keyNumber) === item.keyNumber
  );
}

/**
 * Who the new key added and left out, and why it was made. With a key file
 * that didn't list its recipients, the members who joined after it count as
 * added and nobody is known to be left out. The updater isn't named.
 */
export function groupKeyUpdateChanges(
  item: PendingGroupKeyUpdate,
  members: GroupMemberRow[] | null
): {
  added: string[];
  removed: string[];
  reasons: GroupKeyUpdateReason[];
} {
  const now = new Set(item.recipients);
  let added: string[] = [];
  let removed: string[] = [];
  if (!item.first) {
    if (item.previousRecipients) {
      const before = new Set(item.previousRecipients);
      added = item.recipients.filter((address) => !before.has(address));
      removed = item.previousRecipients.filter((address) => !now.has(address));
    } else if (members && typeof item.previousPublishedAt === 'number') {
      const since = item.previousPublishedAt;
      added = members
        .filter(
          (row) =>
            typeof row.joined === 'number' &&
            row.joined > since &&
            now.has(row.address)
        )
        .map((row) => row.address);
    }
  }
  added = added.filter((address) => address !== item.account);
  removed = removed.filter((address) => address !== item.account);
  const reasons: GroupKeyUpdateReason[] = [];
  if (item.first) reasons.push('first_key');
  if (added.length)
    reasons.push(item.scope === 'a' ? 'admins_added' : 'members_joined');
  if (removed.length)
    reasons.push(item.scope === 'a' ? 'admins_removed' : 'members_left');
  if (item.notCurrent) reasons.push('not_current');
  if (reasons.length === 0) reasons.push('refresh');
  return { added, removed, reasons };
}

const readOrNull = (path: string) => readCore(path).catch(() => null);

/**
 * Why each address the new key left out is out, from Core: no longer an admin
 * (the admin key, still a member), banned (the group's ban list), kicked (a
 * kick for the group since the key it replaced), else left. Null where Core
 * couldn't say.
 */
async function whyRemoved(
  item: PendingGroupKeyUpdate,
  removed: string[],
  members: GroupMemberRow[] | null
): Promise<Map<string, GroupKeyUpdateRemovedWhy | null>> {
  const result = new Map<string, GroupKeyUpdateRemovedWhy | null>();
  if (removed.length === 0) return result;
  const memberSet = members ? new Set(members.map((row) => row.address)) : null;
  const bans = await readOrNull(`/groups/bans/${item.groupId}?limit=0`);
  const banned = Array.isArray(bans)
    ? new Set(
        bans
          .filter(
            (row) =>
              Number(row?.groupId) === item.groupId &&
              // A ban that ran out isn't one.
              !(
                typeof row?.expiry === 'number' &&
                row.expiry > 0 &&
                row.expiry <= Date.now()
              )
          )
          .map((row) => row?.offender)
          .filter(isAddress)
      )
    : null;
  await Promise.all(
    removed.map(async (address) => {
      if (!memberSet) return result.set(address, null);
      if (memberSet.has(address))
        return result.set(address, item.scope === 'a' ? 'demoted' : null);
      if (banned?.has(address)) return result.set(address, 'banned');
      const kicks = await readOrNull(
        `/transactions/search?txType=GROUP_KICK&address=${encodeURIComponent(
          address
        )}&confirmationStatus=CONFIRMED&limit=${KICK_SEARCH_LIMIT}&reverse=true`
      );
      if (!Array.isArray(kicks)) return result.set(address, null);
      const since = item.previousPublishedAt ?? 0;
      const kicked = kicks.some(
        (tx) =>
          tx?.type === 'GROUP_KICK' &&
          tx?.member === address &&
          Number(tx?.groupId) === item.groupId &&
          Number(tx?.timestamp) > since
      );
      // Banned but Core's ban list couldn't be read: not called "left".
      return result.set(address, kicked ? 'kicked' : banned ? 'left' : null);
    })
  );
  return result;
}

const nameOrAddress = async (address: string) => ({
  address,
  name: (await primaryName(address)) || '',
});

/** Builds the note's data for a pending key update, reading Core. */
export async function buildGroupKeyUpdateSystem(
  item: PendingGroupKeyUpdate
): Promise<GroupKeyUpdateSystem> {
  const members = parseGroupMemberRows(
    await readOrNull(`/groups/members/${item.groupId}?limit=0`)
  );
  const { added, removed, reasons } = groupKeyUpdateChanges(item, members);
  const [whys, updater, addedPeople, removedPeople] = await Promise.all([
    whyRemoved(item, removed, members),
    nameOrAddress(item.account),
    Promise.all(added.map(nameOrAddress)),
    Promise.all(removed.map(nameOrAddress)),
  ]);
  return {
    type: 'group-key-update',
    groupId: item.groupId,
    scope: item.scope,
    keyNumber: item.keyNumber,
    updatedBy: item.account,
    updatedByName: updater.name,
    reasons,
    added: addedPeople,
    removed: removedPeople.map((person) => ({
      ...person,
      why: whys.get(person.address) ?? null,
    })),
  };
}

const ENGLISH_WHY: Record<GroupKeyUpdateRemovedWhy, string> = {
  left: 'left the group',
  kicked: 'removed by an admin',
  banned: 'banned',
  demoted: 'no longer an admin',
};

const ENGLISH_REASON: Record<GroupKeyUpdateReason, string> = {
  first_key: '',
  members_joined: 'New members can now read the chat.',
  members_left: "Members who are out can't read new messages.",
  admins_added: 'New admins can now read admins only messages.',
  admins_removed: "Former admins can't read new admins only messages.",
  not_current: 'The newest key was made by someone who is no longer an admin.',
  refresh: 'A new key for new messages.',
};

const ENGLISH_FIRST: Record<GroupKeyScope, string> = {
  g: 'Messages in this group are now end-to-end encrypted.',
  a: 'Admins only messages can now be sent.',
};

const escapeHtml = (text: string) =>
  text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

const label = (person: GroupKeyUpdatePerson) =>
  person.name || shortAddress(person.address);

/**
 * The note's text for Hubs that don't draw it. Deliberately NOT translated,
 * as the automatic welcome: it is published as a real chat message, so the
 * sender's language would decide what every member reads.
 */
export function groupKeyUpdateFallbackHtml(
  system: GroupKeyUpdateSystem
): string {
  const key = system.scope === 'a' ? 'admin key' : 'group key';
  const who = label({ address: system.updatedBy, name: system.updatedByName });
  const lines = [
    system.reasons.includes('first_key')
      ? `🔑 ${who} made the ${key} (key ${system.keyNumber}).`
      : `🔑 ${who} updated the ${key} (key ${system.keyNumber}).`,
    ...system.reasons.map((reason) =>
      reason === 'first_key'
        ? ENGLISH_FIRST[system.scope]
        : ENGLISH_REASON[reason]
    ),
  ];
  if (system.added.length)
    lines.push(
      `${system.scope === 'a' ? 'New admins' : 'Added'}: ${system.added
        .map(label)
        .join(', ')}.`
    );
  if (system.removed.length)
    lines.push(
      `${system.scope === 'a' ? 'No longer in the admin key' : 'Removed'}: ${system.removed
        .map((person) =>
          person.why
            ? `${label(person)} (${ENGLISH_WHY[person.why]})`
            : label(person)
        )
        .join(', ')}.`
    );
  return lines.map((line) => `<p>${escapeHtml(line)}</p>`).join('');
}

/**
 * A received note's data, checked: well formed, for this group, and its
 * updater is its sender. Whether the sender is an admin is the caller's.
 */
export function parseGroupKeyUpdateSystem(
  value: unknown,
  sender: unknown,
  groupId: unknown
): GroupKeyUpdateSystem | null {
  const system = value as Partial<GroupKeyUpdateSystem> | null;
  if (!system || system.type !== 'group-key-update') return null;
  if (!isAddress(sender) || system.updatedBy !== sender) return null;
  if (Number(system.groupId) !== Number(groupId)) return null;
  if (system.scope !== 'g' && system.scope !== 'a') return null;
  const keyNumber = Number(system.keyNumber);
  if (!Number.isSafeInteger(keyNumber) || keyNumber <= 0) return null;
  const reasons = Array.isArray(system.reasons)
    ? system.reasons.filter((reason): reason is GroupKeyUpdateReason =>
        Object.prototype.hasOwnProperty.call(ENGLISH_REASON, reason)
      )
    : [];
  const people = (list: unknown) =>
    (Array.isArray(list) ? list : [])
      .filter((person) => isAddress(person?.address))
      .slice(0, 200)
      .map((person) => ({
        address: person.address as string,
        name: typeof person.name === 'string' ? person.name : '',
        why: Object.prototype.hasOwnProperty.call(ENGLISH_WHY, person?.why)
          ? (person.why as GroupKeyUpdateRemovedWhy)
          : null,
      }));
  return {
    type: 'group-key-update',
    groupId: Number(system.groupId),
    scope: system.scope,
    keyNumber,
    updatedBy: sender,
    // Names are read from Core where the note is shown, never taken from it.
    updatedByName: '',
    reasons: reasons.length ? reasons : ['refresh'],
    added: people(system.added).map(({ address }) => ({ address, name: '' })),
    removed: people(system.removed).map((person) => ({ ...person, name: '' })),
  };
}
