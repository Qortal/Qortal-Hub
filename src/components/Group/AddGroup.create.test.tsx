import { createContext } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { createTheme, ThemeProvider } from '@mui/material/styles';
import { createStore, Provider } from 'jotai';

const { show, getFee } = vi.hoisted(() => ({
  getFee: vi.fn(async (type: string) => ({
    // As Core's unit fee comes back from getFee: 8 decimals.
    fee: type === 'ARBITRARY' ? '0.02000000' : '0.01000000',
  })),
  show: vi.fn(),
}));

// The key with its values, so a test sees both.
vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => undefined },
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) => {
      const values = Object.entries(options ?? {})
        .filter(([name]) => name !== 'postProcess')
        .map(([name, value]) => `${name}=${value}`);
      return [key, ...values].join(' ');
    },
    i18n: { language: 'en' },
  }),
}));

vi.mock('../../App', () => ({
  getArbitraryEndpointReact: () => '/arbitrary/resources/searchsimple',
  getBaseApiReact: () => 'http://node',
  QORTAL_APP_CONTEXT: createContext({ show }),
}));

vi.mock('../../background/background.ts', () => ({ getFee }));

vi.mock('./UserListOfInvites', () => ({ UserListOfInvites: () => null }));

// Picking a picture without a real drop zone: a GIF goes through untouched.
vi.mock('../../common/ImageUploader', () => ({
  default: ({ children, onPick }) => (
    <div>
      {children}
      <button
        data-testid="pick-avatar"
        onClick={() =>
          onPick(new File(['GIF89a-avatar'], 'owl.gif', { type: 'image/gif' }))
        }
        type="button"
      />
    </div>
  ),
}));

import { AddGroup } from './AddGroup';
import { balanceAtom, txListAtom, userInfoAtom } from '../../atoms/global';
import { groupCreationsAtom } from './groupCreation';

const ME = 'QMyAddress1111111111111111111111111';
const GIF_BASE64 = btoa('GIF89a-avatar');

let sendMessage: ReturnType<typeof vi.fn>;
let snackbars: Array<{ message: string; type: string }>;
const onSnackbar = (event: Event) =>
  snackbars.push((event as CustomEvent).detail);

beforeEach(() => {
  show.mockReset().mockResolvedValue(true);
  getFee.mockClear();
  sendMessage = vi.fn(async (action: string) =>
    action === 'createGroup' ? { signature: 'sig-new' } : {}
  );
  (window as any).sendMessage = sendMessage;
  snackbars = [];
  document.addEventListener('openGlobalSnackBar', onSnackbar);
});

afterEach(() => {
  document.removeEventListener('openGlobalSnackBar', onSnackbar);
  delete (window as any).sendMessage;
});

const renderDialog = ({
  name = 'publisher',
  balance = 10,
}: { name?: string; balance?: number | null } = {}) => {
  const store = createStore();
  store.set(userInfoAtom, { address: ME, name });
  store.set(balanceAtom, balance);
  const setOpen = vi.fn();
  render(
    <ThemeProvider theme={createTheme({ palette: { mode: 'dark' } })}>
      <Provider store={store}>
        <AddGroup address={ME} open setOpen={setOpen} />
      </Provider>
    </ThemeProvider>
  );
  return { setOpen, store };
};

const fillForm = () => {
  fireEvent.change(document.getElementById('reticulum-group-name')!, {
    target: { value: 'Night Owls' },
  });
  fireEvent.change(document.getElementById('reticulum-group-description')!, {
    target: { value: 'For late builders' },
  });
};

const clickCreate = async () => {
  const buttons = screen.getAllByRole('button', {
    name: 'group:action.create_group',
  });
  await act(async () => {
    fireEvent.click(buttons[buttons.length - 1]);
  });
};

describe('AddGroup, creating', () => {
  it('offers an optional avatar when the account has a name', () => {
    renderDialog();
    const row = screen.getByTestId('create-group-avatar');
    expect(row.textContent).toContain('group:add_group.avatar_label');
    expect(row.textContent).toContain('group:add_group.avatar_hint');
    expect(screen.getByText('core:action.set_avatar')).toBeTruthy();
  });

  it('explains that an avatar needs a registered name', () => {
    renderDialog({ name: '' });
    const row = screen.getByTestId('create-group-avatar');
    expect(row.textContent).toContain(
      'group:message.generic.avatar_registered_name'
    );
    expect(screen.queryByText('core:action.set_avatar')).toBeNull();
    expect(screen.queryByTestId('pick-avatar')).toBeNull();
  });

  it('asks once for both fees, then lists the group as creating and closes', async () => {
    const { setOpen, store } = renderDialog();
    fillForm();
    fireEvent.click(screen.getByTestId('pick-avatar'));
    await screen.findByText('core:action.change_avatar');
    await clickCreate();
    // The picture is read (FileReader) before the prompt.
    await waitFor(() => expect(setOpen).toHaveBeenCalledWith(false));

    expect(snackbars.filter((note) => note.type === 'error')).toEqual([]);
    expect(show).toHaveBeenCalledTimes(1);
    expect(show).toHaveBeenCalledWith({
      message:
        'group:add_group.confirm_with_avatar avatar_fee=0.02 group_fee=0.01 group_name=Night Owls',
      publishFee: '0.03 QORT',
    });
    expect(sendMessage).toHaveBeenCalledWith('createGroup', {
      groupApprovalThreshold: 40,
      groupDescription: 'For late builders',
      groupName: 'Night Owls',
      groupType: 1,
      maxBlock: 21600,
      minBlock: 5,
    });
    // No publish yet: the avatar waits for the group id.
    expect(sendMessage).not.toHaveBeenCalledWith(
      'publishOnQDN',
      expect.anything()
    );
    const [entry] = store.get(groupCreationsAtom);
    expect(entry).toMatchObject({
      avatar: { base64: GIF_BASE64, mimeType: 'image/gif', status: 'waiting' },
      creatorAddress: ME,
      groupName: 'Night Owls',
      isOpen: true,
      signature: 'sig-new',
      status: 'pending',
    });
    expect(setOpen).toHaveBeenCalledWith(false);
    expect(snackbars).toEqual([
      {
        message: 'group:add_group.created_pending group_name=Night Owls',
        type: 'success',
      },
    ]);
    expect(store.get(txListAtom)[0]).toMatchObject({
      signature: 'sig-new',
      type: 'created-group',
    });
  });

  it('without a picture: the usual prompt and fee, no avatar in the entry', async () => {
    const { store } = renderDialog();
    fillForm();
    fireEvent.click(screen.getByRole('radio', { name: /access_closed_label/ }));
    await clickCreate();

    expect(getFee).not.toHaveBeenCalledWith('ARBITRARY');
    expect(show).toHaveBeenCalledWith({
      message: 'core:message.question.perform_transaction action=CREATE_GROUP',
      publishFee: '0.01 QORT',
    });
    const [entry] = store.get(groupCreationsAtom);
    expect(entry.avatar).toBeUndefined();
    expect(entry.isOpen).toBe(false);
  });

  it('a removed picture is not published', async () => {
    const { store } = renderDialog();
    fillForm();
    fireEvent.click(screen.getByTestId('pick-avatar'));
    fireEvent.click(await screen.findByText('core:action.remove'));
    await clickCreate();
    expect(show.mock.calls[0][0].publishFee).toBe('0.01 QORT');
    expect(store.get(groupCreationsAtom)[0].avatar).toBeUndefined();
  });

  it('drops a picked picture when the account no longer has a name', async () => {
    const { store } = renderDialog();
    fillForm();
    fireEvent.click(screen.getByTestId('pick-avatar'));
    await screen.findByText('core:action.change_avatar');
    act(() => store.set(userInfoAtom, { address: ME, name: '' }));
    await clickCreate();
    expect(getFee).not.toHaveBeenCalledWith('ARBITRARY');
    expect(show.mock.calls[0][0].publishFee).toBe('0.01 QORT');
    expect(store.get(groupCreationsAtom)[0].avatar).toBeUndefined();
  });

  it('cancelling the prompt creates nothing and keeps the dialog', async () => {
    show.mockRejectedValueOnce(new Error('cancelled'));
    const { setOpen, store } = renderDialog();
    fillForm();
    await clickCreate();
    expect(sendMessage).not.toHaveBeenCalled();
    expect(store.get(groupCreationsAtom)).toEqual([]);
    expect(setOpen).not.toHaveBeenCalled();
  });

  it('a refused transaction lists nothing and says why', async () => {
    sendMessage.mockResolvedValueOnce({ error: 'group already exists' });
    const { setOpen, store } = renderDialog();
    fillForm();
    await clickCreate();
    expect(store.get(groupCreationsAtom)).toEqual([]);
    expect(setOpen).not.toHaveBeenCalled();
    expect(snackbars).toEqual([
      { message: 'group already exists', type: 'error' },
    ]);
  });

  it('stops before the prompt when the balance cannot pay both fees', async () => {
    const { store } = renderDialog({ balance: 0.02 });
    fillForm();
    fireEvent.click(screen.getByTestId('pick-avatar'));
    await screen.findByText('core:action.change_avatar');
    await clickCreate();
    expect(show).not.toHaveBeenCalled();
    expect(sendMessage).not.toHaveBeenCalled();
    expect(store.get(groupCreationsAtom)).toEqual([]);
    expect(snackbars).toEqual([
      {
        message: 'question:message.error.insufficient_balance_qort',
        type: 'error',
      },
    ]);
  });

  it('does not check the balance when it is not known yet', async () => {
    renderDialog({ balance: null });
    fillForm();
    await clickCreate();
    expect(show).toHaveBeenCalledTimes(1);
  });
});
