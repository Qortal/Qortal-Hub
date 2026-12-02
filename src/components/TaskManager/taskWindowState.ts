import { atom } from 'jotai';

/**
 * Whether the ongoing transactions window is open. The nav bar keeps its
 * button (and so the window) while it is, also when signed out. Its own
 * module, so the bar's tests can stand TaskManager in for a stub.
 */
export const taskWindowOpenAtom = atom(false);

/**
 * The tasks the window has shown done or dropped (opened or closed while
 * they were), so the bar's button is neutral again until the next one.
 * Kept outside TaskManager so a remount of the bar doesn't show them as
 * new.
 */
export const taskWindowSeenAtom = atom<string[]>([]);
