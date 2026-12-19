import React, {
  Activity,
  type ComponentProps,
  createContext,
  useState,
} from 'react';
import { afterEach, describe, expect, it, vi, beforeEach } from 'vitest';
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { ThemeProvider, createTheme } from '@mui/material/styles';
import { I18nextProvider } from 'react-i18next';
import i18n from 'i18next';
import { createStore, Provider as JotaiProvider } from 'jotai';

// --- Mocks (must come before any imports that transitively load these) ---

vi.mock('../../../utils/globalApi', () => ({
  getBaseApiReactForAvatar: () => 'http://localhost:12391',
}));

vi.mock('../../../App', () => ({
  getBaseApiReact: () => 'http://localhost:12391',
  QORTAL_APP_CONTEXT: createContext({ show: vi.fn() }),
  extStates: {},
}));

vi.mock('../../../background/background', () => ({
  groupApi: 'http://localhost:12391',
  groupApiSocket: 'ws://localhost:12391',
  cleanUrl: vi.fn((url: string) => url),
  getProtocol: vi.fn(() => 'http'),
  performPowTask: vi.fn(async () => ({ success: true, nonce: 0, hash: '00' })),
}));

// --- i18n setup ---

i18n.init({
  lng: 'en',
  fallbackLng: 'en',
  resources: {
    en: {
      group: {
        'home.copy_address': 'Click to copy address',
        'home.balance': 'Balance',
      },
    },
  },
  interpolation: { escapeValue: false },
});

// --- Atoms (imported after mocks) ---

import { userInfoAtom, balanceAtom } from '../../../atoms/global';
import { HomeProfileCard } from '../HomeProfileCard';
import { REDUCED_UI_ANIMATIONS_CSS } from '../reducedUiAnimations';

const theme = createTheme({
  palette: {
    other: {
      positive: '#00a000',
      danger: '#d00000',
      unread: '#1976d2',
    },
  },
});

const renderCard = (
  userInfo: { name: string | null; address: string } | null,
  balance: number | null,
  props: ComponentProps<typeof HomeProfileCard> = {}
) => {
  const store = createStore();
  store.set(userInfoAtom, userInfo);
  store.set(balanceAtom, balance);

  return render(
    <JotaiProvider store={store}>
      <ThemeProvider theme={theme}>
        <I18nextProvider i18n={i18n}>
          <HomeProfileCard {...props} />
        </I18nextProvider>
      </ThemeProvider>
    </JotaiProvider>
  );
};

describe('HomeProfileCard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    Object.assign(navigator, {
      clipboard: { writeText: vi.fn().mockResolvedValue(undefined) },
    });
  });

  it('renders the user name when available', () => {
    renderCard(
      { name: 'alice', address: 'QVosNNasvHkNBAQ6rCYVepY3ax8XQsyv1H' },
      42.5
    );
    expect(screen.getByText('alice')).toBeInTheDocument();
  });

  it('falls back to truncated address when name is absent', () => {
    renderCard(
      { name: null, address: 'QVosNNasvHkNBAQ6rCYVepY3ax8XQsyv1H' },
      0
    );
    expect(
      screen.getByText('QVosNNasvHkNBAQ6rCYVepY3ax8XQsyv1H')
    ).toBeInTheDocument();
  });

  it('displays the registered name in the identity area', () => {
    renderCard(
      { name: 'alice', address: 'QVosNNasvHkNBAQ6rCYVepY3ax8XQsyv1H' },
      42.5
    );
    expect(screen.getByText('alice')).toBeInTheDocument();
  });

  it('calls clipboard.writeText with the address on click', () => {
    renderCard(
      { name: 'alice', address: 'QVosNNasvHkNBAQ6rCYVepY3ax8XQsyv1H' },
      42.5
    );
    fireEvent.click(screen.getByRole('button', { name: 'Copy address' }));
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith(
      'QVosNNasvHkNBAQ6rCYVepY3ax8XQsyv1H'
    );
  });

  it('renders account overview when balance is present', () => {
    renderCard(
      { name: 'alice', address: 'QVosNNasvHkNBAQ6rCYVepY3ax8XQsyv1H' },
      42.5
    );
    expect(screen.getByText('Account Overview')).toBeInTheDocument();
  });

  it('renders account overview when balance is null', () => {
    renderCard(
      { name: 'alice', address: 'QVosNNasvHkNBAQ6rCYVepY3ax8XQsyv1H' },
      null
    );
    expect(screen.getByText('Account Overview')).toBeInTheDocument();
  });

  describe('Reduce UI Animations', () => {
    const STORAGE_KEY = 'hub_ui_animations_enabled';
    const animationsStyle = () =>
      document.getElementById('hub-ui-animations-style');
    const cleanUp = () => {
      localStorage.removeItem(STORAGE_KEY);
      animationsStyle()?.remove();
      delete document.documentElement.dataset.hubUiAnimations;
    };

    it('puts the reduced animations CSS on the page when the switch was left on', () => {
      localStorage.setItem(STORAGE_KEY, 'false');
      try {
        renderCard(
          { name: 'alice', address: 'QVosNNasvHkNBAQ6rCYVepY3ax8XQsyv1H' },
          1
        );

        expect(document.documentElement.dataset.hubUiAnimations).toBe('off');
        expect(animationsStyle()?.textContent).toBe(REDUCED_UI_ANIMATIONS_CSS);
      } finally {
        cleanUp();
      }
    });

    it('leaves animations alone when the switch is off', () => {
      try {
        renderCard(
          { name: 'alice', address: 'QVosNNasvHkNBAQ6rCYVepY3ax8XQsyv1H' },
          1
        );

        expect(document.documentElement.dataset.hubUiAnimations).toBe('on');
        expect(animationsStyle()?.textContent).toBe('');
      } finally {
        cleanUp();
      }
    });
  });

  it('renders without crashing when userInfo is null', () => {
    renderCard(null, null);
    expect(screen.getByText('—')).toBeInTheDocument();
  });
});

describe('HomeProfileCard settingsOnly', () => {
  const account = {
    name: 'Publisher',
    address: 'QVosNNasvHkNBAQ6rCYVepY3ax8XQsyv1H',
  };

  // The window reads Hub's stored preferences when it opens.
  beforeEach(() => {
    localStorage.clear();
    vi.stubGlobal(
      'sendMessage',
      vi.fn(async () => ({}))
    );
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    localStorage.clear();
    document.documentElement.dataset.hubUiAnimations = 'on';
  });

  it('keeps the settings window closed on Home', () => {
    renderCard(account, 1);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.getByText('Account Overview')).toBeVisible();
  });

  it('opens the settings window at once and shows nothing of the card', () => {
    renderCard(account, 1, { settingsOnly: { onClose: vi.fn() } });
    expect(
      screen.getByRole('dialog', { name: 'Profile Settings' })
    ).toBeInTheDocument();
    // The card itself stays out of sight.
    expect(screen.getByText('Account Overview')).not.toBeVisible();
  });

  it('opens with privacy mode as the other window left it', async () => {
    renderCard(account, 1);
    // The window opened from the account panel turned privacy mode on.
    localStorage.setItem('home_account_settings_privacy_mode', 'true');
    fireEvent.click(
      screen.getByRole('button', { name: 'Open account settings' })
    );
    const window = await screen.findByRole('dialog');
    expect(window.querySelector('.privacy-blur')).not.toBeNull();
    localStorage.removeItem('home_account_settings_privacy_mode');
  });

  it('opens with animations as the other window left them', async () => {
    renderCard(account, 1);
    expect(document.documentElement.dataset.hubUiAnimations).toBe('on');
    // The window opened from the account panel turned animations off.
    localStorage.setItem('hub_ui_animations_enabled', 'false');
    fireEvent.click(
      screen.getByRole('button', { name: 'Open account settings' })
    );
    await screen.findByRole('dialog');
    expect(document.documentElement.dataset.hubUiAnimations).toBe('off');
    localStorage.removeItem('hub_ui_animations_enabled');
  });

  it('keeps what the panel window changed when Home shows again', async () => {
    const store = createStore();
    store.set(userInfoAtom, account);
    store.set(balanceAtom, 1);
    let openPanelSettings = () => {};
    // The account panel: its gear mounts the window, closing it unmounts it.
    const PanelSettings = () => {
      const [open, setOpen] = useState(false);
      openPanelSettings = () => setOpen(true);
      return open ? (
        <HomeProfileCard settingsOnly={{ onClose: () => setOpen(false) }} />
      ) : null;
    };
    const ui = (homeShown: boolean) => (
      <JotaiProvider store={store}>
        <ThemeProvider theme={theme}>
          <I18nextProvider i18n={i18n}>
            {/* Home's account card, hidden while a Q-App tab shows. */}
            <Activity mode={homeShown ? 'visible' : 'hidden'}>
              <HomeProfileCard />
            </Activity>
            <PanelSettings />
          </I18nextProvider>
        </ThemeProvider>
      </JotaiProvider>
    );
    const view = render(ui(true));
    act(() => view.rerender(ui(false)));
    act(() => openPanelSettings());
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(
      within(dialog).getByRole('button', { name: 'Toggle privacy mode' })
    );
    fireEvent.click(
      within(dialog).getByRole('button', { name: /^behavior$/i })
    );
    const row = within(dialog).getByText('Reduce UI Animations').closest('div')
      ?.parentElement as HTMLElement;
    fireEvent.click(row.querySelector('input[type="checkbox"]') as Element);
    fireEvent.keyDown(dialog, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    act(() => view.rerender(ui(true)));
    expect(localStorage.getItem('hub_ui_animations_enabled')).toBe('false');
    expect(document.documentElement.dataset.hubUiAnimations).toBe('off');
    expect(localStorage.getItem('home_account_settings_privacy_mode')).toBe(
      'true'
    );
  });

  it('tells its opener once the window closes', async () => {
    const onClose = vi.fn();
    renderCard(account, 1, { settingsOnly: { onClose } });
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });
});

describe('HomeProfileCard switches when storage refuses the write', () => {
  const account = {
    name: 'Publisher',
    address: 'QVosNNasvHkNBAQ6rCYVepY3ax8XQsyv1H',
  };
  const PRIVACY_KEY = 'home_account_settings_privacy_mode';
  const ANIMATIONS_KEY = 'hub_ui_animations_enabled';

  // localStorage is full: it refuses writes of this key until restored.
  const refuseStorageFor = (refusedKey: string) => {
    const setItem = Storage.prototype.setItem;
    return vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
      this: Storage,
      key,
      value
    ) {
      if (key === refusedKey) {
        throw new DOMException('Storage is full', 'QuotaExceededError');
      }
      setItem.call(this, key, value);
    });
  };

  const switchReduceUiAnimations = (dialog: HTMLElement) => {
    fireEvent.click(
      within(dialog).getByRole('button', { name: /^behavior$/i })
    );
    const row = within(dialog).getByText('Reduce UI Animations').closest('div')
      ?.parentElement as HTMLElement;
    fireEvent.click(row.querySelector('input[type="checkbox"]') as Element);
  };

  beforeEach(() => {
    localStorage.clear();
    vi.stubGlobal(
      'sendMessage',
      vi.fn(async () => ({}))
    );
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    localStorage.clear();
    document.documentElement.dataset.hubUiAnimations = 'on';
  });

  it('turns privacy mode on for the session, and stores the switch once storage takes it', async () => {
    const refusal = refuseStorageFor(PRIVACY_KEY);
    renderCard(account, 1);
    fireEvent.click(
      screen.getByRole('button', { name: 'Open account settings' })
    );
    const dialog = await screen.findByRole('dialog');
    const togglePrivacyMode = () =>
      fireEvent.click(
        within(dialog).getByRole('button', { name: 'Toggle privacy mode' })
      );
    expect(dialog.querySelector('.privacy-blur')).toBeNull();

    togglePrivacyMode();
    await waitFor(() =>
      expect(dialog.querySelector('.privacy-blur')).not.toBeNull()
    );
    expect(localStorage.getItem(PRIVACY_KEY)).toBeNull();

    // Storage has room again.
    refusal.mockRestore();
    togglePrivacyMode();
    await waitFor(() =>
      expect(dialog.querySelector('.privacy-blur')).toBeNull()
    );
    expect(localStorage.getItem(PRIVACY_KEY)).toBe('false');
  });

  it("keeps Reduce UI Animations from the panel's window for the session, also when Home shows again", async () => {
    const refusal = refuseStorageFor(ANIMATIONS_KEY);
    const store = createStore();
    store.set(userInfoAtom, account);
    store.set(balanceAtom, 1);
    let openPanelSettings = () => {};
    // The account panel: its gear mounts the window, closing it unmounts it.
    const PanelSettings = () => {
      const [open, setOpen] = useState(false);
      openPanelSettings = () => setOpen(true);
      return open ? (
        <HomeProfileCard settingsOnly={{ onClose: () => setOpen(false) }} />
      ) : null;
    };
    const ui = (homeShown: boolean) => (
      <JotaiProvider store={store}>
        <ThemeProvider theme={theme}>
          <I18nextProvider i18n={i18n}>
            {/* Home's account card, hidden while a Q-App tab shows. */}
            <Activity mode={homeShown ? 'visible' : 'hidden'}>
              <HomeProfileCard />
            </Activity>
            <PanelSettings />
          </I18nextProvider>
        </ThemeProvider>
      </JotaiProvider>
    );
    const view = render(ui(true));
    act(() => view.rerender(ui(false)));
    act(() => openPanelSettings());
    const panelWindow = await screen.findByRole('dialog');
    switchReduceUiAnimations(panelWindow);
    await waitFor(() =>
      expect(document.documentElement.dataset.hubUiAnimations).toBe('off')
    );
    fireEvent.keyDown(panelWindow, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    act(() => view.rerender(ui(true)));
    expect(document.documentElement.dataset.hubUiAnimations).toBe('off');
    expect(localStorage.getItem(ANIMATIONS_KEY)).toBeNull();

    // Storage has room again; Home's window switches animations back on.
    refusal.mockRestore();
    fireEvent.click(
      screen.getByRole('button', { name: 'Open account settings' })
    );
    switchReduceUiAnimations(await screen.findByRole('dialog'));
    await waitFor(() =>
      expect(document.documentElement.dataset.hubUiAnimations).toBe('on')
    );
    expect(localStorage.getItem(ANIMATIONS_KEY)).toBe('true');
  });
});
