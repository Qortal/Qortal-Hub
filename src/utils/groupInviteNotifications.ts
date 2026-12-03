/**
 * Group invites sent to an account, and which of them the account was already
 * told about.
 *
 * Core has no push event for invites, so Hub reads the account's newest
 * GROUP_INVITE transactions (`/transactions/search?txType=GROUP_INVITE&
 * address=<address>`, which also lists the invites the account sent) and
 * compares the ones naming it as invitee with those it has seen. An invite to
 * someone who asked to join makes them a member at once; any other waits for
 * them to join. The seen set is kept per account on this device: the very
 * first read on a device only records what is there, and invites that came in
 * while the account was away show at its next sign-in.
 */

/** How many of the account's newest invite transactions each read asks for. */
export const GROUP_INVITE_READ_LIMIT = 50;

export type ReceivedGroupInvite = {
  signature: string;
  groupId: number;
  /** Who sent it (the admin). */
  inviter: string;
  /** When it was signed (ms). */
  timestamp: number;
  /** Seconds it stays open; 0 or none means it doesn't expire. */
  timeToLive: number;
};

/** Signatures of the invites already shown or recorded. */
export type SeenGroupInvites = string[];

const SEEN_STORAGE_PREFIX = 'qortal-group-invites-seen-v1-';

const isGroupId = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

/**
 * Reads Core's answer: the invites naming `address` as invitee, newest first
 * as Core lists them. Null for anything that isn't a list, so a failed or odd
 * read is never taken for "no invites".
 */
export function parseReceivedGroupInvites(
  data: unknown,
  address: string
): ReceivedGroupInvite[] | null {
  if (!Array.isArray(data)) return null;
  const invites: ReceivedGroupInvite[] = [];
  for (const entry of data) {
    if (!entry || typeof entry !== 'object') continue;
    const tx = entry as Record<string, unknown>;
    if (tx.type !== 'GROUP_INVITE' || tx.invitee !== address) continue;
    const groupId = Number(tx.groupId);
    const timestamp = Number(tx.timestamp);
    if (!isGroupId(groupId) || !Number.isFinite(timestamp)) continue;
    if (typeof tx.signature !== 'string' || !tx.signature) continue;
    if (typeof tx.creatorAddress !== 'string' || !tx.creatorAddress) continue;
    // Core refuses an invite to oneself; never shown if one came.
    if (tx.creatorAddress === address) continue;
    const ttl = Number(tx.timeToLive);
    invites.push({
      signature: tx.signature,
      groupId,
      inviter: tx.creatorAddress,
      timestamp,
      timeToLive: Number.isFinite(ttl) && ttl > 0 ? ttl : 0,
    });
  }
  return invites;
}

/**
 * Compares a read with what was seen.
 *
 * `seen` null means nothing was ever recorded for this account on this device:
 * everything is recorded and nothing is new. Only what the read lists is kept,
 * so the set stays as small as one read.
 */
export function diffGroupInvites(
  seen: SeenGroupInvites | null,
  invites: ReceivedGroupInvite[]
): { next: SeenGroupInvites; fresh: ReceivedGroupInvite[] } {
  const next = [...new Set(invites.map((invite) => invite.signature))];
  if (!seen) return { next, fresh: [] };
  const before = new Set(seen);
  const fresh = invites.filter((invite) => !before.has(invite.signature));
  return { next, fresh };
}

/** Whether an invite still waits to be taken up at `now` (ms). */
export function groupInviteOpen(
  invite: Pick<ReceivedGroupInvite, 'timestamp' | 'timeToLive'>,
  now: number
): boolean {
  return (
    invite.timeToLive === 0 || invite.timestamp + invite.timeToLive * 1000 > now
  );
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
    if (!Array.isArray(parsed)) return null;
    return parsed.filter(
      (signature): signature is string => typeof signature === 'string'
    );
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
