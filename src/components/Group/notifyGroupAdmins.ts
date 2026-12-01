import { getBaseApiReact } from '../../App';

/** `j` = a join request is waiting, `r` = a member waits for the group key. */
export type NotifyAdminsReason = 'j' | 'r';

export type NotifyAdminsOutcome =
  /** The note reached this many admins' Hubs (or a direct message went). */
  | { kind: 'sent'; count: number }
  /**
   * No admin's Hub took it now, but something lasting is there for them when
   * they open Hub: Core's join request, or the direct message.
   */
  | { kind: 'offline' }
  /** Sent a few minutes ago already. */
  | { kind: 'cooldown' }
  | { kind: 'failed' };

/** One notification per account, group and reason in this time. */
export const NOTIFY_ADMINS_COOLDOWN_MS = 10 * 60_000;
const CORE_READ_TIMEOUT_MS = 10_000;
/**
 * Core's null owner (`Group.NULL_OWNER_ADDRESS`): it owns some closed groups,
 * such as MINTER, and Core lists it among their admins, but nobody holds it.
 */
export const NULL_GROUP_OWNER_ADDRESS = 'QdSnUy6sUiEnaN87dWmE92g1uQjrvPgrWG';

// Per account, group and reason: when the admins were last notified. Kept at
// module level on purpose, so closing and reopening a window can't repeat it.
const notifiedAt = new Map<string, number>();

/** Test hook: forget the notifications sent. */
export function resetNotifyAdminsCooldowns(): void {
  notifiedAt.clear();
}

async function readCore(path: string): Promise<unknown> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), CORE_READ_TIMEOUT_MS);
  try {
    const response = await fetch(`${getBaseApiReact()}${path}`, {
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`Core answered ${response.status}`);
    return await response.json();
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * The group's owner and admins, from Core. The owner comes first. Null when
 * neither could be read: an unknown list is never taken for "no admins".
 * Core's null owner is left out: no one would read what is sent to it.
 */
export async function readGroupAdminAddresses(
  groupId: number
): Promise<string[] | null> {
  const [adminsRead, groupRead] = await Promise.allSettled([
    readCore(`/groups/members/${groupId}?limit=0&onlyAdmins=true`),
    readCore(`/groups/${groupId}`),
  ]);
  if (adminsRead.status === 'rejected' && groupRead.status === 'rejected') {
    return null;
  }
  const addresses: string[] = [];
  if (groupRead.status === 'fulfilled') {
    const owner = (groupRead.value as { owner?: unknown })?.owner;
    if (typeof owner === 'string' && owner) addresses.push(owner);
  }
  if (adminsRead.status === 'fulfilled') {
    const members = (adminsRead.value as { members?: unknown })?.members;
    if (Array.isArray(members)) {
      for (const member of members) {
        const address = (member as { member?: unknown })?.member;
        if (typeof address === 'string' && address) addresses.push(address);
      }
    }
  }
  return [...new Set(addresses)].filter(
    (address) => address !== NULL_GROUP_OWNER_ADDRESS
  );
}

/** Today's direct message to one admin, asking for the group key. */
async function sendKeyRequestDirectMessage(
  adminAddress: string,
  groupName: string
): Promise<boolean> {
  try {
    const response = await window.sendMessage(
      'notifyAdminRegenerateSecretKey',
      { adminAddress, groupName },
      60_000
    );
    return !(response as { error?: unknown } | null)?.error;
  } catch {
    return false;
  }
}

/**
 * "Notify the admins": tells a group's owner and admins that this account
 * waits for them.
 *
 * With Reticulum chat on, a signed note goes to every admin's Hub that can be
 * reached, and counts for the admins whose Hub confirms it (main adds a copy
 * along the group's routes when none did). When none did, a member waiting for
 * the key also gets today's direct message to one admin (the owner first),
 * which is also all that is sent with Reticulum chat off. A join request needs
 * no message: Core lists it, and the admins' Hubs show it when they open.
 *
 * "No admin is online" is said only when something lasting waits for them:
 * Core's join request (once the note went out), or the direct message.
 */
export async function notifyGroupAdmins(input: {
  groupId: number;
  groupName: string;
  reason: NotifyAdminsReason;
  account: string;
  reticulumChatEnabled: boolean;
}): Promise<NotifyAdminsOutcome> {
  const { groupId, groupName, reason, account } = input;
  if (!Number.isSafeInteger(groupId) || groupId <= 0 || !account) {
    return { kind: 'failed' };
  }
  const cooldownKey = `${account}:${groupId}:${reason}`;
  const lastNotifiedAt = notifiedAt.get(cooldownKey) ?? 0;
  if (
    lastNotifiedAt > 0 &&
    Date.now() - lastNotifiedAt < NOTIFY_ADMINS_COOLDOWN_MS
  ) {
    return { kind: 'cooldown' };
  }
  const admins = await readGroupAdminAddresses(groupId);
  if (!admins) return { kind: 'failed' };
  const targets = admins.filter((address) => address !== account);
  if (targets.length === 0) return { kind: 'failed' };
  const notified = (outcome: NotifyAdminsOutcome): NotifyAdminsOutcome => {
    notifiedAt.set(cooldownKey, Date.now());
    return outcome;
  };

  let noteWentOut = false;
  const sendNote = window.reticulumChat?.sendGroupAccessPing;
  if (input.reticulumChatEnabled && typeof sendNote === 'function') {
    const result = await sendNote(groupId, reason, targets).catch(() => null);
    if (result?.ok === true && result.reachedAdmins > 0) {
      return notified({ kind: 'sent', count: result.reachedAdmins });
    }
    // Main sent this note a few minutes ago. A member waiting for the key
    // whose direct message didn't go then still gets it below.
    if (
      result?.ok === false &&
      result.reason === 'cooldown' &&
      reason === 'j'
    ) {
      return { kind: 'cooldown' };
    }
    noteWentOut = result?.ok === true;
  }

  if (reason === 'j') {
    return noteWentOut ? notified({ kind: 'offline' }) : { kind: 'failed' };
  }

  // A copy along the group's routes keeps nothing for an admin who is away:
  // only the direct message does.
  const sent = await sendKeyRequestDirectMessage(targets[0], groupName);
  if (!sent) return { kind: 'failed' };
  return notified(
    input.reticulumChatEnabled
      ? { kind: 'offline' }
      : { kind: 'sent', count: 1 }
  );
}
