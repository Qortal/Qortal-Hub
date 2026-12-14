/**
 * Dev Mode's Server entry: the developer names their own web server, the
 * node starts its developer proxy in front of it, and Hub opens the proxy in
 * a dev tab. Newer Cores start the proxy only with the node's API key.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { Provider, createStore } from 'jotai';

const NODE = 'http://127.0.0.1:12391';

vi.mock('../../App', () => ({
  getBaseApiReact: () => 'http://127.0.0.1:12391',
}));
vi.mock('../../background/background.ts', () => ({
  createEndpoint: vi.fn(
    async (endpoint: string) =>
      `http://127.0.0.1:12391${endpoint}?apiKey=test-key`
  ),
  isUsingLocal: vi.fn(async () => true),
}));
vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({
    t: (key: string, options?: { detail?: string }) =>
      options?.detail ? `${key}: ${options.detail}` : key,
  }),
}));

import { AppsDevModeHome } from './AppsDevModeHome';
import { infoSnackGlobalAtom, openSnackGlobalAtom } from '../../atoms/global';
import { lightTheme } from '../../styles/theme-light';
import { createEndpoint } from '../../background/background.ts';

type Answer = { status: number; body: string } | Error;

const fetchMock = vi.fn<(url: string, init: RequestInit) => Promise<unknown>>();
const answerWith = (answer: Answer) => {
  fetchMock.mockImplementation(async () => {
    if (answer instanceof Error) throw answer;
    return {
      ok: answer.status >= 200 && answer.status < 300,
      status: answer.status,
      text: async () => answer.body,
    };
  });
};

const openedTabs: unknown[] = [];
const onTab = (e: Event) => openedTabs.push((e as CustomEvent).detail?.data);

let store: ReturnType<typeof createStore>;

const renderHome = () =>
  render(
    <ThemeProvider theme={lightTheme}>
      <Provider store={store}>
        <AppsDevModeHome
          setMode={() => {}}
          myApp={null}
          myWebsite={null}
          availableQapps={[]}
          myName="Publisher"
        />
      </Provider>
    </ThemeProvider>
  );

/** Server → the dialog → port 5173 on the default 127.0.0.1 → Add. */
const addServer = async () => {
  fireEvent.click(screen.getByText('core:server'));
  fireEvent.change(await screen.findByPlaceholderText('core:port'), {
    target: { value: '5173' },
  });
  fireEvent.click(screen.getByText('core:action.add'));
};

const snack = () => ({
  open: store.get(openSnackGlobalAtom),
  info: store.get(infoSnackGlobalAtom),
});

beforeEach(() => {
  store = createStore();
  fetchMock.mockReset();
  openedTabs.length = 0;
  vi.stubGlobal('fetch', fetchMock);
  document.addEventListener('appsDevModeAddTab', onTab);
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
  document.removeEventListener('appsDevModeAddTab', onTab);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('AppsDevModeHome: Server', () => {
  it("starts the node's proxy with its API key and opens the proxy", async () => {
    answerWith({ status: 200, body: '12393' });
    renderHome();

    await addServer();

    await waitFor(() => expect(openedTabs).toHaveLength(1));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`${NODE}/developer/proxy/start?apiKey=test-key`);
    expect(init.method).toBe('POST');
    expect(init.body).toBe('127.0.0.1:5173');
    expect(openedTabs[0]).toEqual({ url: 'http://127.0.0.1:12393' });
    expect(snack().open).toBe(false);
  });

  it('says the node needs its API key when it refuses, and opens no tab', async () => {
    answerWith({
      status: 403,
      body: JSON.stringify({ error: 4, message: 'API key invalid' }),
    });
    renderHome();

    await addServer();

    await waitFor(() => expect(snack().open).toBe(true));
    expect(snack().info).toEqual({
      type: 'error',
      message: 'core:message.error.devmode_server_needs_api_key',
    });
    expect(openedTabs).toEqual([]);
  });

  it("shows the node's message when the proxy doesn't start", async () => {
    answerWith({
      status: 400,
      body: JSON.stringify({
        error: 125,
        message: 'Failed to start developer proxy',
      }),
    });
    renderHome();

    await addServer();

    await waitFor(() => expect(snack().open).toBe(true));
    expect(snack().info).toEqual({
      type: 'error',
      message:
        'core:message.error.devmode_server_failed: Failed to start developer proxy',
    });
    expect(openedTabs).toEqual([]);
  });

  it("says so when the node can't be reached", async () => {
    answerWith(new TypeError('Failed to fetch'));
    renderHome();

    await addServer();

    await waitFor(() => expect(snack().open).toBe(true));
    expect(snack().info).toEqual({
      type: 'error',
      message: 'core:message.error.devmode_server_failed: Failed to fetch',
    });
    expect(openedTabs).toEqual([]);
  });

  it("opens no tab when the node's answer has no port", async () => {
    answerWith({ status: 200, body: '<!doctype html><title>Node</title>' });
    renderHome();

    await addServer();

    await waitFor(() => expect(snack().open).toBe(true));
    expect(snack().info).toEqual({
      type: 'error',
      message: 'core:message.error.devmode_server_failed: HTTP 200',
    });
    expect(openedTabs).toEqual([]);
  });

  it('posts nothing when the endpoint falls back to the public node', async () => {
    // What createEndpoint gives with no node stored.
    vi.mocked(createEndpoint).mockResolvedValueOnce(
      'https://ext-node.qortal.link/developer/proxy/start'
    );
    answerWith({ status: 200, body: '12393' });
    renderHome();

    await addServer();

    await waitFor(() => expect(snack().open).toBe(true));
    expect(snack().info).toEqual({
      type: 'error',
      message: 'core:message.generic.devmode_local_node',
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(openedTabs).toEqual([]);
  });

  it('starts nothing when the dialog is closed', async () => {
    renderHome();

    fireEvent.click(screen.getByText('core:server'));
    fireEvent.click(await screen.findByText('core:action.close'));

    await waitFor(() =>
      expect(screen.queryByText('core:action.add')).not.toBeInTheDocument()
    );
    expect(fetchMock).not.toHaveBeenCalled();
    expect(snack().open).toBe(false);
    expect(openedTabs).toEqual([]);
  });
});
