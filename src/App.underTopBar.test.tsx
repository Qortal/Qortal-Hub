import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { createStore, Provider } from 'jotai';
import i18n from 'i18next';
import { I18nextProvider } from 'react-i18next';

// App as it mounts once signed in: the top bar, and under it the area that
// holds the signed-in shell (the tab strip and every page). Only what doesn't
// take part is left out: the shell's own content, the title bar, the call
// providers and the hooks that talk to the node.
vi.mock('./components/App/LazyAuthenticatedShell', () => ({
  LazyAuthenticatedShell: () => <div data-testid="signed-in-shell" />,
}));
vi.mock('./components/CoreSetup.tsx', () => ({ CoreSetup: () => null }));
vi.mock('./components/Desktop/GlobalQortalNavBar.tsx', () => ({
  GlobalQortalNavBar: () => <div data-testid="top-bar" />,
}));
vi.mock('./components/Desktop/CustomTitleBar', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  CustomTitleBar: () => null,
}));
vi.mock('./components/Desktop/AppsBar/useAppsBar', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useAppsBarSettings: () => ({ settings: { enabled: false } }),
}));
vi.mock('./contexts/GroupCallContext', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  GroupCallProvider: ({ children }) => children,
}));
vi.mock('./context/VoiceCallContext', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  VoiceCallProvider: ({ children }) => children,
}));
vi.mock('./contexts/CallSwitchGuardContext', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  CallSwitchGuardProvider: ({ children }) => children,
}));
vi.mock('./hooks/useAuth.tsx', () => ({
  useAuth: () => ({
    isNodeValid: vi.fn(),
    authenticate: vi.fn(),
    getBalanceFunc: vi.fn(),
    handleSaveNodeInfo: vi.fn(),
    validateApiKeyFromRegistration: vi.fn(),
  }),
}));
vi.mock('./hooks/usePresence', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  usePresence: () => ({ sendOfflineBeforeLogout: vi.fn() }),
}));
vi.mock('./hooks/useBlockUsers.tsx', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useBlockedAddressesLoader: () => undefined,
}));
vi.mock('./hooks/useRetrieveDataLocalStorage.tsx', () => ({
  useRetrieveDataLocalStorage: () => undefined,
}));
vi.mock('./hooks/useQortalGetSaveSettings.tsx', () => ({
  useQortalGetSaveSettings: () => undefined,
}));
vi.mock('./hooks/useReticulumDmAccountRegistration', () => ({
  useReticulumDmAccountRegistration: () => undefined,
}));
vi.mock('./hooks/useAppMessageHandler', () => ({
  useAppMessageHandler: () => undefined,
}));
vi.mock('./background/background.ts', () => ({
  getFee: vi.fn(),
  getApiKeyFromStorage: vi.fn(async () => null),
  groupApi: 'http://node',
  getWallets: vi.fn(async () => []),
  storeWallets: vi.fn(async () => undefined),
}));

import App from './App';
import { extStateAtom, reticulumEnabledAtom } from './atoms/global';
import { lightTheme } from './styles/theme-light';

i18n.init({ lng: 'en', fallbackLng: 'en', resources: { en: { core: {} } } });

const renderSignedIn = () => {
  const store = createStore();
  store.set(extStateAtom, 'authenticated');
  store.set(reticulumEnabledAtom, false);
  render(
    <Provider store={store}>
      <ThemeProvider theme={lightTheme}>
        <I18nextProvider i18n={i18n}>
          <App />
        </I18nextProvider>
      </ThemeProvider>
    </Provider>
  );
};

/** Every box between the top bar and the signed-in shell, innermost first. */
const boxesUnderTopBar = async () => {
  const shell = await screen.findByTestId('signed-in-shell');
  const topBar = screen.getByTestId('top-bar');
  const boxes: HTMLElement[] = [];
  for (
    let box = shell.parentElement;
    box && !box.contains(topBar);
    box = box.parentElement
  ) {
    boxes.push(box);
  }
  return boxes;
};

const overflowOf = (box: HTMLElement) => {
  const style = getComputedStyle(box);
  return [style.overflow, style.overflowX, style.overflowY]
    .filter(Boolean)
    .join(' ');
};

describe('The area under the top bar', () => {
  beforeEach(() => {
    global.fetch = vi.fn(
      async () => new Response('{}')
    ) as unknown as typeof fetch;
    window.sendMessage = vi.fn(async () => ({})) as never;
    vi.stubGlobal(
      'matchMedia',
      vi.fn(() => ({
        matches: false,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
        addListener: () => undefined,
        removeListener: () => undefined,
      }))
    );
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
  });

  afterEach(() => {
    cleanup();
    delete window.sendMessage;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  // A box with overflow hidden or auto can be scrolled by a page's
  // scrollIntoView or a focus. The hidden Q-Chat page reaches below this
  // area, so the review prompt after rating an app slid it, tab strip and
  // all, up under the top bar.
  it('has no box a page can scroll, so the tab strip stays under the top bar', async () => {
    renderSignedIn();
    const boxes = await boxesUnderTopBar();

    expect(boxes.length).toBeGreaterThan(0);
    const scrollable = boxes
      .map(overflowOf)
      .filter((overflow) => /hidden|auto|scroll/.test(overflow));
    expect(scrollable).toEqual([]);
  });

  it('still clips whatever reaches past it', async () => {
    renderSignedIn();
    const boxes = await boxesUnderTopBar();

    expect(boxes.map(overflowOf)).toContain('clip');
  });
});
