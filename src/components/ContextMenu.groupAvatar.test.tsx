import { createContext } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { createStore, Provider } from 'jotai';
import i18n from 'i18next';
import { I18nextProvider } from 'react-i18next';

vi.mock('../App', () => ({
  getBaseApiReact: () => 'http://node',
  QORTAL_APP_CONTEXT: createContext({ show: vi.fn() }),
}));
vi.mock('../background/background.ts', () => ({ getFee: vi.fn() }));
vi.mock('./Group/reticulumGroupScore', () => ({
  useReticulumGroupScore: () => null,
}));

import { lightTheme } from '../styles/theme-light';
import { ContextMenu } from './ContextMenu';

i18n.init({ lng: 'en', fallbackLng: 'en', resources: { en: { core: {} } } });

beforeEach(() => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ groupId: 7, groupName: 'Test Group' }),
    }))
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const openMenu = (props: { onChangeGroupAvatar?: () => void }) => {
  render(
    <Provider store={createStore()}>
      <ThemeProvider theme={lightTheme}>
        <I18nextProvider i18n={i18n}>
          <ContextMenu
            getUserSettings={() => Promise.resolve()}
            groupId={7}
            myAddress="QMyAddress"
            openOnClick
            reticulumGroup={{ groupId: 7, groupName: 'Test Group' }}
            showStandardActions={false}
            {...props}
          >
            <button>group menu</button>
          </ContextMenu>
        </I18nextProvider>
      </ThemeProvider>
    </Provider>
  );
  fireEvent.click(screen.getByText('group menu'));
};

describe('ContextMenu: change group avatar', () => {
  it('offers Change group avatar when it is given, and runs it', async () => {
    const onChangeGroupAvatar = vi.fn();
    openMenu({ onChangeGroupAvatar });

    const item = await screen.findByText('context_menu.change_group_avatar');
    fireEvent.click(item);

    await waitFor(() => expect(onChangeGroupAvatar).toHaveBeenCalledTimes(1));
  });

  it('offers no Change group avatar without it', async () => {
    openMenu({});

    expect(await screen.findByText('context_menu.about_group')).toBeVisible();
    expect(
      screen.queryByText('context_menu.change_group_avatar')
    ).not.toBeInTheDocument();
  });
});
