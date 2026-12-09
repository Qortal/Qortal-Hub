import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from '@testing-library/react';
import { Provider, createStore } from 'jotai';

const { notifyGroupAdmins, atoms } = vi.hoisted(() => ({
  notifyGroupAdmins: vi.fn(),
  atoms: {} as Record<string, any>,
}));

vi.mock('./notifyGroupAdmins', () => ({ notifyGroupAdmins }));
vi.mock('../../App', () => ({ getBaseApiReact: () => 'http://node' }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options: Record<string, unknown> = {}) =>
      options.count != null ? `${key}:${options.count}` : key,
  }),
}));
vi.mock('../../atoms/global', async () => {
  const { atom } = await import('jotai');
  atoms.userInfo = atom<any>({ address: 'QMemberPlaceholder000000000000000' });
  atoms.reticulumChatEnabled = atom(true);
  atoms.txList = atom<any[]>([]);
  return {
    userInfoAtom: atoms.userInfo,
    reticulumChatEnabledAtom: atoms.reticulumChatEnabled,
    txListAtom: atoms.txList,
  };
});

import {
  JoinRequestNotifyAdmins,
  NotifyAdminsButton,
} from './NotifyAdminsButton';

const ME = 'QMemberPlaceholder000000000000000';

function deferred<T>() {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

let store: ReturnType<typeof createStore>;

beforeEach(() => {
  store = createStore();
  store.set(atoms.userInfo, { address: ME });
  store.set(atoms.reticulumChatEnabled, true);
  store.set(atoms.txList, []);
  notifyGroupAdmins.mockReset();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const renderIn = (ui: React.ReactElement) =>
  render(<Provider store={store}>{ui}</Provider>);

describe('Notify the admins', () => {
  it('sends once per press and says how it went', async () => {
    const answer = deferred<any>();
    notifyGroupAdmins.mockReturnValue(answer.promise);
    renderIn(<NotifyAdminsButton groupId={7} groupName="Seven" reason="r" />);
    const button = screen.getByRole('button', {
      name: 'group:notify_admins.action',
    });
    fireEvent.click(button);
    fireEvent.click(button);
    expect(notifyGroupAdmins).toHaveBeenCalledTimes(1);
    expect(notifyGroupAdmins).toHaveBeenCalledWith({
      account: ME,
      groupId: 7,
      groupName: 'Seven',
      reason: 'r',
      reticulumChatEnabled: true,
    });
    await act(async () => {
      answer.resolve({ kind: 'sent', count: 2 });
    });
    expect(screen.getByRole('status').textContent).toBe(
      'group:notify_admins.sent:2'
    );
  });

  it.each([
    ['offline', 'group:notify_admins.offline'],
    ['cooldown', 'group:notify_admins.cooldown'],
    ['failed', 'group:notify_admins.failed'],
  ])('says %s plainly', async (kind, text) => {
    notifyGroupAdmins.mockResolvedValue({ kind });
    renderIn(<NotifyAdminsButton groupId={7} groupName="Seven" reason="j" />);
    await act(async () => {
      fireEvent.click(screen.getByRole('button'));
    });
    expect(screen.getByRole('status').textContent).toBe(text);
  });

  it("doesn't show an answer for a group it no longer shows", async () => {
    const answer = deferred<any>();
    notifyGroupAdmins.mockReturnValue(answer.promise);
    const { rerender } = renderIn(
      <NotifyAdminsButton groupId={7} groupName="Seven" reason="r" />
    );
    fireEvent.click(screen.getByRole('button'));
    rerender(
      <Provider store={store}>
        <NotifyAdminsButton groupId={8} groupName="Eight" reason="r" />
      </Provider>
    );
    await act(async () => {
      answer.resolve({ kind: 'sent', count: 1 });
    });
    expect(screen.queryByRole('status')).toBeNull();
  });
});

describe('a join request waiting for the admins', () => {
  const coreLists = (rows: unknown) =>
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: true, status: 200, json: async () => rows }))
    );

  it('offers Notify the admins once Core lists the request', async () => {
    coreLists([{ groupId: 7, joiner: ME }]);
    renderIn(<JoinRequestNotifyAdmins groupId={7} groupName="Seven" />);
    expect(
      await screen.findByText('group:notify_admins.join_waiting')
    ).toBeTruthy();
    expect(fetch).toHaveBeenCalledWith(
      `http://node/groups/joinrequests/address/${ME}`,
      expect.anything()
    );
  });

  it('offers nothing before the request is listed, or for another group', async () => {
    coreLists([{ groupId: 8, joiner: ME }]);
    renderIn(<JoinRequestNotifyAdmins groupId={7} groupName="Seven" />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('reads again when the request is confirmed', async () => {
    let rows: unknown[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: true, status: 200, json: async () => rows }))
    );
    renderIn(<JoinRequestNotifyAdmins groupId={7} groupName="Seven" />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.queryByRole('button')).toBeNull();
    rows = [{ groupId: 7, joiner: ME }];
    await act(async () => {
      store.set(atoms.txList, [
        { type: 'joined-group-request', groupId: 7, done: true },
      ]);
    });
    expect(await screen.findByRole('button')).toBeTruthy();
  });

  it('offers nothing with Reticulum chat off', async () => {
    store.set(atoms.reticulumChatEnabled, false);
    coreLists([{ groupId: 7, joiner: ME }]);
    renderIn(<JoinRequestNotifyAdmins groupId={7} groupName="Seven" />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.queryByRole('button')).toBeNull();
  });

  // Core takes the request but never answers.
  const coreSilent = () => {
    const signals: AbortSignal[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(
        (_url: string, init: { signal: AbortSignal }) =>
          new Promise((_resolve, reject) => {
            signals.push(init.signal);
            init.signal.addEventListener('abort', () =>
              reject(new Error('aborted'))
            );
          })
      )
    );
    return signals;
  };

  it('gives up on Core after 10 seconds', async () => {
    const signals = coreSilent();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      renderIn(<JoinRequestNotifyAdmins groupId={7} groupName="Seven" />);
      expect(signals).toHaveLength(1);
      await act(async () => {
        vi.advanceTimersByTime(9_999);
      });
      expect(signals[0].aborted).toBe(false);
      await act(async () => {
        vi.advanceTimersByTime(1);
      });
      expect(signals[0].aborted).toBe(true);
      expect(screen.queryByRole('button')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops reading when it goes', async () => {
    const signals = coreSilent();
    const view = renderIn(
      <JoinRequestNotifyAdmins groupId={7} groupName="Seven" />
    );
    expect(signals[0].aborted).toBe(false);
    view.unmount();
    expect(signals[0].aborted).toBe(true);
  });
});
