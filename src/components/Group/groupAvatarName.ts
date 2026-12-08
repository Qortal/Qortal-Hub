/**
 * Whose QDN picture is a group's avatar.
 *
 * A group's avatar is the THUMBNAIL `qortal_group_avatar_<groupId>`. Any
 * registered name can publish that identifier, so Hub shows only the one its
 * rule names:
 *
 * - a group whose owner has a name: the picture under the owner's primary
 *   name, as always;
 * - a group owned by the null account (it has no name and can't publish; its
 *   admins run the group): the newest picture published under a name a
 *   current admin owns. When an admin stops being one, their picture stops
 *   counting and the one before it shows again.
 *
 * This module only reads Core; `useGroupAvatarNames` keeps the answers.
 */
import { nodePathSegment } from '../../utils/nodeEndpointPath';

/** Core's null account: it signs nothing, so its groups are run by admins. */
export const NULL_OWNER_ADDRESS = 'QdSnUy6sUiEnaN87dWmE92g1uQjrvPgrWG';

const IDENTIFIER_PREFIX = 'qortal_group_avatar_';

/** How long one search of every group's pictures is reused, per node. */
export const GROUP_AVATAR_INDEX_TTL_MS = 10 * 60_000;
/**
 * Pictures under a name that isn't an admin's primary name are looked up (who
 * owns the name) for the newest this many only, so many copies from other
 * names cost a bounded number of requests. Primary names cost none and are
 * all checked.
 */
export const GROUP_AVATAR_MAX_NAME_LOOKUPS = 20;
const REQUEST_TIMEOUT_MS = 15_000;

export type GroupAvatarCandidate = {
  name: string;
  /** The publish time Core gives (its updated time, else created). */
  publishedAt: number;
};

export const groupAvatarIdentifier = (groupId: number | string) =>
  `${IDENTIFIER_PREFIX}${groupId}`;

export const isNullOwner = (owner: unknown): boolean =>
  typeof owner === 'string' && owner.trim() === NULL_OWNER_ADDRESS;

/**
 * Whether an account may set a group's avatar as an admin: only for a group
 * owned by the null account, and only while the account is one of its admins.
 * (An owner with a name sets it through Update group.)
 */
export const mayAdminSetGroupAvatar = (owner: unknown, myRole: unknown) =>
  isNullOwner(owner) && myRole === 'admin';

const normalizeGroupId = (groupId: unknown): string | null => {
  const id = Number(groupId);
  return Number.isSafeInteger(id) && id > 0 ? String(id) : null;
};

/**
 * Where the picture `name` published for a group is on the node, each part
 * encoded: `/arbitrary/THUMBNAIL/<name>/qortal_group_avatar_<groupId>`, with
 * `async=true`. Null without a name or a group id, and for a name that can't
 * be a path part ("." or "..").
 */
export const groupAvatarPath = (
  name: unknown,
  groupId: unknown
): string | null => {
  const id = normalizeGroupId(groupId);
  if (!id || typeof name !== 'string' || !name) return null;
  try {
    return `/arbitrary/THUMBNAIL/${nodePathSegment(name)}/${groupAvatarIdentifier(id)}?async=true`;
  } catch {
    return null;
  }
};

/** `groupAvatarPath` on the node at `base`; null when there is no path. */
export const groupAvatarUrl = (
  base: string,
  name: unknown,
  groupId: unknown
): string | null => {
  const path = groupAvatarPath(name, groupId);
  return path ? `${base}${path}` : null;
};

const getJson = async (
  url: string,
  { notFoundIsNull = false }: { notFoundIsNull?: boolean } = {}
) => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(url, { signal: controller.signal });
    if (notFoundIsNull && response.status === 404) return null;
    if (!response.ok) {
      throw new Error(`Core answered ${response.status} for ${url}`);
    }
    return await response.json();
  } finally {
    clearTimeout(timer);
  }
};

type GroupAvatarIndex = Map<string, GroupAvatarCandidate[]>;

let index: { base: string; at: number; byGroup: GroupAvatarIndex } | null =
  null;
let indexRequest: { base: string; promise: Promise<GroupAvatarIndex> } | null =
  null;

/** Every group's pictures from one search, newest first per group. */
const readIndex = async (base: string): Promise<GroupAvatarIndex> => {
  const params = new URLSearchParams({
    mode: 'ALL',
    service: 'THUMBNAIL',
    identifier: IDENTIFIER_PREFIX,
    prefix: 'true',
    limit: '0',
    includemetadata: 'false',
    excludeblocked: 'true',
  });
  const rows = await getJson(`${base}/arbitrary/resources/search?${params}`);
  if (!Array.isArray(rows)) throw new Error('Unexpected search answer');
  const byGroup: GroupAvatarIndex = new Map();
  for (const row of rows) {
    const identifier = row?.identifier;
    const name = typeof row?.name === 'string' ? row.name.trim() : '';
    if (!name || typeof identifier !== 'string') continue;
    if (!identifier.startsWith(IDENTIFIER_PREFIX)) continue;
    const groupId = normalizeGroupId(
      identifier.slice(IDENTIFIER_PREFIX.length)
    );
    // Only the exact identifier: Core's search also matches longer ones.
    if (!groupId || identifier !== groupAvatarIdentifier(groupId)) continue;
    const publishedAt = Number(row?.updated ?? row?.created) || 0;
    const list = byGroup.get(groupId) ?? [];
    list.push({ name, publishedAt });
    byGroup.set(groupId, list);
  }
  for (const list of byGroup.values()) {
    list.sort((left, right) => right.publishedAt - left.publishedAt);
  }
  return byGroup;
};

/** Puts a name first in a group's list, as its newest picture. */
const putFirst = (byGroup: GroupAvatarIndex, groupId: string, name: string) => {
  const others = (byGroup.get(groupId) ?? []).filter(
    (candidate) => candidate.name !== name
  );
  // First in the list, whatever this PC's clock says against Core's times.
  const publishedAt = Math.max(Date.now(), (others[0]?.publishedAt ?? 0) + 1);
  byGroup.set(groupId, [{ name, publishedAt }, ...others]);
};

/**
 * This Hub's own publishes, per node and group, for as long as a search is
 * kept: a search that was on its way when one was made doesn't hold it yet.
 */
const ownPublishes = new Map<
  string,
  Map<string, { name: string; at: number }>
>();

/** Drops the publishes a new search holds by now. */
const pruneOwnPublishes = (base: string) => {
  const own = ownPublishes.get(base);
  if (!own) return;
  const now = Date.now();
  for (const [groupId, publish] of own) {
    if (now - publish.at >= GROUP_AVATAR_INDEX_TTL_MS) own.delete(groupId);
  }
  if (!own.size) ownPublishes.delete(base);
};

const withOwnPublishes = (base: string, byGroup: GroupAvatarIndex) => {
  pruneOwnPublishes(base);
  for (const [groupId, publish] of ownPublishes.get(base) ?? []) {
    putFirst(byGroup, groupId, publish.name);
  }
  return byGroup;
};

const getIndex = (base: string): Promise<GroupAvatarIndex> => {
  if (
    index &&
    index.base === base &&
    Date.now() - index.at < GROUP_AVATAR_INDEX_TTL_MS
  ) {
    return Promise.resolve(index.byGroup);
  }
  if (indexRequest?.base === base) return indexRequest.promise;
  const promise = readIndex(base).then(
    (read) => {
      const byGroup = withOwnPublishes(base, read);
      if (indexRequest?.promise === promise) {
        index = { base, at: Date.now(), byGroup };
        indexRequest = null;
      }
      return byGroup;
    },
    (error) => {
      // A failed search is never kept as "no pictures".
      if (indexRequest?.promise === promise) indexRequest = null;
      throw error;
    }
  );
  indexRequest = { base, promise };
  return promise;
};

const resolving = new Map<string, Promise<string>>();

const readAdminAvatarName = async (
  groupId: string,
  base: string
): Promise<string> => {
  const candidates = (await getIndex(base)).get(groupId) ?? [];
  if (!candidates.length) return '';

  const admins = await getJson(
    `${base}/groups/members/${groupId}?onlyAdmins=true&limit=0`
  );
  if (!Array.isArray(admins?.members)) {
    throw new Error('Unexpected admin list');
  }
  const adminAddresses = new Set<string>();
  const adminPrimaryNames = new Set<string>();
  for (const member of admins.members) {
    if (member?.isAdmin === false || typeof member?.member !== 'string') {
      continue;
    }
    adminAddresses.add(member.member);
    if (typeof member.primaryName === 'string' && member.primaryName.trim()) {
      adminPrimaryNames.add(member.primaryName.trim());
    }
  }
  adminAddresses.delete(NULL_OWNER_ADDRESS);
  if (!adminAddresses.size) return '';

  let lookups = 0;
  for (const candidate of candidates) {
    if (adminPrimaryNames.has(candidate.name)) return candidate.name;
    // An admin may publish under another of their names.
    if (lookups >= GROUP_AVATAR_MAX_NAME_LOOKUPS) continue;
    let segment: string;
    try {
      segment = nodePathSegment(candidate.name);
    } catch {
      continue;
    }
    lookups += 1;
    const nameInfo = await getJson(`${base}/names/${segment}`, {
      notFoundIsNull: true,
    });
    if (nameInfo && adminAddresses.has(nameInfo.owner)) return candidate.name;
  }
  return '';
};

/**
 * The name whose picture is the avatar of a group owned by the null account:
 * '' when no current admin published one. Rejects when Core couldn't be read,
 * so a failure is never taken for "no picture".
 */
export const resolveAdminGroupAvatarName = (
  groupId: number | string,
  base: string
): Promise<string> => {
  const id = normalizeGroupId(groupId);
  if (!id) return Promise.resolve('');
  const key = `${base}|${id}`;
  const running = resolving.get(key);
  if (running) return running;
  const promise = readAdminAvatarName(id, base).finally(() => {
    if (resolving.get(key) === promise) resolving.delete(key);
  });
  resolving.set(key, promise);
  return promise;
};

/** Adds this Hub's own new picture, so the search kept here includes it. */
export const noteGroupAvatarPublished = (
  groupId: number | string,
  name: string,
  base: string
) => {
  const id = normalizeGroupId(groupId);
  const trimmed = typeof name === 'string' ? name.trim() : '';
  if (!id || !trimmed) return;
  pruneOwnPublishes(base);
  const own = ownPublishes.get(base) ?? new Map();
  own.set(id, { name: trimmed, at: Date.now() });
  ownPublishes.set(base, own);
  if (index && index.base === base) putFirst(index.byGroup, id, trimmed);
};

/** Forgets the searches kept here (sign-out, tests). */
export const forgetGroupAvatarSearches = () => {
  index = null;
  indexRequest = null;
  resolving.clear();
  ownPublishes.clear();
};
