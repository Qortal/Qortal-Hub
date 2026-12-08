import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  act,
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
    t: (key: string, options?: { fee?: string }) =>
      options?.fee ? `${key}:${options.fee}` : key,
  }),
}));

import { QORTAL_APP_CONTEXT } from '../../App';
import { infoSnackGlobalAtom, txListAtom } from '../../atoms/global';
import {
  GroupKeyPublishButton,
  type GroupKeyPublishButtonProps,
} from './GroupKeyPublishButton';

const view = (props: Partial<GroupKeyPublishButtonProps> = {}) => {
  const store = createStore();
  render(
    <Provider store={store}>
      <QORTAL_APP_CONTEXT.Provider value={{ show: mocks.show } as any}>
        <GroupKeyPublishButton groupId={5} scope="g" kind="update" {...props} />
      </QORTAL_APP_CONTEXT.Provider>
    </Provider>
  );
  return store;
};

beforeEach(() => {
  mocks.fee.mockReset().mockResolvedValue({ fee: '0.01000000' });
  mocks.show.mockReset().mockResolvedValue(undefined);
  mocks.pause.mockReset();
  mocks.resume.mockReset();
  mocks.publish.mockReset().mockImplementation(async ({ scope }) => ({
    ok: true,
    account: 'Qme',
    groupId: 5,
    scope,
    keyNumber: 3,
    fingerprint: '0011223344556677',
    memberCount: 3,
    first: false,
    response: { signature: 'TX' },
    notice: { ok: true },
  }));
});

afterEach(() => cleanup());

describe('the one-click key publish', () => {
  it.each([
    ['turn_on', 'g', 'group:key_publish.turn_on_fee:0.01', 'g'],
    ['update', 'g', 'group:key_publish.update_group_key_fee:0.01', 'g'],
    ['update', 'a', 'group:key_publish.update_admin_key_fee:0.01', 'a'],
    [
      'create_admin_key',
      'a',
      'group:key_publish.create_admin_key_fee:0.01',
      'a',
    ],
    // Turning on is always the group key, creating always the admin key.
    ['turn_on', 'a', 'group:key_publish.turn_on_fee:0.01', 'g'],
    [
      'create_admin_key',
      'g',
      'group:key_publish.create_admin_key_fee:0.01',
      'a',
    ],
  ] as const)(
    '%s (%s) shows the fee and publishes %s',
    async (kind, scope, label, published) => {
      const onPublished = vi.fn();
      const store = view({ kind, scope, onPublished });
      fireEvent.click(await screen.findByRole('button', { name: label }));
      await waitFor(() =>
        expect(onPublished).toHaveBeenCalledWith({
          keyNumber: 3,
          fingerprint: '0011223344556677',
        })
      );
      expect(mocks.publish).toHaveBeenCalledWith({
        groupId: 5,
        scope: published,
      });
      // One click: no second confirmation once the fee is shown.
      expect(mocks.show).not.toHaveBeenCalled();
      expect(mocks.pause).toHaveBeenCalledOnce();
      expect(mocks.resume).toHaveBeenCalledOnce();
      expect(store.get(txListAtom)[0]).toMatchObject({
        type: 'created-common-secret',
        keyType: published === 'a' ? 'admin' : 'group',
        groupId: 5,
        signature: 'TX',
      });
      expect(store.get(infoSnackGlobalAtom)).toMatchObject({
        type: 'success',
      });
    }
  );

  it('asks for the fee first when it could not be read, with the label alone', async () => {
    mocks.fee
      .mockRejectedValueOnce(new Error('no fee'))
      .mockResolvedValue({ fee: '0.01000000' });
    view();
    const button = await screen.findByRole('button', {
      name: 'group:key_publish.update_group_key',
    });
    fireEvent.click(button);
    await waitFor(() => expect(mocks.publish).toHaveBeenCalled());
    expect(mocks.show).toHaveBeenCalledWith(
      expect.objectContaining({ publishFee: '0.01000000 QORT' })
    );
  });

  it('publishes nothing when that confirmation is declined', async () => {
    mocks.fee.mockRejectedValueOnce(new Error('no fee'));
    mocks.show.mockRejectedValue({ isCanceled: true });
    const store = view();
    fireEvent.click(
      await screen.findByRole('button', {
        name: 'group:key_publish.update_group_key',
      })
    );
    await waitFor(() => expect(mocks.show).toHaveBeenCalled());
    await act(async () => undefined);
    expect(mocks.publish).not.toHaveBeenCalled();
    expect(mocks.pause).not.toHaveBeenCalled();
    expect(store.get(infoSnackGlobalAtom)).toBeNull();
  });

  it.each([
    [{ ok: false, code: 'not_covered' }, 'failure:not_covered'],
    [
      { ok: false, code: 'publish_failed', message: 'node said no' },
      'node said no',
    ],
  ])('says why a publish did not happen (%j)', async (answer, message) => {
    mocks.publish.mockResolvedValue(answer);
    const onPublished = vi.fn();
    const store = view({ onPublished });
    fireEvent.click(
      await screen.findByRole('button', {
        name: 'group:key_publish.update_group_key_fee:0.01',
      })
    );
    await waitFor(() =>
      expect(store.get(infoSnackGlobalAtom)).toMatchObject({
        type: 'error',
        message,
      })
    );
    expect(store.get(txListAtom)).toHaveLength(0);
    expect(onPublished).not.toHaveBeenCalled();
    expect(mocks.resume).toHaveBeenCalledOnce();
  });

  it('publishes once for a double click, and not while disabled', async () => {
    let finish: (value: unknown) => void = () => undefined;
    mocks.publish.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        })
    );
    view();
    const button = await screen.findByRole('button', {
      name: 'group:key_publish.update_group_key_fee:0.01',
    });
    // Two clicks before the button can redraw itself as busy.
    act(() => {
      button.click();
      button.click();
    });
    await waitFor(() => expect(mocks.publish).toHaveBeenCalled());
    await act(async () => undefined);
    expect(mocks.publish).toHaveBeenCalledTimes(1);
    await act(async () => finish({ ok: false, code: 'check_failed' }));
    cleanup();
    view({ disabled: true });
    expect(
      await screen.findByRole('button', {
        name: 'group:key_publish.update_group_key_fee:0.01',
      })
    ).toBeDisabled();
  });
});
