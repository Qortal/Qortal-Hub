import { useEffect, useRef } from 'react';
import { useAtomValue, useSetAtom } from 'jotai';
import { getBaseApiReact } from '../../App';
import {
  myGroupsWhereIAmAdminAtom,
  paymentNotificationsAtom,
} from '../../atoms/global';
import { fireOsNotificationPayment } from '../../background/background';
import i18n, { supportedLanguages } from '../../i18n/i18n';
import {
  captureNotificationSession,
  isNotificationSessionCurrent,
} from '../../utils/notificationSession';
import {
  getNotificationDeliveryMethod,
  getNotifyOnAccessRequests,
} from '../../utils/qChatNotificationSettings';
import {
  diffJoinRequests,
  parseAdminJoinRequests,
  readSeenJoinRequests,
  withJoinRequestSeen,
  writeSeenJoinRequests,
  type SeenJoinRequests,
} from '../../utils/joinRequestNotifications';
import { isHubBeingViewed } from '../../utils/reticulumDmNotifications';
import LogoSelected from '../../assets/svgs/LogoSelected.svg';
import qortPng from '../../assets/qort.png';

/** How often an admin's Hub reads the join requests of its groups. */
export const JOIN_REQUEST_POLL_INTERVAL_MS = 3 * 60_000;
/** Coming back to Hub reads them again, at most this often. */
export const JOIN_REQUEST_FOCUS_MIN_GAP_MS = 30_000;
/**
 * An account that administers no group is read this often instead, so the
 * node (often a public one) isn't asked every few minutes for nothing. Coming
 * back to Hub still reads it, at most every `JOIN_REQUEST_POLL_INTERVAL_MS`,
 * and so does Hub learning that the account now administers a group.
 */
export const JOIN_REQUEST_IDLE_POLL_INTERVAL_MS = 15 * 60_000;
const CORE_READ_TIMEOUT_MS = 10_000;
const NOTIFICATION_AGE_MS = 3 * 24 * 60 * 60 * 1000;

/** In-app entries this hook adds (bell list). */
const isGroupAccessNotification = (notification: any): boolean =>
  notification?.data?.qChatJoinRequest === true ||
  notification?.data?.qChatKeyRequest === true;

type Notice = {
  kind: 'join' | 'key';
  groupId: number;
  groupName: string;
  /** Who asked: one address, or several in a counted notice. */
  requesters: string[];
  /** Shown when one person is named. */
  name: string;
  count: number;
  /** Came in while the account was signed out. */
  whileAway: boolean;
};

/**
 * Keyed by the group and who asked, so a request from someone else in the
 * same group adds a bell entry, and the same single request told about again
 * (asked again, or a note repeated hours later) replaces its own. A request
 * first told about inside a counted notice keeps that entry and gets its own
 * when it comes again.
 */
const accessNotificationId = (notice: Notice) =>
  `group-${notice.kind}-requests-${notice.groupId}-${[...notice.requesters]
    .sort()
    .join('-')}`;

function noticeText(notice: Notice, lng?: string): string {
  const options = {
    count: notice.count,
    group: notice.groupName,
    name: notice.name,
    ...(lng ? { lng } : {}),
  };
  if (notice.kind === 'key') {
    return i18n.t('group:access_requests.waiting_for_key', options);
  }
  if (notice.count === 1) {
    return i18n.t(
      notice.whileAway
        ? 'group:access_requests.asked_while_away'
        : 'group:access_requests.asks_to_join',
      options
    );
  }
  return i18n.t(
    notice.whileAway
      ? 'group:access_requests.many_asked_while_away'
      : 'group:access_requests.many_ask_to_join',
    options
  );
}

function noticeMessages(notice: Notice): Record<string, string> {
  const message: Record<string, string> = {};
  for (const lng of Object.keys(supportedLanguages)) {
    message[lng] = noticeText(notice, lng);
  }
  return message;
}

const shortAddress = (address: string) =>
  address.length > 14 ? `${address.slice(0, 7)}…${address.slice(-5)}` : address;

async function readCore(path: string): Promise<unknown> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), CORE_READ_TIMEOUT_MS);
  try {
    const response = await fetch(`${getBaseApiReact()}${path}`, {
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`Core answered ${response.status}`);
    return await response.json();
  } finally {
    clearTimeout(timeout);
  }
}

async function displayName(address: string): Promise<string> {
  try {
    const data = (await readCore(
      `/names/primary/${encodeURIComponent(address)}`
    )) as { name?: unknown };
    if (typeof data?.name === 'string' && data.name) return data.name;
  } catch {
    // Shown by address instead.
  }
  return shortAddress(address);
}

async function groupNameFromCore(groupId: number): Promise<string> {
  try {
    const data = (await readCore(`/groups/${groupId}`)) as {
      groupName?: unknown;
    };
    if (typeof data?.groupName === 'string' && data.groupName) {
      return data.groupName;
    }
  } catch {
    // Shown by number instead.
  }
  return String(groupId);
}

const isGroupId = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

/**
 * Notifies an admin about join requests and members waiting for the group key.
 *
 * Join requests come from Core: read every few minutes and when Hub comes to
 * the front, compared with the requests this account was already told about.
 * "Notify the admins" notes come from main (`onGroupAccessRequest`), already
 * checked there; they are read against Core again before anything is shown.
 * Every step is tied to the account that started it: after a sign-out or a
 * switch, nothing it found is shown or recorded.
 */
export function useGroupAccessNotifications(myAddress: string | undefined) {
  const setNotifications = useSetAtom(paymentNotificationsAtom);
  const adminGroups = useAtomValue(myGroupsWhereIAmAdminAtom);
  const addressRef = useRef(myAddress);
  addressRef.current = myAddress;
  // Set by the polling effect: ends a "no group" wait and reads at once.
  const wakeRef = useRef<(() => void) | null>(null);
  const adminGroupCount = Array.isArray(adminGroups) ? adminGroups.length : 0;

  useEffect(() => {
    if (!myAddress) return;
    const address = myAddress;
    const session = captureNotificationSession();
    let disposed = false;
    let seen: SeenJoinRequests | null = readSeenJoinRequests(address);
    let readOnce = false;
    let inFlight = false;
    let pollAgain = false;
    let lastPollAt = 0;
    // Set while the last read found no group this account administers.
    let idleUntil = 0;
    const groupNames = new Map<number, string>();
    const alive = () =>
      !disposed &&
      addressRef.current === address &&
      isNotificationSessionCurrent(session);

    const present = async (notice: Notice) => {
      const enabled = await getNotifyOnAccessRequests(notice.groupId).catch(
        () => true
      );
      if (!alive() || !enabled) return;
      const deliveryMethod = await getNotificationDeliveryMethod().catch(
        () => 'native' as const
      );
      if (!alive()) return;
      const notificationId = accessNotificationId(notice);
      const now = Date.now();
      const flag =
        notice.kind === 'join'
          ? { qChatJoinRequest: true }
          : { qChatKeyRequest: true };
      setNotifications((previous) =>
        [
          {
            appName: 'Q-Chat',
            appService: 'INTERNAL',
            event:
              notice.kind === 'join'
                ? 'GROUP_JOIN_REQUEST'
                : 'GROUP_KEY_REQUEST',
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
                isGroupAccessNotification(item) &&
                item?.notificationId === notificationId
              )
          ),
        ].filter((item) => {
          const created = item?.data?.created ?? item?.timestamp;
          return created == null || created >= now - NOTIFICATION_AGE_MS;
        })
      );
      if (isHubBeingViewed()) return;
      // Positional: no group context or event id (this isn't a chat event),
      // then the queue key, then the session captured when this account's
      // work started, so a switch meanwhile drops it.
      void fireOsNotificationPayment(
        {
          appName: 'Q-Chat',
          appService: 'INTERNAL',
          event:
            notice.kind === 'join' ? 'GROUP_JOIN_REQUEST' : 'GROUP_KEY_REQUEST',
        },
        i18n.t(
          notice.kind === 'join'
            ? 'group:access_requests.join_request_title'
            : 'group:access_requests.key_request_title'
        ),
        noticeText(notice),
        qortPng,
        undefined,
        { from: notice.groupId, ...flag },
        deliveryMethod,
        undefined,
        undefined,
        notificationId,
        session
      );
    };

    const presentJoiners = async (
      groupId: number,
      groupName: string,
      joiners: string[],
      whileAway: boolean
    ) => {
      const name = joiners.length === 1 ? await displayName(joiners[0]) : '';
      if (!alive()) return;
      await present({
        kind: 'join',
        groupId,
        groupName,
        requesters: joiners,
        name,
        count: joiners.length,
        whileAway,
      });
    };

    const poll = async (evenIfIdle = false) => {
      if (!evenIfIdle && Date.now() < idleUntil) return;
      if (inFlight) {
        pollAgain = true;
        return;
      }
      inFlight = true;
      lastPollAt = Date.now();
      try {
        const data = await readCore(
          `/groups/joinrequests/admin/${encodeURIComponent(address)}`
        );
        if (!alive()) return;
        const groups = parseAdminJoinRequests(data);
        // An odd answer is not "no requests": nothing is recorded.
        if (!groups) return;
        idleUntil =
          groups.length === 0
            ? Date.now() + JOIN_REQUEST_IDLE_POLL_INTERVAL_MS
            : 0;
        for (const group of groups) {
          groupNames.set(group.groupId, group.groupName);
        }
        const { next, fresh } = diffJoinRequests(seen, groups);
        const whileAway = !readOnce;
        readOnce = true;
        // New joiners are recorded group by group once told about, so a
        // sign-out or switch midway leaves the rest for the next sign-in.
        let recorded = next;
        for (const group of fresh) {
          const key = String(group.groupId);
          const kept = (recorded[key] ?? []).filter(
            (joiner) => !group.joiners.includes(joiner)
          );
          recorded = { ...recorded };
          if (kept.length > 0) recorded[key] = kept;
          else delete recorded[key];
        }
        seen = recorded;
        writeSeenJoinRequests(address, recorded);
        for (const group of fresh) {
          if (!alive()) return;
          await presentJoiners(
            group.groupId,
            group.groupName,
            group.joiners,
            whileAway
          );
          if (!alive()) return;
          for (const joiner of group.joiners) {
            seen = withJoinRequestSeen(seen, group.groupId, joiner);
          }
          writeSeenJoinRequests(address, seen);
        }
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

    const onAccessRequest = async (payload: unknown) => {
      if (!payload || typeof payload !== 'object') return;
      const request = payload as {
        groupId?: unknown;
        adminAddress?: unknown;
        requesterAddress?: unknown;
        reason?: unknown;
      };
      if (
        !isGroupId(request.groupId) ||
        request.adminAddress !== address ||
        typeof request.requesterAddress !== 'string' ||
        !request.requesterAddress ||
        request.requesterAddress === address ||
        (request.reason !== 'join' && request.reason !== 'key')
      ) {
        return;
      }
      if (!alive()) return;
      const groupId = request.groupId;
      const requester = request.requesterAddress;
      try {
        if (request.reason === 'join') {
          const rows = await readCore(
            `/groups/joinrequests/${groupId}?limit=0`
          );
          if (!alive()) return;
          const listed =
            Array.isArray(rows) &&
            rows.some(
              (row) =>
                Number(row?.groupId) === groupId && row?.joiner === requester
            );
          if (!listed) return;
          // Recorded, so the next read doesn't show the same request again.
          // Before the first read there is nothing to add to: that read
          // records everything that is there.
          if (seen) {
            seen = withJoinRequestSeen(seen, groupId, requester);
            writeSeenJoinRequests(address, seen);
          }
          const groupName =
            groupNames.get(groupId) ?? (await groupNameFromCore(groupId));
          if (!alive()) return;
          await presentJoiners(groupId, groupName, [requester], false);
          return;
        }
        const rows = await window
          .sendMessage(
            'validateGroupMembers',
            { groupId, addresses: [requester] },
            10_000
          )
          .catch(() => null);
        if (!alive()) return;
        const isMember =
          Array.isArray(rows) &&
          rows.some(
            (row) => row?.address === requester && row?.isMember === true
          );
        if (!isMember) return;
        const [groupName, name] = await Promise.all([
          groupNames.get(groupId) ?? groupNameFromCore(groupId),
          displayName(requester),
        ]);
        if (!alive()) return;
        await present({
          kind: 'key',
          groupId,
          groupName,
          requesters: [requester],
          name,
          count: 1,
          whileAway: false,
        });
      } catch {
        // Core couldn't confirm it: nothing is shown.
      }
    };

    const onFront = () => {
      if (document.visibilityState === 'hidden') return;
      const gap =
        Date.now() < idleUntil
          ? JOIN_REQUEST_POLL_INTERVAL_MS
          : JOIN_REQUEST_FOCUS_MIN_GAP_MS;
      if (Date.now() - lastPollAt < gap) return;
      void poll(true);
    };

    wakeRef.current = () => {
      if (idleUntil === 0 || !alive()) return;
      idleUntil = 0;
      void poll();
    };

    void poll();
    const interval = setInterval(() => {
      void poll();
    }, JOIN_REQUEST_POLL_INTERVAL_MS);
    window.addEventListener('focus', onFront);
    document.addEventListener('visibilitychange', onFront);
    const offAccessRequests = window.reticulumChat?.onGroupAccessRequest?.(
      (payload) => {
        void onAccessRequest(payload);
      }
    );
    return () => {
      disposed = true;
      wakeRef.current = null;
      clearInterval(interval);
      window.removeEventListener('focus', onFront);
      document.removeEventListener('visibilitychange', onFront);
      offAccessRequests?.();
    };
  }, [myAddress, setNotifications]);

  // The account now administers a group (it made one, or was made admin):
  // the "no group" wait ends.
  useEffect(() => {
    if (adminGroupCount > 0) wakeRef.current?.();
  }, [adminGroupCount]);
}
