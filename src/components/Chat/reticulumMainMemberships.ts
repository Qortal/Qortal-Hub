import { useSyncExternalStore } from 'react';

/**
 * The groups main holds the signed-in account as a member of: what Hub's
 * window last handed it with `setLocalGroupMemberships`. Main refuses a read
 * mark for any other group ("Local user is not a member of this group"), so
 * the window sends none there: not for a group joined a moment ago until main
 * has it, and not for a group the account was removed from once the window
 * hands main the list without it.
 */
type HeldMemberships = { account: string; groupIds: ReadonlySet<number> };

let held: HeldMemberships = { account: '', groupIds: new Set() };
const listeners = new Set<() => void>();

const groupIdsOf = (values: Iterable<unknown>): Set<number> => {
  const ids = new Set<number>();
  for (const value of values) {
    const groupId = Number(value);
    if (Number.isSafeInteger(groupId) && groupId > 0) ids.add(groupId);
  }
  return ids;
};

const accountOf = (value: unknown): string =>
  typeof value === 'string' ? value.trim() : '';

function publish(next: HeldMemberships): void {
  held = next;
  for (const listener of [...listeners]) listener();
}

/** Main took this list for `account` (or, with no account, holds none). */
export function setMainGroupMemberships(
  account: string,
  groupIds: Iterable<unknown>
): void {
  const address = accountOf(account);
  publish({
    account: address,
    groupIds: address ? groupIdsOf(groupIds) : new Set(),
  });
}

/**
 * While main takes a new list for `account`: only the groups in both the
 * list it holds and the new one count, so a group on its way out gets no
 * read mark and one on its way in waits for main.
 */
export function narrowMainGroupMemberships(
  account: string,
  nextGroupIds: Iterable<unknown>
): void {
  const address = accountOf(account);
  const next = groupIdsOf(nextGroupIds);
  publish({
    account: address,
    groupIds:
      address && held.account === address
        ? new Set([...held.groupIds].filter((groupId) => next.has(groupId)))
        : new Set(),
  });
}

/** Whether main holds `account` as a member of `groupId`. */
export function mainHoldsGroupMembership(
  groupId: unknown,
  account: unknown
): boolean {
  const address = accountOf(account);
  return (
    !!address && address === held.account && held.groupIds.has(Number(groupId))
  );
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

/** `mainHoldsGroupMembership`, kept current in a component. */
export function useMainHoldsGroupMembership(
  groupId: unknown,
  account: unknown
): boolean {
  return useSyncExternalStore(
    subscribe,
    () => mainHoldsGroupMembership(groupId, account),
    () => false
  );
}
