import { ThemeProvider } from '@mui/material/styles';
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import { forwardRef, useImperativeHandle, useState } from 'react';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
// Initialises the shared i18n instance so useTranslation resolves real strings.
import '../../i18n/i18n';
import { enabledDevModeAtom } from '../../atoms/global';
import { lightTheme } from '../../styles/theme-light';
import { executeEvent } from '../../utils/events';
import { QCHAT_INTERNAL_TAB_ID } from '../../utils/openQChatTab';

/**
 * The webview of each open app, by name: Hub's page asks its page with
 * send(), and the page's preload answers with that app's figures.
 */
const pages = vi.hoisted(() => new Map<string, EventTarget & { send: any }>());

vi.mock('../../App', () => ({ getBaseApiReact: () => 'http://node.test' }));
vi.mock('./AppsLauncher', async () => ({
  ...(await vi.importActual<typeof import('./AppsLauncher/launcherRouting')>(
    './AppsLauncher/launcherRouting'
  )),
  AppsLauncher: () => null,
}));
vi.mock('./AppsDevModeHome', () => ({ AppsDevModeHome: () => null }));
vi.mock('./AppInfo', () => ({ AppInfo: () => null }));
vi.mock('./AppPublish', () => ({ AppPublish: () => null }));
vi.mock('./AppsCategoryDesktop', () => ({ AppsCategoryDesktop: () => null }));
vi.mock('./AppViewerContainer', () => ({
  default: forwardRef<unknown, any>(({ app }, ref) => {
    useImperativeHandle(ref, () => pages.get(app?.name) ?? null);
    return <div data-name={app?.name} data-testid="app-viewer" />;
  }),
}));
vi.mock('../../hooks/useHandlePrivateApps', () => ({
  useHandlePrivateApps: () => ({ openApp: vi.fn() }),
}));
vi.mock('../../hooks/useAppRatings', () => ({
  RatingsCacheInitializer: () => null,
  useAppRatings: () => ({ refreshRatings: () => {} }),
}));
vi.mock('../../qortal/qortal-requests', () => ({
  clearSessionPermissionsByTabId: vi.fn(),
}));
vi.mock('../Desktop/CustomTitleBar', () => ({ appChromeOffsetPx: '0px' }));
vi.mock('../Chat/MessageDisplay', () => ({ extractComponents: () => null }));

import { AppsDesktop } from './AppsDesktop';

const pageOf = (name: string, footprintKB: number, heapUsedKB: number) => {
  const view = Object.assign(new EventTarget(), {
    isConnected: true,
    send: vi.fn(async (channel: string, request: { requestId: number }) => {
      setTimeout(() => {
        view.dispatchEvent(
          Object.assign(new Event('ipc-message'), {
            channel,
            args: [{ requestId: request.requestId, footprintKB, heapUsedKB }],
          })
        );
      }, 5);
    }),
  });
  pages.set(name, view);
  return view;
};

const Harness = () => {
  const [mode, setMode] = useState('home');
  const [devMode, setDevMode] = useState('home');
  const [desktopViewMode, setDesktopViewMode] = useState('apps');
  return (
    <AppsDesktop
      desktopViewMode={desktopViewMode}
      devMode={devMode}
      mode={mode}
      renderInternalTab={({ tab }) =>
        tab?.internal === QCHAT_INTERNAL_TAB_ID ? (
          <div data-testid="q-chat" />
        ) : null
      }
      setDesktopViewMode={setDesktopViewMode}
      setDevMode={setDevMode}
      setMode={setMode}
      show
    />
  );
};

let store: ReturnType<typeof createStore>;

const renderApps = ({ devMode }: { devMode: boolean }) => {
  store = createStore();
  store.set(enabledDevModeAtom, devMode);
  render(
    <Provider store={store}>
      <ThemeProvider theme={lightTheme}>
        <Harness />
      </ThemeProvider>
    </Provider>
  );
};

const openApp = (name: string) =>
  act(() => {
    executeEvent('addTab', { data: { name, service: 'APP' } });
  });
const tabButton = (name: string) =>
  document.querySelector<HTMLElement>(`[data-tab-id][aria-label="${name}"]`)!;
const pointTo = (name: string) => {
  fireEvent.pointerOver(tabButton(name));
  fireEvent.mouseOver(tabButton(name));
};
const leave = (name: string) => {
  fireEvent.pointerOut(tabButton(name));
  fireEvent.mouseOut(tabButton(name));
};
const memoryShown = () => screen.queryByTestId('tab-memory');
const pause = (ms: number) =>
  act(() => new Promise((resolve) => setTimeout(resolve, ms)));

const realResizeObserver = globalThis.ResizeObserver;
beforeAll(() => {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
});
afterAll(() => {
  globalThis.ResizeObserver = realResizeObserver;
});

beforeEach(() => {
  pages.clear();
  localStorage.clear();
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => ({ ok: false }))
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe('AppsDesktop: tab memory in Dev Mode', () => {
  it("shows each tab's own page's memory in its card", async () => {
    // 164,044 KB is 168 MB, 300,000 KB 307 MB.
    pageOf('App 1', 164_044, 41_250);
    pageOf('App 2', 300_000, 60_000);
    renderApps({ devMode: true });
    openApp('App 1');
    openApp('App 2');

    pointTo('App 1');
    await waitFor(() =>
      expect(screen.getByRole('tooltip')).toHaveTextContent('Memory168 MB')
    );
    leave('App 1');
    await waitFor(() => expect(memoryShown()).toBeNull());

    pointTo('App 2');
    await waitFor(() =>
      expect(screen.getByRole('tooltip')).toHaveTextContent('Memory307 MB')
    );
    expect(screen.getByRole('tooltip')).toHaveTextContent('JS heap61 MB');
  });

  it('stops reading, and takes the figures away, when Dev Mode is turned off', async () => {
    const page = pageOf('App 1', 164_044, 41_250);
    renderApps({ devMode: true });
    openApp('App 1');
    pointTo('App 1');
    await waitFor(() => expect(memoryShown()).toHaveTextContent('168 MB'));

    act(() => store.set(enabledDevModeAtom, false));
    const reads = page.send.mock.calls.length;
    await pause(2_500);

    expect(memoryShown()).toBeNull();
    expect(page.send).toHaveBeenCalledTimes(reads);
  });

  it("asks no page outside Dev Mode, and a wide tab's hover shows no card", async () => {
    const page = pageOf('App 1', 164_044, 41_250);
    renderApps({ devMode: false });
    openApp('App 1');

    pointTo('App 1');
    await pause(700);

    expect(screen.queryByRole('tooltip')).toBeNull();
    expect(page.send).not.toHaveBeenCalled();
  });

  it("gives Q-Chat's tab and a launcher tab no card, as before", async () => {
    renderApps({ devMode: true });
    act(() => {
      executeEvent('addTab', {
        data: {
          internal: QCHAT_INTERNAL_TAB_ID,
          name: 'Q-Chat',
          service: 'INTERNAL',
        },
      });
    });
    act(() => {
      executeEvent('newTabWindow', {});
    });

    for (const name of ['Q-Chat', 'New tab']) {
      pointTo(name);
      await pause(700);
      expect(screen.queryByRole('tooltip')).toBeNull();
      leave(name);
    }
  });
});
