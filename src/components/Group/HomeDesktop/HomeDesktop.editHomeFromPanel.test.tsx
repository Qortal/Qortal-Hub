import { ThemeProvider } from '@mui/material/styles';
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import { type ComponentType, createContext, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
// Initialises the shared i18n instance so useTranslation resolves real strings.
import '../../../i18n/i18n';
import { userInfoAtom } from '../../../atoms/global';
import { lightTheme } from '../../../styles/theme-light';
import { HomeDesktop } from './HomeDesktop';

// Home as HomeDesktop.editHome.test.tsx has it: its windows' contents are not
// under test.
vi.mock('../HomeQortinoWorkspaceCard', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../HomeQortinoWorkspaceCard')>();
  return {
    ...actual,
    HomeQortinoWorkspaceCard: () => null,
    QortinoMusicPlaybackController: () => null,
  };
});
vi.mock('../../../App', () => ({
  getBaseApiReact: () => 'http://localhost:12391',
  getArbitraryEndpointReact: () => '/arbitrary/resources/search',
  QORTAL_APP_CONTEXT: createContext({
    downloadResource: Object.assign(vi.fn(), {
      cancelResourceDownload: vi.fn(),
    }),
    show: vi.fn(),
  }),
  extStates: {},
}));
vi.mock('../../../background/background', () => ({
  groupApi: 'http://localhost:12391',
  groupApiSocket: 'ws://localhost:12391',
  cleanUrl: vi.fn((url: string) => url),
  getProtocol: vi.fn(() => 'http'),
  getFee: vi.fn(async () => ({ fee: '0.01' })),
  performPowTask: vi.fn(async () => ({ success: true, nonce: 0, hash: '00' })),
  walletVersion: 2,
}));
vi.mock('../earbumpLibraryApi', () => ({
  fetchEarbumpRecentTracks: vi.fn().mockResolvedValue([]),
  fetchEarbumpTrackById: vi.fn().mockResolvedValue(null),
  searchEarbumpTracks: vi.fn().mockResolvedValue([]),
}));
// Home's own account card; the settings window below is the real one.
vi.mock('../HomeProfileCard', () => ({ HomeProfileCard: () => null }));
vi.mock('../HomeQuickToolsPad', () => ({ HomeQuickToolsPad: () => null }));
vi.mock('../HomeFeaturedApps', () => ({ HomeFeaturedApps: () => null }));
vi.mock('./InfoPreviewPanel', () => ({ InfoPreviewPanel: () => null }));
vi.mock('./HomeDesktopWalletActivity', () => ({
  HomeDesktopWalletActivity: () => null,
}));
vi.mock('./OnlineUsersBadge', () => ({ OnlineUsersBadge: () => null }));
vi.mock('./homeNavigation', () => ({ returnToQChat: vi.fn() }));
vi.mock('../../Widgets/DashboardWidgetFrame', () => ({
  DashboardWidgetFrame: () => null,
}));
vi.mock('../../Widgets/GroupsWidget', () => ({ GroupsWidget: () => null }));
vi.mock('../../Widgets/QuitterFeedWidget', () => ({
  QuitterFeedWidget: () => null,
}));
vi.mock('../../Widgets/quitter/torqFeed', () => ({ TORQ_APP_NAME: 'Torq' }));
vi.mock('../../HomeWidgets/HomeWidgetsPanel', () => ({
  HomeWidgetsPanel: () => null,
  canHostHomeWidgets: () => true,
}));
vi.mock('../../HomeWidgets/HomeWidgetPicker', () => ({
  HomeWidgetPicker: () => null,
}));
vi.mock('../../HomeWidgets/HomeWidgetWindow', () => ({
  HomeWidgetWindow: () => null,
}));
vi.mock('../../Save/RestoreLayoutButton', () => ({
  RestoreLayoutButton: () => null,
}));
vi.mock('../../Save/LayoutSavePrompt', () => ({
  LAYOUT_EDIT_DONE_EVENT: 'layoutEditDone',
}));

const ADDRESS = 'QOwnAddress0000000000000000000000';

// What Home's grid measures: 0 while Home is hidden (display: none), and
// where a test doesn't lay it out.
let homeGridWidth = 0;

beforeEach(() => {
  homeGridWidth = 0;
  vi.stubGlobal(
    'sendMessage',
    vi.fn(async () => ({}))
  );
  Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
    configurable: true,
    get(this: HTMLElement) {
      return this.hasAttribute('data-home-layout') ? homeGridWidth : 0;
    },
  });
});
afterEach(() => {
  delete (HTMLElement.prototype as { clientWidth?: number }).clientWidth;
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const gridMode = () =>
  document
    .querySelector('[data-home-layout]')
    ?.getAttribute('data-home-layout');

// Home, and the real settings window as the top bar's account panel has it:
// it lives while it's open.
const homeWithPanelSettings = async () => {
  const { HomeProfileCard: SettingsWindow } = await vi.importActual<{
    HomeProfileCard: ComponentType<{
      settingsOnly?: { onClose: () => void };
    }>;
  }>('../HomeProfileCard');
  const store = createStore();
  store.set(userInfoAtom, { address: ADDRESS, name: 'Publisher' });
  const AccountPanelSettings = () => {
    const [open, setOpen] = useState(true);
    return open ? (
      <SettingsWindow settingsOnly={{ onClose: () => setOpen(false) }} />
    ) : null;
  };
  return (desktopViewMode: string, panelSettingsOpen = true) => (
    <Provider store={store}>
      <ThemeProvider theme={lightTheme}>
        <HomeDesktop
          desktopViewMode={desktopViewMode}
          myAddress={ADDRESS}
          onOpenQortalLand={vi.fn()}
          onOpenSettings={vi.fn()}
          setDesktopViewMode={vi.fn()}
          setGroupSection={vi.fn()}
        />
        {panelSettingsOpen ? <AccountPanelSettings /> : null}
      </ThemeProvider>
    </Provider>
  );
};

// The settings window's Modules tab, then Edit Home.
const chooseEditHome = async () => {
  fireEvent.click(
    await screen.findByRole(
      'button',
      { name: /^modules$/i },
      { timeout: 10_000 }
    )
  );
  fireEvent.click(
    within(screen.getByRole('dialog')).getByRole('button', {
      name: 'Edit Home',
    })
  );
};

describe("The account panel's settings window, opened outside Home", () => {
  it('Edit Home in its Modules tab puts Home in Edit Home', async () => {
    const ui = await homeWithPanelSettings();
    const askedForHome = vi.fn();
    document.addEventListener('open-home-mode', askedForHome);
    // A Q-App tab is on screen, so Home is hidden; the settings window was
    // opened from the account panel's gear.
    const view = render(ui('apps'));
    await chooseEditHome();
    // The window steps aside and asks for Home, which then shows.
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    document.removeEventListener('open-home-mode', askedForHome);
    expect(askedForHome).toHaveBeenCalledTimes(1);
    act(() => view.rerender(ui('home')));

    expect(screen.getByRole('button', { name: 'Done' })).toBeInTheDocument();
  }, 30_000);

  it("Edit Home starts when Hub's window was made wider while Home was hidden", async () => {
    const ui = await homeWithPanelSettings();
    // Home was last shown too narrow for the grid, in flowing columns.
    homeGridWidth = 900;
    const view = render(ui('home', false));
    expect(gridMode()).toBe('flow');
    // A Q-App tab shows, and Hub's window is made wider meanwhile.
    homeGridWidth = 0;
    act(() => view.rerender(ui('apps', false)));
    act(() => view.rerender(ui('apps')));
    await chooseEditHome();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    homeGridWidth = 1400;
    act(() => view.rerender(ui('home')));

    await waitFor(() => expect(gridMode()).toBe('grid'));
    expect(
      await screen.findByRole('button', { name: 'Done' })
    ).toBeInTheDocument();
  }, 30_000);
});
