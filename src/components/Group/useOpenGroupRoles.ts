import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { getBaseApiReact } from '../../App';
import { subscribeToEvent, unsubscribeFromEvent } from '../../utils/events';
import { getGroupMembers } from './groupApi';

/**
 * How often the open group's members and roles are read while they are on
 * screen (its chat or members) and Hub shows.
 */
export const OPEN_GROUP_ROLES_REFRESH_MS = 60_000;
/**
 * Focus, the group list arriving (it comes with every update of the active
 * chats) and the group's chat or members coming back on screen read again
 * only when the last read of the group, answered or failed, is older than
 * this.
 */
export const OPEN_GROUP_ROLES_MIN_GAP_MS = 15_000;
/**
 * After this Hub changed the group's members (made or removed an admin,
 * kicked, banned, accepted a join request, invited, left), Core shows it once
 * the transaction is in a block: the roles are read this often until Core's
 * answer changes, for at most the limit below.
 */
export const OPEN_GROUP_ROLES_FOLLOW_UP_MS = 15_000;
export const OPEN_GROUP_ROLES_FOLLOW_UP_LIMIT_MS = 5 * 60_000;
/** Sent with `{ groupId }` once such a transaction was sent for a group. */
export const GROUP_ROLES_CHANGED_EVENT = 'groupRolesChanged';

export type OpenGroupMember = {
  member: string;
  primaryName?: string;
  joined?: number;
  isAdmin?: boolean;
};

/** Core's `/groups/{groupId}` answer: owner, name, member count. */
export type OpenGroupDetails = {
  owner: string;
  ownerPrimaryName?: string;
  groupId?: number;
  groupName?: string;
  memberCount?: number;
  [key: string]: unknown;
};

export type OpenGroupRoles = {
  groupId: number;
  group: OpenGroupDetails;
  /** Core's member list; `isAdmin` marks the admins (the owner is one). */
  members: OpenGroupMember[];
};

const toGroupId = (value: unknown): number | null => {
  const groupId = Number(value);
  return Number.isSafeInteger(groupId) && groupId > 0 ? groupId : null;
};

const sameRoles = (left: OpenGroupRoles, right: OpenGroupRoles) =>
  left.groupId === right.groupId &&
  JSON.stringify(left.group) === JSON.stringify(right.group) &&
  JSON.stringify(left.members) === JSON.stringify(right.members);

/**
 * How long the group's details may take. Fetch has no time limit of its own:
 * a request Core never answers would hold the read, and every read joining
 * it.
 */
export const OPEN_GROUP_DETAILS_TIMEOUT_MS = 15_000;

/**
 * The group's details. Throws when they can't be read in time or name no
 * owner.
 */
export const readOpenGroupDetails = async (
  groupId: number
): Promise<OpenGroupDetails> => {
  const controller = new AbortController();
  const timer = window.setTimeout(
    () => controller.abort(),
    OPEN_GROUP_DETAILS_TIMEOUT_MS
  );
  try {
    const response = await fetch(`${getBaseApiReact()}/groups/${groupId}`, {
      signal: controller.signal,
    });
    if (!response.ok) {
      throw new Error(`Unable to load group ${groupId}: ${response.status}`);
    }
    const group = await response.json();
    if (typeof group?.owner !== 'string' || !group.owner) {
      throw new Error(`Unable to load the owner of group ${groupId}`);
    }
    return group;
  } finally {
    window.clearTimeout(timer);
  }
};

/**
 * The group's members, with Core's admin flags, and its details. Throws when
 * either can't be read: a failed read is never "no admins".
 */
export const readOpenGroupRoles = async (
  groupId: number,
  details: Promise<OpenGroupDetails> = readOpenGroupDetails(groupId)
): Promise<OpenGroupRoles> => {
  const [memberList, group] = await Promise.all([
    getGroupMembers(groupId),
    details,
  ]);
  if (!Array.isArray(memberList?.members)) {
    throw new Error(`Unable to load the members of group ${groupId}`);
  }
  return {
    groupId,
    group,
    members: (memberList.members as OpenGroupMember[]).filter(
      (member) => typeof member?.member === 'string' && member.member !== ''
    ),
  };
};

export type RefreshOpenGroupRoles = (
  target: unknown,
  options?: {
    /**
     * Only an answer read after this call: a read started earlier (before a
     * change this Hub has just learned of) is dropped, also when it answers
     * later.
     */
    fresh?: boolean;
  }
) => Promise<void>;

/** The admins as Group keeps them: every address, and those with a name. */
export const openGroupAdmins = (roles: OpenGroupRoles) => {
  const admins = roles.members.filter((member) => member.isAdmin === true);
  return {
    addresses: admins.map((member) => member.member),
    both: admins
      .filter((member) => member.primaryName)
      .map((member) => ({
        name: member.primaryName as string,
        address: member.member,
      })),
  };
};

/**
 * The open group's members and roles, read from Core when the group opens,
 * when something asks for them (the members panel opening, Group), and after
 * this Hub changed the group's members. While the group's chat or members
 * are on screen (`shown`) and Hub shows, also every minute, when Hub is shown
 * again, and on focus, the group list arriving or coming back on screen when
 * the last read, answered or failed, is 15 s old or more. A failed read keeps
 * the last answer.
 * `onRead` gets every answer for the open group, also an unchanged one.
 * `groupDetails` is Core's newest answer for the group's details (its owner),
 * also from a read whose member list failed, read while the group stayed
 * open: a group opened again (also after none) has none until Core answers.
 */
export const useOpenGroupRoles = (
  selectedGroupId: unknown,
  {
    onRead,
    shown,
  }: {
    onRead?: (roles: OpenGroupRoles) => void;
    /** The open group's chat or members are on screen. */
    shown: boolean;
  }
) => {
  const groupId = toGroupId(selectedGroupId);
  const [roles, setRoles] = useState<OpenGroupRoles | null>(null);
  const rolesRef = useRef<OpenGroupRoles | null>(null);
  // A visit lasts while one group stays open: the open group changing (also
  // to none) starts a new one, without the last one's details.
  const [details, setDetails] = useState<OpenGroupDetails | null>(null);
  const [detailsGroupId, setDetailsGroupId] = useState(groupId);
  if (detailsGroupId !== groupId) {
    setDetailsGroupId(groupId);
    setDetails(null);
  }
  const visitRef = useRef(0);
  const onReadRef = useRef(onRead);
  onReadRef.current = onRead;
  const shownRef = useRef(shown);
  shownRef.current = shown;
  const groupIdRef = useRef<number | null>(null);
  const inFlightRef = useRef<{
    groupId: number;
    /** The visit that started it: a later visit starts its own read. */
    visit: number;
    promise: Promise<void>;
    sequence: number;
    /** Started in the current turn: it asks Core at the same moment. */
    thisTurn: boolean;
  } | null>(null);
  const sequenceRef = useRef(0);
  // Answers of reads started before this one are dropped: an answer taken,
  // or a fresh read starting, moves it on.
  const firstAcceptedSequenceRef = useRef(0);
  // The same for the group's details, which only a fresh read moves on: they
  // count only in their own visit, and in one visit two reads run at once
  // only after a fresh one started.
  const firstAcceptedDetailsSequenceRef = useRef(0);
  // When a read of the open group last answered or failed.
  const lastReadRef = useRef<{ groupId: number; at: number } | null>(null);

  // Set while the change commits, before a read can finish: an answer for
  // the group shown before is never taken for this one, and a new visit
  // starts.
  useLayoutEffect(() => {
    groupIdRef.current = groupId;
    visitRef.current += 1;
    return () => {
      groupIdRef.current = null;
    };
  }, [groupId]);

  const refresh = useCallback<RefreshOpenGroupRoles>(
    (target, { fresh = false } = {}) => {
      const readGroupId = toGroupId(target);
      if (readGroupId === null || readGroupId !== groupIdRef.current) {
        return Promise.resolve();
      }
      // A read already asking Core for this group in this visit answers this
      // call too. A fresh read takes only one started in this same turn (the
      // group opening asks from more than one place): it asks Core at the
      // same moment.
      const visit = visitRef.current;
      const inFlight = inFlightRef.current;
      if (
        inFlight?.groupId === readGroupId &&
        inFlight.visit === visit &&
        (!fresh || inFlight.thisTurn)
      ) {
        if (fresh) {
          firstAcceptedSequenceRef.current = Math.max(
            firstAcceptedSequenceRef.current,
            inFlight.sequence
          );
        }
        return inFlight.promise;
      }
      const sequence = ++sequenceRef.current;
      if (fresh) {
        firstAcceptedSequenceRef.current = sequence;
        firstAcceptedDetailsSequenceRef.current = sequence;
      }
      // The group's details count as soon as Core gives them, also when the
      // member list fails in the same read: its owner never waits for, or
      // goes with, the member list.
      const groupDetails = readOpenGroupDetails(readGroupId);
      const detailsTaken = groupDetails.then(
        (group) => {
          // Another visit began meanwhile, or a fresh read after this one.
          if (
            visitRef.current !== visit ||
            sequence < firstAcceptedDetailsSequenceRef.current
          ) {
            return;
          }
          // Unchanged details stay the same object.
          setDetails((current) =>
            current && JSON.stringify(current) === JSON.stringify(group)
              ? current
              : group
          );
        },
        // Not read: the last details stay (the roles read reports it).
        () => undefined
      );
      const rolesTaken = readOpenGroupRoles(readGroupId, groupDetails)
        .then((next) => {
          // Another group opened meanwhile, a later read already answered,
          // or a fresh read started after this one.
          if (
            groupIdRef.current !== readGroupId ||
            sequence < firstAcceptedSequenceRef.current
          ) {
            return;
          }
          firstAcceptedSequenceRef.current = sequence;
          lastReadRef.current = { groupId: readGroupId, at: Date.now() };
          const current = rolesRef.current;
          const kept = current && sameRoles(current, next) ? current : next;
          rolesRef.current = kept;
          setRoles(kept);
          onReadRef.current?.(kept);
        })
        .catch((error) => {
          console.error('Failed to read the group members and roles:', error);
          if (groupIdRef.current === readGroupId) {
            lastReadRef.current = { groupId: readGroupId, at: Date.now() };
          }
        });
      // The read ends when both answers are in (the member list can fail
      // first): until then it answers the calls for the group.
      const promise = Promise.all([rolesTaken, detailsTaken])
        .then(() => undefined)
        .finally(() => {
          if (inFlightRef.current?.promise === promise) {
            inFlightRef.current = null;
          }
        });
      const entry = {
        groupId: readGroupId,
        visit,
        promise,
        sequence,
        thisTurn: true,
      };
      inFlightRef.current = entry;
      queueMicrotask(() => {
        entry.thisTurn = false;
      });
      return promise;
    },
    []
  );

  // The group's chat or members are on screen, and Hub shows.
  const isShown = useCallback(
    () => shownRef.current && document.visibilityState !== 'hidden',
    []
  );
  // For focus, the group list and coming back on screen: not again while the
  // last read of the group is recent, also when it failed.
  const refreshUnlessRecent = useCallback(
    (forGroupId: number) => {
      const last = lastReadRef.current;
      if (
        last?.groupId === forGroupId &&
        Date.now() - last.at < OPEN_GROUP_ROLES_MIN_GAP_MS
      ) {
        return;
      }
      void refresh(forGroupId);
    },
    [refresh]
  );

  useEffect(() => {
    if (groupId === null) return;
    let disposed = false;
    let followUpTimer: number | null = null;
    let followUpUntil = 0;
    let followUpFrom = '';
    const answer = () => {
      const current = rolesRef.current;
      return current?.groupId === groupId
        ? JSON.stringify([current.group, current.members])
        : '';
    };
    const followUp = () => {
      followUpTimer = null;
      if (disposed || Date.now() > followUpUntil) return;
      void refresh(groupId).then(() => {
        if (disposed || followUpTimer !== null || answer() !== followUpFrom) {
          return;
        }
        followUpTimer = window.setTimeout(
          followUp,
          OPEN_GROUP_ROLES_FOLLOW_UP_MS
        );
      });
    };
    const onRolesChanged = (event: Event) => {
      if (toGroupId((event as CustomEvent).detail?.groupId) !== groupId) {
        return;
      }
      followUpFrom = answer();
      followUpUntil = Date.now() + OPEN_GROUP_ROLES_FOLLOW_UP_LIMIT_MS;
      if (followUpTimer !== null) window.clearTimeout(followUpTimer);
      followUp();
    };
    const onVisibilityChange = () => {
      if (isShown()) void refresh(groupId);
    };
    const onFocus = () => {
      if (isShown()) refreshUnlessRecent(groupId);
    };
    const onMessage = (event: MessageEvent) => {
      if (
        event.origin === window.location.origin &&
        event.data?.action === 'SET_GROUPS' &&
        isShown()
      ) {
        refreshUnlessRecent(groupId);
      }
    };

    void refresh(groupId);
    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('focus', onFocus);
    window.addEventListener('message', onMessage);
    subscribeToEvent(GROUP_ROLES_CHANGED_EVENT, onRolesChanged);
    return () => {
      disposed = true;
      if (followUpTimer !== null) window.clearTimeout(followUpTimer);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('focus', onFocus);
      window.removeEventListener('message', onMessage);
      unsubscribeFromEvent(GROUP_ROLES_CHANGED_EVENT, onRolesChanged);
    };
  }, [groupId, isShown, refresh, refreshUnlessRecent]);

  // On screen (again): read unless the last answer is recent, then every
  // minute while Hub shows.
  useEffect(() => {
    if (groupId === null || !shown) return;
    if (isShown()) refreshUnlessRecent(groupId);
    const timer = window.setInterval(() => {
      if (isShown()) void refresh(groupId);
    }, OPEN_GROUP_ROLES_REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [groupId, isShown, refresh, refreshUnlessRecent, shown]);

  return {
    roles: roles?.groupId === groupId ? roles : null,
    groupDetails: details,
    refresh,
  };
};
