import { atom } from 'jotai';
import type { GroupKeyStates } from '../components/Group/groupE2eKeyLoader';

/**
 * The key state of each private group the signed-in account is in, per key
 * list (`g` the group key, `a` the admin key), for `account` only. It holds no
 * key: the keys themselves stay in the loader and in main.
 */
export const groupE2eKeyStatesAtom = atom<{
  account: string;
  states: GroupKeyStates;
}>({ account: '', states: {} });

/**
 * Key prompts held back while a newer key file spreads on QDN, for `account`
 * only: after a validated notice from an admin about a key above the highest
 * held, or after this account published one. Keyed `<groupId>:<scope>`; a hold
 * ends at `until` (ms), or once a key numbered `keyNumber` or above is held.
 */
export type GroupKeyPromptHold = { keyNumber: number; until: number };

export const groupKeyPromptHoldsAtom = atom<{
  account: string;
  holds: Record<string, GroupKeyPromptHold>;
}>({ account: '', holds: {} });

/**
 * Groups whose group key was asked for because an admin was removed, for
 * `account` only: the group key's newest file time then (ms), by group ID.
 * Set by the key prompt when it shows the removal, and by an admin key update
 * that leaves out an address the key it replaced was sealed for (wherever it
 * was published from). The group key is asked for until a newer group key
 * file is loaded, also once the admin key alone was updated (it then no
 * longer lists the removed admin).
 */
export const groupKeyAdminRemovalsAtom = atom<{
  account: string;
  groups: Record<string, number>;
}>({ account: '', groups: {} });
