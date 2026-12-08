import { createContext, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { createStore, Provider } from 'jotai';
import i18n from 'i18next';
import { I18nextProvider } from 'react-i18next';

vi.mock('../../App', () => ({
  getBaseApiReact: () => 'http://node',
  QORTAL_APP_CONTEXT: createContext({ show: vi.fn() }),
}));
vi.mock('../../background/background.ts', () => ({ getFee: vi.fn() }));
vi.mock('../../utils/fileReading', () => ({
  fileToBase64: vi.fn(async () => 'cGljdHVyZQ=='),
}));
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
        onClick={() =>
          onPick(new File(['picture'], 'picture.webp', { type: 'image/webp' }))
        }
      >
        pick test picture
      </button>
    </div>
  ),
}));

import { QORTAL_APP_CONTEXT } from '../../App';
import { groupAvatarAdminNamesAtom } from '../../atoms/global';
import { getFee } from '../../background/background.ts';
import { useModal } from '../../hooks/useModal';
import { lightTheme } from '../../styles/theme-light';
import { subscribeToEvent, unsubscribeFromEvent } from '../../utils/events';
import { GroupAvatarAdminDialog } from './GroupAvatarAdminDialog';
import { NULL_OWNER_ADDRESS } from './groupAvatarName';
import { forgetGroupPictures } from './groupAvatarPicture';
import { GroupPictureAvatar } from './GroupPictureAvatar';

i18n.init({ lng: 'en', fallbackLng: 'en', resources: { en: { core: {} } } });

const ME = 'QMyAddress';

/** Hub's fee confirmation, as App provides it through its context. */
const FeeDialog = ({ children }: { children: ReactNode }) => {
  const { show, onOk, onCancel, isShow } = useModal();
  return (
    <QORTAL_APP_CONTEXT.Provider value={{ show } as never}>
      {children}
      {isShow && (
        <>
          <button onClick={() => onOk(undefined)}>accept fee</button>
          <button onClick={onCancel}>decline fee</button>
        </>
      )}
    </QORTAL_APP_CONTEXT.Provider>
  );
};

const json = (body: unknown, status = 200) =>
  ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  }) as Response;

let owner: string;
let admins: string[];
let readFails: boolean;
let groupReadFails: boolean;
let groupReads: number;
let sendMessage: ReturnType<typeof vi.fn>;
let store: ReturnType<typeof createStore>;
let onClose: ReturnType<typeof vi.fn<() => void>>;

beforeEach(() => {
  forgetGroupPictures();
  owner = NULL_OWNER_ADDRESS;
  admins = [NULL_OWNER_ADDRESS, ME];
  readFails = false;
  groupReadFails = false;
  groupReads = 0;
  store = createStore();
  onClose = vi.fn<() => void>();
  vi.mocked(getFee).mockResolvedValue({ fee: '0.01' } as never);
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string) => {
      if (readFails) return json({}, 500);
      const url = new URL(input);
      if (url.pathname === '/groups/7') {
        groupReads += 1;
        if (groupReadFails) return json({}, 500);
        return json({ groupId: 7, owner, groupName: 'Test Group' });
      }
      if (url.pathname === '/groups/members/7') {
        return json({
          members: admins.map((member) => ({ member, isAdmin: true })),
        });
      }
      return json({}, 404);
    })
  );
  sendMessage = vi.fn(async () => ({ signature: 'published' }));
  (window as unknown as { sendMessage: unknown }).sendMessage = sendMessage;
});

afterEach(() => {
  vi.unstubAllGlobals();
  delete (window as unknown as { sendMessage?: unknown }).sendMessage;
});

const renderDialog = (props: { myName?: string | null } = {}) =>
  render(
    <Provider store={store}>
      <ThemeProvider theme={lightTheme}>
        <I18nextProvider i18n={i18n}>
          <FeeDialog>
            <GroupAvatarAdminDialog
              balance={5}
              currentAvatarName={null}
              groupId={7}
              groupName="Test Group"
              myAddress={ME}
              myName={'myName' in props ? props.myName : 'My-Name'}
              onClose={onClose}
              open
            />
          </FeeDialog>
        </I18nextProvider>
      </ThemeProvider>
    </Provider>
  );

const MY_PICTURE =
  'http://node/arbitrary/THUMBNAIL/My-Name/qortal_group_avatar_7?async=true';

/** What a group picture view shows for the picture under My-Name. */
const shownForMyName = () => {
  const { container, unmount } = render(
    <ThemeProvider theme={lightTheme}>
      <GroupPictureAvatar url={MY_PICTURE} />
    </ThemeProvider>
  );
  const src = container.querySelector('img')?.getAttribute('src');
  unmount();
  return src;
};

const pickAndPublish = async () => {
  fireEvent.click(screen.getByText('pick test picture'));
  const publish = screen.getByRole('button', { name: /publish_avatar/ });
  await waitFor(() => expect(publish).toBeEnabled());
  fireEvent.click(publish);
};

describe('GroupAvatarAdminDialog', () => {
  it("tells of a failed publish in Hub's notice when the dialog went meanwhile", async () => {
    const notes: unknown[] = [];
    const recordNote = (event: CustomEvent) => notes.push(event.detail);
    subscribeToEvent('openGlobalSnackBar', recordNote);
    try {
      let finishPublish!: (value: unknown) => void;
      sendMessage.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishPublish = resolve;
          })
      );
      const view = renderDialog();
      await pickAndPublish();
      fireEvent.click(await screen.findByText('accept fee'));
      await waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(1));

      view.unmount();
      await act(async () => finishPublish({ error: 'Publish refused' }));

      expect(notes).toEqual([{ type: 'error', message: 'Publish refused' }]);
    } finally {
      unsubscribeFromEvent('openGlobalSnackBar', recordNote);
    }
  });

  it("publishes the picture under the admin's name after the fee question, and shows it at once", async () => {
    renderDialog();
    await pickAndPublish();

    fireEvent.click(await screen.findByText('accept fee'));

    await waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(1));
    expect(sendMessage).toHaveBeenCalledWith('publishOnQDN', {
      data: 'cGljdHVyZQ==',
      identifier: 'qortal_group_avatar_7',
      name: 'My-Name',
      service: 'THUMBNAIL',
      uploadType: 'base64',
    });
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(store.get(groupAvatarAdminNamesAtom)['7']).toMatchObject({
      name: 'My-Name',
      base: 'http://node',
    });
    // Every view shows the picture just published, before the node serves it.
    expect(shownForMyName()).toBe('data:image/webp;base64,cGljdHVyZQ==');
  });

  it('publishes nothing once the group has an owner again', async () => {
    owner = 'QNewOwner';
    renderDialog();
    await pickAndPublish();

    expect(
      await screen.findByText(/avatar_admin\.not_allowed/)
    ).toBeInTheDocument();
    expect(screen.queryByText('accept fee')).not.toBeInTheDocument();
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it('publishes nothing once this account is no longer an admin', async () => {
    admins = [NULL_OWNER_ADDRESS];
    renderDialog();
    await pickAndPublish();

    expect(
      await screen.findByText(/avatar_admin\.not_allowed/)
    ).toBeInTheDocument();
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it('publishes nothing when the group could not be checked, and lets the admin try again', async () => {
    readFails = true;
    renderDialog();
    await pickAndPublish();

    expect(
      await screen.findByText(/avatar_admin\.check_failed/)
    ).toBeInTheDocument();
    expect(screen.queryByText('accept fee')).not.toBeInTheDocument();
    expect(sendMessage).not.toHaveBeenCalled();

    readFails = false;
    fireEvent.click(screen.getByRole('button', { name: /publish_avatar/ }));
    fireEvent.click(await screen.findByText('accept fee'));
    await waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(1));
  });

  it('publishes nothing and shows no error when the fee is declined', async () => {
    renderDialog();
    await pickAndPublish();

    fireEvent.click(await screen.findByText('decline fee'));

    await waitFor(() =>
      expect(
        screen.getByRole('button', { name: /publish_avatar/ })
      ).toBeEnabled()
    );
    expect(sendMessage).not.toHaveBeenCalled();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('publishes once for a double click', async () => {
    renderDialog();
    fireEvent.click(screen.getByText('pick test picture'));
    const publish = screen.getByRole('button', { name: /publish_avatar/ });
    await waitFor(() => expect(publish).toBeEnabled());
    act(() => {
      fireEvent.click(publish);
      fireEvent.click(publish);
    });

    fireEvent.click(await screen.findByText('accept fee'));

    await waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(1));
    await act(async () => {});
    expect(sendMessage).toHaveBeenCalledTimes(1);
    // One run reads the group twice: before and after the fee question.
    expect(groupReads).toBe(2);
  });

  it('says the group could not be checked when only the group itself could not be read', async () => {
    groupReadFails = true;
    renderDialog();
    await pickAndPublish();

    expect(
      await screen.findByText(/avatar_admin\.check_failed/)
    ).toBeInTheDocument();
    expect(screen.queryByText(/avatar_admin\.not_allowed/)).toBeNull();
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it('shows the error Core gives for a failed publish and keeps the dialog open', async () => {
    sendMessage.mockResolvedValueOnce({ error: 'Publish refused' });
    renderDialog();
    await pickAndPublish();

    fireEvent.click(await screen.findByText('accept fee'));

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Publish refused'
    );
    expect(onClose).not.toHaveBeenCalled();
    expect(store.get(groupAvatarAdminNamesAtom)['7']).toBeUndefined();
    expect(shownForMyName()).toBe(MY_PICTURE);
  });

  it('asks for a registered name and offers no publish without one', async () => {
    renderDialog({ myName: '' });
    fireEvent.click(screen.getByText('pick test picture'));

    expect(screen.getByText(/avatar_registered_name/)).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: /publish_avatar/ })
    ).toBeDisabled();
  });
});
