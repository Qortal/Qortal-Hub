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
