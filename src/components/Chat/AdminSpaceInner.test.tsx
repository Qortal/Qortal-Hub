import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Button, Dialog } from '@mui/material';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  admins: vi.fn(),
  latest: vi.fn(),
  all: vi.fn(),
  decrypt: vi.fn(),
  decode: vi.fn(),
  fee: vi.fn(),
  show: vi.fn(),
  pause: vi.fn(),
  resume: vi.fn(),
  send: vi.fn(),
  publish: vi.fn(),
  fetch: vi.fn(),
  t: (key: string) => key,
}));
vi.mock('../../App', async () => ({
  QORTAL_APP_CONTEXT: (await import('react')).createContext(null),
  getBaseApiReact: () => 'https://core.test',
  getArbitrarySearchSimpleEndpointReact: () =>
    '/arbitrary/resources/searchsimple',
  pauseAllQueues: mocks.pause,
  resumeAllQueues: mocks.resume,
}));
vi.mock('../Group/groupApi', () => ({
  getGroupAdmins: mocks.admins,
  getPublishesFromAdmins: mocks.latest,
  getAllPublishesFromAdmins: mocks.all,
}));
vi.mock('../Group/groupKeyPublish', () => ({
  publishGroupKeyUpdate: mocks.publish,
  groupKeyPublishFailureKey: (code: string) => `failure:${code}`,
}));
vi.mock('../Group/groupDataPublishes', () => ({
  decryptResource: mocks.decrypt,
}));
vi.mock('../../background/background', () => ({ getFee: mocks.fee }));
vi.mock('../../encryption/encryption', () => ({
  uint8ArrayToObject: mocks.decode,
}));
vi.mock('../../qdn/encryption/group-encryption', () => ({
  base64ToUint8Array: () => new Uint8Array(),
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: mocks.t }) }));

import { QORTAL_APP_CONTEXT } from '../../App';
import { infoSnackGlobalAtom, txListAtom } from '../../atoms/global';
import {
  AdminSpaceInner,
  getPublishesFromAdminsAdminSpace,
} from './AdminSpaceInner';
import { noAdminNames } from '../Group/adminKeyFiles';
import { useAdminPopoverDismiss } from './useAdminPopoverDismiss';
import { useModal } from '../../hooks/useModal';

const admins = [{ name: 'Alice+', address: 'admin-address' }];
const history = { '1': { messageKey: 'test-message-key' } };
const publish = {
  name: 'Alice+',
  identifier: 'symmetric-qchat-group-42',
  created: 1,
};

function SecurityPopover({ children }) {
  const [open, setOpen] = useState(true);
  const panelRef = useRef<HTMLDivElement>(null);
  const close = useCallback(() => setOpen(false), []);
  const modal = useModal();
  useEffect(() => {
    mocks.show.mockImplementation(modal.show);
  }, [modal.show]);
  useAdminPopoverDismiss({
    open,
    anchor: null,
    panelRef,
    onClose: close,
  });
  return (
    <>
      {open && <div ref={panelRef}>{children}</div>}
      <Dialog open={modal.isShow} onClose={modal.onCancel}>
        <Button onClick={() => modal.onOk(undefined)}>Accept fee</Button>
        <Button onClick={modal.onCancel}>Decline fee</Button>
      </Dialog>
    </>
  );
}

function setup({
  owner = false,
  group = 42,
  adminList = admins,
  popover = false,
} = {}) {
  const store = createStore();
  const view = (groupId: number, nextAdmins = adminList, nextOwner = owner) => (
    <Provider store={store}>
      <QORTAL_APP_CONTEXT.Provider value={{ show: mocks.show } as any}>
        {popover ? (
          <SecurityPopover>
            <AdminSpaceInner
              selectedGroup={groupId}
              adminsWithNames={nextAdmins}
              isOwner={nextOwner}
              compact
            />
          </SecurityPopover>
        ) : (
          <AdminSpaceInner
            key={groupId}
            selectedGroup={groupId}
            adminsWithNames={nextAdmins}
            isOwner={nextOwner}
            compact
          />
        )}
      </QORTAL_APP_CONTEXT.Provider>
    </Provider>
  );
  const result = render(view(group));
  return {
    ...result,
    store,
    switchGroup: (next: number) => result.rerender(view(next)),
    switchAdmins: (next: typeof admins) => result.rerender(view(group, next)),
    switchOwner: (next: boolean) =>
      result.rerender(view(group, adminList, next)),
  };
}
async function createGroupKey() {
  const button = await screen.findByRole('button', {
    name: 'group:admin_space.create_gsk',
  });
  await waitFor(() => expect(button).toBeEnabled());
  fireEvent.click(button);
  expect(
    screen.queryByText('auth:message.generic.select_publish_to_update_from')
  ).not.toBeInTheDocument();
  fireEvent.click(
    within(screen.getByRole('dialog')).getByRole('button', {
      name: 'core:action.confirm',
    })
  );
}
async function publishExisting() {
  const button = await screen.findByRole('button', {
    name: 'group:admin_space.publish_gsk',
  });
  await waitFor(() => expect(button).toBeEnabled());
  fireEvent.click(button);
  // No list of publishes to pick from: the merged list is the base.
  expect(
    screen.queryByText('auth:message.generic.select_publish_to_update_from')
  ).not.toBeInTheDocument();
  fireEvent.click(
    within(screen.getByRole('dialog')).getByRole('button', {
      name: 'core:action.confirm',
    })
  );
  await waitFor(() => expect(mocks.resume).toHaveBeenCalledOnce());
}
const published = (scope: 'g' | 'a') => ({
  ok: true,
  account: 'QselfAddress',
  groupId: 42,
  scope,
  keyNumber: 2,
  fingerprint: '0011223344556677',
  memberCount: 3,
  first: false,
  response: { signature: 'key-publication' },
  notice: { ok: true },
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.admins
    .mockReset()
    .mockResolvedValue({ names: [], addresses: [], both: [] });
  mocks.latest.mockReset().mockResolvedValue(false);
  mocks.all.mockReset().mockResolvedValue([]);
  mocks.decrypt.mockReset().mockResolvedValue({ data: 'encrypted-history' });
  mocks.decode.mockReset().mockReturnValue(history);
  mocks.fee.mockReset().mockResolvedValue({ fee: 0.01 });
  mocks.show.mockReset().mockResolvedValue(undefined);
  mocks.send.mockReset().mockResolvedValue({ signature: 'key-publication' });
  mocks.publish
    .mockReset()
    .mockImplementation(async ({ scope }) => published(scope));
  mocks.fetch.mockReset().mockImplementation(async () => ({
    ok: true,
    json: async () => [],
    text: async () => 'encrypted-key',
  }));
  vi.stubGlobal('fetch', mocks.fetch);
  vi.stubGlobal('sendMessage', mocks.send);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('Security panel key publishing', () => {
  it.each(['group', 'admin', 'republish'])(
    'keeps the security panel mounted through %s key confirmation and fee approval',
    async (keyType) => {
      const user = userEvent.setup();
      if (keyType === 'republish') mocks.latest.mockResolvedValue(publish);
      const { store } = setup({ popover: true });
      const create = await screen.findByRole('button', {
        name:
          keyType === 'republish'
            ? 'group:admin_space.publish_gsk'
            : `group:admin_space.create_${keyType === 'group' ? 'gsk' : 'ask'}`,
      });
      await waitFor(() => expect(create).toBeEnabled());
      await user.click(create);
      if (keyType !== 'admin') {
        await user.click(
          screen.getByRole('button', { name: 'core:action.confirm' })
        );
      }
      await user.click(
        await screen.findByRole('button', { name: 'Accept fee' })
      );
      await waitFor(() => expect(mocks.publish).toHaveBeenCalledOnce());
      expect(mocks.publish).toHaveBeenCalledWith({
        groupId: 42,
        scope: keyType === 'admin' ? 'a' : 'g',
      });
      expect(store.get(txListAtom)).toEqual([
        expect.objectContaining({
          keyType: keyType === 'admin' ? 'admin' : 'group',
          groupId: 42,
          signature: 'key-publication',
        }),
      ]);
      expect(store.get(infoSnackGlobalAtom)?.type).toBe('success');
      expect(mocks.resume).toHaveBeenCalledOnce();
      expect(create).toBeInTheDocument();
      await user.click(document.body);
      expect(create).not.toBeInTheDocument();
    }
  );

  it('dismissing the fee dialog keeps the security panel mounted without publishing', async () => {
    const user = userEvent.setup();
    const { store } = setup({ popover: true });
    const create = await screen.findByRole('button', {
      name: 'group:admin_space.create_ask',
    });
    await waitFor(() => expect(create).toBeEnabled());
    await user.click(create);
    const decline = await screen.findByRole('button', { name: 'Decline fee' });
    await user.click(
      decline.closest('.MuiDialog-root').querySelector('.MuiBackdrop-root')
    );
    await waitFor(() => expect(create).toBeEnabled());
    expect(create).toBeInTheDocument();
    expect(mocks.publish).not.toHaveBeenCalled();
    expect(mocks.pause).not.toHaveBeenCalled();
    expect(store.get(infoSnackGlobalAtom)).toBeNull();
  });

  it('does not publish to an outdated admin list after confirmation', async () => {
    let approve: () => void;
    mocks.show.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          approve = resolve;
        })
    );
    const { switchAdmins } = setup();
    await createGroupKey();
    await waitFor(() => expect(mocks.show).toHaveBeenCalledOnce());
    switchAdmins([{ name: 'Bob', address: 'new-admin-address' }]);
    await act(async () => approve());
    await waitFor(() =>
      expect(
        screen.getByRole('button', { name: 'group:admin_space.create_gsk' })
      ).toBeEnabled()
    );
    expect(mocks.publish).not.toHaveBeenCalled();
    expect(mocks.pause).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    'lets any admin publish a new key, whoever owns the group (owner=%s)',
    async (owner) => {
      mocks.latest.mockResolvedValue(publish);
      const { switchOwner } = setup({ owner });
      await screen.findByRole('button', {
        name: 'group:admin_space.publish_gsk',
      });
      // Ownership changing meanwhile changes nothing.
      switchOwner(!owner);
      await publishExisting();
      expect(
        screen.queryByText('group:admin_space.publish_gsk_confirm')
      ).toBeInTheDocument();
      // Every publish adds a key: there is no choice to leave it out.
      expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
      expect(mocks.publish).toHaveBeenCalledWith({ groupId: 42, scope: 'g' });
      // The window's word about ownership goes nowhere.
      expect(JSON.stringify(mocks.publish.mock.calls)).not.toContain('isOwner');
      expect(mocks.send).not.toHaveBeenCalled();
    }
  );

  it('does not search all publishers or allow creation while admin identity is unavailable', async () => {
    const { store } = setup({ adminList: [] });
    await waitFor(() =>
      expect(
        screen.getAllByRole('button', { name: 'core:retry' })
      ).toHaveLength(2)
    );
    expect(mocks.admins).toHaveBeenCalledWith(42);
    expect(mocks.latest).not.toHaveBeenCalled();
    expect(mocks.fetch).not.toHaveBeenCalled();
    expect(store.get(infoSnackGlobalAtom)?.message).toBe(
      'core:message.error.network_generic'
    );
    expect(
      screen.getByRole('button', { name: 'group:admin_space.publish_gsk' })
    ).toBeDisabled();
    expect(
      screen.getByRole('button', { name: 'group:admin_space.create_ask' })
    ).toBeDisabled();
  });

  it('says no admin has a registered name, without searching, when Core lists admins without names', async () => {
    mocks.admins.mockResolvedValue({
      names: [],
      addresses: ['admin-address'],
      both: [],
    });
    mocks.latest.mockImplementation(async (names: string[]) =>
      names.length ? false : noAdminNames()
    );
    const { store } = setup({ adminList: [] });
    await waitFor(() =>
      expect(
        screen.getAllByRole('button', { name: 'core:retry' })
      ).toHaveLength(2)
    );
    expect(mocks.latest).toHaveBeenCalledWith([], 42);
    expect(mocks.fetch).not.toHaveBeenCalled();
    expect(store.get(infoSnackGlobalAtom)).toMatchObject({
      type: 'error',
      message: 'group:message.error.no_admin_names',
    });
    expect(
      screen.getByRole('button', { name: 'group:admin_space.publish_gsk' })
    ).toBeDisabled();
    expect(
      screen.getByRole('button', { name: 'group:admin_space.create_ask' })
    ).toBeDisabled();
    expect(mocks.publish).not.toHaveBeenCalled();
  });

  it('waits for the admin list passed in when Core lists admins with names, and searches once it arrives', async () => {
    mocks.admins.mockResolvedValue({
      names: ['Alice+'],
      addresses: ['admin-address'],
      both: admins,
    });
    mocks.latest.mockResolvedValue(publish);
    const { store, switchAdmins } = setup({ adminList: [] });
    await waitFor(() =>
      expect(
        screen.getAllByRole('button', { name: 'core:retry' })
      ).toHaveLength(2)
    );
    expect(mocks.latest).not.toHaveBeenCalled();
    expect(mocks.fetch).not.toHaveBeenCalled();
    expect(store.get(infoSnackGlobalAtom)?.message).toBe(
      'core:message.error.network_generic'
    );
    expect(
      screen.getByRole('button', { name: 'group:admin_space.publish_gsk' })
    ).toBeDisabled();
    expect(
      screen.getByRole('button', { name: 'group:admin_space.create_ask' })
    ).toBeDisabled();

    switchAdmins(admins);
    const button = await screen.findByRole('button', {
      name: 'group:admin_space.publish_gsk',
    });
    await waitFor(() => expect(button).toBeEnabled());
    expect(mocks.latest).toHaveBeenCalledWith(['Alice+'], 42);
    const search = mocks.fetch.mock.calls
      .map(([url]) => new URL(url))
      .find((url) => url.searchParams.has('identifier'));
    expect(search.searchParams.getAll('name')).toEqual(['Alice+']);
    expect(search.searchParams.get('identifier')).toBe(
      'admins-symmetric-qchat-group-42'
    );
    await waitFor(() =>
      expect(
        screen.getByRole('button', { name: 'group:admin_space.create_ask' })
      ).toBeEnabled()
    );
    expect(mocks.publish).not.toHaveBeenCalled();
  });

  it("publishes a new admin key through the shared action, sealed by it for Core's admins", async () => {
    const adminPublish = {
      ...publish,
      identifier: 'admins-symmetric-qchat-group-42',
    };
    mocks.fetch.mockImplementation(async () => ({
      ok: true,
      json: async () => [adminPublish],
      text: async () => 'encrypted-key',
    }));
    setup();
    const button = await screen.findByRole('button', {
      name: 'group:admin_space.publish_ask',
    });
    await waitFor(() => expect(button).toBeEnabled());
    fireEvent.click(button);
    await waitFor(() =>
      expect(mocks.publish).toHaveBeenCalledWith({ groupId: 42, scope: 'a' })
    );
    // No admin list of the window's own goes with it.
    expect(mocks.send).not.toHaveBeenCalled();
    expect(mocks.resume).toHaveBeenCalledOnce();
  });

  it('blocks admin-key creation if an existing admin key cannot be decrypted', async () => {
    const adminPublish = {
      ...publish,
      identifier: 'admins-symmetric-qchat-group-42',
    };
    mocks.fetch.mockImplementation(async () => ({
      ok: true,
      json: async () => [adminPublish],
      text: async () => 'encrypted-key',
    }));
    mocks.decrypt.mockRejectedValue(new Error('decryption failed'));
    setup();
    await screen.findByRole('button', { name: 'core:retry' });
    expect(
      screen.getByRole('button', { name: 'group:admin_space.create_ask' })
    ).toBeDisabled();
    expect(mocks.publish).not.toHaveBeenCalled();
  });

  it('creates the first group key after confirmation through the shared action', async () => {
    const { store } = setup();
    await createGroupKey();
    await waitFor(() =>
      expect(mocks.publish).toHaveBeenCalledWith({ groupId: 42, scope: 'g' })
    );
    expect(
      screen.queryByText('group:admin_space.create_gsk_confirm')
    ).toBeInTheDocument();
    expect(mocks.show).toHaveBeenCalledWith(
      expect.objectContaining({ publishFee: '0.01 QORT' })
    );
    expect(mocks.pause).toHaveBeenCalledOnce();
    expect(mocks.resume).toHaveBeenCalledOnce();
    expect(store.get(txListAtom)[0]).toMatchObject({
      groupId: 42,
      signature: 'key-publication',
      keyType: 'group',
    });
    await waitFor(() =>
      expect(
        screen.getByRole('button', { name: 'group:admin_space.create_gsk' })
      ).toBeDisabled()
    );
  });

  it('blocks creation when the key lookup fails, and allows retrying it', async () => {
    mocks.latest
      .mockRejectedValueOnce(new Error('lookup failed'))
      .mockResolvedValue(false);
    const { store } = setup();
    fireEvent.click(await screen.findByRole('button', { name: 'core:retry' }));
    await waitFor(() =>
      expect(
        screen.getByRole('button', { name: 'group:admin_space.create_gsk' })
      ).toBeEnabled()
    );
    expect(mocks.publish).not.toHaveBeenCalled();
    expect(store.get(infoSnackGlobalAtom)).toMatchObject({
      type: 'error',
      message: 'lookup failed',
    });
  });

  it.each(['check_failed', 'not_covered', 'publish_failed'])(
    'says why a %s publish did not happen, restores queues and records no key',
    async (code) => {
      mocks.latest.mockResolvedValue(publish);
      mocks.publish.mockResolvedValue({ ok: false, code });
      const { store } = setup();
      await publishExisting();
      expect(store.get(txListAtom)).toHaveLength(0);
      expect(store.get(infoSnackGlobalAtom)).toMatchObject({
        type: 'error',
        message: `failure:${code}`,
      });
    }
  );

  it("shows the node's own reason when the publish itself failed", async () => {
    mocks.latest.mockResolvedValue(publish);
    mocks.publish.mockResolvedValue({
      ok: false,
      code: 'publish_failed',
      message: 'publish failed',
    });
    const { store } = setup();
    await publishExisting();
    expect(store.get(txListAtom)).toHaveLength(0);
    expect(store.get(infoSnackGlobalAtom)).toMatchObject({
      type: 'error',
      message: 'publish failed',
    });
  });

  it('prevents duplicate confirmation while the fee dialog is pending', async () => {
    let approve: () => void;
    mocks.show.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          approve = resolve;
        })
    );
    setup();
    await createGroupKey();
    await waitFor(() => expect(mocks.show).toHaveBeenCalledOnce());
    fireEvent.click(
      within(screen.getByRole('dialog')).getByRole('button', {
        name: 'core:action.confirm',
      })
    );
    await act(async () => approve());
    await waitFor(() => expect(mocks.publish).toHaveBeenCalledOnce());
    expect(mocks.fee).toHaveBeenCalledOnce();
  });

  it('cancelling fee confirmation neither publishes nor pauses queues', async () => {
    mocks.show.mockRejectedValue(new Error('cancelled'));
    const { store } = setup();
    await createGroupKey();
    await waitFor(() => expect(mocks.show).toHaveBeenCalledOnce());
    expect(mocks.publish).not.toHaveBeenCalled();
    expect(mocks.pause).not.toHaveBeenCalled();
    expect(mocks.resume).not.toHaveBeenCalled();
    expect(store.get(txListAtom)).toHaveLength(0);
  });

  it('does not publish into the previously selected group after switching groups during confirmation', async () => {
    let approve: () => void;
    mocks.show.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          approve = resolve;
        })
    );
    const { switchGroup } = setup();
    await createGroupKey();
    await waitFor(() => expect(mocks.show).toHaveBeenCalledOnce());
    switchGroup(43);
    await act(async () => approve());
    await waitFor(() =>
      expect(
        screen.getByRole('button', { name: 'group:admin_space.create_gsk' })
      ).toBeEnabled()
    );
    expect(mocks.publish).not.toHaveBeenCalled();
  });

  it('creates the first admin key through the shared action', async () => {
    const { store } = setup();
    const button = await screen.findByRole('button', {
      name: 'group:admin_space.create_ask',
    });
    await waitFor(() => expect(button).toBeEnabled());
    fireEvent.click(button);
    await waitFor(() =>
      expect(mocks.publish).toHaveBeenCalledWith({ groupId: 42, scope: 'a' })
    );
    expect(mocks.fetch).toHaveBeenCalledWith(
      expect.stringContaining('name=Alice%2B')
    );
    expect(store.get(txListAtom)[0]).toMatchObject({
      keyType: 'admin',
      groupId: 42,
    });
    expect(mocks.resume).toHaveBeenCalledOnce();
  });
});

describe('the full-size panel', () => {
  it('names the keys in plain words, never as the only key chat uses', async () => {
    mocks.latest.mockResolvedValue(publish);
    render(
      <Provider store={createStore()}>
        <QORTAL_APP_CONTEXT.Provider value={{ show: mocks.show } as any}>
          <AdminSpaceInner
            selectedGroup={42}
            adminsWithNames={admins}
            isOwner={false}
          />
        </QORTAL_APP_CONTEXT.Provider>
      </Provider>
    );
    expect(
      await screen.findByText('group:admin_space.gsk_description')
    ).toBeInTheDocument();
    expect(
      screen.getByText('group:admin_space.ask_description')
    ).toBeInTheDocument();
    expect(
      await screen.findByRole('button', {
        name: 'group:admin_space.publish_gsk',
      })
    ).toBeInTheDocument();
    expect(screen.queryByText('auth:tips.key_encrypt_group')).toBeNull();
    expect(screen.queryByText('auth:tips.key_encrypt_admin')).toBeNull();
  });
});

describe('admin key file search', () => {
  const adminFile = (name: string, created: number) => ({
    name,
    identifier: 'admins-symmetric-qchat-group-42',
    created,
  });

  it.each([[[]], [['']], [undefined]])(
    'makes no request and answers no_admin_names for %j',
    async (names) => {
      await expect(
        getPublishesFromAdminsAdminSpace(names, 42)
      ).resolves.toEqual(noAdminNames());
      expect(mocks.fetch).not.toHaveBeenCalled();
    }
  );

  it('drops a newer file from a name outside the admin list', async () => {
    mocks.fetch.mockResolvedValue({
      ok: true,
      json: async () => [adminFile('Publisher', 30), adminFile('Alice+', 10)],
    });
    await expect(
      getPublishesFromAdminsAdminSpace(['Alice+'], 42)
    ).resolves.toEqual(adminFile('Alice+', 10));
    mocks.fetch.mockResolvedValue({
      ok: true,
      json: async () => [adminFile('Publisher', 30)],
    });
    await expect(
      getPublishesFromAdminsAdminSpace(['Alice+'], 42)
    ).resolves.toBe(false);
  });

  it('searches the admin names exactly, and drops a name that only starts with one', async () => {
    mocks.fetch.mockResolvedValue({
      ok: true,
      json: async () => [
        adminFile('Alice+ Smith', 40),
        adminFile('Alice+2', 30),
        adminFile('Alice+', 10),
      ],
    });
    await expect(
      getPublishesFromAdminsAdminSpace(['Alice+'], 42)
    ).resolves.toEqual(adminFile('Alice+', 10));
    const search = new URL(mocks.fetch.mock.calls[0][0]);
    expect(search.searchParams.getAll('name')).toEqual(['Alice+']);
    expect(search.searchParams.get('identifier')).toBe(
      'admins-symmetric-qchat-group-42'
    );
    // With prefix=true QDN matches names and identifiers by their start.
    expect(search.searchParams.has('prefix')).toBe(false);
  });

  it('rejects an answer that is not a list', async () => {
    mocks.fetch.mockResolvedValue({
      ok: true,
      json: async () => ({ error: 1101 }),
    });
    await expect(
      getPublishesFromAdminsAdminSpace(['Alice+'], 42)
    ).rejects.toThrow();
  });
});
