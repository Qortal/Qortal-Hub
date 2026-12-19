import { ThemeProvider } from '@mui/material/styles';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
// Initialises the shared i18n instance so useTranslation resolves real strings.
import '../i18n/i18n';

// The dialog decides when it loads whether it runs in the desktop app.
vi.hoisted(() => {
  (window as unknown as { coreSetup: object }).coreSetup = {};
});

const auth = vi.hoisted(() => ({
  authenticate: vi.fn(async () => {}),
  handleSaveNodeInfo: vi.fn(async () => {}),
  isNodeValid: vi.fn(async () => true),
  resetApikey: vi.fn<() => Promise<boolean>>(async () => true),
  validateLocalApiKey: vi.fn(async () => true),
}));
vi.mock('../hooks/useAuth', () => ({ useAuth: () => auth }));

import {
  infoSnackGlobalAtom,
  isOpenDialogResetApikey,
  openSnackGlobalAtom,
} from '../atoms/global';
import { darkTheme } from '../styles/theme-dark';
import { CoreSetupResetApikeyDialog } from './CoreSetupResetApikeyDialog';

let store = createStore();

const openDialog = () => {
  store = createStore();
  store.set(isOpenDialogResetApikey, true);
  render(
    <Provider store={store}>
      <ThemeProvider theme={darkTheme}>
        <CoreSetupResetApikeyDialog />
      </ThemeProvider>
    </Provider>
  );
  return screen.getByRole('button', { name: 'Reset apikey' });
};

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  cleanup();
});

describe('the reset apikey dialog in the desktop app', () => {
  it('says the reset failed, and stays open, when Hub could not reset the key', async () => {
    auth.resetApikey.mockResolvedValueOnce(false);
    fireEvent.click(openDialog());

    await waitFor(() => expect(store.get(openSnackGlobalAtom)).toBe(true));
    expect(store.get(infoSnackGlobalAtom)).toEqual({
      message: expect.stringContaining(
        "Hub couldn't reset the API key of the Core on this PC."
      ),
      type: 'error',
    });
    expect(store.get(isOpenDialogResetApikey)).toBe(true);
    expect(auth.isNodeValid).not.toHaveBeenCalled();
    expect(auth.authenticate).not.toHaveBeenCalled();
  });

  it('checks the node, signs in and closes after a reset that worked', async () => {
    fireEvent.click(openDialog());

    await waitFor(() => expect(store.get(isOpenDialogResetApikey)).toBe(false));
    expect(auth.isNodeValid).toHaveBeenCalledTimes(1);
    expect(auth.authenticate).toHaveBeenCalledTimes(1);
    expect(store.get(openSnackGlobalAtom)).toBe(false);
  });

  it('closes after a reset that worked even when signing in throws, and logs it', async () => {
    const failure = new Error('sign-in failed');
    auth.authenticate.mockRejectedValueOnce(failure);
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    const reset = openDialog();
    fireEvent.click(reset);

    await waitFor(() => expect(store.get(isOpenDialogResetApikey)).toBe(false));
    expect(logged).toHaveBeenCalledWith(failure);
    expect(auth.resetApikey).toHaveBeenCalledTimes(1);
    logged.mockRestore();
  });

  it('runs one reset at a time', async () => {
    let finish: (worked: boolean) => void = () => {};
    auth.resetApikey.mockImplementationOnce(
      () => new Promise<boolean>((resolve) => (finish = resolve))
    );
    const reset = openDialog();

    fireEvent.click(reset);
    fireEvent.click(reset);
    expect(auth.resetApikey).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(reset).toBeDisabled());

    await act(async () => finish(true));
    await waitFor(() => expect(store.get(isOpenDialogResetApikey)).toBe(false));
    expect(auth.authenticate).toHaveBeenCalledTimes(1);
  });
});
