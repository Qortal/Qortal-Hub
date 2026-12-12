import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

import { appLockedAtom } from '../../atoms/presence';
import {
  DEVTOOLS_DEFAULT_WIDTH,
  DEVTOOLS_MIN_WIDTH,
  DEVTOOLS_WIDTH_KEY,
  DevToolsPanel,
  type DevToolsWebview,
} from './DevToolsPanel';
import type { DevToolsRect } from '../../../electron/src/devtools-dock-types';

// jsdom has no PointerEvent: a MouseEvent carries the same button and place.
class TestPointerEvent extends MouseEvent {
  pointerId: number;
  constructor(type: string, init: MouseEventInit & { pointerId?: number }) {
    super(type, init);
    this.pointerId = init.pointerId ?? 1;
  }
}

/** A webview element; its id answers once the page is attached. */
const webview = (id: number | null) => {
  const view = document.createElement('webview') as DevToolsWebview;
  view.getWebContentsId = () => {
    if (id === null) throw new Error('The WebView must be attached');
    return id;
  };
  return view;
};

const stubApi = (answer: Promise<boolean> = Promise.resolve(true)) => {
  const api = {
    dock: vi.fn<(guestId: number) => Promise<boolean>>(() => answer),
    place: vi.fn<
      (guestId: number, rect: DevToolsRect | null) => Promise<boolean>
    >(() => Promise.resolve(true)),
    undock: vi.fn<(guestId: number) => Promise<boolean>>(() =>
      Promise.resolve(true)
    ),
    onRequest: vi.fn(() => () => undefined),
  };
  vi.stubGlobal('hubDevTools', api);
  return api;
};

// The frames the page asks for, run one at a time by the tests.
const frames = new Map<number, FrameRequestCallback>();
let nextFrameId = 1;
const nextFrame = () =>
  act(() => {
    const due = [...frames.values()];
    frames.clear();
    due.forEach((callback) => callback(0));
  });

/** Main's answers reach the page. */
const answers = () => act(async () => undefined);

const box = (left: number, top: number, width: number, height: number) =>
  ({
    bottom: top + height,
    height,
    left,
    right: left + width,
    top,
    width,
    x: left,
    y: top,
  }) as DOMRect;

/** Something shown beside the page's root: a dialog, menu or card. */
const layer = (rect: DOMRect, visibility = 'visible') => {
  const element = document.createElement('div');
  element.style.visibility = visibility;
  element.getBoundingClientRect = () => rect;
  document.body.appendChild(element);
  return element;
};

const renderPanel = (guest: DevToolsWebview = webview(11)) => {
  const store = createStore();
  const root = document.body.appendChild(document.createElement('div'));
  root.id = 'root';
  // The page itself fills the window.
  root.getBoundingClientRect = () => box(0, 0, 1024, 768);
  const onClose = vi.fn();
  const view = render(
    <Provider store={store}>
      <DevToolsPanel guest={guest} onClose={onClose} />
    </Provider>,
    { container: root }
  );
  const area = view.getByTestId('devtools-area');
  // In the window (jsdom's is 1024 by 768), at the right of the tab.
  let areaBox = box(600, 40, 424, 700);
  area.getBoundingClientRect = () => areaBox;
  const moveArea = (next: DOMRect) => {
    areaBox = next;
  };
  const ready = (target: Element) =>
    act(async () => {
      target.dispatchEvent(new Event('dom-ready'));
    });
  return { ...view, area, guest, moveArea, onClose, ready, store };
};

const separator = () => screen.getByRole('separator');
const shownWidth = () => Number(separator().getAttribute('aria-valuenow'));
const shown = { x: 600, y: 40, width: 424, height: 700 };

beforeEach(() => {
  vi.stubGlobal('PointerEvent', TestPointerEvent);
  frames.clear();
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    const id = nextFrameId++;
    frames.set(id, callback);
    return id;
  });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id));
  localStorage.removeItem(DEVTOOLS_WIDTH_KEY);
});

afterEach(() => {
  cleanup();
  document.body.innerHTML = '';
  Reflect.deleteProperty(document, 'elementFromPoint');
  vi.unstubAllGlobals();
});

describe('DevToolsPanel docking', () => {
  it('asks main for the app’s DevTools once the app is attached, once', async () => {
    const api = stubApi();
    const { guest, ready } = renderPanel();
    // A page the app loads again is a dom-ready of its own.
    await ready(guest);
    expect(api.dock.mock.calls).toEqual([[11]]);
  });

  it('waits for the app when its page isn’t attached yet', async () => {
    const api = stubApi();
    let attached = false;
    const guest = webview(11);
    guest.getWebContentsId = () => {
      if (!attached) throw new Error('The WebView must be attached');
      return 11;
    };
    const { ready } = renderPanel(guest);
    expect(api.dock).not.toHaveBeenCalled();
    attached = true;
    await ready(guest);
    expect(api.dock.mock.calls).toEqual([[11]]);
  });

  it.each([
    ['main refuses', () => stubApi(Promise.resolve(false))],
    ['the ask fails', () => stubApi(Promise.reject(new Error('gone')))],
    ['there is no main to ask (the browser)', () => undefined],
  ])('closes when %s', async (_case, stub) => {
    stub();
    const { onClose } = renderPanel();
    await answers();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('does not close a panel that is gone when the answer comes', async () => {
    let refuse: (docked: boolean) => void = () => undefined;
    stubApi(new Promise<boolean>((resolve) => (refuse = resolve)));
    const { onClose, unmount } = renderPanel();
    unmount();
    await act(async () => refuse(false));
    expect(onClose).not.toHaveBeenCalled();
  });

  it('closes through the close it was given last', async () => {
    let refuse: (docked: boolean) => void = () => undefined;
    stubApi(new Promise<boolean>((resolve) => (refuse = resolve)));
    const { guest, onClose, rerender, store } = renderPanel();
    const later = vi.fn();
    rerender(
      <Provider store={store}>
        <DevToolsPanel guest={guest} onClose={later} />
      </Provider>
    );
    await act(async () => refuse(false));
    expect(later).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
  });

  it('closes the DevTools it asked for when it goes', async () => {
    const api = stubApi();
    const { unmount } = renderPanel();
    await answers();
    unmount();
    expect(api.undock.mock.calls).toEqual([[11]]);
    cleanup();
    // An app never attached had none to close.
    renderPanel(webview(null)).unmount();
    expect(api.undock.mock.calls).toEqual([[11]]);
  });

  it('closes from its close button', () => {
    stubApi();
    const { onClose } = renderPanel();
    fireEvent.click(
      screen.getByRole('button', { name: 'core:devtools.close' })
    );
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe('DevToolsPanel placing the DevTools', () => {
  it('puts them over its area once main shows them, and again when that moves', async () => {
    const api = stubApi();
    const { moveArea } = renderPanel();
    await nextFrame();
    expect(api.place).not.toHaveBeenCalled();
    await answers();
    await nextFrame();
    expect(api.place.mock.calls).toEqual([[11, shown]]);
    await nextFrame();
    expect(api.place).toHaveBeenCalledTimes(1);
    moveArea(box(500.25, 40, 524.5, 700));
    await nextFrame();
    expect(api.place).toHaveBeenLastCalledWith(11, {
      x: 500.25,
      y: 40,
      width: 523.75,
      height: 700,
    });
    // The page zoomed: the same place in it is another in the window.
    vi.stubGlobal('devicePixelRatio', 1.25);
    await nextFrame();
    expect(api.place).toHaveBeenCalledTimes(3);
  });

  it('hides them while its tab is off the window, and shows the part in it', async () => {
    const api = stubApi();
    const { moveArea } = renderPanel();
    await answers();
    // Where Hub keeps a tab that isn't on screen.
    moveArea(box(-2048 + 600, 40, 424, 700));
    await nextFrame();
    expect(api.place).toHaveBeenLastCalledWith(11, null);
    moveArea(box(900, 40, 424, 700));
    await nextFrame();
    expect(api.place).toHaveBeenLastCalledWith(11, {
      x: 900,
      y: 40,
      width: 124,
      height: 700,
    });
  });

  it('hides them while a Hub dialog, menu or card is over them', async () => {
    const api = stubApi();
    renderPanel();
    await answers();
    const card = layer(box(560, 20, 200, 120));
    await nextFrame();
    expect(api.place).toHaveBeenLastCalledWith(11, null);
    card.remove();
    await nextFrame();
    expect(api.place).toHaveBeenLastCalledWith(11, shown);
  });

  it('keeps them while a closed dialog stays in the page, or a card is elsewhere', async () => {
    const api = stubApi();
    renderPanel();
    await answers();
    layer(box(0, 0, 1024, 768), 'hidden');
    layer(box(0, 0, 300, 120));
    layer(box(700, 100, 0, 0));
    await nextFrame();
    expect(api.place.mock.calls).toEqual([[11, shown]]);
  });

  it('hides them while a toast of the page itself is over them', async () => {
    const api = stubApi();
    const { area } = renderPanel();
    await answers();
    const toast = document.createElement('div');
    let toastShows = true;
    const topAt = vi.fn((x: number, y: number) =>
      toastShows && x > 1000 && y > 700 ? toast : area
    );
    Object.defineProperty(document, 'elementFromPoint', {
      configurable: true,
      value: topAt,
    });
    await nextFrame();
    expect(api.place).toHaveBeenLastCalledWith(11, null);
    toastShows = false;
    await nextFrame();
    expect(api.place).toHaveBeenLastCalledWith(11, shown);
  });

  it('hides them while Hub is locked, and while its line is dragged', async () => {
    const api = stubApi();
    const { getByTestId, store } = renderPanel();
    await answers();
    act(() => store.set(appLockedAtom, true));
    await nextFrame();
    expect(api.place).toHaveBeenLastCalledWith(11, null);
    act(() => store.set(appLockedAtom, false));
    await nextFrame();
    expect(api.place).toHaveBeenLastCalledWith(11, shown);
    fireEvent.pointerDown(separator(), { button: 0 });
    await nextFrame();
    expect(api.place).toHaveBeenLastCalledWith(11, null);
    fireEvent.pointerUp(getByTestId('devtools-drag-cover'));
    await nextFrame();
    expect(api.place).toHaveBeenLastCalledWith(11, shown);
  });

  it('goes on when main can’t take a place, or the close', async () => {
    const api = stubApi();
    // Plain functions: a mock handles the promises it gives itself.
    const asked: unknown[][] = [];
    api.place = ((...args: unknown[]) => {
      asked.push(['place', ...args]);
      return Promise.reject(new Error('gone'));
    }) as typeof api.place;
    api.undock = ((...args: unknown[]) => {
      asked.push(['undock', ...args]);
      return Promise.reject(new Error('gone'));
    }) as typeof api.undock;
    const { moveArea, unmount } = renderPanel();
    await answers();
    await nextFrame();
    moveArea(box(-2048, 40, 424, 700));
    await nextFrame();
    unmount();
    await answers();
    expect(asked).toEqual([
      ['place', 11, shown],
      ['place', 11, null],
      ['undock', 11],
    ]);
  });

  it('stops following once it is gone', async () => {
    const api = stubApi();
    const { moveArea, unmount } = renderPanel();
    await answers();
    await nextFrame();
    unmount();
    moveArea(box(10, 10, 300, 300));
    await nextFrame();
    expect(api.place).toHaveBeenCalledTimes(1);
    expect(frames.size).toBe(0);
  });
});

describe('DevToolsPanel width', () => {
  it('starts at the saved width, or the default for one that can’t be', () => {
    stubApi();
    localStorage.setItem(DEVTOOLS_WIDTH_KEY, '640');
    renderPanel();
    expect(shownWidth()).toBe(640);
    cleanup();
    localStorage.setItem(DEVTOOLS_WIDTH_KEY, '12');
    renderPanel();
    expect(shownWidth()).toBe(DEVTOOLS_DEFAULT_WIDTH);
  });

  it('moves with the arrow keys, keeps it, and stops at the narrowest', () => {
    stubApi();
    renderPanel();
    fireEvent.keyDown(separator(), { key: 'ArrowLeft' });
    expect(shownWidth()).toBe(DEVTOOLS_DEFAULT_WIDTH + 16);
    expect(localStorage.getItem(DEVTOOLS_WIDTH_KEY)).toBe(
      String(DEVTOOLS_DEFAULT_WIDTH + 16)
    );
    for (let step = 0; step < 40; step += 1) {
      fireEvent.keyDown(separator(), { key: 'ArrowRight' });
    }
    expect(shownWidth()).toBe(DEVTOOLS_MIN_WIDTH);
  });

  it('follows a drag of its line, over the webviews too, and keeps it', () => {
    stubApi();
    const { getByTestId, queryByTestId } = renderPanel();
    getByTestId('devtools-panel').getBoundingClientRect = () =>
      ({ right: 1000 }) as DOMRect;
    fireEvent.pointerDown(separator(), { button: 0, clientX: 520 });
    // A cover over the window takes the pointer from the webviews.
    const cover = getByTestId('devtools-drag-cover');
    fireEvent.pointerMove(cover, { buttons: 1, clientX: 400 });
    expect(shownWidth()).toBe(600);
    fireEvent.pointerUp(cover, { clientX: 400 });
    expect(queryByTestId('devtools-drag-cover')).toBeNull();
    expect(localStorage.getItem(DEVTOOLS_WIDTH_KEY)).toBe('600');
  });

  it('ends a drag whose button went up outside the window', () => {
    stubApi();
    const { getByTestId, queryByTestId } = renderPanel();
    fireEvent.pointerDown(separator(), { button: 0 });
    fireEvent.pointerMove(getByTestId('devtools-drag-cover'), {
      buttons: 0,
      clientX: 100,
    });
    expect(queryByTestId('devtools-drag-cover')).toBeNull();
    expect(shownWidth()).toBe(DEVTOOLS_DEFAULT_WIDTH);
  });

  it('leaves the app part of the tab', () => {
    stubApi();
    const { getByTestId } = renderPanel();
    const panel = getByTestId('devtools-panel');
    panel.getBoundingClientRect = () => ({ right: 1000 }) as DOMRect;
    Object.defineProperty(panel.parentElement, 'clientWidth', { value: 1000 });
    fireEvent.pointerDown(separator(), { button: 0 });
    fireEvent.pointerMove(getByTestId('devtools-drag-cover'), {
      buttons: 1,
      clientX: 10,
    });
    expect(shownWidth()).toBe(800);
  });

  it('starts no drag on another button', () => {
    stubApi();
    const { queryByTestId } = renderPanel();
    fireEvent.pointerDown(separator(), { button: 2 });
    expect(queryByTestId('devtools-drag-cover')).toBeNull();
  });
});
