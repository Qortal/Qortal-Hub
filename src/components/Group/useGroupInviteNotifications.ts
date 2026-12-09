import { useEffect, useRef } from 'react';
import { useSetAtom } from 'jotai';
import { paymentNotificationsAtom } from '../../atoms/global';
import { fireOsNotificationPayment } from '../../background/background';
import i18n, { supportedLanguages } from '../../i18n/i18n';
import {
  captureNotificationSession,
  isNotificationSessionCurrent,
} from '../../utils/notificationSession';
import {
  getGlobalNotificationSettings,
  getNotificationDeliveryMethod,
} from '../../utils/qChatNotificationSettings';
import {
  GROUP_INVITE_SEARCH_MAX_PAGES,
  GROUP_INVITE_SEARCH_PAGE,
  freshOpenInvites,
  inviteThatMadeMember,
  openInviteKey,
  parseMemberGroupIds,
  parseOpenGroupInvites,
  readSeenGroupInvites,
  toldOpenInvites,
  writeSeenGroupInvites,
  type OpenGroupInvite,
  type SeenGroupInvites,
} from '../../utils/groupInviteNotifications';
import { isHubBeingViewed } from '../../utils/reticulumDmNotifications';
import LogoSelected from '../../assets/svgs/LogoSelected.svg';
import qortPng from '../../assets/qort.png';
import { displayName, groupNameFromCore, readCore } from './groupAccessCore';

/** How often an account's Hub reads the invites sent to it. */
export const GROUP_INVITE_POLL_INTERVAL_MS = 3 * 60_000;
/** Coming back to Hub reads them again, at most this often. */
export const GROUP_INVITE_FOCUS_MIN_GAP_MS = 30_000;
const NOTIFICATION_AGE_MS = 3 * 24 * 60 * 60 * 1000;

/**
 * `invite`: the invite waits for the account to join. `accepted`: the invite
 * answered the account's own request to join, so it is a member now.
 */
type InviteKind = 'invite' | 'accepted';

type InviteNotice = {
  kind: InviteKind;
  groupId: number;
  groupName: string;
  /** The admin who sent it: name, else address. */
  name: string;
};

/** One bell entry per group: a newer invite to the same group replaces it. */
const inviteNotificationId = (groupId: number) => `group-invite-${groupId}`;

const isInviteNotification = (notification: any): boolean =>
  notification?.data?.qChatGroupInvite === true ||
  notification?.data?.qChatJoinAccepted === true;

function noticeText(notice: InviteNotice, lng?: string): string {
  return i18n.t(
    notice.kind === 'invite'
      ? 'group:access_requests.invited_you'
      : 'group:access_requests.accepted_your_request',
    {
      group: notice.groupName,
      name: notice.name,
      ...(lng ? { lng } : {}),
    }
  );
}

function noticeMessages(notice: InviteNotice): Record<string, string> {
  const message: Record<string, string> = {};
  for (const lng of Object.keys(supportedLanguages)) {
    message[lng] = noticeText(notice, lng);
  }
  return message;
}

/**
 * Tells an account about the group invites sent to it.
 *
 * Read from Core every few minutes and when Hub comes to the front, and
 * compared with what the account was already told about:
 * - its open invites: a new one says "X invited you to join G" (a click opens
 *   Hub's invites, where it is taken up). An invite that needs the group's
 *   approval shows once approved; one that ran out shows nothing. On the
 *   account's first read on this device its open invites go in the bell
 *   without a pop-up: they still wait to be taken up. The bell keeps its
 *   entries only while Hub runs, so after a restart (or the next sign-in)
 *   the open invites already told about go back in it once, without a
 *   pop-up and dated when they were first told.
 * - its groups: where the account had asked to join, an admin's invite makes
 *   it a member at once and leaves no open invite. A group it newly shows in
 *   says "X accepted your request to join G" (a click opens the group) when
 *   the invite's time is the account's join time there; a group it joined
 *   itself, or made, says nothing.
 * Nothing depends on the admin's Hub. Every step is tied to the account that
 * started it: after a sign-out or a switch, nothing it found is shown or
 * recorded; what Core couldn't answer is read again next time.
 */
export function useGroupInviteNotifications(myAddress: string | undefined) {
  const setNotifications = useSetAtom(paymentNotificationsAtom);
  const addressRef = useRef(myAddress);
  addressRef.current = myAddress;

  useEffect(() => {
    if (!myAddress) return;
    const address = myAddress;
    const session = captureNotificationSession();
    let disposed = false;
    let seen: SeenGroupInvites | null = readSeenGroupInvites(address);
    let inFlight = false;
    let pollAgain = false;
    let lastPollAt = 0;
    // The open invites already told about are put back in the bell once.
    let restored = false;
    const alive = () =>
      !disposed &&
      addressRef.current === address &&
      isNotificationSessionCurrent(session);

    /** The time the entry is dated with, or undefined when not shown. */
    const present = async (
      notice: InviteNotice,
      popUp: boolean,
      toldAt?: number
    ): Promise<number | undefined> => {
      const [deliveryMethod, globalSettings] = await Promise.all([
        getNotificationDeliveryMethod().catch(() => 'native' as const),
        getGlobalNotificationSettings().catch(() => null),
      ]);
      if (!alive()) return undefined;
      const notificationId = inviteNotificationId(notice.groupId);
      const now = Date.now();
      // An invite put back after a restart keeps the time it was first told,
      // so it is unread only if the bell wasn't opened since.
      const created = toldAt ?? now;
      const flag =
        notice.kind === 'invite'
          ? { qChatGroupInvite: true }
          : { qChatJoinAccepted: true };
      const event =
        notice.kind === 'invite' ? 'GROUP_INVITE' : 'GROUP_JOIN_ACCEPTED';
      setNotifications((previous) =>
        [
          {
            appName: 'Q-Chat',
            appService: 'INTERNAL',
            event,
            notificationId,
            image: LogoSelected,
            message: noticeMessages(notice),
            timestamp: created,
            data: {
              created,
              groupId: notice.groupId,
              groupName: notice.groupName,
              identifier: notificationId,
              ...flag,
            },
          },
          ...previous.filter(
            (item) =>
              !(
                isInviteNotification(item) &&
                item?.notificationId === notificationId
              )
          ),
        ].filter((item) => {
          const created = item?.data?.created ?? item?.timestamp;
          return created == null || created >= now - NOTIFICATION_AGE_MS;
        })
      );
      // Q-Chat's pop-ups set to none: the bell entry only.
      if (!popUp || globalSettings?.pushLevel === 'none') return created;
      if (isHubBeingViewed()) return created;
      // Positional, as for join requests: no group context or event id, then
      // the queue key, then the session captured when this account's work
      // started, so a switch meanwhile drops it.
      void fireOsNotificationPayment(
        { appName: 'Q-Chat', appService: 'INTERNAL', event },
        i18n.t(
          notice.kind === 'invite'
            ? 'group:access_requests.invite_title'
            : 'group:access_requests.request_accepted_title'
        ),
        noticeText(notice),
        qortPng,
        undefined,
        notice.kind === 'invite'
          ? { openInvites: true, ...flag }
          : { from: notice.groupId, ...flag },
        deliveryMethod,
        undefined,
        undefined,
        notificationId,
        session
      );
      return created;
    };

    const record = (next: SeenGroupInvites) => {
      seen = next;
      writeSeenGroupInvites(address, next);
    };

    const tell = async (
      kind: InviteKind,
      groupId: number,
      inviter: string,
      popUp = true,
      toldAt?: number
    ): Promise<number | undefined> => {
      const [groupName, name] = await Promise.all([
        groupNameFromCore(groupId),
        displayName(inviter),
      ]);
      if (!alive()) return undefined;
      return present({ kind, groupId, groupName, name }, popUp, toldAt);
    };

    /**
     * Who made the account a member of a group it newly shows in: the admin
     * whose invite did (its time is the member's join time), null when no
     * invite did (the account joined, or made the group), undefined when Core
     * couldn't say (read again next time).
     */
    const inviterThatMadeMember = async (
      groupId: number
    ): Promise<string | null | undefined> => {
      const data = await readCore(`/groups/members/${groupId}?limit=0`).catch(
        () => undefined
      );
      const members = (data as { members?: unknown })?.members;
      if (!Array.isArray(members)) return undefined;
      const me = members.find(
        (member) => (member as { member?: unknown })?.member === address
      ) as { joined?: unknown } | undefined;
      const joined = Number(me?.joined);
      if (!Number.isFinite(joined)) return null;
      // Newest first, back to the join: the account's own invites to others
      // are in the same list.
      for (let page = 0; page < GROUP_INVITE_SEARCH_MAX_PAGES; page += 1) {
        const found = inviteThatMadeMember(
          await readCore(
            `/transactions/search?txType=GROUP_INVITE&address=${encodeURIComponent(
              address
            )}&confirmationStatus=CONFIRMED&limit=${GROUP_INVITE_SEARCH_PAGE}&offset=${
              page * GROUP_INVITE_SEARCH_PAGE
            }&reverse=true`
          ).catch(() => undefined),
          address,
          groupId,
          joined
        );
        if (!alive() || !found) return undefined;
        if (found.inviter) return found.inviter;
        if (found.done) return null;
      }
      return null;
    };

    const poll = async () => {
      if (inFlight) {
        pollAgain = true;
        return;
      }
      inFlight = true;
      lastPollAt = Date.now();
      try {
        const [invitesRead, groupsRead] = await Promise.all([
          readCore(
            `/groups/invites/${encodeURIComponent(address)}?limit=0`
          ).catch(() => undefined),
          readCore(`/groups/member/${encodeURIComponent(address)}`).catch(
            () => undefined
          ),
        ]);
        if (!alive()) return;
        // An odd or failed answer is not "none": that half records nothing.
        const invites = parseOpenGroupInvites(invitesRead, address, Date.now());
        const groups = parseMemberGroupIds(groupsRead);
        const before = seen;
        let next: SeenGroupInvites = {
          invites: before?.invites ?? [],
          // Not read yet on this device: stays so until it is, also when
          // this read is cut short by a sign-out while invites are told.
          groups: before?.groups ?? null,
          told: before?.told ?? {},
        };

        if (invites) {
          // Recorded one by one once told about, so a sign-out or switch
          // midway leaves the rest for the next sign-in. The first read on a
          // device puts the open invites in the bell without a pop-up.
          const fresh = freshOpenInvites(before, invites);
          // The bell starts empty when Hub starts: the open invites told
          // about before go back in it, once, without a pop-up, the oldest
          // first so the newest is on top, and below the new ones. An
          // invite an older Hub recorded without its time, or with a time
          // ahead of the clock, is dated now.
          if (!restored) {
            restored = true;
            const freshGroups = new Set(fresh.map(({ groupId }) => groupId));
            const toldTime = (invite: OpenGroupInvite) =>
              Math.min(
                next.told?.[openInviteKey(invite)] ?? Infinity,
                Date.now()
              );
            const toRestore = toldOpenInvites(before, invites)
              .filter(({ groupId }) => !freshGroups.has(groupId))
              .sort((a, b) => toldTime(a) - toldTime(b));
            for (const invite of toRestore) {
              const key = openInviteKey(invite);
              const toldAt = toldTime(invite);
              await tell(
                'invite',
                invite.groupId,
                invite.inviter,
                false,
                toldAt
              );
              if (!alive()) return;
              if (next.told?.[key] !== toldAt) {
                next = { ...next, told: { ...next.told, [key]: toldAt } };
                record(next);
              }
            }
          }
          for (const invite of fresh) {
            const key = openInviteKey(invite);
            // The time the bell entry got: unread until the bell is opened.
            const toldAt = await tell(
              'invite',
              invite.groupId,
              invite.inviter,
              !!before
            );
            if (!alive() || toldAt === undefined) return;
            next = {
              ...next,
              invites: [...next.invites, key],
              told: { ...next.told, [key]: toldAt },
            };
            record(next);
          }
          // Only what is open now is kept: one taken up, cancelled or run
          // out drops out, and a new invite later is news again.
          const openKeys = invites.map(openInviteKey);
          const told: Record<string, number> = {};
          for (const key of openKeys) {
            if (next.told?.[key] != null) told[key] = next.told[key];
          }
          next = { ...next, invites: openKeys, told };
          record(next);
        }

        if (groups) {
          const knownList = before?.groups ?? null;
          const known = new Set(knownList ?? []);
          // A group left drops out; the first read of the groups on a device
          // records them all.
          next = {
            ...next,
            groups: knownList ? groups.filter((id) => known.has(id)) : groups,
          };
          record(next);
          const added = knownList ? groups.filter((id) => !known.has(id)) : [];
          for (const groupId of added) {
            const inviter = await inviterThatMadeMember(groupId);
            if (!alive()) return;
            if (inviter === undefined) continue;
            if (inviter) {
              await tell('accepted', groupId, inviter);
              if (!alive()) return;
            }
            next = { ...next, groups: [...(next.groups ?? []), groupId] };
            record(next);
          }
        }
      } catch {
        // Core unreachable: the next read tries again.
      } finally {
        inFlight = false;
        if (pollAgain && alive()) {
          pollAgain = false;
          void poll();
        }
      }
    };

    const onFront = () => {
      if (document.visibilityState === 'hidden') return;
      if (Date.now() - lastPollAt < GROUP_INVITE_FOCUS_MIN_GAP_MS) return;
      void poll();
    };

    void poll();
    const interval = setInterval(() => {
      void poll();
    }, GROUP_INVITE_POLL_INTERVAL_MS);
    window.addEventListener('focus', onFront);
    document.addEventListener('visibilitychange', onFront);
    return () => {
      disposed = true;
      clearInterval(interval);
      window.removeEventListener('focus', onFront);
      document.removeEventListener('visibilitychange', onFront);
    };
  }, [myAddress, setNotifications]);
}
