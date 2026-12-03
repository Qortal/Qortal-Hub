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
  GROUP_INVITE_READ_LIMIT,
  diffGroupInvites,
  groupInviteOpen,
  parseReceivedGroupInvites,
  readSeenGroupInvites,
  writeSeenGroupInvites,
  type ReceivedGroupInvite,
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

const groupIdsOf = (list: unknown): Set<number> | null => {
  if (!Array.isArray(list)) return null;
  const ids = new Set<number>();
  for (const item of list) {
    const groupId = Number((item as { groupId?: unknown })?.groupId);
    if (Number.isSafeInteger(groupId) && groupId > 0) ids.add(groupId);
  }
  return ids;
};

/**
 * Tells an account about the group invites sent to it.
 *
 * Read from Core every few minutes and when Hub comes to the front: the
 * account's newest GROUP_INVITE transactions, compared with those it was
 * already told about. For each new one, Core's open invites and the account's
 * groups say what it did: still waiting for the account to join ("X invited
 * you to join G", opening Hub's invites), or, where the account had asked to
 * join, made it a member at once ("X accepted your request to join G",
 * opening the group). An invite the account took up itself, or one that ran
 * out or was cancelled, shows nothing. Nothing depends on the admin's Hub.
 * Every step is tied to the account that started it: after a sign-out or a
 * switch, nothing it found is shown or recorded.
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
    const alive = () =>
      !disposed &&
      addressRef.current === address &&
      isNotificationSessionCurrent(session);

    const present = async (notice: InviteNotice) => {
      const [deliveryMethod, globalSettings] = await Promise.all([
        getNotificationDeliveryMethod().catch(() => 'native' as const),
        getGlobalNotificationSettings().catch(() => null),
      ]);
      if (!alive()) return;
      const notificationId = inviteNotificationId(notice.groupId);
      const now = Date.now();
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
            timestamp: now,
            data: {
              created: now,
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
      if (globalSettings?.pushLevel === 'none') return;
      if (isHubBeingViewed()) return;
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
    };

    /**
     * What a new invite did, or null when nothing is to be said (or Core
     * couldn't tell: then `undefined`, and it is read again next time).
     */
    const classify = async (
      invite: ReceivedGroupInvite,
      openInvites: Set<number>,
      groups: Set<number>
    ): Promise<InviteKind | null | undefined> => {
      if (openInvites.has(invite.groupId)) {
        return groupInviteOpen(invite, Date.now()) ? 'invite' : null;
      }
      if (!groups.has(invite.groupId)) return null;
      // A member: made one by this invite (its join time is the invite's
      // time), or by joining on the invite later (they know).
      const data = await readCore(
        `/groups/members/${invite.groupId}?limit=0`
      ).catch(() => undefined);
      const members = (data as { members?: unknown })?.members;
      if (!Array.isArray(members)) return undefined;
      const me = members.find(
        (member) => (member as { member?: unknown })?.member === address
      ) as { joined?: unknown } | undefined;
      return Number(me?.joined) === invite.timestamp ? 'accepted' : null;
    };

    const poll = async () => {
      if (inFlight) {
        pollAgain = true;
        return;
      }
      inFlight = true;
      lastPollAt = Date.now();
      try {
        const data = await readCore(
          `/transactions/search?txType=GROUP_INVITE&address=${encodeURIComponent(
            address
          )}&confirmationStatus=CONFIRMED&limit=${GROUP_INVITE_READ_LIMIT}&reverse=true`
        );
        if (!alive()) return;
        const invites = parseReceivedGroupInvites(data, address);
        // An odd answer is not "no invites": nothing is recorded.
        if (!invites) return;
        const { next, fresh } = diffGroupInvites(seen, invites);
        if (fresh.length === 0) {
          seen = next;
          writeSeenGroupInvites(address, next);
          return;
        }
        const [openRead, groupsRead] = await Promise.all([
          readCore(
            `/groups/invites/${encodeURIComponent(address)}?limit=0`
          ).catch(() => null),
          readCore(`/groups/member/${encodeURIComponent(address)}`).catch(
            () => null
          ),
        ]);
        if (!alive()) return;
        const openInvites = groupIdsOf(openRead);
        const groups = groupIdsOf(groupsRead);
        // Core couldn't say what they did: the next read tries again.
        if (!openInvites || !groups) return;
        // Recorded invite by invite once told about, so a sign-out or switch
        // midway leaves the rest for the next sign-in; one Core couldn't
        // classify stays unrecorded and is read again next time.
        const before = new Set(seen ?? []);
        const handled = new Set<string>();
        const record = () => {
          seen = next.filter(
            (signature) => before.has(signature) || handled.has(signature)
          );
          writeSeenGroupInvites(address, seen);
        };
        // The newest invite per group speaks for it (Core lists newest
        // first); older ones go with it, told about or not.
        const groupOutcome = new Map<number, boolean>();
        for (const invite of fresh) {
          const resolved = groupOutcome.get(invite.groupId);
          if (resolved !== undefined) {
            if (resolved) handled.add(invite.signature);
            continue;
          }
          const kind = await classify(invite, openInvites, groups);
          if (!alive()) return;
          groupOutcome.set(invite.groupId, kind !== undefined);
          if (kind === undefined) continue;
          if (kind) {
            const [groupName, name] = await Promise.all([
              groupNameFromCore(invite.groupId),
              displayName(invite.inviter),
            ]);
            if (!alive()) return;
            await present({ kind, groupId: invite.groupId, groupName, name });
            if (!alive()) return;
          }
          handled.add(invite.signature);
          record();
        }
        record();
      } catch {
        // Core unreachable: the next read tries again; nothing is recorded.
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
