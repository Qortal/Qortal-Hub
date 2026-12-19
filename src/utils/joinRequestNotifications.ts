/**
 * Join requests for the groups an account administers, and which of them the
 * account was already told about.
 *
 * Core has no push event for join requests and gives them no time, so Hub
 * reads the list (`/groups/joinrequests/admin/<address>`) and compares it with
 * the requests it has seen. The seen set is kept per account on this device:
 * the very first read on a device only records what is there, and requests
 * that came in while the account was away show at its next sign-in.
 */

export type AdminJoinRequestGroup = {
  groupId: number;
  groupName: string;
  joiners: string[];
};

/** groupId → joiner addresses already shown or recorded. */
export type SeenJoinRequests = Record<string, string[]>;

const SEEN_STORAGE_PREFIX = 'qortal-group-join-requests-seen-v1-';

/**
 * Reads Core's answer. Null for anything that isn't the expected list, so a
 * failed or odd read is never taken for "no requests".
 */
export function parseAdminJoinRequests(
  data: unknown
): AdminJoinRequestGroup[] | null {
  if (!Array.isArray(data)) return null;
  const groups: AdminJoinRequestGroup[] = [];
  for (const entry of data) {
    if (!entry || typeof entry !== 'object') continue;
    const group = (entry as { group?: unknown }).group as
      | { groupId?: unknown; groupName?: unknown }
      | undefined;
    const groupId = Number(group?.groupId);
    if (!Number.isSafeInteger(groupId) || groupId <= 0) continue;
    const requests = (entry as { joinRequests?: unknown }).joinRequests;
    const joiners = Array.isArray(requests)
      ? [
          ...new Set(
            requests
              .filter(
                (request) =>
                  request &&
                  typeof request === 'object' &&
                  Number((request as { groupId?: unknown }).groupId) ===
                    groupId &&
                  typeof (request as { joiner?: unknown }).joiner === 'string'
              )
              .map((request) => (request as { joiner: string }).joiner)
          ),
        ]
      : [];
    groups.push({
      groupId,
      groupName:
        typeof group?.groupName === 'string'
          ? group.groupName
          : String(groupId),
      joiners,
    });
  }
  return groups;
}

/**
 * Compares a read with what was seen.
 *
 * `seen` null means nothing was ever recorded for this account on this device:
 * everything is recorded and nothing is new. Requests no longer listed
 * (approved, withdrawn, or the account is no longer an admin) drop out of the
 * seen set, so someone who asks again later is shown again.
 */
export function diffJoinRequests(
  seen: SeenJoinRequests | null,
  groups: AdminJoinRequestGroup[]
): { next: SeenJoinRequests; fresh: AdminJoinRequestGroup[] } {
  const next: SeenJoinRequests = {};
  const fresh: AdminJoinRequestGroup[] = [];
  for (const group of groups) {
    if (group.joiners.length > 0) {
      next[String(group.groupId)] = [...group.joiners];
    }
    if (!seen) continue;
    const before = new Set(seen[String(group.groupId)] ?? []);
    const added = group.joiners.filter((joiner) => !before.has(joiner));
    if (added.length > 0) fresh.push({ ...group, joiners: added });
  }
  return { next, fresh };
}

/** The seen set with one more joiner recorded for a group. */
export function withJoinRequestSeen(
  seen: SeenJoinRequests | null,
  groupId: number,
  joiner: string
): SeenJoinRequests {
  const next: SeenJoinRequests = { ...(seen ?? {}) };
  const key = String(groupId);
  const joiners = next[key] ?? [];
  if (!joiners.includes(joiner)) next[key] = [...joiners, joiner];
  return next;
}

function seenStorageKey(address: string): string {
  return `${SEEN_STORAGE_PREFIX}${address}`;
}

/**
 * The seen set stored for an account, or null when none was ever stored (or
 * storage can't be read, which is then treated as a first read: silent).
 */
export function readSeenJoinRequests(address: string): SeenJoinRequests | null {
  try {
    const raw = window.localStorage.getItem(seenStorageKey(address));
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    const seen: SeenJoinRequests = {};
    for (const [groupId, joiners] of Object.entries(parsed)) {
      if (!Array.isArray(joiners)) continue;
      seen[groupId] = joiners.filter(
        (joiner): joiner is string => typeof joiner === 'string'
      );
    }
    return seen;
  } catch {
    return null;
  }
}

export function writeSeenJoinRequests(
  address: string,
  seen: SeenJoinRequests
): void {
  try {
    window.localStorage.setItem(seenStorageKey(address), JSON.stringify(seen));
  } catch {
    // Storage full or blocked: this session keeps its own copy.
  }
}
