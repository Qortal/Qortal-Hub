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
