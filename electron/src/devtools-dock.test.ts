import { EventEmitter } from 'events';
import { describe, expect, it, vi } from 'vitest';
import {
  DEVTOOLS_VIEW_PREFERENCES,
  DevToolsDock,
  INSPECT_WAIT_MS,
  isDevToolsKey,
  registerDevToolsDockIpc,
  subscribeDevToolsRequests,
  viewBounds,
} from './devtools-dock';
import {
  DEVTOOLS_DOCK_CHANNEL,
  DEVTOOLS_PLACE_CHANNEL,
  DEVTOOLS_REQUEST_CHANNEL,
  DEVTOOLS_UNDOCK_CHANNEL,
  DEVTOOLS_VIEW_PARTITION,
} from './devtools-dock-types';
import type { TabShortcutKey } from './tab-shortcuts';

/** An app's webview, or the page of a view, as main sees it. */
class FakeContents extends EventEmitter {
  destroyed = false;
  focused = false;
  calls: unknown[][] = [];
  openHandler: (() => unknown) | null = null;
  constructor(readonly id: number) {
    super();
  }
  isDestroyed() {
    return this.destroyed;
  }
  isFocused() {
    return this.focused;
  }
  destroy() {
    this.destroyed = true;
    this.emit('destroyed');
  }
  setDevToolsWebContents(page: { id: number }) {
    this.calls.push(['setDevToolsWebContents', page.id]);
  }
  openDevTools(options: unknown) {
    this.calls.push(['openDevTools', options]);
  }
  closeDevTools() {
    this.calls.push(['closeDevTools']);
  }
  inspectElement(x: number, y: number) {
    this.calls.push(['inspectElement', x, y]);
  }
  setWindowOpenHandler(handler: () => unknown) {
    this.openHandler = handler;
  }
}

/** A view in the main window. */
class FakeView {
  bounds: unknown[] = [];
  visible: boolean[] = [];
  destroyed = false;
  constructor(readonly webContents: FakeContents) {}
  setBounds(bounds: unknown) {
    this.bounds.push(bounds);
  }
  setVisible(visible: boolean) {
    this.visible.push(visible);
  }
  destroy() {
    this.destroyed = true;
  }
}

const setup = () => {
  const state = {
    screen: 'tab-1' as string | null,
    /** The tab on screen for keys typed in an app: `screen` when unset. */
    shown: undefined as string | null | undefined,
    clock: 1_000,
    zoom: 1,
    window: true,
  };
  const hub = {
    destroyed: false,
    isDestroyed() {
      return this.destroyed;
    },
    send: vi.fn<(channel: string, ...args: unknown[]) => void>(),
    toggleDevTools: vi.fn<() => void>(),
    getZoomFactor: () => state.zoom,
    focus: vi.fn<() => void>(),
  };
  // Two tabs' apps, and a Home widget (no tab).
  const app = new FakeContents(11);
  const other = new FakeContents(13);
  const widget = new FakeContents(12);
  const guests = [app, other, widget];
  const listed = new Set<FakeContents>(guests);
  const tabs = new Map<object, string>([
    [app, 'tab-1'],
    [other, 'tab-2'],
  ]);
  const views: FakeView[] = [];
  const lookups: unknown[] = [];
  const dock = new DevToolsDock({
    hubPage: () => hub,
    screenTabId: () => state.screen,
    shownTabId: () => (state.shown === undefined ? state.screen : state.shown),
    guests: () => guests,
    guestById: (id) => {
      lookups.push(id);
      return (
        guests.find((guest) => guest.id === id && listed.has(guest)) ?? null
      );
    },
    tabOf: (guest) => tabs.get(guest) ?? null,
    createView: () => {
      if (!state.window) return null;
      const view = new FakeView(new FakeContents(100 + views.length));
      views.push(view);
      return view;
    },
    now: () => state.clock,
  });
  const lastView = () => views[views.length - 1];
  return {
    app,
    dock,
    hub,
    lastView,
    listed,
    lookups,
    other,
    state,
    views,
    widget,
  };
};

/** The view's page: where Electron loads the DevTools. */
const devToolsPage = (view: FakeView) => view.webContents;

const key = (input: Partial<TabShortcutKey>): TabShortcutKey => ({
  type: 'keyDown',
  key: 'I',
  code: 'KeyI',
  control: true,
  shift: true,
  alt: false,
  meta: false,
  ...input,
});

describe('Toggle Developer Tools', () => {
  it('asks the Hub page for the DevTools of the app on screen', () => {
    const { dock, hub } = setup();
    dock.toggle();
    expect(hub.send).toHaveBeenCalledWith(DEVTOOLS_REQUEST_CHANNEL, {
      tabId: 'tab-1',
      action: 'toggle',
    });
    expect(hub.toggleDevTools).not.toHaveBeenCalled();
  });

  it.each([
    ['nothing of an app is on screen (Home, a Hub window, a locked Hub)', null],
    ['the tab on screen holds no app Hub registered', 'tab-9'],
  ])('opens the Hub page’s own DevTools when %s', (_case, screen) => {
    const { dock, hub, state } = setup();
    state.screen = screen;
    dock.toggle();
    expect(hub.toggleDevTools).toHaveBeenCalledTimes(1);
    expect(hub.send).not.toHaveBeenCalled();
  });

  it('opens the Hub page’s own once the app on screen is gone', () => {
    const { app, dock, hub } = setup();
    app.destroy();
    dock.toggle();
    expect(hub.toggleDevTools).toHaveBeenCalledTimes(1);
  });

  it('does nothing while the Hub page is gone', () => {
    const { dock, hub, state } = setup();
    hub.destroyed = true;
    dock.toggle();
    state.screen = null;
    dock.toggle();
    expect(hub.send).not.toHaveBeenCalled();
    expect(hub.toggleDevTools).not.toHaveBeenCalled();
  });
});

describe('Toggle Developer Tools from a key typed in an app', () => {
  // The Hub page last said one of its windows had the keyboard, with app 1
  // on screen behind it. It learns of the keyboard leaving them from focus
  // events only, which a window in the background never gets.
  const typedInApp = (shown: string | null) => {
    const { dock, hub, state } = setup();
    state.screen = null;
    state.shown = shown;
    const source = new EventEmitter();
    dock.installKey(source as never, 'linux');
    const type = () =>
      source.emit('before-input-event', { preventDefault: vi.fn() }, key({}));
    return { dock, hub, type };
  };

  it('shows or hides the app’s DevTools: none of Hub’s windows has the keyboard', () => {
    const { hub, type } = typedInApp('tab-1');
    type();
    expect(hub.send).toHaveBeenCalledWith(DEVTOOLS_REQUEST_CHANNEL, {
      tabId: 'tab-1',
      action: 'toggle',
    });
    expect(hub.toggleDevTools).not.toHaveBeenCalled();
  });

  it('still opens the Hub page’s own from the View menu then', () => {
    const { dock, hub } = typedInApp('tab-1');
    dock.toggle();
    expect(hub.toggleDevTools).toHaveBeenCalledTimes(1);
    expect(hub.send).not.toHaveBeenCalled();
  });

  it.each([
    ['nothing of an app is on screen (Home, a locked Hub)', null],
    ['the tab on screen holds no app Hub registered', 'tab-9'],
  ])('opens the Hub page’s own when %s', (_case, shown) => {
    const { hub, type } = typedInApp(shown);
    type();
    expect(hub.toggleDevTools).toHaveBeenCalledTimes(1);
    expect(hub.send).not.toHaveBeenCalled();
  });
});

describe('an app’s DevTools in a view', () => {
  it('closes what the app had, then shows them in a new view, without dock buttons', () => {
    const { app, dock, lastView } = setup();
    expect(dock.dock(11)).toBe(true);
    expect(app.calls).toEqual([
      ['closeDevTools'],
      ['setDevToolsWebContents', devToolsPage(lastView()).id],
      ['openDevTools', { mode: 'detach' }],
    ]);
  });

  it('makes one view per app, however often the panel asks', () => {
    const { app, dock, views } = setup();
    dock.dock(11);
    app.calls = [];
    expect(dock.dock(11)).toBe(true);
    expect(views).toHaveLength(1);
    expect(app.calls).toEqual([]);
    expect(dock.dock(13)).toBe(true);
    expect(views).toHaveLength(2);
  });

  it.each([
    ['an id that isn’t one', '11'],
    ['no id', 0],
    ['part of an id', 11.5],
    ['a number too large to be an id', 2 ** 53],
  ])('refuses %s without looking it up', (_case, guestId) => {
    const { app, dock, lookups, views } = setup();
    expect(dock.dock(guestId)).toBe(false);
    expect(lookups).toEqual([]);
    expect(views).toHaveLength(0);
    expect(app.calls).toEqual([]);
  });

  it('refuses an app Hub doesn’t know or that is gone, or with no window', () => {
    const { app, dock, other, state, views } = setup();
    expect(dock.dock(99)).toBe(false);
    other.destroy();
    expect(dock.dock(13)).toBe(false);
    state.window = false;
    expect(dock.dock(11)).toBe(false);
    expect(views).toHaveLength(0);
    expect(app.calls).toEqual([]);
  });

  it('keeps the view’s page on the DevTools: no other page, no windows', () => {
    const { dock, lastView } = setup();
    dock.dock(11);
    const page = devToolsPage(lastView());
    const navigate = (url: string) => {
      const event = { url, preventDefault: vi.fn() };
      page.emit('will-navigate', event);
      return event.preventDefault.mock.calls.length > 0;
    };
    expect(navigate('https://example.com/')).toBe(true);
    expect(navigate('file:///etc/hosts')).toBe(true);
    // The DevTools loading themselves again (after a setting changed).
    expect(navigate('devtools://devtools/bundled/devtools_app.html')).toBe(
      false
    );
    expect(page.openHandler?.()).toEqual({ action: 'deny' });
  });
});

describe('the view’s page', () => {
  it('gets no preload, no Node, no webviews, and a session of its own', () => {
    expect(DEVTOOLS_VIEW_PREFERENCES).toEqual({
      contextIsolation: true,
      nodeIntegration: false,
      partition: DEVTOOLS_VIEW_PARTITION,
      sandbox: true,
      webviewTag: false,
    });
    // In memory only: no "persist:" session on disk.
    expect(DEVTOOLS_VIEW_PARTITION.startsWith('persist:')).toBe(false);
  });
});

describe('the view’s place', () => {
  it('puts it over the panel, in window pixels at the Hub page’s zoom', () => {
    const { dock, lastView, state } = setup();
    dock.dock(11);
    state.zoom = 1.5;
    expect(dock.place(11, { x: 100, y: 40, width: 480.4, height: 600 })).toBe(
      true
    );
    expect(lastView().bounds).toEqual([
      { x: 150, y: 60, width: 721, height: 900 },
    ]);
    expect(lastView().visible).toEqual([true]);
  });

  it('hides it, and shows it again where the panel is', () => {
    const { dock, lastView } = setup();
    dock.dock(11);
    expect(dock.place(11, null)).toBe(true);
    expect(lastView().bounds).toEqual([]);
    dock.place(11, { x: 10, y: 20, width: 300, height: 400 });
    expect(lastView().bounds).toEqual([
      { x: 10, y: 20, width: 300, height: 400 },
    ]);
    expect(lastView().visible).toEqual([false, true]);
  });

  it('gives the keys back to the Hub page when it hides with them', () => {
    const { dock, hub, lastView } = setup();
    dock.dock(11);
    dock.place(11, null);
    expect(hub.focus).not.toHaveBeenCalled();
    // Typing in the DevTools when a Hub dialog or the lock screen comes.
    dock.place(11, { x: 10, y: 20, width: 300, height: 400 });
    devToolsPage(lastView()).focused = true;
    dock.place(11, null);
    expect(hub.focus).toHaveBeenCalledTimes(1);
  });

  it('hides it for a panel with no size', () => {
    const { dock, lastView } = setup();
    dock.dock(11);
    expect(dock.place(11, { x: 10, y: 20, width: 0, height: 400 })).toBe(true);
    expect(lastView().bounds).toEqual([]);
    expect(lastView().visible).toEqual([false]);
  });

  it.each([
    ['a negative place', { x: -1, y: 0, width: 10, height: 10 }],
    ['a place past any window', { x: 0, y: 0, width: 1e6, height: 10 }],
    ['a place that is no number', { x: NaN, y: 0, width: 10, height: 10 }],
    ['a place with a part missing', { x: 0, y: 0, width: 10 }],
    ['text', { x: '0', y: 0, width: 10, height: 10 }],
    ['no place', undefined],
  ])('leaves it as it is for %s', (_case, rect) => {
    const { dock, lastView } = setup();
    dock.dock(11);
    expect(dock.place(11, rect)).toBe(false);
    expect(lastView().bounds).toEqual([]);
    expect(lastView().visible).toEqual([]);
  });

  it('places no view of an app it shows none for', () => {
    const { dock, views } = setup();
    expect(dock.place(11, { x: 0, y: 0, width: 10, height: 10 })).toBe(false);
    expect(dock.place('11', { x: 0, y: 0, width: 10, height: 10 })).toBe(false);
    expect(views).toHaveLength(0);
  });

  it('meets the panel’s edges with no gap at any zoom', () => {
    for (const zoom of [0.67, 1, 1.1, 1.25, 1.75, 2.5]) {
      const left = viewBounds(
        { x: 10.3, y: 0, width: 100.3, height: 50 },
        zoom
      );
      const right = viewBounds(
        { x: 110.6, y: 0, width: 200.45, height: 50 },
        zoom
      );
      expect(left && right && left.x + left.width).toBe(right?.x);
    }
  });

  it('takes the page at its own size when its zoom can’t be read', () => {
    const rect = { x: 10, y: 20, width: 30, height: 40 };
    const plain = { x: 10, y: 20, width: 30, height: 40 };
    expect(viewBounds(rect, NaN)).toEqual(plain);
    expect(viewBounds(rect, 0)).toEqual(plain);
    expect(viewBounds(rect, -2)).toEqual(plain);
  });
});

describe('closing an app’s DevTools', () => {
  it('closes them and takes the view away when the panel closes', () => {
    const { app, dock, lastView } = setup();
    dock.dock(11);
    app.calls = [];
    expect(dock.undock(11)).toBe(true);
    expect(app.calls).toEqual([['closeDevTools']]);
    expect(lastView().destroyed).toBe(true);
    expect(dock.undock(11)).toBe(false);
    expect(dock.place(11, { x: 0, y: 0, width: 10, height: 10 })).toBe(false);
  });

  it('gives the keys back to the Hub page when it goes with them', () => {
    const { dock, hub, lastView } = setup();
    dock.dock(13);
    dock.undock(13);
    expect(hub.focus).not.toHaveBeenCalled();
    dock.dock(13);
    devToolsPage(lastView()).focused = true;
    dock.undock(13);
    expect(hub.focus).toHaveBeenCalledTimes(1);
  });

  it('takes the view away when the app’s page goes (its tab closed)', () => {
    const { app, dock, lastView } = setup();
    dock.dock(11);
    app.destroy();
    expect(lastView().destroyed).toBe(true);
    expect(dock.undock(11)).toBe(false);
  });

  it('takes the view away for an app Hub let go of (its page crashed)', () => {
    const { app, dock, lastView, listed } = setup();
    dock.dock(11);
    listed.delete(app);
    app.calls = [];
    expect(dock.undock(11)).toBe(true);
    expect(lastView().destroyed).toBe(true);
    expect(app.calls).toEqual([]);
  });

  it('takes every view away when the Hub page reloads', () => {
    const { app, dock, other, views } = setup();
    dock.dock(11);
    dock.dock(13);
    app.calls = [];
    other.calls = [];
    dock.closeAll();
    expect(views.map((view) => view.destroyed)).toEqual([true, true]);
    expect(app.calls).toEqual([['closeDevTools']]);
    expect(other.calls).toEqual([['closeDevTools']]);
    // A new panel gets a new view.
    expect(dock.dock(11)).toBe(true);
    expect(views).toHaveLength(3);
  });
});

describe('Inspect element', () => {
  it('inspects in the DevTools beside the app when they show', () => {
    const { app, dock, hub } = setup();
    dock.dock(11);
    app.calls = [];
    dock.inspect(app, 5, 6);
    expect(app.calls).toEqual([['inspectElement', 5, 6]]);
    expect(hub.send).not.toHaveBeenCalled();
  });

  it('asks the Hub page to show them first, and inspects once they do', () => {
    const { app, dock, hub, lastView } = setup();
    dock.inspect(app, 5, 6);
    expect(hub.send).toHaveBeenCalledWith(DEVTOOLS_REQUEST_CHANNEL, {
      tabId: 'tab-1',
      action: 'open',
    });
    expect(app.calls).toEqual([]);
    dock.dock(11);
    expect(app.calls).toEqual([
      ['closeDevTools'],
      ['setDevToolsWebContents', devToolsPage(lastView()).id],
      ['openDevTools', { mode: 'detach' }],
      ['inspectElement', 5, 6],
    ]);
    // Once only: DevTools shown again later don't inspect that point again.
    dock.undock(11);
    app.calls = [];
    dock.dock(11);
    expect(app.calls).not.toContainEqual(['inspectElement', 5, 6]);
  });

  it('asks again once the panel closed', () => {
    const { app, dock, hub } = setup();
    dock.dock(11);
    dock.undock(11);
    app.calls = [];
    dock.inspect(app, 7, 8);
    expect(app.calls).toEqual([]);
    expect(hub.send).toHaveBeenCalledWith(DEVTOOLS_REQUEST_CHANNEL, {
      tabId: 'tab-1',
      action: 'open',
    });
  });

  it('drops a point the DevTools took too long to come for', () => {
    const { app, dock, state } = setup();
    dock.inspect(app, 5, 6);
    state.clock += INSPECT_WAIT_MS + 1;
    dock.dock(11);
    expect(app.calls).not.toContainEqual(['inspectElement', 5, 6]);
  });

  it('keeps a Home widget’s in their own window, as before', () => {
    const { dock, hub, widget } = setup();
    dock.inspect(widget, 1, 2);
    expect(widget.calls).toEqual([['inspectElement', 1, 2]]);
    expect(hub.send).not.toHaveBeenCalled();
  });

  it('does nothing for an app that is gone', () => {
    const { app, dock, hub } = setup();
    app.destroy();
    dock.inspect(app, 1, 2);
    expect(app.calls).toEqual([]);
    expect(hub.send).not.toHaveBeenCalled();
  });
});

describe('the DevTools keys typed in a webview', () => {
  const typed = (platform: string, input: TabShortcutKey) => {
    const { dock, hub } = setup();
    const source = new EventEmitter();
    dock.installKey(source as never, platform);
    const event = { preventDefault: vi.fn() };
    source.emit('before-input-event', event, input);
    return { prevented: event.preventDefault.mock.calls.length > 0, hub };
  };

  it('toggles with Ctrl+Shift+I, and keeps the key from the page', () => {
    const { prevented, hub } = typed('linux', key({}));
    expect(prevented).toBe(true);
    expect(hub.send).toHaveBeenCalledTimes(1);
  });

  it('toggles with Option+Command+I on a Mac', () => {
    const { hub } = typed(
      'darwin',
      key({ control: false, shift: false, alt: true, meta: true, key: 'Dead' })
    );
    expect(hub.send).toHaveBeenCalledTimes(1);
  });

  it('toggles once while the keys are held', () => {
    const { prevented, hub } = typed('linux', key({ isAutoRepeat: true }));
    expect(prevented).toBe(true);
    expect(hub.send).not.toHaveBeenCalled();
  });

  it.each([
    ['Ctrl+I', key({ shift: false, key: 'i' })],
    ['Ctrl+Shift+J', key({ key: 'J', code: 'KeyJ' })],
    ['Ctrl+Alt+Shift+I', key({ alt: true })],
    ['the key going up', key({ type: 'keyUp' })],
    ['Ctrl+Shift+I on a Mac', key({})],
  ])('leaves %s to the page', (name, input) => {
    const { prevented, hub } = typed(
      name.endsWith('Mac') ? 'darwin' : 'linux',
      input
    );
    expect(prevented).toBe(false);
    expect(hub.send).not.toHaveBeenCalled();
  });

  it('follows the letter the layout types, and a Latin key’s place otherwise', () => {
    // Dvorak's I is on the C key; a Russian layout types ш on the I key.
    expect(isDevToolsKey(key({ key: 'I', code: 'KeyC' }), 'linux')).toBe(true);
    expect(isDevToolsKey(key({ key: 'Ш', code: 'KeyI' }), 'linux')).toBe(true);
    expect(isDevToolsKey(key({ key: 'C', code: 'KeyI' }), 'linux')).toBe(false);
  });
});

describe('the dock requests from the Hub page', () => {
  const register = () => {
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    const dock = {
      dock: vi.fn(() => true),
      place: vi.fn(() => true),
      undock: vi.fn(() => true),
    };
    const checkSender = vi.fn((event: { fromHub?: boolean }) => {
      if (!event.fromHub) throw new Error('NOT_THE_HUB_PAGE');
    });
    registerDevToolsDockIpc({
      ipcMain: {
        handle: (channel, listener) => handlers.set(channel, listener),
      },
      checkSender: checkSender as never,
      dock: dock as never,
    });
    return { dock, handlers };
  };
  const rect = { x: 1, y: 2, width: 3, height: 4 };
  const requests = [
    [DEVTOOLS_DOCK_CHANNEL, 'dock', [11]],
    [DEVTOOLS_PLACE_CHANNEL, 'place', [11, rect]],
    [DEVTOOLS_UNDOCK_CHANNEL, 'undock', [11]],
  ] as const;

  it.each(requests)('takes %s from the Hub page', (channel, method, args) => {
    const { dock, handlers } = register();
    expect(handlers.get(channel)?.({ fromHub: true }, ...args)).toBe(true);
    expect(dock[method]).toHaveBeenCalledWith(...args);
  });

  it.each(requests)(
    'refuses %s from anywhere else',
    (channel, method, args) => {
      const { dock, handlers } = register();
      expect(() => handlers.get(channel)?.({}, ...args)).toThrow(
        'NOT_THE_HUB_PAGE'
      );
      expect(dock[method]).not.toHaveBeenCalled();
    }
  );
});

describe('the requests the Hub page gets', () => {
  it('passes on well-formed ones until it is unsubscribed', () => {
    const ipc = new EventEmitter();
    const seen = vi.fn();
    const stop = subscribeDevToolsRequests(ipc as never, seen);
    ipc.emit(DEVTOOLS_REQUEST_CHANNEL, {}, { tabId: 't', action: 'toggle' });
    ipc.emit(
      DEVTOOLS_REQUEST_CHANNEL,
      {},
      { tabId: 't', action: 'open', x: 1 }
    );
    ipc.emit(DEVTOOLS_REQUEST_CHANNEL, {}, { tabId: 7, action: 'toggle' });
    ipc.emit(DEVTOOLS_REQUEST_CHANNEL, {}, { tabId: 't', action: 'close' });
    ipc.emit(DEVTOOLS_REQUEST_CHANNEL, {}, null);
    stop();
    ipc.emit(DEVTOOLS_REQUEST_CHANNEL, {}, { tabId: 't', action: 'toggle' });
    expect(seen.mock.calls).toEqual([
      [{ tabId: 't', action: 'toggle' }],
      [{ tabId: 't', action: 'open' }],
    ]);
  });
});
