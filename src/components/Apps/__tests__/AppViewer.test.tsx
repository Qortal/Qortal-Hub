import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

// The page Core reported last, as useQortalMessageListener keeps it, and
// what AppViewer passed it.
const reported = vi.hoisted(() => ({ path: '', calls: [] as unknown[][] }));
// The node Hub uses: a test may change it, as Hub's node menus do.
const LOCAL_NODE = 'http://localhost:12391';
const node = vi.hoisted(() => ({ base: 'http://localhost:12391' }));

vi.mock('../../../App', () => ({
  getBaseApiReact: () => node.base,
}));
vi.mock('../../../hooks/useQortalMessageListener', () => ({
  useQortalMessageListener: (...args: unknown[]) => {
    reported.calls.push(args);
    return {
      path: reported.path,
      history: {},
      resetHistory: vi.fn(),
    };
  },
}));
vi.mock('../../Theme/ThemeContext', () => ({
  useThemeContext: () => ({ themeMode: 'dark' }),
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ i18n: { language: 'en' }, t: (key: string) => key }),
}));

import { AppViewer } from '../AppViewer';
import { forgetTabActivity, isTabBusy, noteTabFileSave } from '../tabActivity';
import { qappGuestUrlAllowed } from '../../../../electron/src/qapp-guest-policy';
import { executeEvent } from '../../../utils/events';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  reported.path = '';
  reported.calls = [];
  node.base = LOCAL_NODE;
});

describe('AppViewer and the requests of its app', () => {
  it.each([
    [
      'a Q-App',
      { tabId: 'q', name: 'Opened-App', service: 'APP' },
      { isPrivate: false, isPreview: false },
    ],
    [
      'a private app',
      {
        tabId: 'p',
        name: 'Publisher',
        service: 'DOCUMENT',
        identifier: 'private-app',
        isPreview: true,
        isPrivate: true,
        privateAppProperties: {
          name: 'Publisher',
          service: 'DOCUMENT',
          identifier: 'private-app',
        },
      },
      { isPrivate: true, isPreview: true },
    ],
    [
      'a preview of an unpublished app',
      {
        tabId: 'qhub-shots-1',
        name: 'Publisher',
        service: 'APP',
        isPreview: true,
        url: 'http://localhost:12391/render/preview/abc',
      },
      { isPrivate: false, isPreview: true },
    ],
  ])('tells the request listener what %s is', (_label, app, tabKind) => {
    vi.stubGlobal('electronAPI', {
      qappGuestPrepare: vi.fn(() => new Promise(() => {})),
      qappGuestRelease: vi.fn().mockResolvedValue(true),
    });
    render(<AppViewer app={app} isDevMode={false} />);
    // The ninth argument: a private app's and a preview's requests never use
    // an app budget.
    const last = reported.calls[reported.calls.length - 1];
    expect(last[8]).toEqual(tabKind);
  });
});

describe('AppViewer guest recovery', () => {
  it.each(['Q-Mail+', 'Q-Shop+', 'Qortal World'])(
    'prepares, refreshes and navigates %s with Core-compatible URLs',
    async (name) => {
      const prepare = vi.fn().mockImplementation((owner, url) => {
        if (!qappGuestUrlAllowed(url, url, owner, false)) {
          return Promise.reject(new Error('QAPP_INVALID_URL'));
        }
        return Promise.resolve({
          partition: 'test-compatible-url',
          preload: 'file:///test/qapp-guest-preload.js',
        });
      });
      vi.stubGlobal('electronAPI', {
        qappGuestPrepare: prepare,
        qappGuestRelease: vi.fn().mockResolvedValue(true),
      });
      const { container } = render(
        <AppViewer
          app={{ tabId: 'mail', name, service: 'APP' }}
          isDevMode={false}
        />
      );
      const root = `http://localhost:12391/render/APP/${name.replace(/ /g, '%20')}`;
      const source = () =>
        container.querySelector('webview')?.getAttribute('src');
      await waitFor(() => expect(source()).toContain(`${root}?`));
      act(() => executeEvent('refreshApp', { tabId: 'mail' }));
      await waitFor(() => expect(source()).toContain(`${root}?`));
      await act(async () => {
        executeEvent('navigateToPath-mail', { path: 'inbox' });
      });
      await waitFor(() => expect(source()).toContain(`${root}/inbox?`));
      expect(prepare).toHaveBeenCalledTimes(1);
      expect(
        qappGuestUrlAllowed(
          prepare.mock.calls[0][1],
          source()!,
          prepare.mock.calls[0][0],
          false
        )
      ).toBe(true);
    }
  );

  it('reattaches the source and handshake listener when Retry remounts a failed guest', async () => {
    const prepare = vi.fn().mockResolvedValue({
      partition: 'test-qmail',
      preload: 'file:///test/qapp-guest-preload.js',
    });
    vi.stubGlobal('electronAPI', {
      qappGuestPrepare: prepare,
      qappGuestRelease: vi.fn().mockResolvedValue(true),
    });
    const { container } = render(
      <AppViewer
        app={{ tabId: 'mail', name: 'Q-Mail', service: 'APP' }}
        isDevMode={false}
      />
    );
    await waitFor(() =>
      expect(container.querySelector('webview')?.getAttribute('src')).toContain(
        '/render/APP/Q-Mail'
      )
    );
    const original = container.querySelector('webview')!;
    act(() =>
      original.dispatchEvent(
        Object.assign(new Event('ipc-message'), { channel: 'qapp:error' })
      )
    );
    expect(screen.getByRole('alert')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'core:retry' }));
    const replacement = container.querySelector('webview')!;
    expect(replacement).not.toBe(original);
    expect(replacement.getAttribute('src')).toBe(original.getAttribute('src'));
    const send = vi.fn();
    Object.assign(replacement, { send });
    act(() =>
      replacement.dispatchEvent(
        Object.assign(new Event('ipc-message'), {
          channel: 'qapp:hello',
          args: [{ documentId: 'a'.repeat(32) }],
        })
      )
    );
    expect(send).toHaveBeenCalledWith('qapp:ready', 'a'.repeat(32));
    expect(prepare).toHaveBeenCalledTimes(1);
  });
});

const helloFrom = (view: Element) =>
  act(() =>
    view.dispatchEvent(
      Object.assign(new Event('ipc-message'), {
        channel: 'qapp:hello',
        args: [{ documentId: 'b'.repeat(32) }],
      })
    )
  );
// Main's prepare: a guest for the node of the address it is given.
const stubPrepare = (
  answer?: (call: number) => Promise<unknown> | undefined
) => {
  const prepare = vi.fn((owner, url: string) => {
    const call = prepare.mock.calls.length;
    if (!qappGuestUrlAllowed(url, url, owner, false))
      return Promise.reject(new Error('QAPP_INVALID_URL'));
    return (
      answer?.(call) ??
      Promise.resolve({
        partition: `persist:qapp-${new URL(url).host}`,
        preload: `file:///test/qapp-guest-preload.js?authorization=${call}`,
      })
    );
  });
  vi.stubGlobal('electronAPI', {
    qappGuestPrepare: prepare,
    qappGuestRelease: vi.fn().mockResolvedValue(true),
  });
  return prepare;
};

describe('AppViewer after Hub changes nodes', () => {
  const PUBLIC_NODE = 'https://ext-node.qortal.link';
  const app = { tabId: 'opened', name: 'Opened-App', service: 'APP' };

  it('prepares the tab again, in a new webview, when it reloads from the new node', async () => {
    const prepare = stubPrepare();
    const { container } = render(<AppViewer app={app} isDevMode={false} />);
    const view = () => container.querySelector('webview');
    await waitFor(() =>
      expect(view()?.getAttribute('src')).toContain(
        `${LOCAL_NODE}/render/APP/Opened-App?`
      )
    );
    const first = view()!;
    Object.assign(first, { send: vi.fn() });
    helloFrom(first);

    node.base = PUBLIC_NODE;
    act(() => executeEvent('refreshApp', { tabId: 'opened' }));

    await waitFor(() => expect(prepare).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(view()?.getAttribute('src')).toContain(
        `${PUBLIC_NODE}/render/APP/Opened-App?`
      )
    );
    const second = view()!;
    expect(second).not.toBe(first);
    expect(second.getAttribute('partition')).toBe(
      'persist:qapp-ext-node.qortal.link'
    );
    // The old webview, prepared for the local node, never loads a page of
    // the public node: main would refuse that guest.
    expect(first.getAttribute('src')).toContain(LOCAL_NODE);
    const [owner, preparedUrl] = prepare.mock.calls[1];
    expect(
      qappGuestUrlAllowed(
        preparedUrl,
        second.getAttribute('src')!,
        owner,
        false
      )
    ).toBe(true);
    // The new guest starts its handshake from the beginning.
    const send = vi.fn();
    Object.assign(second, { send });
    helloFrom(second);
    expect(send).toHaveBeenCalledWith('qapp:ready', 'b'.repeat(32));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('prepares the tab for the newest node when Hub changes nodes while the tab is being prepared', async () => {
    let finishFirst: (config: unknown) => void = () => {};
    const prepare = stubPrepare((call) =>
      call === 1
        ? new Promise((resolve) => {
            finishFirst = resolve;
          })
        : undefined
    );
    const { container } = render(<AppViewer app={app} isDevMode={false} />);
    await waitFor(() => expect(prepare).toHaveBeenCalledTimes(1));

    node.base = PUBLIC_NODE;
    act(() => executeEvent('refreshApp', { tabId: 'opened' }));
    await act(async () =>
      finishFirst({
        partition: 'persist:qapp-localhost:12391',
        preload: 'file:///test/qapp-guest-preload.js?authorization=1',
      })
    );

    await waitFor(() => expect(prepare).toHaveBeenCalledTimes(2));
    expect(prepare.mock.calls[1][1]).toContain(PUBLIC_NODE);
    await waitFor(() =>
      expect(container.querySelector('webview')?.getAttribute('src')).toContain(
        `${PUBLIC_NODE}/render/APP/Opened-App?`
      )
    );
    expect(container.querySelectorAll('webview')).toHaveLength(1);
  });

  it('prepares the tab again on Retry when preparing it for the new node failed', async () => {
    const prepare = stubPrepare((call) =>
      call === 2 ? Promise.reject(new Error('QAPP_INVALID_URL')) : undefined
    );
    const { container } = render(<AppViewer app={app} isDevMode={false} />);
    await waitFor(() =>
      expect(container.querySelector('webview')).not.toBeNull()
    );

    node.base = PUBLIC_NODE;
    act(() => executeEvent('refreshApp', { tabId: 'opened' }));
    await waitFor(() => expect(screen.getByRole('alert')).toBeInTheDocument());
    expect(container.querySelector('webview')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'core:retry' }));
    await waitFor(() => expect(prepare).toHaveBeenCalledTimes(3));
    await waitFor(() =>
      expect(container.querySelector('webview')?.getAttribute('src')).toContain(
        `${PUBLIC_NODE}/render/APP/Opened-App?`
      )
    );
    expect(prepare.mock.calls[2][1]).toContain(PUBLIC_NODE);
  });

  it('shows the app from the new node when Reload follows a failed load on the old node', async () => {
    let finishSecond: (config: unknown) => void = () => {};
    const prepare = stubPrepare((call) =>
      call === 2
        ? new Promise((resolve) => {
            finishSecond = resolve;
          })
        : undefined
    );
    const { container } = render(<AppViewer app={app} isDevMode={false} />);
    const view = () => container.querySelector('webview');
    await waitFor(() =>
      expect(view()?.getAttribute('src')).toContain(LOCAL_NODE)
    );
    // The old node stopped: its page can't load.
    act(() =>
      view()!.dispatchEvent(
        Object.assign(new Event('did-fail-load'), {
          isMainFrame: true,
          errorCode: -102,
        })
      )
    );
    expect(screen.getByRole('alert')).toBeInTheDocument();

    node.base = PUBLIC_NODE;
    act(() => executeEvent('refreshApp', { tabId: 'opened' }));
    await waitFor(() => expect(prepare).toHaveBeenCalledTimes(2));
    // No Retry while the tab is prepared for the new node.
    expect(screen.queryByRole('alert')).toBeNull();
    await act(async () =>
      finishSecond({
        partition: 'persist:qapp-ext-node.qortal.link',
        preload: 'file:///test/qapp-guest-preload.js?authorization=2',
      })
    );

    await waitFor(() =>
      expect(view()?.getAttribute('src')).toContain(
        `${PUBLIC_NODE}/render/APP/Opened-App?`
      )
    );
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

describe('AppViewer after a private app is built again', () => {
  it('prepares the tab again for the new build on the same node', async () => {
    const prepare = stubPrepare();
    const app = {
      tabId: 'private',
      name: 'Publisher',
      service: 'APP',
      identifier: 'private-app',
      isPreview: true,
      isPrivate: true,
    };
    const { container, rerender } = render(
      <AppViewer
        app={{ ...app, url: `${LOCAL_NODE}/render/hash/AAAA?secret=S1` }}
        isDevMode={false}
      />
    );
    const view = () => container.querySelector('webview');
    await waitFor(() =>
      expect(view()?.getAttribute('src')).toContain('/render/hash/AAAA')
    );
    const first = view()!;

    // Reload builds the app again on the node: each build has its own hash.
    rerender(
      <AppViewer
        app={{ ...app, url: `${LOCAL_NODE}/render/hash/BBBB?secret=S2` }}
        isDevMode={false}
      />
    );
    await waitFor(() =>
      expect(view()?.getAttribute('src')).toContain('/render/hash/BBBB')
    );
    expect(prepare).toHaveBeenCalledTimes(2);
    expect(view()).not.toBe(first);
    const [owner, preparedUrl] = prepare.mock.calls[1];
    expect(
      qappGuestUrlAllowed(
        preparedUrl,
        view()!.getAttribute('src')!,
        owner,
        false
      )
    ).toBe(true);
  });
});

describe("AppViewer keeps a page's own query and fragment", () => {
  const stubGuest = () => {
    const prepare = vi.fn().mockResolvedValue({
      partition: 'test-blog',
      preload: 'file:///test/qapp-guest-preload.js',
    });
    vi.stubGlobal('electronAPI', {
      qappGuestPrepare: prepare,
      qappGuestRelease: vi.fn().mockResolvedValue(true),
    });
    return prepare;
  };
  const owner = { name: 'Q-Blog', service: 'APP' };

  it("adds Hub's parameters after them when navigation falls back to loading the page", async () => {
    const prepare = stubGuest();
    const { container } = render(
      <AppViewer
        app={{ ...owner, identifier: 'beta', tabId: 'blog' }}
        isDevMode={false}
      />
    );
    const source = () =>
      container.querySelector('webview')?.getAttribute('src') ?? '';
    await waitFor(() => expect(source()).toContain('/render/APP/Q-Blog?'));

    // The guest never said hello, so in-page navigation fails at once.
    await act(async () => {
      executeEvent('navigateToPath-blog', { path: 'search?q=hello#top' });
    });
    await waitFor(() => expect(source()).toContain('/search?'));

    const url = new URL(source());
    expect(url.pathname).toBe('/render/APP/Q-Blog/search');
    expect(url.searchParams.get('q')).toBe('hello');
    expect(url.searchParams.get('theme')).toBe('dark');
    expect(url.searchParams.get('lang')).toBe('en');
    expect(url.searchParams.get('identifier')).toBe('beta');
    expect(url.searchParams.get('isManualNavigation')).toBe('false');
    expect(url.hash).toBe('#top');
    expect(
      qappGuestUrlAllowed(
        prepare.mock.calls[0][1],
        source(),
        { ...owner, tabId: 'blog' },
        false
      )
    ).toBe(true);
  });

  it("puts Hub's parameters before a page's fragment when it first loads", async () => {
    stubGuest();
    const { container } = render(
      <AppViewer
        app={{ ...owner, path: 'page#top', tabId: 'blog' }}
        isDevMode={false}
      />
    );
    const source = () =>
      container.querySelector('webview')?.getAttribute('src') ?? '';
    await waitFor(() => expect(source()).toContain('/render/APP/Q-Blog/page'));

    const url = new URL(source());
    expect(url.pathname).toBe('/render/APP/Q-Blog/page');
    expect(url.searchParams.get('theme')).toBe('dark');
    expect(url.searchParams.get('lang')).toBe('en');
    expect(url.hash).toBe('#top');
  });

  // Core reports a page as its path and fragment, so a hash router's route
  // and query are in the fragment.
  it.each([
    {
      page: '/#/search?q=a',
      pathname: '/render/APP/Q-Blog/',
      hash: '#/search?q=a',
    },
    {
      page: '/page#top',
      pathname: '/render/APP/Q-Blog/page',
      hash: '#top',
    },
  ])(
    "puts Hub's parameters before the fragment of $page when the tab is refreshed",
    async ({ page, pathname, hash }) => {
      const prepare = stubGuest();
      reported.path = page;
      const { container } = render(
        <AppViewer
          app={{ ...owner, identifier: 'beta', tabId: 'blog' }}
          isDevMode={false}
        />
      );
      const source = () =>
        container.querySelector('webview')?.getAttribute('src') ?? '';
      await waitFor(() => expect(source()).toContain('/render/APP/Q-Blog?'));

      act(() => executeEvent('refreshApp', { tabId: 'blog' }));
      await waitFor(() => expect(source()).toContain('time='));

      const url = new URL(source());
      expect(url.pathname).toBe(pathname);
      expect(url.searchParams.get('theme')).toBe('dark');
      expect(url.searchParams.get('lang')).toBe('en');
      expect(url.searchParams.get('identifier')).toBe('beta');
      expect(url.searchParams.get('time')).toMatch(/^\d+$/);
      expect(url.hash).toBe(hash);
      expect(
        qappGuestUrlAllowed(
          prepare.mock.calls[0][1],
          source(),
          { ...owner, tabId: 'blog' },
          false
        )
      ).toBe(true);
    }
  );
});

// A file being saved keeps its tab awake (tabSleep.ts). Hub's main process
// ends a tab's saves with its page, so they stop counting then too.
describe("AppViewer ends a tab's saves with its page", () => {
  const renderGuest = async () => {
    vi.stubGlobal('electronAPI', {
      qappGuestPrepare: vi.fn().mockResolvedValue({
        partition: 'test-saves',
        preload: 'file:///test/qapp-guest-preload.js',
      }),
      qappGuestRelease: vi.fn().mockResolvedValue(true),
    });
    const view = render(
      <AppViewer
        app={{ tabId: 'saver', name: 'Example', service: 'APP' }}
        isDevMode={false}
      />
    );
    await waitFor(() =>
      expect(view.container.querySelector('webview')).not.toBeNull()
    );
    const webview = view.container.querySelector('webview')!;
    const fire = (type: string) =>
      act(() => {
        webview.dispatchEvent(new Event(type));
      });
    noteTabFileSave('saver', 'save-1', 'open');
    expect(isTabBusy('saver')).toBe(true);
    return { fire, view };
  };

  afterEach(() => forgetTabActivity('saver'));

  it('when a new page loads in it', async () => {
    const { fire } = await renderGuest();
    fire('did-navigate');
    expect(isTabBusy('saver')).toBe(false);
  });

  it('when its app is unloaded', async () => {
    const { view } = await renderGuest();
    view.unmount();
    expect(isTabBusy('saver')).toBe(false);
  });

  it('when its app stops working', async () => {
    const { fire } = await renderGuest();
    fire('render-process-gone');
    expect(isTabBusy('saver')).toBe(false);
  });
});

// Toggle Developer Tools and Inspect element (electron/src/devtools-dock.ts).
describe('AppViewer and the DevTools of its app', () => {
  type Request = { tabId: string; action: 'toggle' | 'open' };
  const renderWithDevTools = async () => {
    stubPrepare();
    let listener: ((request: Request) => void) | null = null;
    const stop = vi.fn();
    const api = {
      dock: vi.fn().mockResolvedValue(true),
      place: vi.fn().mockResolvedValue(true),
      undock: vi.fn().mockResolvedValue(true),
      onRequest: vi.fn((next: (request: Request) => void) => {
        listener = next;
        return stop;
      }),
    };
    vi.stubGlobal('hubDevTools', api);
    const view = render(
      <AppViewer
        app={{ tabId: 'opened', name: 'Opened-App', service: 'APP' }}
        isDevMode={false}
      />
    );
    await waitFor(() =>
      expect(view.container.querySelector('webview')).not.toBeNull()
    );
    const ask = (tabId: string, action: Request['action']) =>
      act(() => listener?.({ tabId, action }));
    const panel = () =>
      view.container.querySelector('[data-testid="devtools-panel"]');
    return { ...view, api, ask, panel, stop };
  };

  it('shows them beside the app for its own tab only, and hides them again', async () => {
    const { ask, container, panel } = await renderWithDevTools();
    const app = container.querySelector('webview');
    ask('another-tab', 'toggle');
    expect(panel()).toBeNull();
    ask('opened', 'toggle');
    expect(panel()).not.toBeNull();
    // The app's own webview stays, so its page doesn't load again; main
    // shows the DevTools over the panel, in no webview.
    expect(container.querySelectorAll('webview')).toHaveLength(1);
    expect(container.querySelector('webview')).toBe(app);
    ask('opened', 'toggle');
    expect(panel()).toBeNull();
    expect(container.querySelector('webview')).toBe(app);
  });

  it('opens them for Inspect element, and keeps them open', async () => {
    const { ask, panel } = await renderWithDevTools();
    ask('opened', 'open');
    ask('opened', 'open');
    expect(panel()).not.toBeNull();
  });

  it('closes them from the panel', async () => {
    const { ask, panel } = await renderWithDevTools();
    ask('opened', 'toggle');
    fireEvent.click(
      screen.getByRole('button', { name: 'core:devtools.close' })
    );
    expect(panel()).toBeNull();
  });

  it('shows the DevTools of the webview Retry brings, and closes the last one’s', async () => {
    const { api, ask, container, panel } = await renderWithDevTools();
    const attach = async (view: Element | null, id: number) => {
      Object.assign(view as object, { getWebContentsId: () => id });
      await act(async () => {
        view?.dispatchEvent(new Event('dom-ready'));
      });
    };
    const original = container.querySelector('webview');
    ask('opened', 'toggle');
    await attach(original, 21);
    expect(api.dock.mock.calls).toEqual([[21]]);
    act(() =>
      original?.dispatchEvent(
        Object.assign(new Event('ipc-message'), { channel: 'qapp:error' })
      )
    );
    expect(panel()).toBeNull();
    expect(api.undock.mock.calls).toEqual([[21]]);
    fireEvent.click(screen.getByRole('button', { name: 'core:retry' }));
    expect(panel()).not.toBeNull();
    const replacement = container.querySelector('webview');
    expect(replacement).not.toBe(original);
    await attach(replacement, 22);
    expect(api.dock.mock.calls).toEqual([[21], [22]]);
  });

  it('stops listening when the tab goes', async () => {
    const { stop, unmount } = await renderWithDevTools();
    unmount();
    expect(stop).toHaveBeenCalledTimes(1);
  });
});
