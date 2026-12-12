import { createContext, useContext, type ReactNode } from 'react';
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
import { getFee } from '../../background/background.ts';
import { useModal } from '../../hooks/useModal';
import { lightTheme } from '../../styles/theme-light';
import {
  GROUP_AVATAR_CHECK_TIMEOUT_MS,
  GroupAvatarAdminDialog,
} from './GroupAvatarAdminDialog';
import { NULL_OWNER_ADDRESS } from './groupAvatarName';
import { forgetGroupPictures } from './groupAvatarPicture';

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

/** Another part of Hub asking its own confirmation through the same context. */
const OtherConfirmation = () => {
  const { show } = useContext(QORTAL_APP_CONTEXT) as unknown as {
    show: (data: unknown) => Promise<unknown>;
  };
  return (
    <button
      onClick={() => {
        show({ message: 'another question', publishFee: '0.01 QORT' }).catch(
          () => {}
        );
      }}
    >
      ask another question
    </button>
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
let hangChecks: boolean;
let checkSignals: AbortSignal[];
let sendMessage: ReturnType<typeof vi.fn>;
let store: ReturnType<typeof createStore>;
let onClose: ReturnType<typeof vi.fn<() => void>>;

beforeEach(() => {
  forgetGroupPictures();
  owner = NULL_OWNER_ADDRESS;
  admins = [NULL_OWNER_ADDRESS, ME];
  hangChecks = false;
  checkSignals = [];
  store = createStore();
  onClose = vi.fn<() => void>();
  vi.mocked(getFee).mockResolvedValue({ fee: '0.01' } as never);
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string, init?: RequestInit) => {
      if (hangChecks) {
        if (init?.signal) checkSignals.push(init.signal);
        return new Promise<Response>(() => {});
      }
      const url = new URL(input);
      if (url.pathname === '/groups/7') {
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
  vi.useRealTimers();
  vi.unstubAllGlobals();
  delete (window as unknown as { sendMessage?: unknown }).sendMessage;
});

const renderDialog = () =>
  render(
    <Provider store={store}>
      <ThemeProvider theme={lightTheme}>
        <I18nextProvider i18n={i18n}>
          <FeeDialog>
            <OtherConfirmation />
            <GroupAvatarAdminDialog
              balance={5}
              currentAvatarName={null}
              groupId={7}
              groupName="Test Group"
              myAddress={ME}
              myName="My-Name"
              onClose={onClose}
              open
            />
          </FeeDialog>
        </I18nextProvider>
      </ThemeProvider>
    </Provider>
  );

const pickAndPublish = async () => {
  fireEvent.click(screen.getByText('pick test picture'));
  const publish = screen.getByRole('button', { name: /publish_avatar/ });
  await waitFor(() => expect(publish).toBeEnabled());
  fireEvent.click(publish);
};

describe('GroupAvatarAdminDialog while a question or Core keeps it waiting', () => {
  it('publishes nothing when the account stopped being an admin while the fee question was open', async () => {
    renderDialog();
    await pickAndPublish();
    const accept = await screen.findByText('accept fee');

    // While the question waits for an answer, another admin removes this one.
    admins = [NULL_OWNER_ADDRESS];
    fireEvent.click(accept);
    await act(async () => {});

    await waitFor(() =>
      expect(screen.getByRole('button', { name: /close/ })).toBeEnabled()
    );
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it('publishes nothing when the group got an owner while the fee question was open', async () => {
    renderDialog();
    await pickAndPublish();
    const accept = await screen.findByText('accept fee');

    owner = 'QNewOwner';
    fireEvent.click(accept);
    await act(async () => {});

    await waitFor(() =>
      expect(screen.getByRole('button', { name: /close/ })).toBeEnabled()
    );
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it('can be closed again after another confirmation took the place of its fee question', async () => {
    renderDialog();
    await pickAndPublish();
    await screen.findByText('accept fee');

    // Another part of Hub asks its own question; it replaces the fee question.
    fireEvent.click(screen.getByText('ask another question'));
    fireEvent.click(await screen.findByText('decline fee'));
    await act(async () => {});

    expect(sendMessage).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: /close/ })).toBeEnabled();
  });

  it('can be closed again when Core never answers the admin check', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    hangChecks = true;
    renderDialog();
    await pickAndPublish();
    expect(screen.getByRole('button', { name: /close/ })).toBeDisabled();

    // The module's own reads give up after 15 s; give this one a minute.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });

    expect(screen.getByRole('button', { name: /close/ })).toBeEnabled();
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it('stops both reads of the admin check when it gives up', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    hangChecks = true;
    renderDialog();
    await pickAndPublish();
    await waitFor(() => expect(checkSignals).toHaveLength(2));
    expect(checkSignals.some((signal) => signal.aborted)).toBe(false);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(GROUP_AVATAR_CHECK_TIMEOUT_MS);
    });

    expect(checkSignals.every((signal) => signal.aborted)).toBe(true);
    expect(sendMessage).not.toHaveBeenCalled();
  });
});
