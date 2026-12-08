import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The legacy admin section (Group's 'adminSpace' view), with the real key
// panel inside: a public group's chat isn't encrypted, so its admins get a
// note, with the keys behind "Keys for Q-Apps".

const mocks = vi.hoisted(() => ({
  latest: vi.fn(),
  all: vi.fn(),
  fetch: vi.fn(),
  t: (key: string) => key,
}));
vi.mock('../../App', async () => ({
  QORTAL_APP_CONTEXT: (await import('react')).createContext(null),
  getBaseApiReact: () => 'https://core.test',
  getArbitrarySearchSimpleEndpointReact: () =>
    '/arbitrary/resources/searchsimple',
  pauseAllQueues: vi.fn(),
  resumeAllQueues: vi.fn(),
}));
vi.mock('../Group/groupApi', () => ({
  getPublishesFromAdmins: mocks.latest,
  getAllPublishesFromAdmins: mocks.all,
}));
vi.mock('../Group/groupDataPublishes', () => ({ decryptResource: vi.fn() }));
vi.mock('../../background/background', () => ({ getFee: vi.fn() }));
vi.mock('../../encryption/encryption', () => ({ uint8ArrayToObject: vi.fn() }));
vi.mock('../../qdn/encryption/group-encryption', () => ({
  base64ToUint8Array: () => new Uint8Array(),
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: mocks.t }) }));

import { QORTAL_APP_CONTEXT } from '../../App';
import { AdminSpace } from './AdminSpace';

const admins = [{ name: 'Admin', address: 'admin-address' }];

const show = ({
  isPrivate,
  isAdmin = true,
}: {
  isPrivate: boolean | null;
  isAdmin?: boolean;
}) => {
  const view = (privacy: boolean | null) => (
    <Provider store={createStore()}>
      <QORTAL_APP_CONTEXT.Provider value={{ show: vi.fn() } as any}>
        <AdminSpace
          adminsWithNames={admins}
          hide={false}
          isAdmin={isAdmin}
          isOwner={false}
          isPrivate={privacy}
          selectedGroup={42}
        />
      </QORTAL_APP_CONTEXT.Provider>
    </Provider>
  );
  const result = render(view(isPrivate));
  return { rerender: (next: boolean | null) => result.rerender(view(next)) };
};

const keyButtons = () => [
  screen.queryByRole('button', { name: 'group:admin_space.create_gsk' }),
  screen.queryByRole('button', { name: 'group:admin_space.create_ask' }),
];
const NOTE = 'group:admin_space.public_group_note';
const keysToggle = () =>
  screen.queryByRole('button', { name: 'group:admin_space.qapp_keys_toggle' });

beforeEach(() => {
  // No key published yet in any group.
  mocks.latest.mockResolvedValue(false);
  mocks.all.mockResolvedValue([]);
  mocks.fetch.mockResolvedValue({ ok: true, json: async () => [] });
  vi.stubGlobal('fetch', mocks.fetch);
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe('AdminSpace: in a public group, keys only for Q-Apps', () => {
  it('shows a public group the note, with no key buttons and no key lookups', async () => {
    show({ isPrivate: false });

    expect(await screen.findByText(NOTE)).toBeInTheDocument();
    expect(keyButtons()).toEqual([null, null]);
    expect(keysToggle()).toHaveAttribute('aria-expanded', 'false');
    // Nothing is looked up for keys Q-Chat doesn't use here.
    expect(mocks.latest).not.toHaveBeenCalled();
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it("opens a public group's keys for Q-Apps on a click, and closes them again", async () => {
    show({ isPrivate: false });

    fireEvent.click(keysToggle()!);

    expect(
      await screen.findByRole('button', {
        name: 'group:admin_space.create_gsk',
      })
    ).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: 'group:admin_space.create_ask' })
    ).toBeInTheDocument();
    expect(keysToggle()).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText(NOTE)).toBeInTheDocument();

    fireEvent.click(keysToggle()!);

    expect(keyButtons()).toEqual([null, null]);
    expect(keysToggle()).toHaveAttribute('aria-expanded', 'false');
  });

  it('offers both keys in a private group', async () => {
    show({ isPrivate: true });

    expect(
      await screen.findByRole('button', {
        name: 'group:admin_space.create_gsk',
      })
    ).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: 'group:admin_space.create_ask' })
    ).toBeInTheDocument();
    expect(screen.queryByText(NOTE)).not.toBeInTheDocument();
    expect(keysToggle()).toBeNull();
  });

  it("keeps the keys while the group's privacy isn't known yet", async () => {
    show({ isPrivate: null });

    expect(
      await screen.findByRole('button', {
        name: 'group:admin_space.create_gsk',
      })
    ).toBeInTheDocument();
    expect(screen.queryByText(NOTE)).not.toBeInTheDocument();
    expect(keysToggle()).toBeNull();
  });

  it('takes the keys away once the group turns out to be public', async () => {
    const view = show({ isPrivate: null });
    await screen.findByRole('button', { name: 'group:admin_space.create_gsk' });

    view.rerender(false);

    expect(screen.getByText(NOTE)).toBeInTheDocument();
    expect(keyButtons()).toEqual([null, null]);
  });

  it("still tells a public group's non-admins the space is for admins", () => {
    show({ isPrivate: false, isAdmin: false });

    expect(
      screen.getByText('core:message.generic.space_for_admins')
    ).toBeInTheDocument();
    expect(screen.queryByText(NOTE)).not.toBeInTheDocument();
    expect(keysToggle()).toBeNull();
  });
});
