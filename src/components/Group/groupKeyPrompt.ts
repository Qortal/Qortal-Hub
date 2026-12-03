import type { GroupKeyPromptHold } from '../../atoms/groupE2eKeys';
import type { GroupKeyStateInfo } from './groupE2eKeyLoader';
import type { GroupKeyScope } from './groupKeyUnion';

/**
 * When an admin is asked to update a group's key (`g`) or admin key (`a`).
 *
 * The newest key lists the addresses it was sealed for (`recipients`), so any
 * admin's Hub compares them with Core's member (or admin) list as sets. A key
 * from an older Hub lists none: then the file's sealed-for count is compared
 * with Core's count, and a member who joined after the file was published
 * counts as waiting. Only an admin the newest file covers can add a key (it
 * holds the keys to carry over), or one that holds every key of a newer file
 * no current admin publishes any more; any other admin it doesn't cover is
 * asked to ask another admin. While a former admin's kept key withholds chat's
 * sending key, only admins whose Hub kept that file are asked (others don't
 * know of it, so where no current admin's Hub kept it nobody is asked); any
 * current admin's key new to this Hub ends the wait. In a group this PC records
 * as encrypting where every search found no group key file, any admin is
 * asked to make the first one: where sealed events wait for a key,
 * it is the way out.
 * A notice about a newer key holds the prompt back while that key spreads.
 */

export type GroupKeyPromptReason =
  /** Members Core lists that the newest group key wasn't sealed for. */
  | 'members_waiting'
  /** The newest group key was sealed for someone no longer a member. */
  | 'someone_left'
  /** Admins Core lists that the newest admin key wasn't sealed for. */
  | 'admins_waiting'
  /** The newest admin key was sealed for someone no longer an admin. */
  | 'admin_removed'
  /**
   * The newest key known is in a file no current admin publishes any more
   * (its publisher was demoted or left, or their name changed): a current
   * admin must publish a new key.
   */
  | 'newest_key_not_current'
  /**
   * This PC records the group as encrypting, and every search succeeded and
   * found no group key: an admin makes the first one.
   */
  | 'no_key_yet';

export type GroupKeyPrompt =
  | { action: 'publish'; reasons: GroupKeyPromptReason[] }
  /** The newest key file doesn't cover this admin: another admin must. */
  | { action: 'ask' };

/** What Core says about the group now. */
export type GroupKeyPromptCore = {
  members: string[];
  /** The latest `joined` time among the members (ms), when known. */
  latestJoined?: number;
  admins: string[];
};

const difference = (from: string[], minus: string[]) => {
  const other = new Set(minus);
  return from.filter((item) => !other.has(item));
};

/**
 * Whether a hold still runs: its time hasn't ended, and the list's key is
 * still below the number it waits for. The publish button reads it too.
 */
export const holdActive = (
  hold: GroupKeyPromptHold | undefined,
  info: GroupKeyStateInfo,
  now: number
) =>
  !!hold &&
  hold.until > now &&
  (info.currentKeyNumber ?? info.keyNumber ?? 0) < hold.keyNumber;

/** Whether the list was compared and found to name someone it shouldn't. */
const adminRemoved = (
  admin: GroupKeyStateInfo | undefined,
  core: GroupKeyPromptCore
) => {
  if (admin?.state !== 'covered') return false;
  if (admin.recipients?.length)
    return difference(admin.recipients, core.admins).length > 0;
  return (
    typeof admin.memberCount === 'number' &&
    admin.memberCount > new Set(core.admins).size
  );
};

/**
 * The prompt for one key list, or null. `group` and `admin` are the group's
 * two key states; `core` is Core's lists; `hold` this list's hold, if any;
 * `adminRemovalGroupAt` the group key's newest file time when its half was
 * first asked for because an admin was removed (remembered by the caller).
 */
export function groupKeyPromptFor({
  scope,
  group,
  admin,
  core,
  hold,
  adminRemovalGroupAt,
  now,
}: {
  scope: GroupKeyScope;
  group?: GroupKeyStateInfo;
  admin?: GroupKeyStateInfo;
  core: GroupKeyPromptCore | null;
  hold?: GroupKeyPromptHold;
  adminRemovalGroupAt?: number;
  now: number;
}): GroupKeyPrompt | null {
  const info = scope === 'a' ? admin : group;
  if (!info || !core) return null;
  if (holdActive(hold, info, now)) return null;

  // A group that encrypts and has no group key at all: shown only after a
  // search that succeeded (a failed one is "couldn't check", never this).
  // The admin key isn't asked for here (see below).
  if (
    scope === 'g' &&
    info.marked === true &&
    ((info.state === 'error' && info.errorReason === 'no_file') ||
      info.state === 'no_key')
  )
    return { action: 'publish', reasons: ['no_key_yet'] };

  if (info.state === 'not_covered')
    // A newer kept file holds every key this admin needs to carry over.
    return info.newerKeptFile === true
      ? { action: 'publish', reasons: ['newest_key_not_current'] }
      : { action: 'ask' };
  // No admin key yet: it is made where it is needed (an admin-only channel or
  // message), not asked for here.
  if (info.state !== 'covered') return null;

  const reasons: GroupKeyPromptReason[] = [];
  // The newest key known is held only by a file no current admin publishes
  // (its publisher was demoted or left, or their name changed or was sold),
  // and chat waits for a current admin's new key (the loader's
  // `sendingKeyWithheld`). Once any current admin's newer key ended that
  // wait, whatever its number, nothing more is asked for here.
  if (info.sendingKeyWithheld === 'newest_key_not_current')
    reasons.push('newest_key_not_current');
  const expected = scope === 'a' ? core.admins : core.members;
  if (info.recipients?.length) {
    if (difference(expected, info.recipients).length > 0)
      reasons.push(scope === 'a' ? 'admins_waiting' : 'members_waiting');
    if (
      difference(info.recipients, expected).length > 0 &&
      !reasons.includes(scope === 'a' ? 'admin_removed' : 'someone_left')
    )
      reasons.push(scope === 'a' ? 'admin_removed' : 'someone_left');
  } else {
    // A key from an older Hub: its sealed-for count, and late joiners.
    const count = new Set(expected).size;
    if (typeof info.memberCount === 'number' && info.memberCount !== count) {
      const reason: GroupKeyPromptReason =
        info.memberCount < count
          ? scope === 'a'
            ? 'admins_waiting'
            : 'members_waiting'
          : scope === 'a'
            ? 'admin_removed'
            : 'someone_left';
      if (!reasons.includes(reason)) reasons.push(reason);
    }
    if (
      scope === 'g' &&
      typeof core.latestJoined === 'number' &&
      typeof info.newestPublishedAt === 'number' &&
      core.latestJoined > info.newestPublishedAt &&
      !reasons.includes('members_waiting')
    )
      reasons.push('members_waiting');
  }
  // An admin demoted or removed may hold the admin key and may have sealed
  // the group key they added for anyone: both keys are updated. The group
  // key's half ends once its file is newer than the admin key's and, once
  // asked for, than it was then: an admin key updated first no longer lists
  // the removed admin, and doesn't end it.
  const groupPublishedAt = info.newestPublishedAt ?? 0;
  if (
    scope === 'g' &&
    ((adminRemoved(admin, core) &&
      groupPublishedAt <= (admin?.newestPublishedAt ?? 0)) ||
      (typeof adminRemovalGroupAt === 'number' &&
        groupPublishedAt <= adminRemovalGroupAt)) &&
    !reasons.includes('admin_removed')
  )
    reasons.push('admin_removed');

  return reasons.length > 0 ? { action: 'publish', reasons } : null;
}
