import { createContext, type ReactNode } from 'react';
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

const { show, getFee, translation } = vi.hoisted(() => ({
  getFee: vi.fn(async () => ({ fee: '0.01000000' })),
  show: vi.fn(),
  // One stable `t`, as react-i18next gives: the update dialog reads the
  // group again whenever `t` changes.
  translation: {
    t: (key: string) => key,
    i18n: { language: 'en' },
  },
}));

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => undefined },
  useTranslation: () => translation,
}));

vi.mock('../../App', () => ({
  getArbitraryEndpointReact: () => '/arbitrary/resources/search',
  getBaseApiReact: () => 'http://node',
  QORTAL_APP_CONTEXT: createContext({ show }),
}));

vi.mock('../../background/background.ts', () => ({ getFee }));

vi.mock('./UserListOfInvites', () => ({ UserListOfInvites: () => null }));

// Picking a picture without a real drop zone: a GIF goes through untouched.
vi.mock('../../common/ImageUploader', () => ({
  default: ({
    children,
    onPick,
  }: {
    children: ReactNode;
    onPick: (file: File) => void;
  }) => (
    <div>
      {children}
      <button
        data-testid="pick-avatar"
        onClick={() =>
          onPick(new File(['GIF89a-newer'], 'newer.gif', { type: 'image/gif' }))
        }
        type="button"
      />
    </div>
  ),
}));

import { AddGroup } from './AddGroup';
import {
  createdGroupAvatarPreviewSelector,
  createdGroupAvatarPreviewsAtom,
} from './groupCreation';

const ME = 'QMyAddress1111111111111111111111111';
const PICKED_AT_CREATE = 'data:image/webp;base64,UklGRgAAAABXRUJQ';

let sendMessage: ReturnType<typeof vi.fn>;

beforeEach(() => {
  show.mockReset().mockResolvedValue(true);
  sendMessage = vi.fn(async () => ({ signature: 'sig-avatar' }));
  (window as unknown as { sendMessage: unknown }).sendMessage = sendMessage;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => ({
      ok: true,
      json: async () =>
        String(url).includes('/groups/42')
          ? {
              approvalThreshold: 'PCT40',
              description: 'For late builders',
              groupId: 42,
              groupName: 'Night Owls',
              isOpen: true,
              maximumBlockDelay: 21600,
              minimumBlockDelay: 5,
              owner: ME,
            }
          : [],
    }))
  );
});

afterEach(() => {
  delete (window as unknown as { sendMessage?: unknown }).sendMessage;
  vi.unstubAllGlobals();
});

describe('AddGroup, updating', () => {
  it('a new avatar replaces the picture picked at Create in the group list', async () => {
    const store = createStore();
    // Set by the watcher when the group was confirmed this session.
    store.set(createdGroupAvatarPreviewsAtom, { '42': PICKED_AT_CREATE });

    render(
      <ThemeProvider theme={createTheme({ palette: { mode: 'dark' } })}>
        <Provider store={store}>
          <AddGroup
            address={ME}
            balance={10}
            groupId={42}
            mode="update"
            myName="Publisher"
            open
            setOpen={vi.fn()}
          />
        </Provider>
      </ThemeProvider>
    );

    fireEvent.click(screen.getByTestId('pick-avatar'));
    await act(async () => {
      fireEvent.click(screen.getByText('group:action.publish_avatar'));
    });
    await waitFor(() =>
      expect(sendMessage).toHaveBeenCalledWith(
        'publishOnQDN',
        expect.objectContaining({ identifier: 'qortal_group_avatar_42' })
      )
    );

    // GroupList shows this value ahead of the node's copy.
    await waitFor(() =>
      expect(store.get(createdGroupAvatarPreviewSelector('42'))).toBe(
        `data:image/gif;base64,${btoa('GIF89a-newer')}`
      )
    );
  });
});
