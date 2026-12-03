import { atom } from 'jotai';
import { atomFamily, atomWithReset } from 'jotai/utils';

/**
 * Groups this Hub has asked the chain to create.
 *
 * Core gives a new group its id only when the block holding the CREATE_GROUP
 * transaction is processed, and its group-list websocket only speaks again
 * after a CHAT transaction. So without this a new group stayed out of the list
 * until somebody chatted somewhere. Each entry is shown in the group list as
 * "creating" until the transaction is confirmed; `useGroupCreationWatcher`
 * then adds the real group to `memberGroupsAtom` and publishes the avatar that
 * was picked in the create dialog.
 */

export type GroupCreationAvatar = {
  /** Base64 without the `data:` prefix, as `publishOnQDN` takes it. */
  base64: string;
  mimeType: string;
  /** Total fee the user agreed to at Create covers this publish. */
  status: 'waiting' | 'publishing';
  /**
   * A publish cut short: Hub quit during it, or it failed after its run ended
   * (a lock, a sign-out). Core may have taken it, so the node is asked first:
   * publishing again would charge a second fee.
   */
  interrupted?: boolean;
};

export type GroupCreation = {
  signature: string;
  creatorAddress: string;
  groupName: string;
  isOpen: boolean;
  createdAt: number;
  /** Last time Core still knew the transaction. */
  seenAt?: number;
  /**
   * `pending`: waiting for a block. `confirmed`: the group has its id and is
   * in the member list; the entry stays only while its avatar is published.
   * `failed`: the node lost the transaction (see GROUP_CREATION_FAILED_*).
   */
  status: 'pending' | 'confirmed' | 'failed';
  groupId?: number;
  avatar?: GroupCreationAvatar;
};

export const groupCreationsAtom = atomWithReset<GroupCreation[]>([]);

/**
 * Pictures picked for groups created in this session, by group id, as data
 * URLs. The group list shows them in place of the node's copy for the rest of
 * the session, so a new group keeps its picture from Create onwards. Update
 * group replaces one when it publishes a new avatar.
 */
export const createdGroupAvatarPreviewsAtom = atomWithReset<
  Record<string, string>
>({});

export const createdGroupAvatarPreviewSelector = atomFamily((groupId: string) =>
  atom((get) => get(createdGroupAvatarPreviewsAtom)[groupId] ?? null)
);

/** How often the watcher asks Core about a pending creation. */
export const GROUP_CREATION_POLL_MS = 5_000;
/** Core never knew the transaction for this long after Create: give up. */
export const GROUP_CREATION_UNSEEN_LIMIT_MS = 2 * 60_000;
/** Core knew the transaction, then forgot it for this long: it was dropped. */
export const GROUP_CREATION_DROPPED_LIMIT_MS = 60_000;
/**
 * A failed creation is still asked about this often, for a day after Create:
 * the node Hub reads from may only have been behind (another node picked in
 * the node settings), and then has the block with it later. Core never puts
 * a transaction more than a day old in a block. This assumes the node Hub
 * reads from is less than a day behind the chain: a node further behind may
 * still lack the block after the day, and the entry is no longer asked about.
 */
export const GROUP_CREATION_FAILED_POLL_MS = 60_000;
export const GROUP_CREATION_FAILED_RECHECK_MS = 24 * 60 * 60_000;

export const isFailedCreationStillAsked = (
  entry: GroupCreation,
  now: number
): boolean =>
  entry.status === 'failed' &&
  now - entry.createdAt < GROUP_CREATION_FAILED_RECHECK_MS;

const STORAGE_PREFIX = 'qortalHub.groupCreations.v1:';

export const groupCreationStorageKey = (address: string) =>
  `${STORAGE_PREFIX}${address}`;

export const avatarDataUrl = (avatar: {
  base64: string;
  mimeType: string;
}): string => `data:${avatar.mimeType || 'image/webp'};base64,${avatar.base64}`;

export const creationsForAddress = (
  creations: GroupCreation[],
  address: string | null | undefined
): GroupCreation[] =>
  address
    ? creations.filter((creation) => creation.creatorAddress === address)
    : [];

const groupNameKey = (name: unknown) =>
  String(name ?? '')
    .trim()
    .toLowerCase();

/**
 * The entries the group list shows: still waiting, or failed. One whose name
 * the member list already has is left out: that group is there (group names
 * are unique on Qortal), even when this Hub missed its confirmation.
 */
export const visibleGroupCreations = (
  creations: GroupCreation[],
  address: string | null | undefined,
  memberGroups: unknown[] = []
): GroupCreation[] => {
  const listed = new Set(
    (Array.isArray(memberGroups) ? memberGroups : []).map((group) =>
      groupNameKey((group as { groupName?: unknown })?.groupName)
    )
  );
  return creationsForAddress(creations, address).filter(
    (creation) =>
      (creation.status === 'pending' || creation.status === 'failed') &&
      !listed.has(groupNameKey(creation.groupName))
  );
};

const isGroupCreation = (value: unknown): value is GroupCreation => {
  if (!value || typeof value !== 'object') return false;
  const entry = value as Record<string, unknown>;
  return (
    typeof entry.signature === 'string' &&
    entry.signature.length > 0 &&
    typeof entry.creatorAddress === 'string' &&
    typeof entry.groupName === 'string' &&
    typeof entry.createdAt === 'number' &&
    (entry.status === 'pending' ||
      entry.status === 'confirmed' ||
      entry.status === 'failed')
  );
};

export const loadGroupCreations = (address: string): GroupCreation[] => {
  if (!address || typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(groupCreationStorageKey(address));
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(isGroupCreation)
      .filter((entry) => entry.creatorAddress === address)
      .map((entry) =>
        // A publish cut short by a restart: checked on the node before any
        // new attempt.
        entry.avatar?.status === 'publishing'
          ? {
              ...entry,
              avatar: { ...entry.avatar, interrupted: true, status: 'waiting' },
            }
          : entry
      );
  } catch {
    return [];
  }
};

export const saveGroupCreations = (
  address: string,
  creations: GroupCreation[]
) => {
  if (!address || typeof window === 'undefined') return;
  const key = groupCreationStorageKey(address);
  const own = creationsForAddress(creations, address);
  try {
    if (own.length === 0) {
      window.localStorage.removeItem(key);
      return;
    }
    window.localStorage.setItem(key, JSON.stringify(own));
  } catch {
    // Storage full: keep the entries without their pictures, so a restart
    // still finds the group; only the avatar publish is lost then.
    try {
      window.localStorage.setItem(
        key,
        JSON.stringify(own.map(({ avatar: _avatar, ...rest }) => rest))
      );
    } catch {
      // Nothing more to do: the entries live on in memory.
    }
  }
};

/** Adds or replaces (by signature) an entry. */
export const upsertGroupCreation = (
  creations: GroupCreation[],
  entry: GroupCreation
): GroupCreation[] => {
  const index = creations.findIndex(
    (candidate) => candidate.signature === entry.signature
  );
  if (index === -1) return [entry, ...creations];
  const next = [...creations];
  next[index] = entry;
  return next;
};

export const removeGroupCreation = (
  creations: GroupCreation[],
  signature: string
): GroupCreation[] =>
  creations.filter((candidate) => candidate.signature !== signature);

/** What Core said about a CREATE_GROUP transaction. */
export type CreateGroupTxCheck =
  | { kind: 'confirmed'; groupId: number | null }
  | { kind: 'unconfirmed' }
  | { kind: 'unknown' }
  | { kind: 'unreachable' };

const TRANSACTION_UNKNOWN = 311;

/**
 * Reads `/transactions/signature/<signature>`: an unconfirmed transaction has
 * no `blockHeight`; a confirmed CREATE_GROUP carries the `groupId` Core gave it.
 * `unknown` only for Core's TRANSACTION_UNKNOWN; anything else may be a node
 * that is restarting or unreachable, so the entry waits.
 */
export const readCreateGroupTx = (
  httpStatus: number,
  body: unknown
): CreateGroupTxCheck => {
  const data = (body && typeof body === 'object' ? body : {}) as Record<
    string,
    unknown
  >;
  if (Number(data.error) === TRANSACTION_UNKNOWN) return { kind: 'unknown' };
  if (httpStatus === 404 && data.error != null) return { kind: 'unknown' };
  if (httpStatus < 200 || httpStatus >= 300 || data.error != null) {
    return { kind: 'unreachable' };
  }
  if (typeof data.signature !== 'string') return { kind: 'unreachable' };
  const blockHeight = Number(data.blockHeight);
  if (!Number.isFinite(blockHeight) || blockHeight <= 0) {
    return { kind: 'unconfirmed' };
  }
  const groupId = Number(data.groupId);
  return {
    kind: 'confirmed',
    groupId: Number.isInteger(groupId) && groupId > 0 ? groupId : null,
  };
};

/**
 * The next state of a pending entry after a check. A confirmed transaction
 * without a group id (an older Core) stays pending here; the watcher then
 * looks the group up by name. A failed entry that the node knows again is
 * pending or confirmed again.
 */
export const nextPendingCreation = (
  entry: GroupCreation,
  check: CreateGroupTxCheck,
  now: number
): GroupCreation => {
  if (entry.status === 'failed') {
    return check.kind === 'confirmed' || check.kind === 'unconfirmed'
      ? nextPendingCreation({ ...entry, status: 'pending' }, check, now)
      : entry;
  }
  if (entry.status !== 'pending') return entry;
  switch (check.kind) {
    case 'confirmed':
      return check.groupId
        ? { ...entry, groupId: check.groupId, seenAt: now, status: 'confirmed' }
        : { ...entry, seenAt: now };
    case 'unconfirmed':
      return { ...entry, seenAt: now };
    case 'unknown': {
      const dropped = entry.seenAt
        ? now - entry.seenAt >= GROUP_CREATION_DROPPED_LIMIT_MS
        : now - entry.createdAt >= GROUP_CREATION_UNSEEN_LIMIT_MS;
      return dropped ? { ...entry, status: 'failed' } : entry;
    }
    default:
      return entry;
  }
};

/** Finds the created group in a `/groups/member/<address>` answer. */
export const findCreatedGroup = (
  groups: unknown,
  entry: Pick<GroupCreation, 'groupId' | 'groupName' | 'creatorAddress'>
): Record<string, unknown> | null => {
  const list = Array.isArray(groups)
    ? groups
    : Array.isArray((groups as { groups?: unknown })?.groups)
      ? (groups as { groups: unknown[] }).groups
      : [];
  const wantedName = groupNameKey(entry.groupName);
  for (const candidate of list) {
    if (!candidate || typeof candidate !== 'object') continue;
    const group = candidate as Record<string, unknown>;
    if (entry.groupId) {
      if (Number(group.groupId) === entry.groupId) return group;
      continue;
    }
    if (
      groupNameKey(group.groupName) === wantedName &&
      (group.owner == null || group.owner === entry.creatorAddress)
    ) {
      return group;
    }
  }
  return null;
};

/**
 * The row added to `memberGroupsAtom`: the same fields the group-list
 * websocket sends for a group with no messages, plus what the rail reads.
 */
export const memberGroupForCreation = (
  entry: GroupCreation,
  fromNode?: Record<string, unknown> | null
): Record<string, unknown> => {
  const node = fromNode ?? {};
  return {
    ...node,
    groupId: entry.groupId ?? Number(node.groupId),
    groupName:
      typeof node.groupName === 'string' && node.groupName
        ? node.groupName
        : entry.groupName,
    isOpen: typeof node.isOpen === 'boolean' ? node.isOpen : entry.isOpen,
    owner: typeof node.owner === 'string' ? node.owner : entry.creatorAddress,
  };
};

/** Adds the confirmed group to the member list unless it is there already. */
export const withCreatedGroup = (
  memberGroups: any[],
  group: Record<string, unknown>
): any[] => {
  const groupId = Number(group.groupId);
  const list = Array.isArray(memberGroups) ? memberGroups : [];
  if (list.some((candidate) => Number(candidate?.groupId) === groupId)) {
    return list;
  }
  return [group, ...list];
};
