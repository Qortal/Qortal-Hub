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
import {
  groupE2eKeyStatesAtom,
  groupKeyPromptHoldsAtom,
} from '../../atoms/groupE2eKeys';
import { GROUP_KEY_PUBLISHED_EVENT } from './groupKeyEvents';
import { executeEvent } from '../../utils/events';
import {
  GROUP_KEY_NOTICE_EVENT,
  GROUP_KEY_PROMPT_HOLD_MS,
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
      // Found by the search: a current admin's file.
      current: true,
    },
  ],
});

type Chat = {
  setE2eKeys: ReturnType<typeof vi.fn>;
  onKeysNeeded: ReturnType<typeof vi.fn>;
  getE2eGroups: ReturnType<typeof vi.fn>;
  markE2eGroup: ReturnType<typeof vi.fn>;
  onReadinessChanged: ReturnType<typeof vi.fn>;
  onGroupKeyNotice: ReturnType<typeof vi.fn>;
};
let chat: Chat;
let keysNeeded: ((need: unknown) => void) | null;
let mainReady: ((status: unknown) => void) | null;
let keyNotice: ((notice: unknown) => void) | null;

const settle = () =>
  act(async () => {
    for (let i = 0; i < 20; i++) await Promise.resolve();
  });

beforeEach(() => {
  keysNeeded = null;
  mainReady = null;
  keyNotice = null;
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
    onGroupKeyNotice: vi.fn((cb) => {
      keyNotice = cb;
      return () => {
        keyNotice = null;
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

describe('key notices and publishes in the window', () => {
  const notice = (over: Record<string, unknown> = {}) => ({
    groupId: 5,
    scope: 'g',
    keyNumber: 4,
    fingerprint: '0011223344556677',
    memberCount: 3,
    kind: 'n',
    signer: 'QadminTwo',
    receivedAt: 1,
    ...over,
  });

  it('a validated notice about a newer key loads the list and holds the prompt back', async () => {
    const { store, unmount } = renderLoader({
      account: 'QaccountOne',
      groups: [{ groupId: 5, isAdmin: true }],
      locked: false,
    });
    await settle();
    const before = load.mock.calls.length;
    const start = Date.now();
    act(() => keyNotice?.(notice()));
    await settle();
    expect(load.mock.calls.length).toBe(before + 1);
    expect(chat.markE2eGroup).toHaveBeenCalledWith(5, 'key_notice');
    const holds = store.get(groupKeyPromptHoldsAtom);
    expect(holds.account).toBe('QaccountOne');
    expect(holds.holds['5:g'].keyNumber).toBe(4);
    expect(holds.holds['5:g'].until).toBeGreaterThanOrEqual(
      start + GROUP_KEY_PROMPT_HOLD_MS
    );
    expect(store.get(groupE2eKeyStatesAtom).states['5'].g.awaitingKey).toEqual(
      expect.objectContaining({ keyNumber: 4 })
    );
    unmount();
    expect(keyNotice).toBeNull();
    expect(store.get(groupKeyPromptHoldsAtom)).toEqual({
      account: '',
      holds: {},
    });
  });

  it("doesn't hold the prompt for a notice about a key already held", async () => {
    const { store } = renderLoader({
      account: 'QaccountOne',
      groups: [{ groupId: 5, isAdmin: true }],
      locked: false,
    });
    await settle();
    act(() => keyNotice?.(notice({ keyNumber: 1 })));
    await settle();
    expect(store.get(groupKeyPromptHoldsAtom).holds).toEqual({});
  });

  it('after this window published a key, holds the prompt and looks for the new file', async () => {
    const { store } = renderLoader({
      account: 'QaccountOne',
      groups: [{ groupId: 5, isAdmin: true }],
      locked: false,
    });
    await settle();
    const before = load.mock.calls.filter(([, scope]) => scope === 'a').length;
    act(() =>
      executeEvent(GROUP_KEY_PUBLISHED_EVENT, {
        account: 'QaccountOne',
        groupId: 5,
        scope: 'a',
        keyNumber: 2,
      })
    );
    await settle();
    expect(store.get(groupKeyPromptHoldsAtom).holds['5:a'].keyNumber).toBe(2);
    expect(load.mock.calls.filter(([, scope]) => scope === 'a').length).toBe(
      before + 1
    );
    // New messages wait for the published key, as after another admin's
    // notice: the load didn't find it yet.
    expect(store.get(groupE2eKeyStatesAtom).states['5'].a.awaitingKey).toEqual(
      expect.objectContaining({ keyNumber: 2 })
    );
  });

  it('a second publish 60 s after the first loads at once (not held back by the 3-minute limit)', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    try {
      const { store } = renderLoader({
        account: 'QaccountOne',
        groups: [{ groupId: 5, isAdmin: true }],
        locked: false,
      });
      await settle();
      const loadsOfG = () =>
        load.mock.calls.filter(([, scope]) => scope === 'g').length;
      const publish = (keyNumber: number) =>
        act(() =>
          executeEvent(GROUP_KEY_PUBLISHED_EVENT, {
            account: 'QaccountOne',
            groupId: 5,
            scope: 'g',
            keyNumber,
          })
        );
      publish(2);
      await settle();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
      });
      await settle();
      // The list was looked at during key 2's wait too: count from here.
      const before = loadsOfG();
      publish(3);
      await settle();
      expect(loadsOfG()).toBe(before + 1);
      expect(
        store.get(groupE2eKeyStatesAtom).states['5'].g.awaitingKey
      ).toEqual(expect.objectContaining({ keyNumber: 3 }));
    } finally {
      vi.useRealTimers();
    }
  });

  it("doesn't make a running prompt hold longer with a later notice", async () => {
    const { store } = renderLoader({
      account: 'QaccountOne',
      groups: [{ groupId: 5, isAdmin: true }],
      locked: false,
    });
    await settle();
    act(() => keyNotice?.(notice({ keyNumber: 3 })));
    await settle();
    const first = store.get(groupKeyPromptHoldsAtom).holds['5:g'];
    await new Promise((resolve) => setTimeout(resolve, 5));
    act(() => keyNotice?.(notice({ keyNumber: 4 })));
    await settle();
    const second = store.get(groupKeyPromptHoldsAtom).holds['5:g'];
    expect(second.keyNumber).toBe(4);
    expect(second.until).toBe(first.until);
  });

  it("ignores another account's publish", async () => {
    const { store } = renderLoader({
      account: 'QaccountOne',
      groups: [{ groupId: 5, isAdmin: true }],
      locked: false,
    });
    await settle();
    const before = load.mock.calls.length;
    act(() =>
      executeEvent(GROUP_KEY_PUBLISHED_EVENT, {
        account: 'QaccountTwo',
        groupId: 5,
        scope: 'g',
        keyNumber: 2,
      })
    );
    await settle();
    expect(store.get(groupKeyPromptHoldsAtom).holds).toEqual({});
    expect(load.mock.calls.length).toBe(before);
  });
});
