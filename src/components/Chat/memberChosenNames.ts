import { useCallback, useEffect, useSyncExternalStore } from 'react';
import { useChosenName } from '../../hooks/useAccountNames';
import { checkSentAsName, sentAsNameClaim } from './sentAsName';

/**
 * The name each member of a group last posted there under, so the group's
 * member list can show it with their primary name. A name counts once Core
 * says the member owns it, with the same cached check that shows it on their
 * messages; a later post under the primary name goes back to that. A check
 * Core couldn't answer changes nothing. Kept for this session per signed-in
 * account and group, from the messages the group's chat has loaded.
 */

type LastPost = { at: number; name: string | null };

const lastPosts = new Map<string, Map<string, LastPost>>();
const snapshots = new Map<string, ReadonlyMap<string, string>>();
const listeners = new Set<() => void>();
const NONE: ReadonlyMap<string, string> = new Map();

const groupKey = (account: string, groupId: string | number) =>
  `${account}\u0000${String(groupId)}`;

const hasGroup = (groupId: unknown) =>
  (typeof groupId === 'number' && Number.isFinite(groupId)) ||
  (typeof groupId === 'string' && groupId !== '');

/**
 * Notes a post by `member` at `at` in the group, made under `name` (Core
 * confirmed) or under the primary name (null). An older post changes nothing.
 */
export const noteMemberPost = (
  account: string | null | undefined,
  groupId: string | number | null | undefined,
  member: string,
  at: number,
  name: string | null
) => {
  if (!account || !hasGroup(groupId) || !member || !Number.isFinite(at)) {
    return;
  }
  const key = groupKey(account, groupId as string | number);
  const members = lastPosts.get(key) ?? new Map<string, LastPost>();
  const previous = members.get(member);
  if (previous && previous.at > at) return;
  members.set(member, { at, name });
  lastPosts.set(key, members);
  if ((previous?.name ?? null) === name) return;
  snapshots.delete(key);
  listeners.forEach((listener) => listener());
};

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

const confirmedNames = (key: string): ReadonlyMap<string, string> => {
  const known = snapshots.get(key);
  if (known) return known;
  const members = lastPosts.get(key);
  if (!members) return NONE;
  const names = new Map<string, string>();
  members.forEach(({ name }, member) => {
    if (name) names.set(member, name);
  });
  snapshots.set(key, names);
  return names;
};

type PostedMessage = {
  sender?: unknown;
  timestamp?: unknown;
  reticulumChat?: unknown;
  groupId?: unknown;
  txGroupId?: unknown;
};

/**
 * Whether a loaded message was posted in `groupId`: a Reticulum message by
 * the group of its verified event, a Core message by Core's `txGroupId`. A
 * message without its group doesn't count.
 */
const postedIn = (message: PostedMessage, groupId: string | number) => {
  const posted =
    message.reticulumChat === true ? message.groupId : message.txGroupId;
  return hasGroup(posted) && Number(posted) === Number(groupId);
};

/**
 * Notes, for each sender of `messages` (a group chat's loaded messages), the
 * name of their latest one: the name it was sent as once Core confirms the
 * sender owns it, otherwise the primary name. Only messages posted in
 * `groupId` count: right after a switch the chat still holds the previous
 * group's messages.
 */
export const useNoteMemberPosts = (
  account: string | null | undefined,
  groupId: string | number | null | undefined,
  messages: readonly unknown[] | null | undefined
) => {
  useEffect(() => {
    if (!account || !hasGroup(groupId) || !Array.isArray(messages)) return;
    const latest = new Map<string, { at: number; message: unknown }>();
    for (const message of messages) {
      const posted = (message || {}) as PostedMessage;
      const { sender, timestamp } = posted;
      const at = Number(timestamp);
      if (
        typeof sender !== 'string' ||
        !sender ||
        !Number.isFinite(at) ||
        !postedIn(posted, groupId as string | number)
      ) {
        continue;
      }
      const known = latest.get(sender);
      if (!known || at >= known.at) latest.set(sender, { at, message });
    }
    latest.forEach(({ at, message }, sender) => {
      const claim = sentAsNameClaim(message);
      if (!claim || claim.sender !== sender) {
        noteMemberPost(account, groupId, sender, at, null);
        return;
      }
      void checkSentAsName(claim).then((name) => {
        // Core couldn't say: keep what an earlier check found.
        if (name !== undefined) {
          noteMemberPost(account, groupId, sender, at, name);
        }
      });
    });
  }, [account, groupId, messages]);
};

/**
 * For the group's member list: the name a member uses, when it isn't their
 * primary name and is known. For the signed-in account it is the name chosen
 * in the account panel; for others the name of their latest post here, once
 * Core confirmed it. Null shows the primary name alone.
 */
export const useMemberChosenName = (
  account: string | null | undefined,
  groupId: string | number | null | undefined
) => {
  const key =
    account && hasGroup(groupId)
      ? groupKey(account, groupId as string | number)
      : '';
  const confirmed = useSyncExternalStore(
    subscribe,
    () => (key ? confirmedNames(key) : NONE),
    () => NONE
  );
  const ownChoice = useChosenName(account);
  return useCallback(
    (
      member: string | null | undefined,
      primaryName: string | null | undefined
    ): string | null => {
      if (!member) return null;
      const chosen =
        account && member === account ? ownChoice : confirmed.get(member);
      const primary = typeof primaryName === 'string' ? primaryName.trim() : '';
      return chosen &&
        primary &&
        chosen.toLocaleLowerCase() !== primary.toLocaleLowerCase()
        ? chosen
        : null;
    },
    [account, confirmed, ownChoice]
  );
};

/** For tests: forgets the posts noted. */
export const resetMemberChosenNames = () => {
  lastPosts.clear();
  snapshots.clear();
};
