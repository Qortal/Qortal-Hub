/**
 * DevTools docked in Hub's window, as they were before Q-Apps became
 * webviews.
 *
 * In 3.0.3 a Q-App was a frame of the Hub page, so Toggle Developer Tools
 * docked the page's DevTools at the window's side, and they showed the app
 * too. A webview is a page of its own: the Hub page's DevTools don't reach
 * into it, and Electron opens a webview's own DevTools in a window of their
 * own. So the DevTools of the app on screen are shown in a view main puts
 * over the panel the Hub page leaves for them beside the app
 * (DevToolsPanel), through setDevToolsWebContents. Electron 44 connects
 * DevTools shown in a WebContentsView, not in a <webview>. A view is drawn
 * above the page, so the Hub page hides it while one of its dialogs, menus
 * or cards is over it. With no app on screen, Toggle Developer Tools opens
 * the Hub page's own DevTools, which Electron docks as before.
 *
 * No Electron import, so the preload can use it too.
 */
import type { TabShortcutKey } from './tab-shortcuts';
import { typedLetter } from './tab-shortcuts';
import {
  DEVTOOLS_DOCK_CHANNEL,
  DEVTOOLS_PLACE_CHANNEL,
  DEVTOOLS_REQUEST_CHANNEL,
  DEVTOOLS_UNDOCK_CHANNEL,
  DEVTOOLS_VIEW_PARTITION,
  type DevToolsRequest,
} from './devtools-dock-types';

/** The view's page: only the DevTools load in it, in a session of its own. */
export const DEVTOOLS_VIEW_PREFERENCES = {
  contextIsolation: true,
  nodeIntegration: false,
  partition: DEVTOOLS_VIEW_PARTITION,
  sandbox: true,
  webviewTag: false,
} as const;

/** Toggle Developer Tools' keys: Ctrl+Shift+I, or Option+Command+I on a Mac. */
export function isDevToolsKey(
  input: TabShortcutKey,
  platform: string
): boolean {
  if (input.type !== 'keyDown') return false;
  const { control, shift, alt, meta } = input;
  const held =
    platform === 'darwin'
      ? meta && alt && !control && !shift
      : control && shift && !alt && !meta;
  return held && typedLetter(input) === 'i';
}

/** The parts of an app's webview the dock uses. */
export type DockGuest = {
  readonly id: number;
  isDestroyed(): boolean;
  once(event: 'destroyed', listener: () => void): unknown;
  setDevToolsWebContents(devToolsWebContents: DockViewPage): void;
  openDevTools(options: { mode: 'detach' }): void;
  closeDevTools(): void;
  inspectElement(x: number, y: number): void;
};

/** The page of a view that shows an app's DevTools. */
export type DockViewPage = {
  readonly id: number;
  isDestroyed(): boolean;
  isFocused(): boolean;
  on(
    event: 'will-navigate',
    listener: (event: { preventDefault(): void; url?: string }) => void
  ): unknown;
  setWindowOpenHandler(handler: () => { action: 'deny' }): void;
};

/** A view over the Hub page, in the main window, that shows them. */
export type DockView = {
  readonly webContents: DockViewPage;
  setBounds(bounds: {
    x: number;
    y: number;
    width: number;
    height: number;
  }): void;
  setVisible(visible: boolean): void;
  /** Takes it out of the window and closes its page. */
  destroy(): void;
};

type HubPage = {
  isDestroyed(): boolean;
  send(channel: string, ...args: unknown[]): void;
  toggleDevTools(): void;
  getZoomFactor(): number;
  focus(): void;
};

type KeySource = {
  on(
    event: 'before-input-event',
    listener: (event: { preventDefault(): void }, input: TabShortcutKey) => void
  ): unknown;
};

export type DevToolsDockDeps = {
  /** The main window's Hub page. */
  hubPage: () => HubPage | null;
  /** The tab of the Q-App or website on screen: null for Home, Hub's own
   * pages and windows, or while Hub is locked (hub-zoom's report). */
  screenTabId: () => string | null;
  /** The same for a key typed in an app or its DevTools: also while the Hub
   * page says one of its windows has the keyboard (hub-zoom's shownAppTab). */
  shownTabId: () => string | null;
  /** Every webview Hub registered as a Q-App or website. */
  guests: () => Iterable<DockGuest>;
  /** One of them by its id, else null. */
  guestById: (id: number) => DockGuest | null;
  /** The tab a registered webview shows: null for a Home widget's. */
  tabOf: (guest: DockGuest) => string | null;
  /** A new view in the main window, hidden; null with no window. */
  createView: () => DockView | null;
  now?: () => number;
};

/** How long Inspect element waits for the DevTools it asked for. */
export const INSPECT_WAIT_MS = 15_000;

const isId = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

/** The largest coordinate the Hub page may give (a window is far smaller). */
const MAX_PX = 100_000;

/**
 * Where a view goes, in window pixels, from a rect of the Hub page's CSS
 * pixels: null for one with no size, undefined for anything else.
 */
export function viewBounds(
  rect: unknown,
  zoomFactor: number
): { x: number; y: number; width: number; height: number } | null | undefined {
  if (!rect || typeof rect !== 'object') return undefined;
  const { x, y, width, height } = rect as Record<string, unknown>;
  const values = [x, y, width, height];
  const valid = values.every(
    (value) =>
      typeof value === 'number' &&
      Number.isFinite(value) &&
      value >= 0 &&
      value <= MAX_PX
  );
  if (!valid) return undefined;
  const zoom = Number.isFinite(zoomFactor) && zoomFactor > 0 ? zoomFactor : 1;
  // Edges rounded, so the view meets the panel's edges with no gap.
  const left = Math.round((x as number) * zoom);
  const top = Math.round((y as number) * zoom);
  const right = Math.round(((x as number) + (width as number)) * zoom);
  const bottom = Math.round(((y as number) + (height as number)) * zoom);
  return right > left && bottom > top
    ? { x: left, y: top, width: right - left, height: bottom - top }
    : null;
}

export class DevToolsDock {
  /** The view that shows each app's DevTools, by the app's webview id. */
  private readonly views = new Map<number, DockView>();
  /** Inspect element on an app whose DevTools weren't shown yet. */
  private readonly pendingInspect = new Map<
    number,
    { x: number; y: number; at: number }
  >();
  private readonly watched = new WeakSet<DockGuest>();

  constructor(private readonly deps: DevToolsDockDeps) {}

  /**
   * Toggle Developer Tools, from the View menu or its keys anywhere: the
   * DevTools of the app in the tab on screen, beside it, else the Hub page's
   * own. That tab is `onScreen`, as the Hub page reports it when left out;
   * keys typed in an app or its DevTools pass `shownTabId`, as they show
   * that none of Hub's windows has the keyboard, whatever the page last said.
   */
  toggle(onScreen: string | null = this.deps.screenTabId()): void {
    const hub = this.deps.hubPage();
    if (!hub || hub.isDestroyed()) return;
    const tabId = this.appTabOnScreen(onScreen);
    if (tabId) {
      this.request(hub, { tabId, action: 'toggle' });
      return;
    }
    hub.toggleDevTools();
  }

  /** Inspect element (Dev Mode's right-click menu), at a point of `guest`. */
  inspect(guest: DockGuest, x: number, y: number): void {
    if (guest.isDestroyed()) return;
    if (this.views.has(guest.id)) {
      guest.inspectElement(x, y);
      return;
    }
    const tabId = this.deps.tabOf(guest);
    const hub = this.deps.hubPage();
    if (!tabId || !hub || hub.isDestroyed()) {
      // A Home widget has no tab to show them beside: their own window.
      guest.inspectElement(x, y);
      return;
    }
    this.watch(guest);
    this.pendingInspect.set(guest.id, { x, y, at: this.now() });
    this.request(hub, { tabId, action: 'open' });
  }

  /** The Hub page's panel for an app is up: its DevTools, in a new view. */
  dock(guestId: unknown): boolean {
    if (!isId(guestId)) return false;
    const guest = this.deps.guestById(guestId);
    if (!guest || guest.isDestroyed()) return false;
    if (this.views.has(guestId)) return true;
    const view = this.deps.createView();
    if (!view) return false;
    const page = view.webContents;
    page.setWindowOpenHandler(() => ({ action: 'deny' }));
    // Electron loads the DevTools in it; it goes to no other page.
    page.on('will-navigate', (event) => {
      if (!event.url?.startsWith('devtools://')) event.preventDefault();
    });
    this.views.set(guestId, view);
    this.watch(guest);
    // Electron takes a new page for them only while they are closed.
    guest.closeDevTools();
    guest.setDevToolsWebContents(page);
    // "detach" leaves the dock buttons out of them: the panel docks them.
    guest.openDevTools({ mode: 'detach' });
    const pending = this.pendingInspect.get(guestId);
    this.pendingInspect.delete(guestId);
    if (pending && this.now() - pending.at <= INSPECT_WAIT_MS) {
      guest.inspectElement(pending.x, pending.y);
    }
    return true;
  }

  /**
   * Where the panel shows an app's DevTools, in the Hub page's CSS pixels;
   * null hides them (the tab hidden, or a Hub dialog over them).
   */
  place(guestId: unknown, rect: unknown): boolean {
    if (!isId(guestId)) return false;
    const view = this.views.get(guestId);
    if (!view) return false;
    const bounds = rect === null ? null : viewBounds(rect, this.zoom());
    if (bounds === undefined) return false;
    if (bounds) view.setBounds(bounds);
    else this.releaseKeys(view);
    view.setVisible(bounds !== null);
    return true;
  }

  /** The panel closed: the app's DevTools close, and their view goes. */
  undock(guestId: unknown): boolean {
    if (!isId(guestId)) return false;
    const view = this.views.get(guestId);
    if (!view) return false;
    this.views.delete(guestId);
    const guest = this.deps.guestById(guestId);
    if (guest && !guest.isDestroyed()) guest.closeDevTools();
    this.releaseKeys(view);
    view.destroy();
    return true;
  }

  /** The Hub page reloaded or went: its panels went with it. */
  closeAll(): void {
    for (const guestId of [...this.views.keys()]) this.undock(guestId);
  }

  /** Ctrl+Shift+I typed in an app or its DevTools: they miss the menu. */
  installKey(source: KeySource, platform: string): void {
    source.on('before-input-event', (event, input) => {
      if (!isDevToolsKey(input, platform)) return;
      event.preventDefault();
      if (!input.isAutoRepeat) this.toggle(this.deps.shownTabId());
    });
  }

  /** `tabId` if a webview Hub registered shows it, else null. */
  private appTabOnScreen(tabId: string | null): string | null {
    if (!tabId) return null;
    for (const guest of this.deps.guests()) {
      if (!guest.isDestroyed() && this.deps.tabOf(guest) === tabId) {
        return tabId;
      }
    }
    return null;
  }

  private request(hub: HubPage, request: DevToolsRequest): void {
    try {
      hub.send(DEVTOOLS_REQUEST_CHANNEL, request);
    } catch {
      // The Hub page is reloading: nothing to show them in.
    }
  }

  private watch(guest: DockGuest): void {
    if (this.watched.has(guest)) return;
    this.watched.add(guest);
    const guestId = guest.id;
    // The app's tab closed or its page reloaded: its DevTools' view goes.
    guest.once('destroyed', () => {
      this.pendingInspect.delete(guestId);
      const view = this.views.get(guestId);
      this.views.delete(guestId);
      view?.destroy();
    });
  }

  /**
   * The keys go back to the Hub page from DevTools that hide or go: else
   * what is typed in a Hub dialog or the lock screen could reach them.
   */
  private releaseKeys(view: DockView): void {
    const page = view.webContents;
    if (page.isDestroyed() || !page.isFocused()) return;
    const hub = this.deps.hubPage();
    if (hub && !hub.isDestroyed()) hub.focus();
  }

  private zoom(): number {
    const hub = this.deps.hubPage();
    return hub && !hub.isDestroyed() ? hub.getZoomFactor() : 1;
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }
}

/** Main side: the Hub page's dock requests, from the Hub page only. */
export function registerDevToolsDockIpc({
  ipcMain,
  checkSender,
  dock,
}: {
  ipcMain: {
    handle(
      channel: string,
      listener: (event: unknown, ...args: unknown[]) => unknown
    ): void;
  };
  checkSender: (event: never) => void;
  dock: DevToolsDock;
}): void {
  ipcMain.handle(DEVTOOLS_DOCK_CHANNEL, (event, guestId) => {
    checkSender(event as never);
    return dock.dock(guestId);
  });
  ipcMain.handle(DEVTOOLS_PLACE_CHANNEL, (event, guestId, rect) => {
    checkSender(event as never);
    return dock.place(guestId, rect);
  });
  ipcMain.handle(DEVTOOLS_UNDOCK_CHANNEL, (event, guestId) => {
    checkSender(event as never);
    return dock.undock(guestId);
  });
}

type IpcListener = (event: unknown, ...args: any[]) => void;

/** Preload side: calls back with each request until the result is called. */
export function subscribeDevToolsRequests(
  ipc: {
    on(channel: string, listener: IpcListener): unknown;
    removeListener(channel: string, listener: IpcListener): unknown;
  },
  callback: (request: DevToolsRequest) => void
): () => void {
  const listener: IpcListener = (_event, request: unknown) => {
    if (!request || typeof request !== 'object') return;
    const { tabId, action } = request as Partial<DevToolsRequest>;
    if (typeof tabId !== 'string') return;
    if (action !== 'toggle' && action !== 'open') return;
    callback({ tabId, action });
  };
  ipc.on(DEVTOOLS_REQUEST_CHANNEL, listener);
  return () => {
    ipc.removeListener(DEVTOOLS_REQUEST_CHANNEL, listener);
  };
}
