import { useEffect, useRef } from 'react';
import { useAtomValue, useSetAtom } from 'jotai';
import {
  myGroupsWhereIAmAdminAtom,
  paymentNotificationsAtom,
} from '../../atoms/global';
import {
  groupE2eKeyStatesAtom,
  groupKeyPromptHoldsAtom,
} from '../../atoms/groupE2eKeys';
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
import { isHubBeingViewed } from '../../utils/reticulumDmNotifications';
import LogoSelected from '../../assets/svgs/LogoSelected.svg';
import qortPng from '../../assets/qort.png';
import {
  groupNameFromCore,
  primaryName,
  readCore,
  shortAddress,
} from './groupAccessCore';
import type { GroupKeyStateInfo } from './groupE2eKeyLoader';
import { holdActive } from './groupKeyPrompt';
import {
  groupKeyWaitingFor,
  groupKeyWaitingKey,
  groupKeyWaitingShownNames,
  groupKeyWaitingText,
  parseGroupMemberRows,
  type GroupKeyWaiting,
} from './groupKeyWaiting';

/** How many waiting members' pictures a bell entry shows. */
export const GROUP_KEY_WAITING_PICTURES = 3;
/** How often an admin's Hub reads the members of the groups it can update. */
export const GROUP_KEY_WAITING_CHECK_MS = 5 * 60_000;
const NOTIFICATION_AGE_MS = 3 * 24 * 60 * 60 * 1000;
const SEEN_STORAGE_PREFIX = 'qortal-group-key-waiting-seen-v1-';

/**
 * groupId → who was waiting at the last check (`groupKeyWaitingKey`), empty
 * when nobody was. A group not listed was never checked on this device.
 */
type SeenWaiting = Record<string, string[]>;

export const groupKeyWaitingNotificationId = (groupId: number) =>
  `group-key-waiting-${groupId}`;

/** The id of a "Notify the admins" entry from one member (PR6's notes). */
const keyNoteNotificationId = (groupId: number, address: string) =>
  `group-key-requests-${groupId}-${address}`;

function readSeen(address: string): SeenWaiting | null {
  try {
    const raw = window.localStorage.getItem(`${SEEN_STORAGE_PREFIX}${address}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    const seen: SeenWaiting = {};
    for (const [groupId, list] of Object.entries(parsed)) {
      if (Array.isArray(list)) {
        seen[groupId] = list.filter(
          (item): item is string => typeof item === 'string'
        );
      }
    }
    return seen;
  } catch {
    return null;
  }
}

function writeSeen(address: string, seen: SeenWaiting) {
  try {
    window.localStorage.setItem(
      `${SEEN_STORAGE_PREFIX}${address}`,
      JSON.stringify(seen)
    );
  } catch {
    // Storage full or blocked: this session keeps its own copy.
  }
}

type NoteHandler = (
  account: string,
  groupId: number,
  requester: string
) => Promise<boolean>;
let noteHandler: NoteHandler | null = null;

/**
 * A member's "Notify the admins" note for the group key, already checked:
 * true when the group's entry now names them (and said so with a pop-up), so
 * no entry of its own is needed. False when this Hub doesn't watch the group
 * for `account` (not an admin the newest key covers, or the key state isn't
 * loaded), or its comparison doesn't find them waiting.
 */
export async function tellGroupKeyWaitingNote(
  account: string,
  groupId: number,
  requester: string
): Promise<boolean> {
  if (!noteHandler) return false;
  return noteHandler(account, groupId, requester).catch(() => false);
}

const groupIdsOf = (list: unknown): Set<number> => {
  const ids = new Set<number>();
  if (!Array.isArray(list)) return ids;
  for (const item of list) {
    const groupId = Number((item as { groupId?: unknown })?.groupId ?? item);
    if (Number.isSafeInteger(groupId) && groupId > 0) ids.add(groupId);
  }
  return ids;
};

/**
 * Tells a private group's admins who waits for the group key.
 *
 * For each group this account administers whose newest group key covers it
 * (it can update the key), Core's member list is compared with the key, as
 * the admin's key prompt does: every 5 minutes, and at once when the group's
 * keys or the account's admin groups change. Members waiting are named in one
 * bell entry per group, updated as people start or stop waiting and taken
 * down once nobody waits. A pop-up comes only when someone new starts waiting
 * (remembered per account and group on this device: a group's first check
 * shows the bell entry without one) or a waiting member presses "Notify the
 * admins". Nothing is asked of the members' Hubs, so members on any version
 * are found. Holds (a newer key spreading) and the group's "Join and group
 * key requests" setting are respected; after a sign-out or account switch
 * nothing found is shown or recorded.
 */
export function useGroupKeyWaitingNotifications(myAddress: string | undefined) {
  const setNotifications = useSetAtom(paymentNotificationsAtom);
  const keyStates = useAtomValue(groupE2eKeyStatesAtom);
  const holds = useAtomValue(groupKeyPromptHoldsAtom);
  const adminGroups = useAtomValue(myGroupsWhereIAmAdminAtom);
  const addressRef = useRef(myAddress);
  addressRef.current = myAddress;
  const latest = useRef({ keyStates, holds, adminIds: new Set<number>() });
  latest.current = { keyStates, holds, adminIds: groupIdsOf(adminGroups) };
  const enqueueRef = useRef<((groupId: number) => void) | null>(null);
  const signaturesRef = useRef(new Map<number, string>());

  useEffect(() => {
    if (!myAddress) return;
    const address = myAddress;
    const session = captureNotificationSession();
    let disposed = false;
    let seen = readSeen(address);
    // This session's entries: what each one names, so a dismissed entry
    // comes back only when who waits changes.
    const presented = new Map<
      number,
      { text: string; waiting: GroupKeyWaiting }
    >();
    const pending = new Set<number>();
    let chain: Promise<unknown> = Promise.resolve();
    const alive = () =>
      !disposed &&
      addressRef.current === address &&
      isNotificationSessionCurrent(session);

    /** The group key state when this account may be told about the group. */
    const watched = (groupId: number): GroupKeyStateInfo | null => {
      const { keyStates: states, adminIds } = latest.current;
      if (states.account !== address || !adminIds.has(groupId)) return null;
      const g = states.states[String(groupId)]?.g;
      return g?.state === 'covered' ? g : null;
    };
    /**
     * Whether a group no longer watched is gone for good (the account isn't
     * its admin any more, or the newest key leaves it out, or it left the
     * group): its entry is taken down. Keys loading (Hub locked, say) or a
     * different account's states only pause it.
     */
    const gone = (groupId: number) => {
      const { keyStates: states, adminIds } = latest.current;
      if (states.account !== address) return false;
      if (!adminIds.has(groupId)) return true;
      const g = states.states[String(groupId)]?.g;
      return !g || (g.state !== 'loading' && g.state !== 'error');
    };
    const held = (groupId: number, g: GroupKeyStateInfo) => {
      const { holds: current } = latest.current;
      const hold =
        current.account === address ? current.holds[`${groupId}:g`] : undefined;
      return holdActive(hold, g, Date.now());
    };

    const record = (next: SeenWaiting) => {
      seen = next;
      writeSeen(address, next);
    };

    const takeDown = (groupId: number) => {
      presented.delete(groupId);
      const id = groupKeyWaitingNotificationId(groupId);
      setNotifications((previous) =>
        previous.some((item) => item?.notificationId === id)
          ? previous.filter((item) => item?.notificationId !== id)
          : previous
      );
    };

    const present = async (
      groupId: number,
      waiting: GroupKeyWaiting,
      popUp: boolean
    ): Promise<boolean> => {
      const enabled = await getNotifyOnAccessRequests(groupId).catch(
        () => true
      );
      if (!alive()) return false;
      if (!enabled) {
        takeDown(groupId);
        return true;
      }
      const shown = groupKeyWaitingShownNames(waiting);
      // The entry's pictures: the first few waiting, with their names.
      const pictured = waiting.addresses.slice(
        0,
        Math.max(shown, GROUP_KEY_WAITING_PICTURES)
      );
      const [groupName, deliveryMethod, ...primaryNames] = await Promise.all([
        groupNameFromCore(groupId),
        getNotificationDeliveryMethod().catch(() => 'native' as const),
        ...pictured.map(primaryName),
      ]);
      if (!alive()) return false;
      const names = pictured.map(
        (address, index) => primaryNames[index] || shortAddress(address)
      );
      const members = pictured
        .slice(0, GROUP_KEY_WAITING_PICTURES)
        .map((address, index) => ({
          address,
          name: primaryNames[index] || '',
        }));
      const text = groupKeyWaitingText(
        waiting,
        names.slice(0, shown),
        groupName
      );
      const message: Record<string, string> = {};
      for (const lng of Object.keys(supportedLanguages)) {
        message[lng] = i18n.t(text.key, { ...text.options, lng });
      }
      const notificationId = groupKeyWaitingNotificationId(groupId);
      const now = Date.now();
      // Each member's own "Notify the admins" entry goes: this one names them.
      const replaced = new Set([
        notificationId,
        ...waiting.addresses.map((member) =>
          keyNoteNotificationId(groupId, member)
        ),
      ]);
      setNotifications((previous) => {
        const earlier = previous.find(
          (item) => item?.notificationId === notificationId
        );
        // A quiet update (someone stopped waiting) keeps the entry's time.
        const created =
          !popUp && earlier ? (earlier?.data?.created ?? now) : now;
        return [
          {
            appName: 'Q-Chat',
            appService: 'INTERNAL',
            event: 'GROUP_KEY_REQUEST',
            notificationId,
            image: LogoSelected,
            message,
            timestamp: created,
            data: {
              created,
              groupId,
              groupName,
              identifier: notificationId,
              qChatKeyRequest: true,
              keyWaiting: groupKeyWaitingKey(waiting),
              keyWaitingMembers: members,
            },
          },
          ...previous.filter(
            (item) => !replaced.has(String(item?.notificationId))
          ),
        ].filter((item) => {
          const time = item?.data?.created ?? item?.timestamp;
          return time == null || time >= now - NOTIFICATION_AGE_MS;
        });
      });
      if (popUp && !isHubBeingViewed()) {
        void fireOsNotificationPayment(
          {
            appName: 'Q-Chat',
            appService: 'INTERNAL',
            event: 'GROUP_KEY_REQUEST',
          },
          i18n.t('group:access_requests.key_request_title'),
          i18n.t(text.key, text.options),
          qortPng,
          undefined,
          { from: groupId, qChatKeyRequest: true },
          deliveryMethod,
          undefined,
          undefined,
          notificationId,
          session
        );
      }
      return true;
    };

    /** Checks one group; true when `nudge` is among those waiting. */
    const check = async (groupId: number, nudge?: string) => {
      const g = watched(groupId);
      if (!g) {
        if (gone(groupId)) takeDown(groupId);
        return false;
      }
      if (held(groupId, g)) return false;
      const rows = parseGroupMemberRows(
        await readCore(`/groups/members/${groupId}?limit=0`).catch(() => null)
      );
      if (!alive() || !rows) return false;
      // The keys may have changed while Core answered.
      const now = watched(groupId);
      if (!now) {
        if (gone(groupId)) takeDown(groupId);
        return false;
      }
      if (held(groupId, now)) return false;
      const id = String(groupId);
      const waiting = groupKeyWaitingFor({
        group: now,
        members: rows,
        me: address,
      });
      if (!waiting) {
        // Nobody waits (any more: a new key, or they left). Recorded, so the
        // next member to wait is news.
        record({ ...(seen ?? {}), [id]: [] });
        takeDown(groupId);
        return false;
      }
      const list = groupKeyWaitingKey(waiting);
      const text = list.join(',');
      // A group checked before on this device: someone who wasn't waiting
      // then, or more members without an address, is news. The first check
      // of a group only shows the bell entry.
      const before = seen?.[id];
      const namedBefore = new Set(
        (before ?? []).filter((item) => !item.startsWith('#'))
      );
      const unnamedBefore = Number(
        (before ?? []).find((item) => item.startsWith('#'))?.slice(1) ?? 0
      );
      const fresh =
        !!before &&
        (waiting.addresses.some((member) => !namedBefore.has(member)) ||
          waiting.unnamed > unnamedBefore);
      const nudged = !!nudge && waiting.addresses.includes(nudge);
      const popUp = fresh || nudged;
      if (popUp || presented.get(groupId)?.text !== text) {
        const shown = await present(groupId, waiting, popUp);
        if (!shown || !alive()) return false;
        presented.set(groupId, { text, waiting });
      }
      record({ ...(seen ?? {}), [id]: list });
      return nudged;
    };

    const run = <T>(task: () => Promise<T>): Promise<T> => {
      const next = chain.then(task, task);
      chain = next.catch(() => undefined);
      return next;
    };

    const enqueue = (groupId: number) => {
      if (pending.has(groupId)) return;
      pending.add(groupId);
      void run(async () => {
        pending.delete(groupId);
        if (alive()) await check(groupId);
      });
    };
    enqueueRef.current = enqueue;

    const checkAll = () => {
      const { keyStates: states } = latest.current;
      if (states.account !== address) return;
      for (const key of Object.keys(states.states)) {
        const groupId = Number(key);
        if (watched(groupId)) enqueue(groupId);
      }
    };

    noteHandler = (account, groupId, requester) =>
      account === address && alive()
        ? run(async () => {
            if (await check(groupId, requester)) return true;
            if (!alive()) return false;
            // Not checked now (keys loading while Hub is locked, a hold):
            // this session's entry still names them, so it pops up.
            const shown = presented.get(groupId);
            if (!shown?.waiting.addresses.includes(requester)) return false;
            return present(groupId, shown.waiting, true);
          })
        : Promise.resolve(false);
    const ownHandler = noteHandler;

    checkAll();
    const interval = setInterval(checkAll, GROUP_KEY_WAITING_CHECK_MS);
    return () => {
      disposed = true;
      clearInterval(interval);
      if (noteHandler === ownHandler) noteHandler = null;
      if (enqueueRef.current === enqueue) enqueueRef.current = null;
      signaturesRef.current = new Map();
    };
  }, [myAddress, setNotifications]);

  // A group's keys, its hold or the admin groups changed: check that group
  // now (a new key may cover everyone; a new member or admin role may not).
  useEffect(() => {
    const enqueue = enqueueRef.current;
    if (!enqueue || !myAddress || keyStates.account !== myAddress) return;
    const adminIds = latest.current.adminIds;
    const next = new Map<number, string>();
    for (const [key, pair] of Object.entries(keyStates.states)) {
      const groupId = Number(key);
      const g = pair?.g;
      if (!adminIds.has(groupId) || g?.state !== 'covered') continue;
      const hold =
        holds.account === myAddress ? holds.holds[`${groupId}:g`] : undefined;
      next.set(
        groupId,
        JSON.stringify([
          g.currentKeyNumber ?? g.keyNumber,
          g.newestPublishedAt,
          g.memberCount,
          g.recipients?.length,
          hold?.until,
        ])
      );
    }
    for (const [groupId, signature] of next) {
      if (signaturesRef.current.get(groupId) !== signature) enqueue(groupId);
    }
    // One no longer watched (made a member again, left out of a new key):
    // its check takes its entry down.
    for (const groupId of signaturesRef.current.keys()) {
      if (!next.has(groupId)) enqueue(groupId);
    }
    signaturesRef.current = next;
  }, [adminGroups, holds, keyStates, myAddress]);
}
