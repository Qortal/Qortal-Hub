import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { createStore, Provider } from 'jotai';
import i18n from 'i18next';
import { I18nextProvider } from 'react-i18next';
import english from './i18n/locales/en/core.json';

const page = vi.hoisted(() => ({ breaks: false }));

// App as it is, with a chat field in place of the signed-in shell. Left out:
// the title bar, the call providers and the hooks that talk to the node.
vi.mock('./components/App/LazyAuthenticatedShell', () => ({
  LazyAuthenticatedShell: () => {
    if (page.breaks) throw new Error('cannot draw');
    return <textarea aria-label="chat field" />;
  },
}));
vi.mock('./components/CoreSetup.tsx', () => ({ CoreSetup: () => null }));
vi.mock('./components/Desktop/GlobalQortalNavBar.tsx', () => ({
  GlobalQortalNavBar: () => null,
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
import { appLockedAtom } from './atoms/presence';
import { extStateAtom, reticulumEnabledAtom } from './atoms/global';
import { lightTheme } from './styles/theme-light';

i18n.init({
  lng: 'en',
  fallbackLng: 'en',
  resources: { en: { core: english } },
});

const TEXT = english.runtime_fault;

const renderApp = (extState = 'authenticated') => {
  const store = createStore();
  store.set(extStateAtom, extState as never);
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
  return store;
};

const failPromise = (reason: unknown) =>
  act(async () => {
    window.dispatchEvent(
      Object.assign(new Event('unhandledrejection'), { reason })
    );
  });

const throwError = (error: Error) =>
  act(async () => {
    window.dispatchEvent(
      new ErrorEvent('error', { error, message: error.message })
    );
  });

const copied = () =>
  vi.mocked(navigator.clipboard.writeText).mock.calls.slice(-1)[0]?.[0];

describe('an error after login', () => {
  beforeEach(() => {
    page.breaks = false;
    global.fetch = vi.fn(async () => new Response('{}')) as never;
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
    vi.stubGlobal('navigator', {
      ...navigator,
      clipboard: { writeText: vi.fn(async () => undefined) },
      userAgent: navigator.userAgent,
    });
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    cleanup();
    delete window.sendMessage;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('leaves the chat and its unsent text where they are', async () => {
    renderApp();
    const field = await screen.findByLabelText('chat field');
    fireEvent.change(field, { target: { value: 'not sent yet' } });

    const lost = new Error('promise lost');
    await failPromise(lost);
    await throwError(new Error('thrown'));

    expect(screen.getByLabelText('chat field')).toBe(field);
    expect(field).toHaveValue('not sent yet');
    expect(screen.getByText(TEXT.notice)).toBeInTheDocument();
    expect(console.error).toHaveBeenCalledWith(
      'Unhandled promise rejection',
      lost,
      expect.anything()
    );
  });

  it('gives one notice for the same message, also once it was closed', async () => {
    renderApp();
    await screen.findByLabelText('chat field');
    await failPromise(new Error('again'));
    await failPromise(new Error('again'));
    expect(screen.getAllByText(TEXT.notice)).toHaveLength(1);
    await act(async () => fireEvent.click(screen.getByText(TEXT.copy_details)));
    expect(copied()?.match(/Error: again/g)).toHaveLength(1);
    expect(screen.getByText(TEXT.copied)).toBeInTheDocument();

    fireEvent.click(screen.getByLabelText(TEXT.close));
    await failPromise(new Error('again'));
    await waitFor(() =>
      expect(screen.queryByText(TEXT.notice)).not.toBeInTheDocument()
    );

    await failPromise(new Error('another'));
    expect(screen.getByText(TEXT.notice)).toBeInTheDocument();
  });

  it('waits for the unlock when Hub is locked', async () => {
    const store = renderApp();
    await screen.findByLabelText('chat field');
    await act(async () => store.set(appLockedAtom, true));
    await failPromise(new Error('while locked'));
    expect(screen.queryByText(TEXT.notice)).not.toBeInTheDocument();

    await act(async () => store.set(appLockedAtom, false));
    expect(screen.getByText(TEXT.notice)).toBeInTheDocument();
  });

  it('shows the crash page when Hub cannot be drawn', async () => {
    page.breaks = true;
    renderApp();
    expect(await screen.findByText(TEXT.crash_title)).toBeInTheDocument();
    expect(screen.getByText(/Error: cannot draw/)).toBeInTheDocument();
    expect(screen.getByText(TEXT.reload)).toBeInTheDocument();
    await act(async () => fireEvent.click(screen.getByText(TEXT.copy_details)));
    expect(copied()).toMatch(/^Qortal Hub \d.*\n\n\[page\] Error: cannot draw/);
    expect(copied()).toMatch(/LazyAuthenticatedShell/);
  });

  it('shows no notice over the crash page', async () => {
    page.breaks = true;
    renderApp();
    await screen.findByText(TEXT.crash_title);
    await failPromise(new Error('one more'));
    expect(screen.queryByText(TEXT.notice)).not.toBeInTheDocument();
  });
});
