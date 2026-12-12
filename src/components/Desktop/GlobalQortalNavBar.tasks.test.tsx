import { ThemeProvider } from '@mui/material/styles';
import { act, render, screen } from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import { describe, expect, it, vi } from 'vitest';
import { noteSentTransaction } from '../../transactions/sentTransactions';
import '../../i18n/i18n';
import { txListAtom, userInfoAtom } from '../../atoms/global';
import { lightTheme } from '../../styles/theme-light';
import { taskWindowOpenAtom } from '../TaskManager/taskWindowState';
import { SENT_KIND } from '../TaskManager/txWindowData';
import { SENT_ADD_DELAY_MS } from '../TaskManager/useSentTransactions';
import { GlobalQortalNavBar } from './GlobalQortalNavBar';

// When the bar shows the ongoing transactions button: TaskManager stands
// in as a marker; the bar's other widgets are not under test here.
vi.mock('../QMailStatus', () => ({ QMailStatus: () => null }));
vi.mock('../GeneralNotifications', () => ({
  GeneralNotifications: () => null,
}));
vi.mock('../TaskManager/TaskManager', () => ({
  TaskManager: () => <span data-testid="task-manager" />,
}));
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
vi.mock('../../hooks/useHandlePrivateApps', () => ({
  useHandlePrivateApps: () => ({ openApp: vi.fn(), status: '' }),
}));
vi.mock('../Apps/AppsLauncher/useLauncherBookmarks', () => ({
  useLauncherBookmarks: () => ({ data: null, isReady: true }),
}));

const renderBar = (tasks: object[], extState = 'authenticated') => {
  const store = createStore();
  store.set(userInfoAtom, { address: 'QViewer', name: 'Viewer' });
  store.set(txListAtom, tasks as never);
  render(
    <Provider store={store}>
      <ThemeProvider theme={lightTheme}>
        <GlobalQortalNavBar
          desktopViewMode="apps"
          utilityNav={{
            desktopViewMode: 'apps',
            extState,
            isMainWindow: true,
            userInfo: { address: 'QViewer', name: 'Viewer' },
            onOpenSettings: vi.fn(),
            onOpenDrawerLookup: vi.fn(),
            onOpenWalletsApp: vi.fn(),
            onLock: vi.fn(),
            onLogout: vi.fn(),
            getUserInfo: vi.fn(async () => {}),
            onOpenMinting: vi.fn(),
            onBackupWallet: vi.fn(),
          }}
        />
      </ThemeProvider>
    </Provider>
  );
  return store;
};

const shown = () => screen.queryByTestId('task-manager') !== null;

describe('the ongoing transactions button in the bar', () => {
  it('shows while a task is on its way', () => {
    renderBar([{ type: 'register-name', done: false }]);
    expect(shown()).toBe(true);
  });

  it('is always there while signed in, also with no transactions', () => {
    renderBar([]);
    expect(shown()).toBe(true);
  });

  it('signed out, stays while its window is open with every task done, and goes once it closes', () => {
    const store = renderBar(
      [{ type: 'register-name', done: true }],
      'not-authenticated'
    );
    expect(shown()).toBe(false);
    act(() => store.set(taskWindowOpenAtom, true));
    expect(shown()).toBe(true);
    act(() => store.set(taskWindowOpenAtom, false));
    expect(shown()).toBe(false);
  });
});

describe('the bar and the transactions Hub sends', () => {
  it('puts each one the node takes on the task list, so its button shows', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const store = renderBar([], 'not-authenticated');
      expect(shown()).toBe(false);
      act(() =>
        noteSentTransaction({
          type: 'PAYMENT',
          signature: '6'.repeat(88),
          creatorAddress: 'QViewer',
          amount: '1',
          recipient: `Q${'R'.repeat(33)}`,
        })
      );
      await act(async () => {
        await vi.advanceTimersByTimeAsync(SENT_ADD_DELAY_MS);
      });
      expect(store.get(txListAtom)).toEqual([
        expect.objectContaining({ type: SENT_KIND, txType: 'PAYMENT' }),
      ]);
      expect(shown()).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});
