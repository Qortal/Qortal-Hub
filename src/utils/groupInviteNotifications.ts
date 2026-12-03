/**
 * Group invites sent to an account, and the groups it is in, as far as the
 * account was already told about them.
 *
 * Core has no push event for invites, so Hub reads them:
 * - the account's open invites (`/groups/invites/<address>`): an invite shows
 *   there once it takes effect (an invite that needs the group's approval,
 *   once approved), until it is taken up, cancelled or runs out;
 * - the account's groups (`/groups/member/<address>`): an invite to someone
 *   who asked to join makes them a member at once, and leaves no open invite.
 *
 * What was seen is kept per account on this device: invites that came in
 * while the account was away show at its next sign-in. The very first read
 * on a device shows the open invites (they wait to be taken up) and only
 * records the groups. The bell keeps its entries only while Hub runs, so
 * what was seen also says when each open invite was first shown: after a
 * restart it goes back in the bell with that time.
 */

/** How many GROUP_INVITE transactions one page of the search asks for. */
export const GROUP_INVITE_SEARCH_PAGE = 50;
/** Pages read at most when looking for the invite that made a member. */
export const GROUP_INVITE_SEARCH_MAX_PAGES = 10;

export type OpenGroupInvite = {
  groupId: number;
  /** Who sent it (the admin). */
  inviter: string;
  /** When it runs out (ms), or null when it doesn't. */
  expiry: number | null;
};

export type SeenGroupInvites = {
  /** `openInviteKey` of the open invites already shown or recorded. */
  invites: string[];
  /**
   * The groups the account was in at the last read; null until Core's list of
   * them was read once on this device (that read only records them).
   */
  groups: number[] | null;
  /**
   * When each open invite in `invites` was first shown (ms), by its key.
   * Missing in what an older Hub stored.
   */
  told?: Record<string, number>;
};

const SEEN_STORAGE_PREFIX = 'qortal-group-invites-seen-v1-';

const isGroupId = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

/** One open invite: a re-invite (a new expiry) is a new one. */
export const openInviteKey = (invite: OpenGroupInvite) =>
  `${invite.groupId}:${invite.inviter}:${invite.expiry ?? 'none'}`;

/**
 * Core's open invites for `address`, without those that ran out by `now`.
 * Null for anything that isn't a list, so a failed or odd read is never taken
 * for "no invites".
 */
export function parseOpenGroupInvites(
  data: unknown,
  address: string,
  now: number
): OpenGroupInvite[] | null {
  if (!Array.isArray(data)) return null;
  const invites: OpenGroupInvite[] = [];
  for (const entry of data) {
    if (!entry || typeof entry !== 'object') continue;
    const row = entry as Record<string, unknown>;
    const groupId = Number(row.groupId);
    if (!isGroupId(groupId) || row.invitee !== address) continue;
    if (typeof row.inviter !== 'string' || !row.inviter) continue;
    if (row.inviter === address) continue;
    const expiry =
      typeof row.expiry === 'number' && Number.isFinite(row.expiry)
        ? row.expiry
        : null;
    if (expiry !== null && expiry <= now) continue;
    invites.push({ groupId, inviter: row.inviter, expiry });
  }
  return invites;
}

/**
 * The group ids in Core's `/groups/member/<address>` answer, or null when it
 * isn't a list.
 */
export function parseMemberGroupIds(data: unknown): number[] | null {
  if (!Array.isArray(data)) return null;
  const ids = new Set<number>();
  for (const entry of data) {
    const groupId = Number((entry as { groupId?: unknown })?.groupId);
    if (isGroupId(groupId)) ids.add(groupId);
  }
  return [...ids];
}

/**
 * The new open invites, one per group (the one that runs longest), compared
 * with what was seen. On the first read on a device (`seen` null) every open
 * invite is new: it still waits to be taken up.
 */
export function freshOpenInvites(
  seen: SeenGroupInvites | null,
  invites: OpenGroupInvite[]
): OpenGroupInvite[] {
  const before = new Set(seen?.invites ?? []);
  return onePerGroup(
    invites.filter((invite) => !before.has(openInviteKey(invite)))
  );
}

/**
 * The open invites the account was already told about, one per group (the
 * one that runs longest): after a restart they go back in the bell.
 */
export function toldOpenInvites(
  seen: SeenGroupInvites | null,
  invites: OpenGroupInvite[]
): OpenGroupInvite[] {
  const before = new Set(seen?.invites ?? []);
  return onePerGroup(
    invites.filter((invite) => before.has(openInviteKey(invite)))
  );
}

function onePerGroup(invites: OpenGroupInvite[]): OpenGroupInvite[] {
  const byGroup = new Map<number, OpenGroupInvite>();
  for (const invite of invites) {
    const other = byGroup.get(invite.groupId);
    const runsLonger =
      !other ||
      invite.expiry === null ||
      (other.expiry !== null && invite.expiry > other.expiry);
    if (runsLonger) byGroup.set(invite.groupId, invite);
  }
  return [...byGroup.values()];
}

/**
 * Among GROUP_INVITE transactions (newest first), the one to `address` for
 * `groupId` signed at `joined`: an invite that made the account a member at
 * once has the member's join time as its own time. `done` says whether the
 * search can stop (it reached transactions older than the join).
 */
export function inviteThatMadeMember(
  data: unknown,
  address: string,
  groupId: number,
  joined: number
): { inviter: string | null; done: boolean } | null {
  if (!Array.isArray(data)) return null;
  let done = data.length < GROUP_INVITE_SEARCH_PAGE;
  for (const entry of data) {
    const tx = entry as Record<string, unknown> | null;
    const timestamp = Number(tx?.timestamp);
    if (Number.isFinite(timestamp) && timestamp < joined) done = true;
    if (
      tx?.type === 'GROUP_INVITE' &&
      tx.invitee === address &&
      Number(tx.groupId) === groupId &&
      timestamp === joined &&
      typeof tx.creatorAddress === 'string' &&
      tx.creatorAddress &&
      tx.creatorAddress !== address
    ) {
      return { inviter: tx.creatorAddress, done: true };
    }
  }
  return { inviter: null, done };
}

function seenStorageKey(address: string): string {
  return `${SEEN_STORAGE_PREFIX}${address}`;
}

/**
 * The seen set stored for an account, or null when none was ever stored (or
 * storage can't be read, which is then treated as a first read: silent).
 */
export function readSeenGroupInvites(address: string): SeenGroupInvites | null {
  try {
    const raw = window.localStorage.getItem(seenStorageKey(address));
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      !Array.isArray(parsed.invites) ||
      !(Array.isArray(parsed.groups) || parsed.groups === null)
    ) {
      return null;
    }
    const seen: SeenGroupInvites = {
      invites: parsed.invites.filter(
        (key: unknown): key is string => typeof key === 'string'
      ),
      groups: Array.isArray(parsed.groups)
        ? parsed.groups.filter(isGroupId)
        : null,
    };
    if (parsed.told && typeof parsed.told === 'object') {
      seen.told = {};
      for (const key of seen.invites) {
        const time = parsed.told[key];
        if (typeof time === 'number' && Number.isFinite(time) && time > 0) {
          seen.told[key] = time;
        }
      }
    }
    return seen;
  } catch {
    return null;
  }
}

export function writeSeenGroupInvites(
  address: string,
  seen: SeenGroupInvites
): void {
  try {
    window.localStorage.setItem(seenStorageKey(address), JSON.stringify(seen));
  } catch {
    // Storage full or blocked: this session keeps its own copy.
  }
}
