import { executeEvent } from '../../../utils/events';
import { HOME_EDIT_LAYOUT_EVENT } from './homeDesktopConstants';

// Home's grid only listens while Home is on screen, and the settings window
// can open elsewhere too (from the account panel), so a request is kept until
// the grid takes it.
let requested = false;

/** Starts Edit Home: at once on Home, otherwise once Home shows. */
export const requestHomeLayoutEdit = () => {
  requested = true;
  executeEvent('open-home-mode', {});
  executeEvent(HOME_EDIT_LAYOUT_EVENT, {});
};

/** Whether Edit Home was asked for since the last call. */
export const takeHomeLayoutEditRequest = () => {
  const wasRequested = requested;
  requested = false;
  return wasRequested;
};
