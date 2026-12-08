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
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  resetAppsOutsideStrip,
  showAppOutsideStrip,
} from '../../hooks/useAppsOutsideStrip';
// Initialises the shared i18n instance so useTranslation resolves real strings.
import '../../i18n/i18n';
import { lightTheme } from '../../styles/theme-light';
import {
  chooseName,
  chosenNameFor,
  nameForApp,
  resetChosenNameMemory,
} from '../../utils/chosenName';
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

/** The account's names as Core lists them, or a failed read. */
let accountNames: string[] | 'fail' = ['Publisher'];
const fetchMock = vi.fn(async (url: string) => {
  if (!String(url).includes(`/names/address/${ADDRESS}`)) {
    throw new Error(`Unexpected request: ${url}`);
  }
  if (accountNames === 'fail') {
    return { ok: false, status: 500, json: async () => ({}) } as Response;
  }
  const names = accountNames;
  return {
    ok: true,
    json: async () => names.map((name) => ({ name, owner: ADDRESS })),
  } as Response;
});

const renderMenu = ({ openTabIds = [] }: { openTabIds?: string[] } = {}) => {
  const store = createStore();
  render(
    <Provider store={store}>
      <ThemeProvider theme={lightTheme}>
        <AuthenticatedUserMenu
          userInfo={{ address: ADDRESS, name: 'Publisher' }}
          openTabIds={openTabIds}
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

beforeEach(() => {
  localStorage.clear();
  resetChosenNameMemory();
  resetAppsOutsideStrip();
  accountNames = ['Publisher'];
  fetchMock.mockClear();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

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

/** The names listed in the open panel, in order. */
const listedNames = () =>
  within(screen.getByRole('group', { name: 'Your names' }))
    .getAllByRole('button')
    .map((button) => button.textContent?.replace(/Primary$/, ''));

const openNames = async () => {
  openPanel();
  fireEvent.click(await screen.findByRole('button', { name: 'Switch name' }));
};

describe('Account panel: names', () => {
  it('shows no name switch for an account with one name', async () => {
    renderMenu();
    openPanel();
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(
      screen.queryByRole('button', { name: 'Switch name' })
    ).not.toBeInTheDocument();
  });

  it('switches to another name and shows it in the panel', async () => {
    accountNames = ['Publisher', 'Second', 'Third'];
    renderMenu();
    await openNames();
    expect(listedNames()).toEqual(['Publisher', 'Second', 'Third']);

    fireEvent.click(screen.getByRole('button', { name: /^Second/ }));
    expect(chosenNameFor(ADDRESS)).toBe('Second');
    expect(await screen.findByText('Primary name: Publisher')).toBeVisible();
    // The list folds away after the choice.
    await waitFor(() =>
      expect(
        screen.queryByRole('group', { name: 'Your names' })
      ).not.toBeInTheDocument()
    );
    // The name in use is the one on the switch.
    expect(
      screen.getByRole('button', { name: 'Switch name' })
    ).toHaveTextContent('Second');
  });

  it('goes back to the primary name', async () => {
    accountNames = ['Publisher', 'Second'];
    chooseName(ADDRESS, 'Second', 'Publisher');
    renderMenu();
    await openNames();
    fireEvent.click(screen.getByRole('button', { name: /^Publisher/ }));

    expect(chosenNameFor(ADDRESS)).toBeNull();
    expect(await screen.findByText('Authenticated account')).toBeVisible();
  });

  it('reads the names again each time the panel opens', async () => {
    accountNames = ['Publisher', 'Second'];
    renderMenu();
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    // A name registered while the panel was closed.
    accountNames = ['Publisher', 'Second', 'Third'];
    await openNames();
    await waitFor(() =>
      expect(listedNames()).toEqual(['Publisher', 'Second', 'Third'])
    );
  });

  it('puts the names chosen most often first', async () => {
    accountNames = ['Alpha', 'Publisher', 'Second', 'Third'];
    chooseName(ADDRESS, 'Third', 'Publisher', 1);
    chooseName(ADDRESS, 'Second', 'Publisher', 2);
    chooseName(ADDRESS, 'Second', 'Publisher', 3);
    renderMenu();
    await openNames();
    expect(listedNames()).toEqual(['Second', 'Third', 'Publisher', 'Alpha']);
  });

  it('scrolls when the open list makes it taller than the window', async () => {
    accountNames = ['Publisher', 'Second'];
    renderMenu();
    await openNames();
    const panel = document.querySelector(
      '#authenticated-user-menu .MuiPopover-paper'
    ) as HTMLElement;
    const style = getComputedStyle(panel);
    expect(style.overflowY).toBe('auto');
    // jsdom keeps the shorthand apart; in a browser `overflow: hidden` would
    // also stop the vertical scroll.
    expect(style.overflow).not.toBe('hidden');
  });

  it('offers a search past 20 names', async () => {
    accountNames = [
      'Publisher',
      ...Array.from({ length: 20 }, (_, index) => `Name ${index + 1}`),
    ];
    renderMenu();
    await openNames();
    const search = screen.getByRole('textbox', { name: 'Search your names' });
    fireEvent.change(search, { target: { value: 'name 1' } });
    expect(listedNames()).toEqual([
      'Name 1',
      'Name 10',
      'Name 11',
      'Name 12',
      'Name 13',
      'Name 14',
      'Name 15',
      'Name 16',
      'Name 17',
      'Name 18',
      'Name 19',
    ]);
    fireEvent.change(search, { target: { value: 'nobody' } });
    expect(screen.getByText('No name matches your search.')).toBeVisible();
  });

  it('lists 20 names without a search', async () => {
    accountNames = [
      'Publisher',
      ...Array.from({ length: 19 }, (_, index) => `Name ${index + 1}`),
    ];
    renderMenu();
    await openNames();
    expect(listedNames()).toHaveLength(20);
    expect(
      screen.queryByRole('textbox', { name: 'Search your names' })
    ).not.toBeInTheDocument();
  });

  it('offers to reload the open Q-Apps given an earlier name', async () => {
    accountNames = ['Publisher', 'Second'];
    const primaryNameOf = async () => 'Publisher';
    const nameOwnerOf = async () => ADDRESS;
    // One open app asked for the account's name; a closed one did too.
    await nameForApp(ADDRESS, {
      ownAddress: ADDRESS,
      primaryNameOf,
      nameOwnerOf,
      tabId: 't1',
    });
    await nameForApp(ADDRESS, {
      ownAddress: ADDRESS,
      primaryNameOf,
      nameOwnerOf,
      tabId: 'gone',
    });
    const refreshed: unknown[] = [];
    const onRefresh = (event: Event) =>
      refreshed.push((event as CustomEvent).detail);
    document.addEventListener('refreshApp', onRefresh);

    renderMenu({ openTabIds: ['t1', 't2'] });
    await openNames();
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /^Second/ }));

    expect(await screen.findByRole('status')).toHaveTextContent(
      "Some open Q-Apps don't use your current name yet."
    );
    fireEvent.click(screen.getByRole('button', { name: 'Reload them' }));
    document.removeEventListener('refreshApp', onRefresh);

    expect(refreshed).toEqual([{ tabId: 't1' }]);
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });

  it('offers to reload a Q-App that signed in before the account had a name', async () => {
    // The app signed in while the account had no name yet.
    await nameForApp(ADDRESS, {
      ownAddress: ADDRESS,
      primaryNameOf: async () => '',
      nameOwnerOf: async () => null,
      tabId: 't1',
    });
    // Then the account registered its first name: nothing was ever chosen.
    renderMenu({ openTabIds: ['t1'] });
    openPanel();
    expect(await screen.findByRole('status')).toHaveTextContent(
      "Some open Q-Apps don't use your current name yet."
    );
    expect(localStorage.getItem(`chosen-name-v1:${ADDRESS}`)).toBeNull();
  });

  it('offers to reload the Q-Apps outside the tab strip given an earlier name', async () => {
    accountNames = ['Publisher', 'Second'];
    // Q-Manager in a group's chat and a Home widget signed in under the
    // primary name; the app in the strip never asked.
    const qManager = '5558588';
    const widget = 'home-widget:Widget-App:';
    for (const tabId of [qManager, widget]) {
      await nameForApp(ADDRESS, {
        ownAddress: ADDRESS,
        primaryNameOf: async () => 'Publisher',
        nameOwnerOf: async () => ADDRESS,
        tabId,
      });
    }
    const reloadQManager = vi.fn();
    const reloadWidget = vi.fn();
    const shown = [
      showAppOutsideStrip(qManager, reloadQManager),
      showAppOutsideStrip(widget, reloadWidget),
    ];
    try {
      renderMenu({ openTabIds: ['t1'] });
      await openNames();
      fireEvent.click(screen.getByRole('button', { name: /^Second/ }));

      expect(await screen.findByRole('status')).toHaveTextContent(
        "Some open Q-Apps don't use your current name yet."
      );
      fireEvent.click(screen.getByRole('button', { name: 'Reload them' }));
      expect(reloadQManager).toHaveBeenCalledTimes(1);
      expect(reloadWidget).toHaveBeenCalledTimes(1);
      expect(screen.queryByRole('status')).not.toBeInTheDocument();
    } finally {
      shown.forEach((stop) => stop());
    }
  });

  it('offers a retry when the names cannot be read', async () => {
    accountNames = 'fail';
    // Chosen in an earlier run of Hub.
    chooseName(ADDRESS, 'Second', 'Publisher');
    renderMenu();
    openPanel();
    expect(await screen.findByText("Couldn't load your names.")).toBeVisible();
    // Kept, but not used before Core confirms it in this run.
    expect(chosenNameFor(ADDRESS)).toBeNull();

    accountNames = ['Publisher', 'Second'];
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(
      await screen.findByRole('button', { name: 'Switch name' })
    ).toHaveTextContent('Second');
    expect(chosenNameFor(ADDRESS)).toBe('Second');
  });
});
