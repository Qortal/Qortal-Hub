import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { createStore, Provider } from 'jotai';

const mocks = vi.hoisted(() => ({
  fee: vi.fn(),
  show: vi.fn(),
  pause: vi.fn(),
  resume: vi.fn(),
  publish: vi.fn(),
}));
vi.mock('../../App', async () => ({
  QORTAL_APP_CONTEXT: (await import('react')).createContext(null),
  pauseAllQueues: mocks.pause,
  resumeAllQueues: mocks.resume,
}));
vi.mock('../../background/background.ts', () => ({ getFee: mocks.fee }));
vi.mock('./groupKeyPublish', () => ({
  publishGroupKeyUpdate: mocks.publish,
  groupKeyPublishFailureKey: (code: string) => `failure:${code}`,
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (
      key: string,
      options?: { fee?: string; groupFee?: string; adminFee?: string }
    ) =>
      options?.groupFee
        ? `${key}:${options.groupFee}+${options.adminFee}`
        : options?.fee
          ? `${key}:${options.fee}`
          : key,
  }),
}));

import { QORTAL_APP_CONTEXT } from '../../App';
import {
  infoSnackGlobalAtom,
  txListAtom,
  userInfoAtom,
} from '../../atoms/global';
import { groupE2eKeyStatesAtom } from '../../atoms/groupE2eKeys';
import type { GroupKeyStateInfo } from './groupE2eKeyLoader';
import {
  GroupKeyPublishButton,
  type GroupKeyPublishButtonProps,
} from './GroupKeyPublishButton';

// "Turn on encryption" also makes the admin key, in the same click, when the
// group has no admin key file, so the admin key's first publish never shows
// when admins first write to admins only (docs/qchat-encryption.md, "Admins
// only"). Nothing extra where an admin key file exists.
const ACCOUNT = 'Qme';
const NO_KEY: GroupKeyStateInfo = { state: 'no_key', marked: false };

const view = (
  adminKey: GroupKeyStateInfo | undefined,
  props: Partial<GroupKeyPublishButtonProps> = {}
) => {
  const store = createStore();
  store.set(userInfoAtom, { address: ACCOUNT } as never);
  store.set(groupE2eKeyStatesAtom, {
    account: ACCOUNT,
    states: { '5': { g: NO_KEY, ...(adminKey ? { a: adminKey } : {}) } },
  });
  render(
    <Provider store={store}>
      <QORTAL_APP_CONTEXT.Provider value={{ show: mocks.show } as any}>
        <GroupKeyPublishButton
          groupId={5}
          scope="g"
          kind="turn_on"
          {...props}
        />
      </QORTAL_APP_CONTEXT.Provider>
    </Provider>
  );
  return store;
};

const published = (scope: 'g' | 'a') => ({
  ok: true,
  account: ACCOUNT,
  groupId: 5,
  scope,
  keyNumber: 1,
  fingerprint: scope === 'a' ? 'aaaaaaaaaaaaaaaa' : '0011223344556677',
  memberCount: 2,
  first: true,
  response: { signature: `TX-${scope}` },
  notice: { ok: true },
});

beforeEach(() => {
  mocks.fee.mockReset().mockResolvedValue({ fee: '0.01000000' });
  mocks.show.mockReset().mockResolvedValue(undefined);
  mocks.pause.mockReset();
  mocks.resume.mockReset();
  mocks.publish
    .mockReset()
    .mockImplementation(async ({ scope }) => published(scope));
});

afterEach(() => cleanup());

describe('"Turn on encryption" and the admin key', () => {
  it.each([
    ['none was found', NO_KEY],
    [
      "the group's search found no file",
      { state: 'error', errorReason: 'no_file', marked: true } as const,
    ],
  ])(
    'makes both keys in one click, both fees on the button, when %s',
    async (_, adminKey) => {
      const onPublished = vi.fn();
      const store = view(adminKey, { onPublished });
      fireEvent.click(
        await screen.findByRole('button', {
          name: 'group:key_publish.turn_on_with_admin_key_fee:0.01+0.01',
        })
      );
      await waitFor(() => expect(onPublished).toHaveBeenCalled());
      expect(mocks.publish.mock.calls).toEqual([
        [{ groupId: 5, scope: 'g' }],
        [{ groupId: 5, scope: 'a', firstOnly: true }],
      ]);
      expect(mocks.show).not.toHaveBeenCalled();
      expect(mocks.pause).toHaveBeenCalledOnce();
      expect(mocks.resume).toHaveBeenCalledOnce();
      expect(
        store.get(txListAtom).map((item: any) => [item.keyType, item.signature])
      ).toEqual([
        ['admin', 'TX-a'],
        ['group', 'TX-g'],
      ]);
      expect(store.get(infoSnackGlobalAtom)).toMatchObject({
        type: 'success',
      });
      expect(onPublished).toHaveBeenCalledWith({
        keyNumber: 1,
        fingerprint: '0011223344556677',
      });
    }
  );

  it.each([
    ['an admin key file exists', { state: 'covered', marked: true } as const],
    [
      'an admin key file leaves this admin out',
      { state: 'not_covered', marked: true } as const,
    ],
    [
      "the admin key couldn't be checked",
      { state: 'error', errorReason: 'network', marked: null } as const,
    ],
    [
      'the admin key is still loading',
      { state: 'loading', marked: null } as const,
    ],
    ['no admin key state is known', undefined],
  ])('makes the group key alone when %s', async (_, adminKey) => {
    const onPublished = vi.fn();
    const store = view(adminKey, { onPublished });
    fireEvent.click(
      await screen.findByRole('button', {
        name: 'group:key_publish.turn_on_fee:0.01',
      })
    );
    await waitFor(() => expect(onPublished).toHaveBeenCalled());
    expect(mocks.publish.mock.calls).toEqual([[{ groupId: 5, scope: 'g' }]]);
    expect(store.get(txListAtom)).toHaveLength(1);
  });

  it('adds nothing to the other key buttons', async () => {
    for (const props of [
      { kind: 'update', scope: 'g' },
      { kind: 'create_admin_key', scope: 'a' },
    ] as const) {
      const onPublished = vi.fn();
      view(NO_KEY, { ...props, onPublished });
      fireEvent.click(await screen.findByRole('button'));
      await waitFor(() => expect(onPublished).toHaveBeenCalled());
      expect(mocks.publish).toHaveBeenCalledOnce();
      cleanup();
      mocks.publish.mockClear();
    }
  });

  it('says nothing more when an admin key file turned up meanwhile', async () => {
    mocks.publish.mockImplementation(async ({ scope }) =>
      scope === 'a' ? { ok: false, code: 'key_exists' } : published('g')
    );
    const store = view(NO_KEY);
    fireEvent.click(
      await screen.findByRole('button', {
        name: 'group:key_publish.turn_on_with_admin_key_fee:0.01+0.01',
      })
    );
    await waitFor(() => expect(mocks.publish).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(store.get(infoSnackGlobalAtom)).toMatchObject({ type: 'success' })
    );
    expect(store.get(txListAtom)).toHaveLength(1);
  });

  it('says the admin key was not made when its publish failed, the group key kept', async () => {
    mocks.publish.mockImplementation(async ({ scope }) =>
      scope === 'a' ? { ok: false, code: 'check_failed' } : published('g')
    );
    const store = view(NO_KEY);
    fireEvent.click(
      await screen.findByRole('button', {
        name: 'group:key_publish.turn_on_with_admin_key_fee:0.01+0.01',
      })
    );
    await waitFor(() =>
      expect(store.get(infoSnackGlobalAtom)).toMatchObject({
        type: 'error',
        message: 'group:key_publish.admin_key_failed',
      })
    );
    expect(store.get(txListAtom).map((item: any) => item.keyType)).toEqual([
      'group',
    ]);
  });

  it('makes no admin key when the group key failed', async () => {
    mocks.publish.mockImplementation(async () => ({
      ok: false,
      code: 'check_failed',
    }));
    const store = view(NO_KEY);
    fireEvent.click(
      await screen.findByRole('button', {
        name: 'group:key_publish.turn_on_with_admin_key_fee:0.01+0.01',
      })
    );
    await waitFor(() =>
      expect(store.get(infoSnackGlobalAtom)).toMatchObject({ type: 'error' })
    );
    expect(mocks.publish).toHaveBeenCalledOnce();
  });

  it('asks with both fees when the fee could not be read first', async () => {
    mocks.fee
      .mockRejectedValueOnce(new Error('no fee'))
      .mockResolvedValue({ fee: '0.01000000' });
    view(NO_KEY);
    fireEvent.click(
      await screen.findByRole('button', {
        name: 'group:key_publish.turn_on',
      })
    );
    await waitFor(() => expect(mocks.publish).toHaveBeenCalledTimes(2));
    expect(mocks.show).toHaveBeenCalledWith(
      expect.objectContaining({ publishFee: '0.01000000 + 0.01000000 QORT' })
    );
  });

  it('says why there are two fees', async () => {
    view(NO_KEY);
    const button = await screen.findByRole('button', {
      name: 'group:key_publish.turn_on_with_admin_key_fee:0.01+0.01',
    });
    fireEvent.mouseOver(button);
    expect(
      await screen.findByText('group:key_publish.turn_on_with_admin_key_hint')
    ).toBeTruthy();
  });
});
