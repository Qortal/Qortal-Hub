import { createContext, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { createTheme, ThemeProvider } from '@mui/material/styles';
import { createStore, Provider } from 'jotai';
import { installFakeImages } from '../../test/fakeImages';

const { show, getFee, translation } = vi.hoisted(() => ({
  getFee: vi.fn(async () => ({ fee: '0.01000000' })),
  show: vi.fn(),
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
import { forgetGroupPictures } from './groupAvatarPicture';
import { GroupPictureAvatar } from './GroupPictureAvatar';

const ME = 'QMyAddress1111111111111111111111111';
const OWNER_PICTURE =
  'http://node/arbitrary/THUMBNAIL/Publisher/qortal_group_avatar_42?async=true';

let sendMessage: ReturnType<typeof vi.fn>;
let images: ReturnType<typeof installFakeImages>;

beforeEach(() => {
  forgetGroupPictures();
  images = installFakeImages();
  show.mockReset().mockResolvedValue(true);
  sendMessage = vi.fn(async () => ({ signature: 'published' }));
  (window as unknown as { sendMessage: unknown }).sendMessage = sendMessage;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => ({
      ok: true,
      json: async () =>
        String(url).includes('/arbitrary/resource/status/THUMBNAIL/')
          ? { status: 'NOT_PUBLISHED' }
          : String(url).includes('/groups/42')
            ? {
                groupId: 42,
                groupName: 'Test Group',
                isOpen: true,
                owner: ME,
              }
            : [],
    }))
  );
});

afterEach(() => {
  // Unmount first: forgetting the pictures re-renders the views shown.
  cleanup();
  forgetGroupPictures();
  delete (window as unknown as { sendMessage?: unknown }).sendMessage;
  vi.unstubAllGlobals();
});

describe("the owner's own avatar publish in Update group", () => {
  it("shows the owner's newly published picture in the group's other views", async () => {
    const store = createStore();
    // The group rail shows the group before its first picture.
    const rail = render(
      <ThemeProvider theme={createTheme()}>
        <GroupPictureAvatar url={OWNER_PICTURE}>T</GroupPictureAvatar>
      </ThemeProvider>
    );
    await waitFor(() => expect(images.asked()).toContain(OWNER_PICTURE));
    images.fail(OWNER_PICTURE);
    await waitFor(() => expect(rail.container.querySelector('img')).toBeNull());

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
    await act(async () => {});

    // As after an admin's publish (GroupAvatarAdminDialog): shown at once.
    expect(rail.container.querySelector('img')?.getAttribute('src')).toBe(
      `data:image/gif;base64,${btoa('GIF89a-newer')}`
    );
  });

  it("shows the owner's newly published picture in a view opened after it", async () => {
    const store = createStore();
    const rail = render(
      <ThemeProvider theme={createTheme()}>
        <GroupPictureAvatar url={OWNER_PICTURE}>T</GroupPictureAvatar>
      </ThemeProvider>
    );
    await waitFor(() => expect(images.asked()).toContain(OWNER_PICTURE));
    images.fail(OWNER_PICTURE);
    await waitFor(() => expect(rail.container.querySelector('img')).toBeNull());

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
    await waitFor(() => expect(sendMessage).toHaveBeenCalled());
    await act(async () => {});

    // Another view of the group opens (About, Home, the Explorer): it shows
    // the published picture too, before the node serves it.
    const asked = images.asked().length;
    const opened = render(
      <ThemeProvider theme={createTheme()}>
        <GroupPictureAvatar url={OWNER_PICTURE}>T</GroupPictureAvatar>
      </ThemeProvider>
    );
    await act(async () => {});
    expect(opened.container.querySelector('img')?.getAttribute('src')).toBe(
      `data:image/gif;base64,${btoa('GIF89a-newer')}`
    );
    expect(images.asked().filter((src) => src === OWNER_PICTURE)).toHaveLength(
      images
        .asked()
        .slice(0, asked)
        .filter((src) => src === OWNER_PICTURE).length
    );
  });
});
