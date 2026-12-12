/** What the Hub page, its preload and main share about docked DevTools. */

/** The session of the views that show an app's DevTools: in memory only. */
export const DEVTOOLS_VIEW_PARTITION = 'hub-devtools';
export const DEVTOOLS_REQUEST_CHANNEL = 'hubDevTools:request';
export const DEVTOOLS_DOCK_CHANNEL = 'hubDevTools:dock';
export const DEVTOOLS_PLACE_CHANNEL = 'hubDevTools:place';
export const DEVTOOLS_UNDOCK_CHANNEL = 'hubDevTools:undock';

/** Main asks the Hub page to show or hide a tab's DevTools. */
export type DevToolsRequest = { tabId: string; action: 'toggle' | 'open' };

/** Where the panel shows the DevTools, in the Hub page's CSS pixels. */
export type DevToolsRect = {
  x: number;
  y: number;
  width: number;
  height: number;
};
