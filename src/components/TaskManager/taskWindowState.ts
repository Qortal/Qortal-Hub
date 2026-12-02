import { atom } from 'jotai';

/**
 * Whether the ongoing transactions window is open. The nav bar keeps its
 * button (and so the window) while it is, so the last transaction can be
 * seen reaching Done; once closed with nothing on its way, the button goes.
 * Its own module, so the bar's tests can stand TaskManager in for a stub.
 */
export const taskWindowOpenAtom = atom(false);
