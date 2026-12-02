/**
 * Who a group's channels and categories are for, and how their positions are
 * numbered (docs/qchat-encryption.md, "Admins only").
 *
 * A channel is for admins only when only admins read it. A category is for
 * admins only when every channel in it is (or it holds none yet) and the
 * group has an admin key file: its settings are then sealed with the admin
 * key, so members' Hubs never open its name.
 *
 * Positions: in a group that encrypts, what members read is numbered among
 * itself (0, 1, 2, … with no number left over for a hidden channel or
 * category), and what only admins read keeps its place in the whole list as
 * admins see it. `orderByAudience` puts the two back together for admins.
 * Lists numbered the older way, every item counted, come out in the same
 * order as before.
 *
 * Pure: the caller passes what it knows of the channels and the admin key.
 */
import { isGroupSystemChannel } from './groupE2eScope';

export type AudienceChannel = {
  channelId?: string | null;
  categoryId?: string | null;
  readMode?: string | null;
};

type Positioned = { position?: number | null; name?: string | null };

/** Whether only admins read this channel (the built-in channels never). */
export function isAdminsOnlyChannel(
  channel: AudienceChannel | null | undefined
): boolean {
  return (
    !!channel &&
    channel.readMode === 'admins' &&
    !isGroupSystemChannel(channel.channelId)
  );
}

/**
 * Whether a category is for admins only: an admin key file exists, and every
 * channel in it is admins only, or it holds none yet (members never see an
 * empty category). Without an admin key file nothing is sealed for admins,
 * so it stays the group's.
 */
export function isAdminsOnlyCategory(input: {
  channelsInCategory: readonly AudienceChannel[];
  adminKeyFileExists: boolean;
}): boolean {
  if (input?.adminKeyFileExists !== true) return false;
  const channels = Array.isArray(input.channelsInCategory)
    ? input.channelsInCategory
    : [];
  return channels.every(isAdminsOnlyChannel);
}

const positionOf = (item: Positioned | null | undefined): number => {
  const value = Number(item?.position);
  return Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0;
};

const byPositionThenName = (a: Positioned, b: Positioned) =>
  positionOf(a) - positionOf(b) ||
  String(a?.name ?? '').localeCompare(String(b?.name ?? ''));

/**
 * The order admins see: what members read in its own order, and each
 * admins-only item put back at its place in the whole list (its position),
 * or before the first members' item numbered above it (lists numbered the
 * older way, with gaps).
 */
export function orderByAudience<T extends Positioned>(
  items: readonly T[],
  adminsOnly: (item: T) => boolean
): T[] {
  const list = Array.isArray(items) ? items : [];
  const members = list.filter((item) => !adminsOnly(item));
  const admins = list.filter((item) => adminsOnly(item));
  members.sort(byPositionThenName);
  admins.sort(byPositionThenName);
  const ordered: T[] = [];
  let next = 0;
  for (const admin of admins) {
    const at = positionOf(admin);
    while (
      next < members.length &&
      ordered.length < at &&
      positionOf(members[next]) <= at
    ) {
      ordered.push(members[next]);
      next += 1;
    }
    ordered.push(admin);
  }
  while (next < members.length) {
    ordered.push(members[next]);
    next += 1;
  }
  return ordered;
}

/**
 * The positions for a list in the order admins see it. Per audience (a group
 * that encrypts): what members read is numbered among itself, admins-only
 * items by their place in the whole list. Otherwise every item by its place.
 */
export function positionsByAudience<T>(
  ordered: readonly T[],
  adminsOnly: (item: T) => boolean,
  perAudience: boolean
): number[] {
  const list = Array.isArray(ordered) ? ordered : [];
  let members = 0;
  return list.map((item, index) => {
    if (!perAudience || adminsOnly(item)) return index;
    const position = members;
    members += 1;
    return position;
  });
}

/** A new item's position at the end of a list in the order admins see it. */
export function positionAtEnd<T>(
  ordered: readonly T[],
  adminsOnly: (item: T) => boolean,
  newIsAdminsOnly: boolean,
  perAudience: boolean
): number {
  const list = Array.isArray(ordered) ? ordered : [];
  if (!perAudience || newIsAdminsOnly) return list.length;
  return list.filter((item) => !adminsOnly(item)).length;
}
