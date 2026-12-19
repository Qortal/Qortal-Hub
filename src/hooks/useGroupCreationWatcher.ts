import { useEffect, useRef, useState } from 'react';
import { useAtom, useAtomValue, useSetAtom, useStore } from 'jotai';
import { useTranslation } from 'react-i18next';
import { getBaseApiReact } from '../App';
import { getArbitrarySearchSimpleEndpointReact } from '../utils/globalApi';
import {
  memberGroupsAtom,
  memberGroupsLoadedAddressAtom,
  reticulumChatEnabledAtom,
  userInfoAtom,
} from '../atoms/global';
import { appLockedAtom } from '../atoms/presence';
import {
  avatarDataUrl,
  createdGroupAvatarPreviewsAtom,
  creationsForAddress,
  findCreatedGroup,
  GROUP_CREATION_FAILED_POLL_MS,
  GROUP_CREATION_POLL_MS,
  groupCreationsAtom,
  isFailedCreationStillAsked,
  loadGroupCreations,
  memberGroupForCreation,
  nextPendingCreation,
  readCreateGroupTx,
  removeGroupCreation,
  saveGroupCreations,
  upsertGroupCreation,
  withCreatedGroup,
  type GroupCreation,
} from '../components/Group/groupCreation';
import { executeEvent } from '../utils/events';

export type GroupCreationStepDeps = {
  /** GET against the node; resolves with the HTTP status and parsed body. */
  getJson: (path: string) => Promise<{ status: number; body: unknown }>;
  /** Publishes the group avatar; rejects with the reason it failed. */
  publishAvatar: (args: {
    base64: string;
    identifier: string;
  }) => Promise<void>;
  /**
   * Whether this account already published that avatar: true or false, or
   * null when the node can't say.
   */
  avatarPublished?: (identifier: string) => Promise<boolean | null>;
  now: () => number;
};

export type GroupCreationStepResult = {
  /** The entry's new state; `null` when it is finished with. */
  entry: GroupCreation | null;
  /** A group to add to the member list (only when it was just confirmed). */
  memberGroup?: Record<string, unknown>;
  /** Set when the avatar publish just ran. */
  avatar?: { ok: boolean; error?: string };
  /** The transaction was confirmed or dropped in this step. */
  outcome?: 'confirmed' | 'failed';
};

const groupAvatarIdentifier = (groupId: number) =>
  `qortal_group_avatar_${groupId}`;

/**
 * Avatar steps running in this window, by the creation's signature. A publish
 * goes on after the watcher that started it is gone (signing out unmounts
 * it), and the watcher of the next sign-in would otherwise start a second one,
 * charged again.
 */
const avatarStepsInFlight = new Set<string>();

/**
 * How long the node may take to say whether an avatar is published. A node
 * that doesn't answer counts as one that can't say: the step must end, or it
 * would hold its entry in `avatarStepsInFlight` for good.
 */
export const GROUP_AVATAR_CHECK_TIMEOUT_MS = 30_000;

function answerWithin<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve(null), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      }
    );
  });
}

const readMemberGroups = async (
  deps: GroupCreationStepDeps,
  address: string
): Promise<unknown> => {
  try {
    const { status, body } = await deps.getJson(
      `/groups/member/${encodeURIComponent(address)}`
    );
    return status >= 200 && status < 300 ? body : null;
  } catch {
    return null;
  }
};

/**
 * One step for one entry: ask Core about a pending (or failed) transaction, or
 * publish the avatar of a confirmed group. Kept apart from React so each path can be
 * tested on its own. `isCurrent` says whether the run that started the step
 * still holds (same account, Hub not locked); the publish is sent only then.
 */
export const runGroupCreationStep = async (
  entry: GroupCreation,
  deps: GroupCreationStepDeps,
  isCurrent: () => boolean = () => true
): Promise<GroupCreationStepResult> => {
  if (entry.status === 'pending' || entry.status === 'failed') {
    let check;
    try {
      const { status, body } = await deps.getJson(
        `/transactions/signature/${encodeURIComponent(entry.signature)}`
      );
      check = readCreateGroupTx(status, body);
    } catch {
      check = { kind: 'unreachable' as const };
    }
    let next = nextPendingCreation(entry, check, deps.now());
    if (next.status === 'failed') {
      // Told once, when it turned failed.
      return entry.status === 'failed'
        ? { entry: next }
        : { entry: next, outcome: 'failed' };
    }
    if (next.status === 'pending' && check.kind !== 'confirmed') {
      return { entry: next };
    }

    // Confirmed: read the group as the node lists it, for the owner's name
    // and the rest; Core without a group id in the transaction is found by
    // name here.
    const memberGroups = await readMemberGroups(deps, entry.creatorAddress);
    const fromNode = findCreatedGroup(memberGroups, next);
    if (next.status === 'pending') {
      const groupId = Number(fromNode?.groupId);
      if (!Number.isInteger(groupId) || groupId <= 0) return { entry: next };
      next = { ...next, groupId, status: 'confirmed' };
    }
    const memberGroup = memberGroupForCreation(next, fromNode);
    return {
      entry: next.avatar ? next : null,
      memberGroup,
      outcome: 'confirmed',
    };
  }

  // Confirmed with an avatar still to publish.
  if (!entry.avatar || !entry.groupId) return { entry: null };
  const identifier = groupAvatarIdentifier(entry.groupId);
  if (entry.avatar.interrupted) {
    // Hub quit during this publish. Core may have taken it: ask the node,
    // and while it can't say, wait rather than risk a second fee.
    let published: boolean | null = null;
    try {
      published = deps.avatarPublished
        ? await answerWithin(
            deps.avatarPublished(identifier),
            GROUP_AVATAR_CHECK_TIMEOUT_MS
          )
        : null;
    } catch {
      published = null;
    }
    if (published === true) return { entry: null, avatar: { ok: true } };
    if (published !== false) {
      return {
        entry: { ...entry, avatar: { ...entry.avatar, status: 'waiting' } },
      };
    }
  }
  // The publish signs and pays as whoever is signed in when it is sent. If
  // the run ended while the node was asked (a lock, a sign-out, another
  // account), it waits for the next run of its own account.
  if (!isCurrent()) {
    return {
      entry: { ...entry, avatar: { ...entry.avatar, status: 'waiting' } },
    };
  }
  try {
    await deps.publishAvatar({ base64: entry.avatar.base64, identifier });
    return { entry: null, avatar: { ok: true } };
  } catch (error) {
    const message =
      typeof error === 'string'
        ? error
        : error instanceof Error
          ? error.message
          : String((error as { message?: unknown })?.message ?? '');
    return { entry: null, avatar: { ok: false, error: message } };
  }
};

const getJsonFromNode = async (path: string) => {
  const response = await fetch(`${getBaseApiReact()}${path}`);
  let body: unknown = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }
  return { status: response.status, body };
};

const defaultDeps = (
  readName: () => string | null | undefined
): GroupCreationStepDeps => ({
  getJson: getJsonFromNode,
  avatarPublished: async (identifier) => {
    const name = readName();
    if (!name) return null;
    const { status, body } = await getJsonFromNode(
      `${getArbitrarySearchSimpleEndpointReact()}?service=THUMBNAIL&identifier=${encodeURIComponent(identifier)}&name=${encodeURIComponent(name)}&prefix=false&limit=20`
    );
    if (status < 200 || status >= 300 || !Array.isArray(body)) return null;
    return body.some(
      (resource) =>
        resource?.identifier === identifier &&
        String(resource?.name ?? '').toLowerCase() === name.toLowerCase()
    );
  },
  publishAvatar: async ({ base64, identifier }) => {
    const response = await window.sendMessage('publishOnQDN', {
      data: base64,
      identifier,
      service: 'THUMBNAIL',
      uploadType: 'base64',
    });
    const answer = response as { error?: unknown } | null | undefined;
    if (answer?.error) throw new Error(String(answer.error));
  },
  now: () => Date.now(),
});

/**
 * Follows the groups this account asked the chain to create (see
 * `groupCreation.ts`): keeps them across restarts, adds each to the member
 * list as soon as its transaction is confirmed, and publishes the avatar that
 * was picked for it. Mounted once, in `Group`.
 */
export function useGroupCreationWatcher(
  myAddress: string | null | undefined,
  deps?: GroupCreationStepDeps
) {
  const { t } = useTranslation(['group', 'core']);
  const [creations, setCreations] = useAtom(groupCreationsAtom);
  const setMemberGroups = useSetAtom(memberGroupsAtom);
  const setPreviews = useSetAtom(createdGroupAvatarPreviewsAtom);
  const userInfo = useAtomValue(userInfoAtom);
  const nameRef = useRef<string | null | undefined>(userInfo?.name);
  nameRef.current = userInfo?.name;
  // Core's own list for this account. A group added before it arrives would
  // look "newly joined" next to every other group once it does (see
  // useBumpNewlyJoinedGroups), and that list has the confirmed group anyway.
  const membersLoadedFor = useAtomValue(memberGroupsLoadedAddressAtom);
  const membersLoadedForRef = useRef(membersLoadedFor);
  membersLoadedForRef.current = membersLoadedFor;
  // Nothing runs while Hub is locked: the avatar publish costs QORT, and
  // notes would show over the lock screen. It all carries on after unlock.
  const isAppLocked = useAtomValue(appLockedAtom);
  const store = useStore();
  const [loadedAddress, setLoadedAddress] = useState<string | null>(null);
  const creationsRef = useRef(creations);
  creationsRef.current = creations;
  const depsRef = useRef(deps);
  depsRef.current = deps;
  const tRef = useRef(t);
  tRef.current = t;
  /**
   * Entries a check is running for: never two at once. Avatar steps use
   * `avatarStepsInFlight`, which outlives this watcher.
   */
  const inFlightRef = useRef(new Set<string>());
  /** When this watcher last asked about each failed entry. */
  const failedAskedAtRef = useRef(new Map<string, number>());
  /** Creations whose failed note was shown while this watcher is mounted. */
  const failedNotifiedRef = useRef(new Set<string>());

  useEffect(() => {
    if (!myAddress) {
      setLoadedAddress(null);
      return;
    }
    const stored = loadGroupCreations(myAddress);
    if (stored.length > 0) {
      setCreations((current) =>
        stored.reduce(
          (list, entry) =>
            list.some((candidate) => candidate.signature === entry.signature)
              ? list
              : [...list, entry],
          current
        )
      );
      setPreviews((current) => {
        const next = { ...current };
        for (const entry of stored) {
          if (entry.groupId && entry.avatar) {
            next[String(entry.groupId)] = avatarDataUrl(entry.avatar);
          }
        }
        return next;
      });
    }
    setLoadedAddress(myAddress);
  }, [myAddress, setCreations, setPreviews]);

  useEffect(() => {
    if (!myAddress || loadedAddress !== myAddress) return;
    saveGroupCreations(myAddress, creations);
  }, [creations, loadedAddress, myAddress]);

  const renderedAt = Date.now();
  const hasWork = creationsForAddress(creations, myAddress).some(
    (entry) =>
      entry.status !== 'failed' || isFailedCreationStillAsked(entry, renderedAt)
  );

  useEffect(() => {
    if (!myAddress || !hasWork || isAppLocked || loadedAddress !== myAddress)
      return;
    let cancelled = false;
    let running = false;
    // Read from the store, not from this render: a lock that lands while a
    // step waits on the node holds before this run is cleaned up.
    const isCurrent = () => !cancelled && !store.get(appLockedAtom);
    // The same after a step: a lock that landed before this run was cleaned
    // up already counts as the run having ended.
    const ended = () => !isCurrent();

    // Saved at once for the entry's own account, not only by the effect
    // above: a publish that ends after a switch or a logout is still written
    // down, so the next sign-in doesn't publish it again.
    const apply = (entry: GroupCreation, result: GroupCreationStepResult) => {
      let next: GroupCreation[] = creationsRef.current;
      setCreations((current) => {
        next = result.entry
          ? upsertGroupCreation(current, result.entry)
          : removeGroupCreation(current, entry.signature);
        return next;
      });
      // The next tick may come before React renders again: it must see this.
      creationsRef.current = next;
      saveGroupCreations(entry.creatorAddress, next);
    };

    const notify = (message: string, type: 'success' | 'error' | 'info') => {
      executeEvent('openGlobalSnackBar', { message, type });
    };

    const tick = async () => {
      if (running || cancelled) return;
      running = true;
      try {
        const stepDeps = depsRef.current ?? defaultDeps(() => nameRef.current);
        const now = Date.now();
        const own = creationsForAddress(creationsRef.current, myAddress).filter(
          (entry) =>
            entry.status !== 'failed' || isFailedCreationStillAsked(entry, now)
        );
        const failedAskedAt = failedAskedAtRef.current;
        for (const listed of own) {
          if (cancelled) return;
          // Read it again: while this run waited on the node about an earlier
          // entry, a publish started before a sign-out or a lock may have
          // ended and removed it. The old copy, still marked as publishing,
          // would be published again.
          const entry = store
            .get(groupCreationsAtom)
            .find((candidate) => candidate.signature === listed.signature);
          if (!entry) continue;
          if (entry.status === 'failed') {
            const askedAt = failedAskedAt.get(entry.signature);
            if (
              askedAt !== undefined &&
              now - askedAt < GROUP_CREATION_FAILED_POLL_MS
            ) {
              continue;
            }
            failedAskedAt.set(entry.signature, now);
          }
          const inFlight =
            entry.status === 'confirmed' && entry.avatar
              ? avatarStepsInFlight
              : inFlightRef.current;
          if (inFlight.has(entry.signature)) continue;
          inFlight.add(entry.signature);
          let result: GroupCreationStepResult;
          try {
            if (entry.status === 'confirmed' && entry.avatar) {
              apply(entry, {
                entry: {
                  ...entry,
                  avatar: { ...entry.avatar, status: 'publishing' },
                },
              });
            }
            result = await runGroupCreationStep(entry, stepDeps, isCurrent);
          } finally {
            inFlight.delete(entry.signature);
          }
          if (result.outcome === 'failed') {
            failedAskedAt.set(entry.signature, Date.now());
          }
          // An entry the user removed meanwhile stays removed.
          if (
            !creationsRef.current.some(
              (candidate) => candidate.signature === entry.signature
            )
          ) {
            continue;
          }
          // A check whose run ended meanwhile (a lock, another account) is
          // asked again next run, so its group still reaches the member list.
          // A publish is recorded all the same: it must not run twice.
          if (ended() && !result.avatar) return;
          // A publish that failed after its run ended (a lock, or a sign-out,
          // which also takes the key away) is tried again by the next run of
          // its account, after asking the node; that run tells if it fails.
          if (ended() && result.avatar?.ok === false && entry.avatar) {
            apply(entry, {
              entry: {
                ...entry,
                avatar: {
                  ...entry.avatar,
                  interrupted: true,
                  status: 'waiting',
                },
              },
            });
            return;
          }
          apply(entry, result);
          if (
            result.outcome === 'confirmed' &&
            entry.avatar &&
            result.entry?.groupId
          ) {
            const dataUrl = avatarDataUrl(entry.avatar);
            const groupId = String(result.entry.groupId);
            setPreviews((current) => ({ ...current, [groupId]: dataUrl }));
          }
          if (result.avatar && !result.avatar.ok && entry.groupId) {
            // Not published: the group must not look as if it had it.
            const groupId = String(entry.groupId);
            setPreviews((current) => {
              const next = { ...current };
              delete next[groupId];
              return next;
            });
          }
          // The notes belong to the account and the unlocked Hub this step
          // started in.
          if (ended()) return;
          const translate = tRef.current;
          if (result.outcome === 'confirmed' && result.memberGroup) {
            const memberGroup = result.memberGroup;
            if (membersLoadedForRef.current === myAddress) {
              setMemberGroups((current: any[]) =>
                withCreatedGroup(current, memberGroup)
              );
            }
            notify(
              translate('group:add_group.ready_message', {
                group_name: entry.groupName,
              }),
              'success'
            );
          }
          // Told once per creation while Hub is signed in: one that comes
          // back and is lost again does not repeat it.
          if (
            result.outcome === 'failed' &&
            !failedNotifiedRef.current.has(entry.signature)
          ) {
            failedNotifiedRef.current.add(entry.signature);
            notify(
              translate('group:add_group.failed_maybe_message', {
                group_name: entry.groupName,
              }),
              'error'
            );
          }
          if (result.avatar && !result.avatar.ok) {
            const values = {
              group_name: entry.groupName,
              error:
                result.avatar.error || translate('core:message.error.generic'),
            };
            // "Update group" is only in the menu of the group's Reticulum
            // chat: the note points to it only when that is on.
            notify(
              store.get(reticulumChatEnabledAtom)
                ? translate('group:add_group.avatar_publish_failed', {
                    ...values,
                    // The menu item that sets a group's avatar, by its label.
                    menu_item: translate('group:context_menu.update_group'),
                  })
                : translate(
                    'group:add_group.avatar_publish_failed_no_update_group',
                    values
                  ),
              'error'
            );
          }
        }
      } finally {
        running = false;
      }
    };

    void tick();
    const timer = window.setInterval(() => void tick(), GROUP_CREATION_POLL_MS);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [
    hasWork,
    isAppLocked,
    loadedAddress,
    myAddress,
    setCreations,
    setMemberGroups,
    setPreviews,
    store,
  ]);
}
