import { createElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { createStore, Provider } from 'jotai';

const { load } = vi.hoisted(() => ({ load: vi.fn() }));
vi.mock('./groupKeyUnionLoader', () => ({ loadGroupKeyUnion: load }));

import {
  bytesToBase64,
  keyFingerprint,
} from '../../../electron/src/reticulum-e2e';
import { groupE2eKeyStatesAtom } from '../../atoms/groupE2eKeys';
import { executeEvent } from '../../utils/events';
import {
  GROUP_KEY_NOTICE_EVENT,
  useGroupE2eKeyLoader,
} from './useGroupE2eKeyLoader';

const keyBytes = (fill: number) => new Uint8Array(32).fill(fill);
const okResult = (groupId: number, scope: 'g' | 'a', fill: number) => ({
  status: 'ok',
  groupId,
  scope,
  collisions: [],
  entries: [
    {
      keyNumber: 1,
      fingerprint: keyFingerprint(keyBytes(fill)),
      entry: { messageKey: bytesToBase64(keyBytes(fill)) },
      publisher: 'Admin One',
      publishedAt: 1,
    },
  ],
});

type Chat = {
  setE2eKeys: ReturnType<typeof vi.fn>;
  onKeysNeeded: ReturnType<typeof vi.fn>;
  getE2eGroups: ReturnType<typeof vi.fn>;
  markE2eGroup: ReturnType<typeof vi.fn>;
  onReadinessChanged: ReturnType<typeof vi.fn>;
};
let chat: Chat;
let keysNeeded: ((need: unknown) => void) | null;
let mainReady: ((status: unknown) => void) | null;

const settle = () =>
  act(async () => {
    for (let i = 0; i < 20; i++) await Promise.resolve();
  });

beforeEach(() => {
  keysNeeded = null;
  mainReady = null;
  chat = {
    setE2eKeys: vi.fn(async () => ({ success: true })),
    onKeysNeeded: vi.fn((cb) => {
      keysNeeded = cb;
      return () => {
        keysNeeded = null;
      };
    }),
    getE2eGroups: vi.fn(async () => ({ success: true, groupIds: [] })),
    markE2eGroup: vi.fn(async () => ({ success: true })),
    onReadinessChanged: vi.fn((cb) => {
      mainReady = cb;
      return () => {
        mainReady = null;
      };
    }),
  };
  (window as unknown as { reticulumChat: unknown }).reticulumChat = chat;
  load
    .mockReset()
    .mockImplementation(async (groupId: number, scope: 'g' | 'a') =>
      okResult(groupId, scope, groupId)
    );
});

afterEach(() => {
  delete (window as unknown as { reticulumChat?: unknown }).reticulumChat;
});

const renderLoader = (props: {
  account: string;
  groups: { groupId: number; isAdmin: boolean }[];
  locked: boolean;
}) => {
  const store = createStore();
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(Provider, { store }, children);
  const view = renderHook((p: typeof props) => useGroupE2eKeyLoader(p), {
    initialProps: props,
    wrapper,
  });
  return { ...view, store };
};

const sentAccounts = () =>
  chat.setE2eKeys.mock.calls.map(([input]) => input.account);

describe('the group key loader in the window', () => {
  it("hands main the keys of the account's private groups", async () => {
    const { store, unmount } = renderLoader({
      account: 'QaccountOne',
      groups: [{ groupId: 5, isAdmin: true }],
      locked: false,
    });
    await settle();
    expect(load.mock.calls.map(([id, scope]) => [id, scope])).toEqual([
      [5, 'g'],
      [5, 'a'],
    ]);
    expect(sentAccounts()).toEqual(['QaccountOne', 'QaccountOne']);
    expect(store.get(groupE2eKeyStatesAtom)).toMatchObject({
      account: 'QaccountOne',
      states: { '5': { g: { state: 'covered' }, a: { state: 'covered' } } },
    });
    unmount();
    // Gone with the window that ran it.
    expect(store.get(groupE2eKeyStatesAtom)).toEqual({
      account: '',
      states: {},
    });
  });

  it('drops a load of the previous account when another account signs in', async () => {
    let finish: (value: unknown) => void = () => undefined;
    load.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        })
    );
    const { rerender, store, unmount } = renderLoader({
      account: 'QaccountOne',
      groups: [{ groupId: 5, isAdmin: false }],
      locked: false,
    });
    await settle();
    rerender({
      account: 'QaccountTwo',
      groups: [{ groupId: 7, isAdmin: false }],
      locked: false,
    });
    await settle();
    finish(okResult(5, 'g', 5));
    await settle();
    expect(sentAccounts()).toEqual(['QaccountTwo']);
    expect(store.get(groupE2eKeyStatesAtom).account).toBe('QaccountTwo');
    expect(Object.keys(store.get(groupE2eKeyStatesAtom).states)).toEqual(['7']);
    unmount();
  });

  it('clears the states and loads nothing after sign-out', async () => {
    const { rerender, store, unmount } = renderLoader({
      account: 'QaccountOne',
      groups: [{ groupId: 5, isAdmin: false }],
      locked: false,
    });
    await settle();
    rerender({ account: '', groups: [], locked: false });
    await settle();
    expect(store.get(groupE2eKeyStatesAtom)).toEqual({
      account: '',
      states: {},
    });
    act(() => keysNeeded?.({ groupId: 5, scope: 'g', keyNumber: 9 }));
    await settle();
    expect(load).toHaveBeenCalledTimes(1);
    unmount();
  });

  it('loads nothing while locked, and again once unlocked', async () => {
    const { rerender, unmount } = renderLoader({
      account: 'QaccountOne',
      groups: [{ groupId: 5, isAdmin: false }],
      locked: true,
    });
    await settle();
    expect(load).not.toHaveBeenCalled();
    rerender({
      account: 'QaccountOne',
      groups: [{ groupId: 5, isAdmin: false }],
      locked: false,
    });
    await settle();
    expect(load).toHaveBeenCalledTimes(1);
    unmount();
  });

  it("loads again when main names a key it doesn't hold", async () => {
    const { unmount } = renderLoader({
      account: 'QaccountOne',
      groups: [{ groupId: 5, isAdmin: false }],
      locked: false,
    });
    await settle();
    act(() => keysNeeded?.({ groupId: 5, scope: 'g', keyNumber: 4 }));
    await settle();
    expect(load).toHaveBeenCalledTimes(2);
    unmount();
  });

  it('records the group and loads again on a key notice', async () => {
    const { unmount } = renderLoader({
      account: 'QaccountOne',
      groups: [{ groupId: 5, isAdmin: false }],
      locked: false,
    });
    await settle();
    act(() => executeEvent(GROUP_KEY_NOTICE_EVENT, { groupId: 5 }));
    await settle();
    expect(chat.markE2eGroup).toHaveBeenCalledWith(5, 'key_notice');
    expect(load).toHaveBeenCalledTimes(2);
    unmount();
    // Unmounted: a notice does nothing.
    act(() => executeEvent(GROUP_KEY_NOTICE_EVENT, { groupId: 5 }));
    await settle();
    expect(chat.markE2eGroup).toHaveBeenCalledTimes(1);
  });

  it('hands the keys over again when main starts again', async () => {
    const { unmount } = renderLoader({
      account: 'QaccountOne',
      groups: [{ groupId: 5, isAdmin: false }],
      locked: false,
    });
    await settle();
    chat.setE2eKeys.mockClear();
    act(() => mainReady?.({ state: 'ready' }));
    await settle();
    expect(chat.setE2eKeys).toHaveBeenCalledTimes(1);
    expect(load).toHaveBeenCalledTimes(1);
    unmount();
  });
});
