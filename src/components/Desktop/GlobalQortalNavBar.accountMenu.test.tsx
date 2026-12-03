import { ThemeProvider } from '@mui/material/styles';
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
// Initialises the shared i18n instance so useTranslation resolves real strings.
import '../../i18n/i18n';
import { lightTheme } from '../../styles/theme-light';
import { AuthenticatedUserMenu } from './GlobalQortalNavBar';

const { settingsWindows } = vi.hoisted(() => ({
  // What each render of the settings window was handed.
  settingsWindows: [] as { onClose: () => void }[],
}));

// Hub's settings window is Home's account card in its settings-only mode.
vi.mock('../Group/HomeProfileCard', () => ({
  HomeProfileCard: ({
    settingsOnly,
  }: {
    settingsOnly?: { onClose: () => void };
  }) => {
    if (settingsOnly) settingsWindows.push(settingsOnly);
    return (
      <div role="dialog" aria-label="Hub settings">
        <button type="button" onClick={() => settingsOnly?.onClose()}>
          Close settings
        </button>
      </div>
    );
  },
}));
// The bar's other widgets are not under test here.
vi.mock('../QMailStatus', () => ({ QMailStatus: () => null }));
vi.mock('../GeneralNotifications', () => ({
  GeneralNotifications: () => null,
}));
vi.mock('../TaskManager/TaskManager', () => ({ TaskManager: () => null }));
vi.mock('../GlobalActions/GlobalActions', () => ({
  GlobalActions: () => null,
}));
vi.mock('./SubscriptionsStatus', () => ({ SubscriptionsStatus: () => null }));
vi.mock('../Apps/AppBookmarks', () => ({ AppBookmarksButton: () => null }));
vi.mock('../../utils/globalApi', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../utils/globalApi')>()),
  getBaseApiReact: () => 'http://node.test',
  getBaseApiReactForAvatar: () => 'http://node.test',
}));

const ADDRESS = 'QPublisherAddress0000000000000000';

const renderMenu = () => {
  const store = createStore();
  render(
    <Provider store={store}>
      <ThemeProvider theme={lightTheme}>
        <AuthenticatedUserMenu
          userInfo={{ address: ADDRESS, name: 'Publisher' }}
          balance={12}
          isBalanceLoading={false}
          buttonSx={{}}
          badgeOutlineColor="transparent"
          tooltipSlotProps={{}}
          tooltipTitle={(text) => text}
          onCopied={vi.fn()}
          onCopyFailed={vi.fn()}
        />
      </ThemeProvider>
    </Provider>
  );
};

const openPanel = () =>
  fireEvent.click(screen.getByRole('button', { name: /Account menu/i }));

describe('Account panel: settings', () => {
  beforeEach(() => {
    settingsWindows.length = 0;
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('opens Hub settings from the panel and closes the panel', async () => {
    renderMenu();
    openPanel();
    fireEvent.click(
      screen.getByRole('button', { name: 'Open account settings' })
    );

    expect(
      await screen.findByRole('dialog', { name: 'Hub settings' })
    ).toBeInTheDocument();
    // One window, in its settings-only mode.
    expect(
      screen.getAllByRole('dialog', { name: 'Hub settings' })
    ).toHaveLength(1);
    expect(new Set(settingsWindows.map(({ onClose }) => onClose)).size).toBe(1);
    // The panel steps aside for the window.
    await waitFor(() =>
      expect(
        screen.queryByRole('button', { name: 'Open account settings' })
      ).not.toBeInTheDocument()
    );
  });

  it('lets the window go once it closes, and opens it again', async () => {
    renderMenu();
    openPanel();
    fireEvent.click(
      screen.getByRole('button', { name: 'Open account settings' })
    );
    await screen.findByRole('dialog', { name: 'Hub settings' });

    act(() => {
      fireEvent.click(screen.getByRole('button', { name: 'Close settings' }));
    });
    expect(
      screen.queryByRole('dialog', { name: 'Hub settings' })
    ).not.toBeInTheDocument();

    openPanel();
    fireEvent.click(
      await screen.findByRole('button', { name: 'Open account settings' })
    );
    expect(
      await screen.findByRole('dialog', { name: 'Hub settings' })
    ).toBeInTheDocument();
  });
});
