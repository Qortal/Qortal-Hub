import { useRef } from 'react';
import { useAtomValue } from 'jotai';
import {
  memberGroupsAtom,
  memberGroupsLoadedAddressAtom,
} from '../../atoms/global';

/**
 * Whether the signed-in account is in a group, from the account's group list
 * (Core's, as Group.tsx loads it): `unknown` until the whole list is loaded
 * for this account.
 */
export type GroupMembershipState = 'member' | 'not_member' | 'unknown';

export function groupMembershipState(input: {
  memberGroups: unknown;
  /** The address whose whole group list is loaded (memberGroupsLoadedAddressAtom). */
  loadedAddress: string;
  account: string;
  groupId: number;
}): GroupMembershipState {
  const account = typeof input?.account === 'string' ? input.account : '';
  const groupId = Number(input?.groupId);
  if (!account || !Number.isSafeInteger(groupId) || groupId <= 0)
    return 'unknown';
  if (input.loadedAddress !== account || !Array.isArray(input.memberGroups))
    return 'unknown';
  return input.memberGroups.some((group) => Number(group?.groupId) === groupId)
    ? 'member'
    : 'not_member';
}

/**
 * Whether a group this view showed the account in has since left the
 * account's group list (a kick, a ban, or leaving on another device) while
 * its chat is still open. Main refuses to send or mark read there, so the
 * chat says so instead of offering either. A group the list hasn't shown
 * the account in yet (just joined, the list not read again) never counts.
 */
export function useNoLongerGroupMember(
  groupId: number,
  account: string
): boolean {
  const memberGroups = useAtomValue(memberGroupsAtom);
  const loadedAddress = useAtomValue(memberGroupsLoadedAddressAtom);
  const shownAsMember = useRef(new Set<string>());
  const state = groupMembershipState({
    memberGroups,
    loadedAddress,
    account,
    groupId,
  });
  const key = `${account}:${Number(groupId)}`;
  if (state === 'member') shownAsMember.current.add(key);
  return state === 'not_member' && shownAsMember.current.has(key);
}
