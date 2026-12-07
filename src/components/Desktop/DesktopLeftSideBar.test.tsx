import { ThemeProvider } from '@mui/material/styles';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import { afterEach, describe, expect, it, vi } from 'vitest';
// Initialises the shared i18n instance so useTranslation resolves real strings.
import '../../i18n/i18n';
import { userInfoAtom } from '../../atoms/global';
import { nodeManagerOpenAtom } from '../NodeManager/nodeManagerEvents';
import { darkTheme } from '../../styles/theme-dark';
import { executeEvent } from '../../utils/events';
import { DesktopSideBar } from './DesktopLeftSideBar';
import { ARC_OUTER_PX } from './SidePanelArc';
import { sidePanelStorageKey } from './sidePanel';

vi.mock('../CoreSyncStatus', () => ({
  CoreSyncStatus: ({
    onOpenNodeManager,
    renderIcon,
  }: {
    onOpenNodeManager?: () => void;
    renderIcon?: React.ReactNode;
  }) => (
    <span data-testid="core-sync-status">
      {renderIcon ?? null}
      {onOpenNodeManager ? (
        <button onClick={onOpenNodeManager} type="button">
          card: open node manager
        </button>
      ) : null}
    </span>
  ),
}));
vi.mock('../Language/LanguageSelector', () => ({
  default: () => <div>language selector</div>,
}));
vi.mock('../Theme/ThemeSelector', () => ({
  default: () => <div>theme selector</div>,
}));
vi.mock('../../utils/globalApi', () => ({
  getBaseApiReactForAvatar: () => 'http://node',
}));
vi.mock('../../utils/events', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../utils/events')>()),
  executeEvent: vi.fn(),
}));

const ALICE = 'QaliceAddress00000000000000000000';

const renderPanel = (settings?: unknown, { nodeManagerOpen = false } = {}) => {
  if (settings) {
    localStorage.setItem(sidePanelStorageKey(ALICE), JSON.stringify(settings));
  }
  const store = createStore();
  store.set(userInfoAtom, { address: ALICE, name: 'alice' });
  store.set(nodeManagerOpenAtom, nodeManagerOpen);
  render(
    <Provider store={store}>
      <ThemeProvider theme={darkTheme}>
        <DesktopSideBar
          desktopViewMode="home"
          goToHome={vi.fn()}
          hasUnreadDirects={false}
          isApps={false}
          setAppsModeDev={vi.fn()}
          setDesktopViewMode={vi.fn()}
        />
      </ThemeProvider>
    </Provider>
  );
  return store;
};

afterEach(() => {
  localStorage.clear();
  vi.mocked(executeEvent).mockClear();
});

describe('DesktopSideBar', () => {
  it('waits at the left edge by default, with its own buttons', () => {
    renderPanel();
    expect(document.querySelector('[data-side-panel="hover"]')).not.toBeNull();
    expect(screen.getByLabelText('Move sidebar handle')).toBeInTheDocument();
    expect(screen.getByText('Home')).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: 'Edit side panel' })
    ).toBeInTheDocument();
  });

  it('stays open beside the content, and opens an added Q-App', () => {
    renderPanel({
      background: 0.3,
      items: [
        { kind: 'qdn', name: 'Q-Tube', service: 'APP' },
        { kind: 'home' },
      ],
      show: 'always',
    });
    expect(document.querySelector('[data-side-panel="always"]')).not.toBeNull();
    // No edge handle: it doesn't hide.
    expect(screen.queryByLabelText('Move sidebar handle')).toBeNull();

    fireEvent.click(screen.getByText('Q-Tube'));

    expect(executeEvent).toHaveBeenCalledWith('addTab', {
      data: { name: 'Q-Tube', service: 'APP' },
    });
    expect(executeEvent).toHaveBeenCalledWith('open-apps-mode', {});
  });

  it('leaves out hidden buttons, and keeps the node status running', () => {
    renderPanel({
      items: [
        { kind: 'home' },
        { hidden: true, kind: 'info' },
        { hidden: true, kind: 'language' },
        { hidden: true, kind: 'theme' },
      ],
    });
    expect(screen.getByText('Home')).toBeInTheDocument();
    expect(screen.queryByText('Node')).toBeNull();
    expect(screen.queryByText('language selector')).toBeNull();
    expect(screen.queryByText('theme selector')).toBeNull();
    // Out of sight, it still keeps the P2P health others read.
    expect(screen.getAllByTestId('core-sync-status')).toHaveLength(1);
  });

  describe('Qortino AI', () => {
    afterEach(() => {
      delete window.qortinoLlm;
    });

    it('has a button after Q-Chat where it can run, in the bar and the half circle', () => {
      window.qortinoLlm = {} as typeof window.qortinoLlm;
      renderPanel({ show: 'always' });
      const labels = screen
        .getAllByText(/^(Q-Chat|Qortino AI)$/)
        .map((node) => node.textContent);
      expect(labels).toEqual(['Q-Chat', 'Qortino AI']);
    });

    it('is in the half circle too', () => {
      window.qortinoLlm = {} as typeof window.qortinoLlm;
      renderPanel({ layout: 'arc' });
      expect(
        document.querySelector('[data-side-panel-slot="qortinoAi"]')
      ).not.toBeNull();
    });

    it('has no button where it can’t run, or once hidden', () => {
      renderPanel({ show: 'always' });
      expect(screen.queryByText('Qortino AI')).toBeNull();
      cleanup();
      localStorage.clear();

      window.qortinoLlm = {} as typeof window.qortinoLlm;
      renderPanel({
        items: [{ kind: 'qchat' }, { hidden: true, kind: 'qortinoAi' }],
        show: 'always',
      });
      expect(screen.getByText('Q-Chat')).toBeInTheDocument();
      expect(screen.queryByText('Qortino AI')).toBeNull();
    });
  });

  it('makes room for bigger buttons', () => {
    renderPanel({ buttonSize: 1.25, show: 'always' });
    expect(document.querySelector('[data-side-panel="always"]')).toHaveStyle({
      width: '90px',
    });
  });

  it("sizes its edge handle, and shows only the handle's outline", () => {
    renderPanel({ handleBackground: 0, handleHeight: 160 });
    const handle = screen.getByLabelText('Move sidebar handle');
    expect(handle).toHaveStyle({ height: '160px' });
    expect(getComputedStyle(handle).background).toBe('rgba(255, 255, 255, 0)');
  });

  it('can be a half circle, which only opens at the left edge', () => {
    renderPanel({ layout: 'arc', show: 'always' });
    expect(screen.getByLabelText('Move sidebar handle')).toBeInTheDocument();
    expect(
      document.querySelector('[data-side-panel-layout="arc"]')
    ).not.toBeNull();
    expect(
      document.querySelector('[data-side-panel-slot="home"]')
    ).not.toBeNull();
    expect(
      screen.getByRole('button', { name: 'Edit side panel' })
    ).toBeInTheDocument();
  });

  it('leaves hidden buttons out of the half circle too', () => {
    renderPanel({
      items: [{ kind: 'home' }, { hidden: true, kind: 'theme' }],
      layout: 'arc',
    });
    expect(
      document.querySelector('[data-side-panel-slot="home"]')
    ).not.toBeNull();
    expect(document.querySelector('[data-side-panel-slot="theme"]')).toBeNull();
  });

  it('closes once the pointer is away, even after leaving over its handle', () => {
    vi.useFakeTimers();
    try {
      renderPanel();
      const handle = screen.getByLabelText('Move sidebar handle');
      const column = document.querySelector(
        '[data-side-panel="hover"]'
      ) as HTMLElement;
      fireEvent.mouseEnter(handle);
      expect(column).toHaveStyle({ pointerEvents: 'auto' });

      // From the panel back over its handle: the handle keeps it open.
      fireEvent.mouseEnter(column);
      fireEvent.mouseLeave(column);
      fireEvent.mouseEnter(handle);
      act(() => {
        vi.advanceTimersByTime(500);
      });
      expect(column).toHaveStyle({ pointerEvents: 'auto' });

      // Then onto the page, which sends the panel no mouseleave.
      fireEvent.pointerMove(document.body);
      act(() => {
        vi.advanceTimersByTime(500);
      });
      expect(column).toHaveStyle({ pointerEvents: 'none' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('stays open while the pointer is on it, its handle or a menu it opened', () => {
    vi.useFakeTimers();
    const menu = document.createElement('div');
    menu.className = 'MuiModal-root';
    document.body.appendChild(menu);
    try {
      renderPanel();
      const handle = screen.getByLabelText('Move sidebar handle');
      const column = document.querySelector(
        '[data-side-panel="hover"]'
      ) as HTMLElement;
      fireEvent.mouseEnter(handle);

      fireEvent.pointerMove(screen.getByText('Home'));
      fireEvent.pointerMove(handle);
      fireEvent.pointerMove(menu);
      act(() => {
        vi.advanceTimersByTime(500);
      });

      expect(column).toHaveStyle({ pointerEvents: 'auto' });
    } finally {
      menu.remove();
      vi.useRealTimers();
    }
  });

  it('closes the half circle once the pointer is away, even after its handle', () => {
    vi.useFakeTimers();
    try {
      renderPanel({ layout: 'arc' });
      const handle = screen.getByLabelText('Move sidebar handle');
      const arc = document.querySelector(
        '[data-side-panel-layout="arc"]'
      ) as HTMLElement;
      fireEvent.mouseEnter(handle);
      expect(arc).toHaveStyle({ pointerEvents: 'auto' });

      // Out over the handle, which sits at its widest point, and on.
      fireEvent.mouseEnter(arc);
      fireEvent.mouseLeave(arc);
      fireEvent.mouseEnter(handle);
      fireEvent.pointerMove(document.body);
      act(() => {
        vi.advanceTimersByTime(500);
      });

      expect(arc).toHaveStyle({ pointerEvents: 'none' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('opens from anywhere along the left edge when its handle is off', () => {
    vi.useFakeTimers();
    try {
      renderPanel({ edgeHandle: false });
      expect(screen.queryByLabelText('Move sidebar handle')).toBeNull();
      const edge = document.querySelector(
        '[data-side-panel-edge="edge"]'
      ) as HTMLElement;
      expect(edge).toHaveStyle({ bottom: '0px', top: '0px' });
      const column = document.querySelector(
        '[data-side-panel="hover"]'
      ) as HTMLElement;
      expect(column).toHaveStyle({ pointerEvents: 'none' });

      fireEvent.mouseEnter(edge);
      act(() => {
        vi.advanceTimersByTime(10);
      });

      expect(column).toHaveStyle({ pointerEvents: 'auto' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('opens the half circle where the pointer meets the edge, without its handle', () => {
    vi.useFakeTimers();
    try {
      renderPanel({ edgeHandle: false, layout: 'arc' });
      const edge = document.querySelector(
        '[data-side-panel-edge="edge"]'
      ) as HTMLElement;

      fireEvent.mouseEnter(edge, { clientY: 500 });
      act(() => {
        vi.advanceTimersByTime(10);
      });

      const arc = document.querySelector(
        '[data-side-panel-layout="arc"]'
      ) as HTMLElement;
      expect(arc).toHaveStyle({
        pointerEvents: 'auto',
        top: `${500 - ARC_OUTER_PX}px`,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('opens the Node Manager from the Qortal logo', () => {
    renderPanel({ items: [{ kind: 'home' }, { kind: 'info' }] });

    fireEvent.click(screen.getByText('Node'));

    expect(executeEvent).toHaveBeenCalledWith('openNodeManager', {
      section: 'overview',
    });
  });

  it("shows the node's information on hover, but not over the Node Manager", async () => {
    renderPanel({ items: [{ kind: 'home' }, { kind: 'info' }] });
    fireEvent.mouseEnter(screen.getByLabelText('Move sidebar handle'));
    fireEvent.mouseOver(screen.getByText('Node'));
    expect(await screen.findByRole('tooltip')).toBeInTheDocument();
    cleanup();

    renderPanel(
      { items: [{ kind: 'home' }, { kind: 'info' }], show: 'always' },
      { nodeManagerOpen: true }
    );
    fireEvent.mouseOver(screen.getByText('Node'));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(screen.queryByRole('tooltip')).toBeNull();
  });

  describe("the node's card", () => {
    const INFO = { items: [{ kind: 'home' }, { kind: 'info' }] };
    const settle = () =>
      act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
    const logo = () => screen.getByText('Node').closest('button') as Element;
    const column = () =>
      document.querySelector('[data-side-panel="hover"]') as HTMLElement;
    const openManagerFromCard = async (
      store: ReturnType<typeof renderPanel>
    ) => {
      fireEvent.mouseOver(screen.getByText('Node'));
      fireEvent.click(
        await screen.findByRole('button', { name: 'card: open node manager' })
      );
      expect(executeEvent).toHaveBeenCalledWith('openNodeManager', {
        section: 'overview',
      });
      // The window opens over the card, which goes from under the pointer.
      act(() => {
        store.set(nodeManagerOpenAtom, true);
      });
      await waitFor(() => expect(screen.queryByRole('tooltip')).toBeNull());
    };

    it('stays shut once the Node Manager opened from it closes', async () => {
      const store = renderPanel({ ...INFO, show: 'always' });
      await openManagerFromCard(store);

      act(() => {
        store.set(nodeManagerOpenAtom, false);
      });
      await settle();

      expect(screen.queryByRole('tooltip')).toBeNull();
      // Pointed at again, it opens as before.
      fireEvent.mouseOver(screen.getByText('Node'));
      expect(await screen.findByRole('tooltip')).toBeInTheDocument();
    });

    it("doesn't come back beside the hidden panel, nor when it shows again", async () => {
      const store = renderPanel(INFO);
      const handle = screen.getByLabelText('Move sidebar handle');
      fireEvent.mouseEnter(handle);
      await openManagerFromCard(store);
      await waitFor(() =>
        expect(column()).toHaveStyle({ pointerEvents: 'none' })
      );

      act(() => {
        store.set(nodeManagerOpenAtom, false);
      });
      await settle();
      expect(screen.queryByRole('tooltip')).toBeNull();

      fireEvent.mouseEnter(handle);
      await settle();
      expect(column()).toHaveStyle({ pointerEvents: 'auto' });
      expect(screen.queryByRole('tooltip')).toBeNull();
    });

    it('shuts when the panel hides while the logo has the focus', async () => {
      renderPanel(INFO);
      const handle = screen.getByLabelText('Move sidebar handle');
      fireEvent.mouseEnter(handle);
      act(() => {
        (logo() as HTMLElement).focus();
      });
      expect(await screen.findByRole('tooltip')).toBeInTheDocument();

      // Onto the page: the panel goes, the logo keeps the focus.
      fireEvent.pointerMove(document.body);
      await waitFor(() =>
        expect(column()).toHaveStyle({ pointerEvents: 'none' })
      );
      await waitFor(() => expect(screen.queryByRole('tooltip')).toBeNull());

      fireEvent.mouseEnter(handle);
      await settle();
      expect(screen.queryByRole('tooltip')).toBeNull();
    });

    it("doesn't open for the hidden panel's logo given the focus", async () => {
      renderPanel(INFO);
      // The keyboard still reaches the buttons of the hidden panel.
      act(() => {
        (logo() as HTMLElement).focus();
      });
      await settle();
      expect(screen.queryByRole('tooltip')).toBeNull();

      fireEvent.mouseEnter(screen.getByLabelText('Move sidebar handle'));
      await settle();
      expect(screen.queryByRole('tooltip')).toBeNull();
    });

    it('stays inside the window by a logo near its bottom, as its information loads', async () => {
      // A window 1,048 high, the logo 40 high at 860, and a card that is 200
      // high as it opens and 353 once the node's information is in.
      const observers = new Set<{ callback: () => void; box: Element }>();
      class FakeResizeObserver {
        private entry: { callback: () => void; box: Element } | null = null;
        constructor(private callback: () => void) {}
        observe(box: Element) {
          this.entry = { callback: this.callback, box };
          observers.add(this.entry);
        }
        unobserve() {}
        disconnect() {
          if (this.entry) observers.delete(this.entry);
        }
      }
      vi.stubGlobal('ResizeObserver', FakeResizeObserver);
      let cardHeight = 200;
      const isCard = (element: HTMLElement) =>
        element.getAttribute('role') === 'tooltip';
      const html = document.documentElement;
      Object.defineProperty(html, 'clientWidth', {
        configurable: true,
        value: 1728,
      });
      Object.defineProperty(html, 'clientHeight', {
        configurable: true,
        value: 1048,
      });
      const height = vi
        .spyOn(HTMLElement.prototype, 'offsetHeight', 'get')
        .mockImplementation(function (this: HTMLElement) {
          return isCard(this) ? cardHeight : 0;
        });
      const width = vi
        .spyOn(HTMLElement.prototype, 'offsetWidth', 'get')
        .mockImplementation(function (this: HTMLElement) {
          return isCard(this) ? 379 : 0;
        });
      const cardTop = () => {
        const card = screen.getByRole('tooltip');
        const match = /translate(?:3d)?\([^,]+,\s*(-?[\d.]+)px/.exec(
          card.style.transform
        );
        return match ? Number(match[1]) : NaN;
      };
      try {
        renderPanel({ ...INFO, show: 'always' });
        const anchor = logo().parentElement as HTMLElement;
        vi.spyOn(anchor, 'getBoundingClientRect').mockReturnValue({
          bottom: 900,
          height: 40,
          left: 0,
          right: 76,
          top: 860,
          width: 76,
          x: 0,
          y: 860,
          toJSON: () => ({}),
        });

        fireEvent.mouseOver(screen.getByText('Node'));
        await screen.findByRole('tooltip');
        await waitFor(() => expect(cardTop()).toBe(780));

        cardHeight = 353;
        act(() => {
          observers.forEach(({ box, callback }) => {
            if (screen.getByRole('tooltip').contains(box)) callback();
          });
        });

        // 8 off the window's bottom edge: 1,048 - 8 - 353.
        await waitFor(() => expect(cardTop()).toBe(687));
      } finally {
        height.mockRestore();
        width.mockRestore();
        delete (html as { clientWidth?: number }).clientWidth;
        delete (html as { clientHeight?: number }).clientHeight;
        vi.unstubAllGlobals();
      }
    });

    it("doesn't open as the closing Node Manager gives the logo its focus back", async () => {
      const store = renderPanel(
        { ...INFO, show: 'always' },
        { nodeManagerOpen: true }
      );
      // The window gives the focus back before it says it has closed.
      act(() => {
        (logo() as HTMLElement).focus();
      });
      act(() => {
        store.set(nodeManagerOpenAtom, false);
      });
      await settle();

      expect(screen.queryByRole('tooltip')).toBeNull();
    });

    it("isn't kept for later when pointed at under the Node Manager", async () => {
      const store = renderPanel(
        { ...INFO, show: 'always' },
        {
          nodeManagerOpen: true,
        }
      );
      fireEvent.mouseOver(screen.getByText('Node'));
      await settle();

      act(() => {
        store.set(nodeManagerOpenAtom, false);
      });
      await settle();

      expect(screen.queryByRole('tooltip')).toBeNull();
    });
  });

  it('opens the Node Manager from the half circle too', () => {
    renderPanel({ items: [{ kind: 'home' }, { kind: 'info' }], layout: 'arc' });
    const logo = document.querySelector(
      '[data-side-panel-slot="info"] [data-node-state]'
    );
    expect(logo).not.toBeNull();

    fireEvent.click(logo as Element);

    expect(executeEvent).toHaveBeenCalledWith('openNodeManager', {
      section: 'overview',
    });
  });

  it('opens its editor', () => {
    renderPanel();
    fireEvent.click(screen.getByRole('button', { name: 'Edit side panel' }));
    expect(screen.getByRole('dialog')).toHaveTextContent('Side panel');
  });
});
