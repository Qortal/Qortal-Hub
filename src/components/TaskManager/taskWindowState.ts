import { atom } from 'jotai';
import type { SeenTasks } from './txWindowData';

/**
 * Whether the ongoing transactions window is open. The nav bar keeps its
 * button (and so the window) while it is, so the last transaction can be
 * seen reaching Done; once closed with nothing on its way, the button goes.
 * Its own module, so the bar's tests can stand TaskManager in for a stub.
 */
export const taskWindowOpenAtom = atom(false);

/**
 * The tasks the window has seen (newTasksSince), kept outside TaskManager
 * so a remount of the bar doesn't open a window the user closed.
 */
export const taskWindowSeenAtom = atom<SeenTasks>({
  account: null,
  keys: [],
  unsignedGroups: [],
});
