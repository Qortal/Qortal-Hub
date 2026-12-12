import {
  DndContext,
  PointerSensor,
  useSensor,
  useSensors,
} from '@dnd-kit/core';
import { SortableContext } from '@dnd-kit/sortable';
import { ThemeProvider } from '@mui/material/styles';
import { act, fireEvent, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
// Initialises the shared i18n instance so useTranslation resolves real strings.
import '../../i18n/i18n';
import { lightTheme } from '../../styles/theme-light';

vi.mock('../../App', () => ({
  getBaseApiReact: () => 'http://node.test',
}));

import TabComponent from './TabComponent';
import { TAB_MEMORY_ANSWER_MS } from './tabMemory';
import { TAB_MEMORY_EVERY_MS } from './useTabMemory';

const APP = { name: 'Opened-App', service: 'APP', tabId: 'tab-1' };
// How long the card waits before it opens (TabComponent's enterDelay).
const CARD_DELAY_MS = 400;
// How long the page below takes to answer.
const ANSWER_MS = 10;

type Figures = { footprintKB: number; heapUsedKB: number } | 'silent';

/**
 * The tab's webview: Hub's page asks its page with send(), and the page's
 * preload answers with an ipc-message event, or not at all ('silent').
 */
const pageWith = (start: Figures) => {
  let figures = start;
  const view = Object.assign(new EventTarget(), {
    isConnected: true,
    send: vi.fn(async (channel: string, request: { requestId: number }) => {
      const now = figures;
      if (now === 'silent') return;
      setTimeout(() => {
        view.dispatchEvent(
          Object.assign(new Event('ipc-message'), {
            channel,
            args: [{ requestId: request.requestId, ...now }],
          })
        );
      }, ANSWER_MS);
    }),
  });
  return {
    view,
    answer: (next: Figures) => {
      figures = next;
    },
  };
};

// 164,044 KB is 160 MB; 41,250 KB is 40 MB (1 MB is 1,024 KB).
const FIGURES = { footprintKB: 164_044, heapUsedKB: 41_250 };

// As AppsDesktop's strip: a drag starts once the pointer moved 8 px.
const Strip = ({ children }: { children: ReactNode }) => {
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 8 } })
  );
  return (
    <DndContext sensors={sensors}>
      <SortableContext items={[APP.tabId]}>{children}</SortableContext>
    </DndContext>
  );
};

const renderTab = (props: Partial<Parameters<typeof TabComponent>[0]> = {}) => {
  const tab = (extra: Partial<Parameters<typeof TabComponent>[0]> = {}) => (
    <ThemeProvider theme={lightTheme}>
      <Strip>
        <TabComponent
          app={APP}
          isSelected={false}
          onClose={vi.fn()}
          onCloseAll={vi.fn()}
          onDuplicate={vi.fn()}
          onSelect={vi.fn()}
          widthPx={180}
          {...props}
          {...extra}
        />
      </Strip>
      {/* The app's page under the strip. */}
      <div data-testid="elsewhere" />
    </ThemeProvider>
  );
  const view = render(tab());
  return {
    ...view,
    rerenderWith: (extra: Partial<Parameters<typeof TabComponent>[0]>) =>
      view.rerender(tab(extra)),
  };
};

const theTab = () => screen.getByRole('button', { name: 'Opened-App' });
// Time passes in small steps, as React renders between them in a browser.
const wait = async (ms: number) => {
  for (let passed = 0; passed < ms; passed += 50) {
    await act(() => vi.advanceTimersByTimeAsync(Math.min(50, ms - passed)));
  }
};
const card = () => screen.queryByRole('tooltip');
// The pointer coming on the tab and leaving it, as a mouse sends it. (Not
// userEvent: under fake timers its wrapper waits on a timer that never runs.)
const user = {
  hover: async (element: Element) => {
    fireEvent.pointerOver(element);
    fireEvent.mouseOver(element);
  },
  unhover: async (element: Element) => {
    fireEvent.pointerOut(element);
    fireEvent.mouseOut(element);
  },
};
const pointerEvent = (type: string, init: MouseEventInit = {}) => {
  const event = new MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    composed: true,
    ...init,
  });
  Object.defineProperties(event, {
    isPrimary: { value: true },
    pointerId: { value: 1 },
    pointerType: { value: 'mouse' },
  });
  return event;
};
/**
 * The pointer going from one element to another, with the events Chromium
 * sends. `from` is null when the element it was on has gone meanwhile: a
 * removed element gets no out events.
 */
const move = (from: Element | null, to: Element) => {
  if (from) {
    fireEvent(from, pointerEvent('pointerout', { relatedTarget: to }));
    fireEvent.mouseOut(from, { relatedTarget: to });
  }
  fireEvent(to, pointerEvent('pointerover', { relatedTarget: from }));
  fireEvent.mouseOver(to, { relatedTarget: from });
};
const elsewhere = () => screen.getByTestId('elsewhere');

let realMatches: typeof Element.prototype.matches;
// Whether the focus came from the keyboard; jsdom counts any focus as such.
let keyboardFocus = false;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  keyboardFocus = false;
  realMatches = Element.prototype.matches;
  Element.prototype.matches = function (selector: string) {
    if (selector === ':focus-visible') {
      return keyboardFocus && this === document.activeElement;
    }
    return realMatches.call(this, selector);
  };
});
afterEach(() => {
  Element.prototype.matches = realMatches;
  vi.useRealTimers();
});

describe('TabComponent memory in Dev Mode', () => {
  it("shows a wide tab's name and its page's memory on hover", async () => {
    const { view } = pageWith(FIGURES);
    renderTab({ memoryView: () => view });

    await user.hover(theTab());
    await wait(CARD_DELAY_MS);

    expect(card()).toHaveTextContent('Opened-App');
    expect(card()).toHaveTextContent('Memory160 MB');
    expect(card()).toHaveTextContent('JS heap40 MB');
    // A description: the tab keeps its name.
    expect(theTab()).toHaveAccessibleName('Opened-App');
  });

  it("counts sizes as Chromium's task manager does: 1 MB is 1,024 KB", async () => {
    // Electron's KB, which the task manager shows as 40,960K and 6,861K.
    const { view } = pageWith({ footprintKB: 40_960, heapUsedKB: 6_861 });
    renderTab({ memoryView: () => view });

    await user.hover(theTab());
    await wait(CARD_DELAY_MS);

    expect(card()).toHaveTextContent('Memory40 MB');
    expect(card()).toHaveTextContent('JS heap6.7 MB');
  });

  it('has its figures when the card opens, as it reads from the hover', async () => {
    const { view } = pageWith(FIGURES);
    renderTab({ memoryView: () => view });

    await user.hover(theTab());
    expect(view.send).toHaveBeenCalledTimes(1);
    expect(card()).toBeNull();
    await wait(CARD_DELAY_MS);

    expect(card()).toHaveTextContent('Memory160 MB');
    expect(card()).not.toHaveTextContent('…');
  });

  it('reads again while the card shows, and stops once the pointer leaves', async () => {
    const page = pageWith(FIGURES);
    renderTab({ memoryView: () => page.view });

    await user.hover(theTab());
    await wait(CARD_DELAY_MS);
    page.answer({ footprintKB: 200_000, heapUsedKB: 50_000 });
    await wait(TAB_MEMORY_EVERY_MS);

    expect(page.view.send).toHaveBeenCalledTimes(2);
    expect(card()).toHaveTextContent('Memory195 MB');
    expect(card()).toHaveTextContent('JS heap49 MB');

    await user.unhover(theTab());
    await wait(TAB_MEMORY_EVERY_MS * 5);
    expect(page.view.send).toHaveBeenCalledTimes(2);
  });

  it('never shows the figures of an earlier look', async () => {
    const page = pageWith(FIGURES);
    renderTab({ memoryView: () => page.view });
    await user.hover(theTab());
    await wait(CARD_DELAY_MS);
    expect(card()).toHaveTextContent('Memory160 MB');
    await user.unhover(theTab());
    await wait(1_000);

    page.answer('silent');
    await user.hover(theTab());
    await wait(CARD_DELAY_MS);

    expect(card()).toHaveTextContent('Memory…');
    expect(card()).not.toHaveTextContent('160 MB');
  });

  it("says when the page isn't responding", async () => {
    const { view } = pageWith('silent');
    renderTab({ memoryView: () => view });

    await user.hover(theTab());
    await wait(TAB_MEMORY_ANSWER_MS);

    expect(card()).toHaveTextContent("The page isn't responding");
    expect(card()).not.toHaveTextContent('Memory');
  });

  it('asks the webview the tab has at each read', async () => {
    const first = pageWith(FIGURES);
    const second = pageWith({ footprintKB: 300_000, heapUsedKB: 60_000 });
    let current = first.view;
    renderTab({ memoryView: () => current });

    await user.hover(theTab());
    await wait(CARD_DELAY_MS);
    current = second.view;
    await wait(TAB_MEMORY_EVERY_MS);

    expect(second.view.send).toHaveBeenCalledTimes(1);
    expect(card()).toHaveTextContent('Memory293 MB');
  });

  it("says its page isn't loaded while it has none to ask", async () => {
    let view: unknown = null;
    renderTab({ memoryView: () => view });

    // With no page to ask, the read ends at once.
    await act(() => user.hover(theTab()));
    await wait(CARD_DELAY_MS);
    expect(card()).toHaveTextContent('Opened-App');
    expect(card()).toHaveTextContent("The page isn't loaded");
    expect(theTab()).toHaveAccessibleDescription(/The page isn't loaded/);

    // Its page loads: the next read has its figures.
    view = pageWith(FIGURES).view;
    await wait(TAB_MEMORY_EVERY_MS);
    expect(card()).toHaveTextContent('Memory160 MB');
    expect(card()).not.toHaveTextContent("isn't loaded");
  });

  it('reads nothing for an asleep tab, whose card says it sleeps', async () => {
    const { view } = pageWith(FIGURES);
    renderTab({ isAsleep: true, memoryView: () => view });

    await user.hover(theTab());
    await wait(CARD_DELAY_MS);

    expect(card()).toHaveTextContent('Asleep to save memory');
    expect(screen.queryByTestId('tab-memory')).toBeNull();
    expect(view.send).not.toHaveBeenCalled();
  });

  it('stops reading when the tab falls asleep under the pointer', async () => {
    const { view } = pageWith(FIGURES);
    const { rerenderWith } = renderTab({ memoryView: () => view });
    await user.hover(theTab());
    await wait(CARD_DELAY_MS);

    rerenderWith({ isAsleep: true });
    await wait(TAB_MEMORY_EVERY_MS * 3);

    expect(view.send).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('tab-memory')).toBeNull();
  });

  it('reads nothing while its menu is open', async () => {
    const { view } = pageWith(FIGURES);
    renderTab({ memoryView: () => view });
    await user.hover(theTab());
    await wait(CARD_DELAY_MS);

    fireEvent.contextMenu(theTab(), { clientX: 10, clientY: 10 });
    await wait(TAB_MEMORY_EVERY_MS * 3);

    expect(view.send).toHaveBeenCalledTimes(1);
  });

  it("stops reading once the pointer has gone through the tab's menu and away", async () => {
    const { view } = pageWith(FIGURES);
    renderTab({ memoryView: () => view });
    // The open menu hides the rest of the page from the accessibility tree.
    const tab = theTab();
    move(elsewhere(), tab);
    await wait(100);
    expect(view.send).toHaveBeenCalledTimes(1);

    // A right-click: Chromium focuses the tab on the mousedown, and the
    // menu then takes the focus.
    act(() => tab.focus());
    fireEvent.contextMenu(tab, { clientX: 10, clientY: 10 });
    await wait(300);
    const duplicate = screen.getByRole('menuitem', { name: 'Duplicate tab' });
    move(tab, duplicate);
    fireEvent.click(duplicate);
    await wait(500);
    expect(duplicate.isConnected).toBe(false);
    // The menu is gone, and the pointer is on the app's page.
    move(null, elsewhere());
    await wait(TAB_MEMORY_EVERY_MS * 3);

    expect(card()).toBeNull();
    expect(view.send).toHaveBeenCalledTimes(1);
  });

  it('shows no card once its menu is gone, when the right-click left the focus where it was', async () => {
    const { view } = pageWith(FIGURES);
    renderTab({ memoryView: () => view });
    const tab = theTab();
    move(elsewhere(), tab);
    await wait(CARD_DELAY_MS);
    expect(card()).toHaveTextContent('Memory160 MB');

    // On a Mac a click doesn't focus a button, so the tab never had it.
    fireEvent.contextMenu(tab, { clientX: 10, clientY: 10 });
    await wait(300);
    const duplicate = screen.getByRole('menuitem', { name: 'Duplicate tab' });
    move(tab, duplicate);
    await wait(CARD_DELAY_MS * 2);
    fireEvent.click(duplicate);
    await wait(500);
    expect(duplicate.isConnected).toBe(false);
    const reads = view.send.mock.calls.length;
    // The menu is gone, and the pointer is on the app's page.
    move(null, elsewhere());
    await wait(TAB_MEMORY_EVERY_MS * 3);

    expect(card()).toBeNull();
    expect(view.send).toHaveBeenCalledTimes(reads);
  });

  it('reads again once the pointer comes back on the tab after its menu', async () => {
    const { view } = pageWith(FIGURES);
    renderTab({ memoryView: () => view });
    const tab = theTab();
    move(elsewhere(), tab);
    await wait(100);
    act(() => tab.focus());
    fireEvent.contextMenu(tab, { clientX: 10, clientY: 10 });
    await wait(300);
    const menu = screen.getByRole('menu');
    move(tab, menu);
    fireEvent.keyDown(menu, { key: 'Escape' });
    await wait(500);
    expect(screen.queryByRole('menu')).toBeNull();
    expect(view.send).toHaveBeenCalledTimes(1);

    move(null, tab);
    await wait(CARD_DELAY_MS);

    expect(view.send).toHaveBeenCalledTimes(2);
    expect(card()).toHaveTextContent('Memory160 MB');
  });

  it('reads nothing after a menu opened from the keyboard that the pointer went over', async () => {
    const { view } = pageWith(FIGURES);
    renderTab({ memoryView: () => view });
    const tab = theTab();
    act(() => tab.focus());
    fireEvent.contextMenu(tab);
    await wait(300);

    // The pointer comes from the app's page over the open menu.
    const menu = screen.getByRole('menu');
    move(elsewhere(), menu);
    await wait(100);
    fireEvent.keyDown(menu, { key: 'Escape' });
    await wait(500);
    expect(screen.queryByRole('menu')).toBeNull();
    move(null, elsewhere());
    await wait(TAB_MEMORY_EVERY_MS * 3);

    expect(view.send).not.toHaveBeenCalled();
  });

  it('reads nothing while the tab is dragged', async () => {
    const { view } = pageWith(FIGURES);
    renderTab({ memoryView: () => view });
    move(elsewhere(), theTab());
    await wait(100);
    expect(view.send).toHaveBeenCalledTimes(1);

    // Dragged sideways, the tab stays under the pointer.
    fireEvent(
      theTab(),
      pointerEvent('pointerdown', { clientX: 10, clientY: 10 })
    );
    fireEvent(
      document,
      pointerEvent('pointermove', { clientX: 40, clientY: 10 })
    );
    await wait(TAB_MEMORY_EVERY_MS * 3);

    expect(view.send).toHaveBeenCalledTimes(1);
    fireEvent(
      document,
      pointerEvent('pointerup', { clientX: 40, clientY: 10 })
    );
  });

  it('stops reading once the pointer left the tab in a drag', async () => {
    const { view } = pageWith(FIGURES);
    renderTab({ memoryView: () => view });
    move(elsewhere(), theTab());
    await wait(CARD_DELAY_MS);
    expect(card()).toHaveTextContent('Memory160 MB');

    // The tab moves only sideways, so the pointer, going down, leaves it
    // while the drag goes on.
    fireEvent(
      theTab(),
      pointerEvent('pointerdown', { clientX: 10, clientY: 10 })
    );
    fireEvent(
      document,
      pointerEvent('pointermove', { clientX: 10, clientY: 40 })
    );
    await wait(50);
    move(theTab(), elsewhere());
    await wait(50);
    fireEvent(
      document,
      pointerEvent('pointerup', { clientX: 10, clientY: 60 })
    );
    // A drag this short ends while the card still fades, which may show
    // the figures once more.
    await wait(300);
    expect(card()).toBeNull();
    const reads = view.send.mock.calls.length;
    await wait(TAB_MEMORY_EVERY_MS * 3);

    expect(card()).toBeNull();
    expect(view.send).toHaveBeenCalledTimes(reads);
  });

  it('reads for a tab focused from the keyboard while its card shows', async () => {
    const { view } = pageWith(FIGURES);
    renderTab({ memoryView: () => view });

    keyboardFocus = true;
    act(() => theTab().focus());
    await wait(CARD_DELAY_MS + 50);
    expect(card()).toHaveTextContent('Memory160 MB');

    act(() => theTab().blur());
    await wait(TAB_MEMORY_EVERY_MS * 3);
    expect(card()).toBeNull();
    expect(view.send).toHaveBeenCalledTimes(1);
  });

  it('keeps its figures while the card fades out', async () => {
    const { view } = pageWith(FIGURES);
    renderTab({ memoryView: () => view });
    move(elsewhere(), theTab());
    await wait(CARD_DELAY_MS);

    move(theTab(), elsewhere());
    await wait(50);

    // MUI's closing fade: the card is still on screen.
    expect(card()).toHaveTextContent('Memory160 MB');
    await wait(TAB_MEMORY_EVERY_MS * 3);
    expect(card()).toBeNull();
    expect(view.send).toHaveBeenCalledTimes(1);
  });

  it('reads nothing once Escape has closed the card with the pointer on the tab, until the pointer comes back', async () => {
    const { view } = pageWith(FIGURES);
    renderTab({ memoryView: () => view });
    move(elsewhere(), theTab());
    await wait(CARD_DELAY_MS);
    expect(card()).toHaveTextContent('Memory160 MB');

    // MUI closes an open card on Escape; the pointer stays where it was.
    fireEvent.keyDown(document, { key: 'Escape' });
    await wait(500);
    expect(card()).toBeNull();
    const reads = view.send.mock.calls.length;
    await wait(TAB_MEMORY_EVERY_MS * 5);
    expect(view.send).toHaveBeenCalledTimes(reads);

    move(theTab(), elsewhere());
    move(elsewhere(), theTab());
    await wait(CARD_DELAY_MS);
    expect(card()).toHaveTextContent('Memory160 MB');
    expect(view.send).toHaveBeenCalledTimes(reads + 1);
  });

  it('has its figures again when its card opens on a second look', async () => {
    const { view } = pageWith(FIGURES);
    renderTab({ memoryView: () => view });
    move(elsewhere(), theTab());
    await wait(CARD_DELAY_MS);
    // MUI closes the card just after the pointer left the tab.
    move(theTab(), elsewhere());
    await wait(TAB_MEMORY_EVERY_MS);
    expect(card()).toBeNull();

    move(elsewhere(), theTab());
    await wait(CARD_DELAY_MS);

    expect(card()).toHaveTextContent('Memory160 MB');
  });

  it('is described by its card while the card shows, beside its drag instructions', async () => {
    const { view } = pageWith(FIGURES);
    renderTab({ memoryView: () => view });
    const dragInstructions = theTab().getAttribute('aria-describedby');
    expect(document.getElementById(dragInstructions!)).not.toBeNull();

    move(elsewhere(), theTab());
    await wait(CARD_DELAY_MS);
    expect(card()).toHaveTextContent('Memory160 MB');
    expect(theTab().getAttribute('aria-describedby')!.split(' ')).toEqual([
      card()!.id,
      dragInstructions,
    ]);
    expect(theTab()).toHaveAccessibleDescription(/Memory.*160 MB/);

    move(theTab(), elsewhere());
    await wait(TAB_MEMORY_EVERY_MS);
    expect(card()).toBeNull();
    expect(theTab()).toHaveAttribute('aria-describedby', dragInstructions!);
  });

  it('names no card once its menu is gone with the pointer elsewhere', async () => {
    const { view } = pageWith(FIGURES);
    renderTab({ memoryView: () => view });
    const tab = theTab();
    const dragInstructions = tab.getAttribute('aria-describedby');
    expect(document.getElementById(dragInstructions!)).not.toBeNull();
    move(elsewhere(), tab);
    await wait(CARD_DELAY_MS);
    expect(card()).toHaveTextContent('Memory160 MB');

    // A right-click on the open card's tab, as on a Mac: the focus stays
    // where it was. The pointer goes over the menu, and a click a moment
    // later picks an item.
    fireEvent.contextMenu(tab, { clientX: 10, clientY: 10 });
    await wait(300);
    const duplicate = screen.getByRole('menuitem', { name: 'Duplicate tab' });
    move(tab, duplicate);
    await wait(300);
    fireEvent.click(duplicate);
    await wait(500);
    move(null, elsewhere());
    await wait(TAB_MEMORY_EVERY_MS);

    expect(card()).toBeNull();
    expect(tab).toHaveAttribute('aria-describedby', dragInstructions!);
  });

  it('stops reading once the tab is gone', async () => {
    const { view } = pageWith(FIGURES);
    const { unmount } = renderTab({ memoryView: () => view });
    await user.hover(theTab());

    unmount();
    await wait(TAB_MEMORY_EVERY_MS * 3);

    expect(view.send).toHaveBeenCalledTimes(1);
  });
});

describe('TabComponent outside Dev Mode', () => {
  it('is described by its asleep note while the card shows', async () => {
    renderTab({ isAsleep: true });
    move(elsewhere(), theTab());
    await wait(CARD_DELAY_MS);

    expect(card()).toHaveTextContent('Asleep to save memory');
    expect(theTab()).toHaveAccessibleDescription(/Asleep to save memory/);
  });

  it('shows no card on a wide tab, as before', async () => {
    renderTab();

    await user.hover(theTab());
    await wait(CARD_DELAY_MS * 2);

    expect(card()).toBeNull();
  });

  it('names a narrow tab in its card, with no memory', async () => {
    renderTab({ widthPx: 80 });

    await user.hover(theTab());
    await wait(CARD_DELAY_MS);

    expect(card()).toHaveTextContent('Opened-App');
    expect(screen.queryByTestId('tab-memory')).toBeNull();
  });

  it("shows no narrow tab's name once its menu is gone with the pointer elsewhere", async () => {
    renderTab({ widthPx: 80 });
    const tab = theTab();
    move(elsewhere(), tab);
    await wait(CARD_DELAY_MS);
    expect(card()).toHaveTextContent('Opened-App');

    fireEvent.contextMenu(tab, { clientX: 10, clientY: 10 });
    await wait(300);
    const duplicate = screen.getByRole('menuitem', { name: 'Duplicate tab' });
    move(tab, duplicate);
    await wait(CARD_DELAY_MS * 2);
    fireEvent.click(duplicate);
    await wait(500);
    move(null, elsewhere());
    await wait(CARD_DELAY_MS * 2);

    expect(card()).toBeNull();
  });
});
