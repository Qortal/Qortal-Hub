import {
  act,
  cleanup,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ThemeProvider, createTheme } from '@mui/material/styles';
import { Provider, createStore, useAtomValue } from 'jotai';

// The node Hub uses, as getBaseApiReact gives it.
const node = vi.hoisted(() => ({ url: 'http://localhost:12391' }));

vi.mock('../../../App', () => ({
  getBaseApiReact: () => node.url,
}));
vi.mock('../../../hooks/useQortalMessageListener', () => ({
  useQortalMessageListener: () => ({
    path: '',
    history: {},
    resetHistory: vi.fn(),
  }),
}));
vi.mock('../../Theme/ThemeContext', () => ({
  useThemeContext: () => ({ themeMode: 'dark' }),
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ i18n: { language: 'en' }, t: (key: string) => key }),
}));
vi.mock('../../../hooks/useAppRatings', () => ({
  useAppRating: () => ({ rating: null, containerRef: { current: null } }),
}));

import { AppViewer } from '../AppViewer';
import { FeaturedAppBanner } from '../AppCard/FeaturedAppBanner';
import { availableQappsAtom } from '../../../atoms/appsAtoms';
import { selectedNodeInfoAtom } from '../../../atoms/global';
import { useCheckedStatusesFollowNode } from '../useAppStatusCheck';
import { executeEvent } from '../../../utils/events';

const OPEN = 'core:action.open';
const DOWNLOAD = 'core:action.download';
const STATUS_URL = 'http://localhost:12391/arbitrary/resource/status/APP/';

const listed = (name: string, status: string, signature = `${name}-1`) => ({
  name,
  service: 'APP',
  latestSignature: signature,
  metadata: { title: name, description: `about ${name}` },
  status: { status, id: status, title: status, description: status },
});

/** Core's answers to the status check, by app name. */
let coreSays: Record<string, string | Error>;
let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  node.url = 'http://localhost:12391';
  coreSays = {};
  fetchMock = vi.fn(async (url: string) => {
    const name = decodeURIComponent(url.split('/').pop() ?? '');
    const said = coreSays[name];
    if (said instanceof Error) throw said;
    if (!said) return { ok: false, json: async () => ({}) };
    return {
      ok: true,
      json: async () => ({
        status: said,
        id: said,
        title: said,
        description: said,
      }),
    };
  });
  vi.stubGlobal('fetch', fetchMock);
  vi.stubGlobal('electronAPI', {
    qappGuestPrepare: vi.fn().mockResolvedValue({
      partition: 'test-status',
      preload: 'file:///test/qapp-guest-preload.js',
    }),
    qappGuestRelease: vi.fn().mockResolvedValue(true),
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

/** The library's Featured row, from the app list, as the launcher shows it. */
const Library = () => {
  const apps = useAtomValue(availableQappsAtom);
  return <FeaturedAppBanner featuredApps={apps} />;
};

/** What AppsDesktop does for the answers: they follow the node in use. */
const FollowNode = () => {
  useCheckedStatusesFollowNode();
  return null;
};

const setUp = (apps: any[], tabs: any[] = []) => {
  const store = createStore();
  store.set(availableQappsAtom, apps);
  store.set(selectedNodeInfoAtom, { url: node.url, apikey: '' });
  const view = render(
    <Provider store={store}>
      <ThemeProvider theme={createTheme()}>
        <FollowNode />
        <Library />
        {tabs.map((app) => (
          <AppViewer app={app} isDevMode={false} key={app.tabId} />
        ))}
      </ThemeProvider>
    </Provider>
  );
  return { store, ...view };
};

const buttonOf = (name: string) =>
  within(
    screen.getByRole('article', { name: new RegExp(`^${name}$`) })
  ).getByRole('button', { name: /core:action\.(open|download)/ });

/**
 * A page of the tab is up: its preload said hello, with the id it makes for
 * each document.
 */
const pageUp = async (
  container: HTMLElement,
  index = 0,
  documentId = 'a'.repeat(32)
) => {
  await waitFor(() =>
    expect(
      container.querySelectorAll('webview')[index]?.getAttribute('src')
    ).toBeTruthy()
  );
  const view = container.querySelectorAll('webview')[index];
  Object.assign(view, { send: vi.fn() });
  act(() => {
    view.dispatchEvent(
      Object.assign(new Event('ipc-message'), {
        channel: 'qapp:hello',
        args: [{ documentId }],
      })
    );
  });
};

const statusCalls = () =>
  fetchMock.mock.calls
    .map(([url]) => String(url))
    .filter((url) => url.includes('/arbitrary/resource/status/'));

describe('the library after an app opens', () => {
  it('shows Open once the app’s page is up, though Core’s list still says it is not on the node', async () => {
    coreSays['Opened-App'] = 'READY';
    const { container } = setUp(
      [listed('Opened-App', 'PUBLISHED'), listed('Other-App', 'PUBLISHED')],
      [{ tabId: 't1', name: 'Opened-App', service: 'APP' }]
    );
    expect(buttonOf('Opened-App')).toHaveAccessibleName(DOWNLOAD);

    await pageUp(container);

    await waitFor(() =>
      expect(buttonOf('Opened-App')).toHaveAccessibleName(OPEN)
    );
    expect(statusCalls()).toEqual([`${STATUS_URL}Opened-App`]);
    // Only the opened app is asked about.
    expect(buttonOf('Other-App')).toHaveAccessibleName(DOWNLOAD);
  });

  it('keeps Open when the list comes again with Core’s old copy', async () => {
    coreSays['Opened-App'] = 'READY';
    const { container, store } = setUp(
      [listed('Opened-App', 'PUBLISHED')],
      [{ tabId: 't1', name: 'Opened-App', service: 'APP' }]
    );
    await pageUp(container);
    await waitFor(() =>
      expect(buttonOf('Opened-App')).toHaveAccessibleName(OPEN)
    );

    act(() =>
      store.set(availableQappsAtom, [listed('Opened-App', 'PUBLISHED')])
    );

    expect(buttonOf('Opened-App')).toHaveAccessibleName(OPEN);
    expect(statusCalls()).toHaveLength(1);
  });

  it('asks again about a new version, and shows what Core says of it', async () => {
    coreSays['Opened-App'] = 'READY';
    const { container, store } = setUp(
      [listed('Opened-App', 'PUBLISHED')],
      [{ tabId: 't1', name: 'Opened-App', service: 'APP' }]
    );
    await pageUp(container);
    await waitFor(() =>
      expect(buttonOf('Opened-App')).toHaveAccessibleName(OPEN)
    );

    coreSays['Opened-App'] = 'PUBLISHED';
    act(() =>
      store.set(availableQappsAtom, [
        listed('Opened-App', 'PUBLISHED', 'Opened-App-2'),
      ])
    );

    await waitFor(() => expect(statusCalls()).toHaveLength(2));
    expect(buttonOf('Opened-App')).toHaveAccessibleName(DOWNLOAD);
  });

  it('asks again when the list shows another status for the version', async () => {
    coreSays['Opened-App'] = 'READY';
    const { container, store } = setUp(
      [listed('Opened-App', 'PUBLISHED')],
      [{ tabId: 't1', name: 'Opened-App', service: 'APP' }]
    );
    await pageUp(container);
    await waitFor(() =>
      expect(buttonOf('Opened-App')).toHaveAccessibleName(OPEN)
    );

    // Core's list changed its copy: the answer was about the old one.
    coreSays['Opened-App'] = 'MISSING_DATA';
    act(() =>
      store.set(availableQappsAtom, [listed('Opened-App', 'DOWNLOADING')])
    );

    await waitFor(() => expect(statusCalls()).toHaveLength(2));
    await waitFor(() =>
      expect(buttonOf('Opened-App')).toHaveAccessibleName(DOWNLOAD)
    );
  });

  it.each(['READY', 'DOWNLOADED', 'BUILDING'])(
    'shows Open for an app listed as %s, without asking Core',
    async (status) => {
      const { container } = setUp(
        [listed('Opened-App', status)],
        [{ tabId: 't1', name: 'Opened-App', service: 'APP' }]
      );
      expect(buttonOf('Opened-App')).toHaveAccessibleName(OPEN);
      await pageUp(container);
      await act(async () => {});
      expect(statusCalls()).toEqual([]);
    }
  );

  it('asks for an app listed only after its page came up', async () => {
    coreSays['Opened-App'] = 'READY';
    const { container, store } = setUp(
      [],
      [{ tabId: 't1', name: 'Opened-App', service: 'APP' }]
    );
    await pageUp(container);
    await act(async () => {});
    expect(statusCalls()).toEqual([]);

    act(() =>
      store.set(availableQappsAtom, [listed('Opened-App', 'PUBLISHED')])
    );

    await waitFor(() =>
      expect(buttonOf('Opened-App')).toHaveAccessibleName(OPEN)
    );
    expect(statusCalls()).toHaveLength(1);
  });

  it('keeps nothing from a failed check, and asks again when Retry brings the page up', async () => {
    coreSays['Opened-App'] = new Error('offline');
    const { container } = setUp(
      [listed('Opened-App', 'PUBLISHED')],
      [{ tabId: 't1', name: 'Opened-App', service: 'APP' }]
    );
    await pageUp(container);
    await waitFor(() => expect(statusCalls()).toHaveLength(1));
    expect(buttonOf('Opened-App')).toHaveAccessibleName(DOWNLOAD);

    // The page fails and Retry brings it up again.
    coreSays['Opened-App'] = 'READY';
    const view = container.querySelector('webview')!;
    act(() => {
      view.dispatchEvent(
        Object.assign(new Event('ipc-message'), { channel: 'qapp:error' })
      );
    });
    act(() => screen.getByRole('button', { name: 'core:retry' }).click());
    await pageUp(container, 0, 'b'.repeat(32));

    await waitFor(() =>
      expect(buttonOf('Opened-App')).toHaveAccessibleName(OPEN)
    );
    expect(statusCalls()).toHaveLength(2);
  });

  it('shows Open once Core’s loading page has reloaded into the app', async () => {
    // Core serves its loading page at the app's own address while it gets
    // the app, and the page reloads into the app when Core has it.
    coreSays['Opened-App'] = 'DOWNLOADING';
    const { container } = setUp(
      [listed('Opened-App', 'PUBLISHED')],
      [{ tabId: 't1', name: 'Opened-App', service: 'APP' }]
    );
    await pageUp(container, 0, 'a'.repeat(32));
    await waitFor(() => expect(statusCalls()).toHaveLength(1));
    await act(async () => {});
    expect(buttonOf('Opened-App')).toHaveAccessibleName(DOWNLOAD);

    coreSays['Opened-App'] = 'READY';
    await pageUp(container, 0, 'b'.repeat(32));

    await waitFor(() =>
      expect(buttonOf('Opened-App')).toHaveAccessibleName(OPEN)
    );
    expect(statusCalls()).toHaveLength(2);
  });

  it('asks once for each page, not each time a page says hello', async () => {
    coreSays['Opened-App'] = 'DOWNLOADING';
    const { container } = setUp(
      [listed('Opened-App', 'PUBLISHED')],
      [{ tabId: 't1', name: 'Opened-App', service: 'APP' }]
    );
    await pageUp(container);
    await waitFor(() => expect(statusCalls()).toHaveLength(1));
    await pageUp(container);
    await act(async () => {});
    expect(statusCalls()).toHaveLength(1);
  });

  it('lets the list show READY after Core said the app was still downloading', async () => {
    coreSays['Opened-App'] = 'DOWNLOADING';
    const { container, store } = setUp(
      [listed('Opened-App', 'PUBLISHED')],
      [{ tabId: 't1', name: 'Opened-App', service: 'APP' }]
    );
    await pageUp(container);
    await waitFor(() => expect(statusCalls()).toHaveLength(1));
    await act(async () => {});

    act(() => store.set(availableQappsAtom, [listed('Opened-App', 'READY')]));

    expect(buttonOf('Opened-App')).toHaveAccessibleName(OPEN);
  });

  it('asks again after a failed check when the tab is reloaded', async () => {
    coreSays['Opened-App'] = new Error('offline');
    const { container } = setUp(
      [listed('Opened-App', 'PUBLISHED')],
      [{ tabId: 't1', name: 'Opened-App', service: 'APP' }]
    );
    await pageUp(container, 0, 'a'.repeat(32));
    await waitFor(() => expect(statusCalls()).toHaveLength(1));
    await act(async () => {});

    coreSays['Opened-App'] = 'READY';
    act(() => executeEvent('refreshApp', { tabId: 't1' }));
    await pageUp(container, 0, 'b'.repeat(32));

    await waitFor(() =>
      expect(buttonOf('Opened-App')).toHaveAccessibleName(OPEN)
    );
    expect(statusCalls()).toHaveLength(2);
  });

  it.each([
    ['a private app', { identifier: 'private-app', isPrivate: true }],
    ['another resource of the name', { identifier: 'other' }],
  ])('asks nothing for %s', async (_label, extra) => {
    coreSays['Opened-App'] = 'READY';
    const { container } = setUp(
      [listed('Opened-App', 'PUBLISHED')],
      [{ tabId: 't1', name: 'Opened-App', service: 'APP', ...extra }]
    );
    await pageUp(container);
    await act(async () => {});
    expect(statusCalls()).toEqual([]);
    expect(buttonOf('Opened-App')).toHaveAccessibleName(DOWNLOAD);
  });

  it('drops an answer that arrives after Hub changed node', async () => {
    let answer: (value: unknown) => void = () => {};
    fetchMock.mockImplementationOnce(
      () => new Promise((resolve) => (answer = resolve))
    );
    const { container } = setUp(
      [listed('Opened-App', 'PUBLISHED')],
      [{ tabId: 't1', name: 'Opened-App', service: 'APP' }]
    );
    await pageUp(container);
    await waitFor(() => expect(statusCalls()).toHaveLength(1));

    node.url = 'http://other-node:12391';
    await act(async () => {
      answer({ ok: true, json: async () => ({ status: 'READY' }) });
    });

    expect(buttonOf('Opened-App')).toHaveAccessibleName(DOWNLOAD);
  });

  it('asks again when Hub is back on the node whose answer was dropped', async () => {
    let answer: (value: unknown) => void = () => {};
    fetchMock.mockImplementationOnce(
      () => new Promise((resolve) => (answer = resolve))
    );
    coreSays['Opened-App'] = 'READY';
    const { container, store } = setUp(
      [listed('Opened-App', 'PUBLISHED')],
      [{ tabId: 't1', name: 'Opened-App', service: 'APP' }]
    );
    await pageUp(container);
    await waitFor(() => expect(statusCalls()).toHaveLength(1));

    node.url = 'http://other-node:12391';
    act(() => store.set(selectedNodeInfoAtom, { url: node.url, apikey: '' }));
    await act(async () => {
      answer({ ok: true, json: async () => ({ status: 'READY' }) });
    });

    node.url = 'http://localhost:12391';
    act(() => store.set(selectedNodeInfoAtom, { url: node.url, apikey: '' }));

    await waitFor(() =>
      expect(buttonOf('Opened-App')).toHaveAccessibleName(OPEN)
    );
  });

  it('forgets the answers when Hub changes node, and asks the new node', async () => {
    coreSays['Opened-App'] = 'READY';
    const { container, store } = setUp(
      [listed('Opened-App', 'PUBLISHED')],
      [{ tabId: 't1', name: 'Opened-App', service: 'APP' }]
    );
    await pageUp(container);
    await waitFor(() =>
      expect(buttonOf('Opened-App')).toHaveAccessibleName(OPEN)
    );

    coreSays['Opened-App'] = 'PUBLISHED';
    node.url = 'http://other-node:12391';
    act(() => store.set(selectedNodeInfoAtom, { url: node.url, apikey: '' }));

    await waitFor(() =>
      expect(statusCalls()).toEqual([
        `${STATUS_URL}Opened-App`,
        'http://other-node:12391/arbitrary/resource/status/APP/Opened-App',
      ])
    );
    expect(buttonOf('Opened-App')).toHaveAccessibleName(DOWNLOAD);
  });
});
