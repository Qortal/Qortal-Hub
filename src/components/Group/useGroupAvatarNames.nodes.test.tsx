import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { createStore, Provider } from 'jotai';

let base = 'http://node';
vi.mock('../../App', () => ({ getBaseApiReact: () => base }));

const resolveMock =
  vi.fn<(groupId: number | string, base: string) => Promise<string>>();
vi.mock('./groupAvatarName', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./groupAvatarName')>();
  return {
    ...actual,
    noteGroupAvatarPublished: () => {},
    resolveAdminGroupAvatarName: (groupId: number | string, nodeBase: string) =>
      resolveMock(groupId, nodeBase),
  };
});

import { NULL_OWNER_ADDRESS } from './groupAvatarName';
import {
  GROUP_AVATAR_ANSWER_TTL_MS,
  GROUP_AVATAR_MAX_RETRIES,
  GROUP_AVATAR_RETRY_MS,
  useGroupAvatarName,
} from './useGroupAvatarNames';

const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

let store: ReturnType<typeof createStore>;
const wrapper = ({ children }: { children: ReactNode }) => (
  <Provider store={store}>{children}</Provider>
);

beforeEach(() => {
  base = 'http://node';
  store = createStore();
  resolveMock.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('useGroupAvatarNames over time and node changes', () => {
  it("keeps the new node's answer when the old node answers later", async () => {
    const oldNode = deferred<string>();
    resolveMock.mockImplementation((_groupId, nodeBase) =>
      nodeBase === 'http://node'
        ? oldNode.promise
        : Promise.resolve('Admin-On-New-Node')
    );
    const { result, rerender } = renderHook(
      () => useGroupAvatarName(7, NULL_OWNER_ADDRESS, ''),
      { wrapper }
    );
    expect(resolveMock).toHaveBeenLastCalledWith('7', 'http://node');

    // The node is switched while the first node's answer is still on its way.
    base = 'http://other-node';
    rerender();
    await waitFor(() => expect(result.current).toBe('Admin-On-New-Node'));

    // The old node answers last.
    await act(async () => oldNode.resolve('Admin-On-Old-Node'));

    expect(result.current).toBe('Admin-On-New-Node');
    // The new node's answer stood: it wasn't asked for again.
    expect(
      resolveMock.mock.calls.filter(
        ([, nodeBase]) => nodeBase === 'http://other-node'
      )
    ).toHaveLength(1);
  });

  it('asks again when a view that is still shown re-renders after its answer is older than its time', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(1_000_000);
    resolveMock.mockResolvedValueOnce('Admin-One');
    const { result, rerender } = renderHook(
      () => useGroupAvatarName(7, NULL_OWNER_ADDRESS, ''),
      { wrapper }
    );
    await waitFor(() => expect(result.current).toBe('Admin-One'));

    // Admin-One stops being an admin; the view stays on screen.
    vi.setSystemTime(1_000_000 + GROUP_AVATAR_ANSWER_TTL_MS + 60_000);
    resolveMock.mockResolvedValueOnce('');
    rerender();
    await act(async () => {});

    expect(resolveMock).toHaveBeenCalledTimes(2);
    await waitFor(() => expect(result.current).toBeNull());
  });

  it('asks again after a failure on a new node, also when the old node used up the retries', async () => {
    vi.useFakeTimers();
    resolveMock.mockRejectedValue(new Error('Core down'));
    const { result, rerender } = renderHook(
      () => useGroupAvatarName(7, NULL_OWNER_ADDRESS, ''),
      { wrapper }
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    for (let round = 0; round < GROUP_AVATAR_MAX_RETRIES; round += 1) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(GROUP_AVATAR_RETRY_MS);
      });
    }
    expect(resolveMock).toHaveBeenCalledTimes(1 + GROUP_AVATAR_MAX_RETRIES);

    // The user switches to another node; its first read fails once.
    base = 'http://other-node';
    resolveMock.mockReset();
    resolveMock
      .mockRejectedValueOnce(new Error('Still starting'))
      .mockResolvedValue('Admin-One');
    rerender();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(resolveMock).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(GROUP_AVATAR_RETRY_MS);
    });

    expect(resolveMock).toHaveBeenCalledTimes(2);
    expect(result.current).toBe('Admin-One');
  });
});
