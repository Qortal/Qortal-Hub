import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useAtomValue, useSetAtom } from 'jotai';
import { selectAtom } from 'jotai/utils';
import { getBaseApiReact } from '../../App';
import { groupAvatarAdminNamesAtom } from '../../atoms/global';
import {
  isNullOwner,
  noteGroupAvatarPublished,
  resolveAdminGroupAvatarName,
} from './groupAvatarName';

export type GroupAvatarSubject = {
  groupId: number | string;
  /** The owner's address, when known. */
  owner?: string | null;
  /** The owner's primary name, when the owner has one. */
  ownerName?: string | null;
};

/** How long an answer for a group owned by the null account is reused. */
export const GROUP_AVATAR_ANSWER_TTL_MS = 10 * 60_000;
/** Wait before asking again after Core couldn't be read. */
export const GROUP_AVATAR_RETRY_MS = 30_000;
/** Times in a row a mounted list asks again after failures. */
export const GROUP_AVATAR_MAX_RETRIES = 3;

const trimmed = (value: unknown) =>
  typeof value === 'string' ? value.trim() : '';

type Answer = { name: string; base: string; at: number };

const pickAnswers = (all: Record<string, Answer>, keys: string) => {
  const picked: Record<string, Answer> = {};
  for (const key of keys ? keys.split(',') : []) {
    if (all[key]) picked[key] = all[key];
  }
  return picked;
};

const sameAnswers = (
  left: Record<string, Answer>,
  right: Record<string, Answer>
) => {
  const leftKeys = Object.keys(left);
  return (
    leftKeys.length === Object.keys(right).length &&
    leftKeys.every((key) => left[key] === right[key])
  );
};

const keyOf = (groupId: unknown) => {
  const id = Number(groupId);
  return Number.isSafeInteger(id) && id > 0 ? String(id) : '';
};

/**
 * The name whose `qortal_group_avatar_<id>` picture is each group's avatar,
 * by group id (null for none or not known yet). The owner's name when the
 * owner has one; for a group owned by the null account, the name of the
 * newest picture a current admin published (see `groupAvatarName.ts`),
 * whatever name came with it: the null account has none, so a name given
 * with it is a former owner's that the caller still holds.
 */
export const useGroupAvatarNames = (
  subjects: GroupAvatarSubject[]
): Record<string, string | null> => {
  const base = getBaseApiReact();
  const setAnswers = useSetAtom(groupAvatarAdminNamesAtom);
  // Bumped to ask again: after a failure, and when an answer reaches its time.
  const [round, setRound] = useState(0);
  const retriesRef = useRef({ base, count: 0 });

  const adminRun = useMemo(() => {
    const ids = new Set<string>();
    for (const subject of subjects ?? []) {
      const key = keyOf(subject?.groupId);
      // The null account has no name: one given with it is a former owner's.
      if (key && isNullOwner(subject?.owner)) {
        ids.add(key);
      }
    }
    return [...ids].sort();
  }, [subjects]);
  const adminRunKey = adminRun.join(',');

  // Only this view's groups: an answer for another group re-renders nothing.
  const pickedAtom = useMemo(
    () =>
      selectAtom(
        groupAvatarAdminNamesAtom,
        (all) => pickAnswers(all, adminRunKey),
        sameAnswers
      ),
    [adminRunKey]
  );
  const answers = useAtomValue(pickedAtom);

  // The groups to ask about as of this render: no answer for this node yet,
  // or one past its time.
  const now = Date.now();
  const dueKey = adminRun
    .filter((key) => {
      const answer = answers[key];
      return (
        !answer ||
        answer.base !== base ||
        now - answer.at >= GROUP_AVATAR_ANSWER_TTL_MS
      );
    })
    .join(',');

  useEffect(() => {
    if (!dueKey) return undefined;
    if (retriesRef.current.base !== base) {
      retriesRef.current = { base, count: 0 };
    }
    let active = true;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    void Promise.all(
      dueKey.split(',').map((key) => {
        const startedAt = Date.now();
        return resolveAdminGroupAvatarName(key, base).then(
          (name) => {
            // Kept even after unmount: the answer is the same for every view.
            setAnswers((previous) => {
              const current = previous[key];
              // An answer written since this one was asked for (another
              // node's, or this Hub's own publish) is newer: it stays.
              if (current && current.at >= startedAt) return previous;
              return { ...previous, [key]: { name, base, at: Date.now() } };
            });
            return true;
          },
          () => false
        );
      })
    ).then((results) => {
      if (!active) return;
      const retries = retriesRef.current;
      if (results.every(Boolean)) {
        // Answered: a later failure gets its own tries again.
        if (retries.base === base) retries.count = 0;
        return;
      }
      if (retries.base !== base || retries.count >= GROUP_AVATAR_MAX_RETRIES) {
        return;
      }
      retries.count += 1;
      retryTimer = setTimeout(() => {
        if (active) setRound((value) => value + 1);
      }, GROUP_AVATAR_RETRY_MS);
    });
    return () => {
      active = false;
      if (retryTimer) clearTimeout(retryTimer);
    };
  }, [base, dueKey, round, setAnswers]);

  // A view that stays on screen asks again when its oldest answer is due.
  useEffect(() => {
    let next = Infinity;
    for (const key of adminRunKey ? adminRunKey.split(',') : []) {
      const answer = answers[key];
      if (answer && answer.base === base) {
        next = Math.min(next, answer.at + GROUP_AVATAR_ANSWER_TTL_MS);
      }
    }
    if (!Number.isFinite(next)) return undefined;
    const timer = setTimeout(
      () => setRound((value) => value + 1),
      Math.max(next - Date.now(), 1_000)
    );
    return () => clearTimeout(timer);
  }, [adminRunKey, answers, base]);

  return useMemo(() => {
    const names: Record<string, string | null> = {};
    for (const subject of subjects ?? []) {
      const key = keyOf(subject?.groupId);
      if (!key) continue;
      const nullOwner = isNullOwner(subject?.owner);
      const ownerName = trimmed(subject?.ownerName);
      if (ownerName && !nullOwner) {
        names[key] = ownerName;
        continue;
      }
      const answer = nullOwner ? answers[key] : undefined;
      names[key] =
        answer && answer.base === base && answer.name ? answer.name : null;
    }
    return names;
  }, [answers, base, subjects]);
};

/** `useGroupAvatarNames` for one group. */
export const useGroupAvatarName = (
  groupId: number | string | null | undefined,
  owner?: string | null,
  ownerName?: string | null
): string | null => {
  const subjects = useMemo(
    () => (groupId == null ? [] : [{ groupId, owner, ownerName }]),
    [groupId, owner, ownerName]
  );
  const key = keyOf(groupId);
  return useGroupAvatarNames(subjects)[key] ?? null;
};

/** Records this Hub's own new picture for a group, so it shows at once. */
export const useRememberGroupAvatar = () => {
  const setAnswers = useSetAtom(groupAvatarAdminNamesAtom);
  return useCallback(
    (groupId: number | string, name: string) => {
      const key = keyOf(groupId);
      const value = trimmed(name);
      if (!key || !value) return;
      const base = getBaseApiReact();
      noteGroupAvatarPublished(key, value, base);
      setAnswers((previous) => ({
        ...previous,
        [key]: { name: value, base, at: Date.now() },
      }));
    },
    [setAnswers]
  );
};
