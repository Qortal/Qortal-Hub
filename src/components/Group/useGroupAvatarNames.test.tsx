import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { createStore, Provider } from 'jotai';

let base = 'http://node';
vi.mock('../../App', () => ({ getBaseApiReact: () => base }));

const resolveMock =
  vi.fn<(groupId: number | string, base: string) => Promise<string>>();
const noteMock = vi.fn();
vi.mock('./groupAvatarName', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./groupAvatarName')>();
  return {
    ...actual,
    noteGroupAvatarPublished: (...args: unknown[]) => noteMock(...args),
    resolveAdminGroupAvatarName: (groupId: number | string, nodeBase: string) =>
      resolveMock(groupId, nodeBase),
  };
});

import { NULL_OWNER_ADDRESS } from './groupAvatarName';
import {
  GROUP_AVATAR_ANSWER_TTL_MS,
  GROUP_AVATAR_RETRY_MS,
  useGroupAvatarName,
  useGroupAvatarNames,
  useRememberGroupAvatar,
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
  noteMock.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('useGroupAvatarNames', () => {
  it("uses the owner's name when the owner has one, without asking Core", () => {
    const { result } = renderHook(
      () => useGroupAvatarName(7, 'QOwnerAddress', 'Owner-Name'),
      { wrapper }
    );

    expect(result.current).toBe('Owner-Name');
    expect(resolveMock).not.toHaveBeenCalled();
  });

  it('has no picture for an owner without a name who is not the null account', () => {
    const { result } = renderHook(
      () => useGroupAvatarName(7, 'QOwnerAddress', ''),
      { wrapper }
    );

    expect(result.current).toBeNull();
    expect(resolveMock).not.toHaveBeenCalled();
  });

  it("shows an admin's picture for a group owned by the null account", async () => {
    resolveMock.mockResolvedValue('Admin-One');
    const { result } = renderHook(
      () => useGroupAvatarName(7, NULL_OWNER_ADDRESS, ''),
      { wrapper }
    );

    expect(result.current).toBeNull();
    await waitFor(() => expect(result.current).toBe('Admin-One'));
    expect(resolveMock).toHaveBeenCalledWith('7', 'http://node');
  });

  it('answers for many groups at once, and asks only for those owned by the null account', async () => {
    resolveMock.mockImplementation(async (groupId) =>
      String(groupId) === '8' ? 'Admin-Eight' : ''
    );
    const subjects = [
      { groupId: 7, owner: 'QOwnerAddress', ownerName: 'Owner-Name' },
      { groupId: 8, owner: NULL_OWNER_ADDRESS, ownerName: null },
      { groupId: 9, owner: NULL_OWNER_ADDRESS, ownerName: null },
    ];
    const { result } = renderHook(() => useGroupAvatarNames(subjects), {
      wrapper,
    });

    await waitFor(() =>
      expect(result.current).toEqual({
        '7': 'Owner-Name',
        '8': 'Admin-Eight',
        '9': null,
      })
    );
    expect(resolveMock.mock.calls.map(([groupId]) => groupId).sort()).toEqual([
      '8',
      '9',
    ]);
  });

  it('shares one answer between views of the same group', async () => {
    resolveMock.mockResolvedValue('Admin-One');
    const first = renderHook(
      () => useGroupAvatarName(7, NULL_OWNER_ADDRESS, ''),
      { wrapper }
    );
    await waitFor(() => expect(first.result.current).toBe('Admin-One'));

    const second = renderHook(
      () => useGroupAvatarName(7, NULL_OWNER_ADDRESS, ''),
      { wrapper }
    );

    expect(second.result.current).toBe('Admin-One');
    expect(resolveMock).toHaveBeenCalledTimes(1);
  });

  it('asks again after a failure, and shows the answer then', async () => {
    vi.useFakeTimers();
    resolveMock
      .mockRejectedValueOnce(new Error('Core down'))
      .mockResolvedValue('Admin-One');
    const { result } = renderHook(
      () => useGroupAvatarName(7, NULL_OWNER_ADDRESS, ''),
      { wrapper }
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(result.current).toBeNull();
    expect(resolveMock).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(GROUP_AVATAR_RETRY_MS);
    });

    expect(resolveMock).toHaveBeenCalledTimes(2);
    expect(result.current).toBe('Admin-One');
  });

  it('asks again once an answer is older than its time', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(1_000_000);
    resolveMock.mockResolvedValueOnce('Admin-One');
    const first = renderHook(
      () => useGroupAvatarName(7, NULL_OWNER_ADDRESS, ''),
      { wrapper }
    );
    await waitFor(() => expect(first.result.current).toBe('Admin-One'));
    first.unmount();

    vi.setSystemTime(1_000_000 + GROUP_AVATAR_ANSWER_TTL_MS);
    resolveMock.mockResolvedValueOnce('Admin-Two');
    const second = renderHook(
      () => useGroupAvatarName(7, NULL_OWNER_ADDRESS, ''),
      { wrapper }
    );

    expect(second.result.current).toBe('Admin-One');
    await waitFor(() => expect(second.result.current).toBe('Admin-Two'));
  });

  it('asks again when an answer reaches its time, for a view that stays on screen without re-rendering', async () => {
    vi.useFakeTimers();
    resolveMock
      .mockResolvedValueOnce('Admin-One')
      .mockResolvedValueOnce('Admin-Two');
    const { result } = renderHook(
      () => useGroupAvatarName(7, NULL_OWNER_ADDRESS, ''),
      { wrapper }
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(result.current).toBe('Admin-One');

    await act(async () => {
      await vi.advanceTimersByTimeAsync(GROUP_AVATAR_ANSWER_TTL_MS);
    });

    expect(resolveMock).toHaveBeenCalledTimes(2);
    expect(result.current).toBe('Admin-Two');
  });

  it("does not re-render a view for another group's answer", async () => {
    resolveMock.mockImplementation(async (groupId) => `Admin-${groupId}`);
    let renders = 0;
    const seven = renderHook(
      () => {
        renders += 1;
        return useGroupAvatarName(7, NULL_OWNER_ADDRESS, '');
      },
      { wrapper }
    );
    await waitFor(() => expect(seven.result.current).toBe('Admin-7'));
    const rendersBefore = renders;

    const eight = renderHook(
      () => useGroupAvatarName(8, NULL_OWNER_ADDRESS, ''),
      { wrapper }
    );
    await waitFor(() => expect(eight.result.current).toBe('Admin-8'));

    expect(renders).toBe(rendersBefore);
  });

  it("does not use another node's answer", async () => {
    resolveMock.mockResolvedValueOnce('Admin-One');
    const first = renderHook(
      () => useGroupAvatarName(7, NULL_OWNER_ADDRESS, ''),
      { wrapper }
    );
    await waitFor(() => expect(first.result.current).toBe('Admin-One'));
    first.unmount();

    base = 'http://other-node';
    const other = deferred<string>();
    resolveMock.mockReturnValueOnce(other.promise);
    const second = renderHook(
      () => useGroupAvatarName(7, NULL_OWNER_ADDRESS, ''),
      { wrapper }
    );

    expect(second.result.current).toBeNull();
    expect(resolveMock).toHaveBeenLastCalledWith('7', 'http://other-node');
    await act(async () => other.resolve('Admin-Other-Node'));
    expect(second.result.current).toBe('Admin-Other-Node');
  });
});

describe('useRememberGroupAvatar', () => {
  it("shows this Hub's own new picture at once, and an older answer arriving later does not undo it", async () => {
    const slow = deferred<string>();
    resolveMock.mockReturnValueOnce(slow.promise);
    const { result } = renderHook(
      () => ({
        name: useGroupAvatarName(7, NULL_OWNER_ADDRESS, ''),
        remember: useRememberGroupAvatar(),
      }),
      { wrapper }
    );

    act(() => result.current.remember(7, 'Admin-Two'));
    expect(result.current.name).toBe('Admin-Two');
    expect(noteMock).toHaveBeenCalledWith('7', 'Admin-Two', 'http://node');

    await act(async () => slow.resolve('Admin-One'));
    expect(result.current.name).toBe('Admin-Two');
  });
});

describe('useGroupAvatarName over a long session', () => {
  const advance = async (ms: number) => {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  };

  it('keeps asking again when its answer is old, after node failures that were each answered on the next try', async () => {
    vi.useFakeTimers();
    // The node answers, and now and then fails once (a restart, a slow
    // moment); the try after each failure is answered.
    let answer = 'Admin-One';
    let failNext = false;
    resolveMock.mockImplementation(async () => {
      if (failNext) {
        failNext = false;
        throw new Error('Core not reachable');
      }
      return answer;
    });
    const { result } = renderHook(
      () => useGroupAvatarName(7, NULL_OWNER_ADDRESS, ''),
      { wrapper }
    );
    await advance(0);
    expect(result.current).toBe('Admin-One');

    // Four separate failures, hours apart, each answered 30 s later.
    for (let round = 0; round < 4; round += 1) {
      failNext = true;
      await advance(GROUP_AVATAR_ANSWER_TTL_MS);
      await advance(GROUP_AVATAR_RETRY_MS);
    }
    const asked = resolveMock.mock.calls.length;

    // Another admin changes the picture; the view stays on screen.
    answer = 'Admin-Two';
    await advance(2 * GROUP_AVATAR_ANSWER_TTL_MS);

    expect(resolveMock.mock.calls.length).toBeGreaterThan(asked);
    expect(result.current).toBe('Admin-Two');
  });
});
