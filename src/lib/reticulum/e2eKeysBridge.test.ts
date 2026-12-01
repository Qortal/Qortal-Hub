import { getDefaultStore } from 'jotai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appLockedAtom } from '../../atoms/presence';
import {
  getE2eMarkedGroups,
  getE2eMarkedGroupsResult,
  markE2eGroup,
  sendE2eKeysToMain,
  subscribeE2eKeysNeeded,
  subscribeE2eMainReady,
} from './e2eKeysBridge';

const KEY = `${'A'.repeat(42)}E=`;
const ACCOUNT = 'Account-A';

let originalReticulumChat: typeof window.reticulumChat;

function setApi(api: Record<string, unknown> | undefined) {
  (window as { reticulumChat?: unknown }).reticulumChat = api;
}

beforeEach(() => {
  originalReticulumChat = window.reticulumChat;
  getDefaultStore().set(appLockedAtom, false);
});

afterEach(() => {
  (window as { reticulumChat?: unknown }).reticulumChat = originalReticulumChat;
  getDefaultStore().set(appLockedAtom, false);
  vi.restoreAllMocks();
});

describe('without Reticulum chat', () => {
  it('answers unavailable, [], false and a no-op unsubscribe', async () => {
    setApi(undefined);
    await expect(
      sendE2eKeysToMain({
        account: ACCOUNT,
        dm: [{ conversationId: 'c1', key: KEY }],
      })
    ).resolves.toEqual({ ok: false, error: 'unavailable' });
    await expect(getE2eMarkedGroups()).resolves.toEqual([]);
    await expect(getE2eMarkedGroupsResult()).resolves.toEqual({
      ok: false,
      error: 'unavailable',
    });
    await expect(markE2eGroup(7, 'recipients')).resolves.toBe(false);
    const cb = vi.fn();
    const off = subscribeE2eKeysNeeded(cb);
    expect(typeof off).toBe('function');
    off();
    expect(subscribeE2eMainReady(cb)).toBeTypeOf('function');
    expect(cb).not.toHaveBeenCalled();
  });
});

describe('sendE2eKeysToMain', () => {
  it('passes the account and only the lists it has', async () => {
    const setE2eKeys = vi.fn(async () => ({ success: true }));
    setApi({ setE2eKeys });
    const group = [{ groupId: 7, scope: 'g' as const, keyNumber: 2, key: KEY }];
    await expect(
      sendE2eKeysToMain({ account: ` ${ACCOUNT} `, group })
    ).resolves.toEqual({ ok: true });
    expect(setE2eKeys).toHaveBeenCalledWith({ account: ACCOUNT, group });
  });

  it('sends nothing while Hub is locked', async () => {
    const setE2eKeys = vi.fn(async () => ({ success: true }));
    setApi({ setE2eKeys });
    getDefaultStore().set(appLockedAtom, true);
    await expect(
      sendE2eKeysToMain({
        account: ACCOUNT,
        dm: [{ conversationId: 'c1', key: KEY }],
      })
    ).resolves.toEqual({ ok: false, error: 'locked' });
    expect(setE2eKeys).not.toHaveBeenCalled();
  });

  it('needs an account', async () => {
    const setE2eKeys = vi.fn(async () => ({ success: true }));
    setApi({ setE2eKeys });
    await expect(
      sendE2eKeysToMain({
        account: '  ',
        dm: [{ conversationId: 'c1', key: KEY }],
      })
    ).resolves.toEqual({ ok: false, error: 'no_account' });
    expect(setE2eKeys).not.toHaveBeenCalled();
  });

  it("passes main's refusal on, and a failed call as ipc_failed", async () => {
    const setE2eKeys = vi
      .fn()
      .mockResolvedValueOnce({ success: false, error: 'not_running' })
      .mockResolvedValueOnce({ success: false })
      .mockRejectedValueOnce(new Error('QAPP_PERMISSION_DENIED'));
    setApi({ setE2eKeys });
    const input = {
      account: ACCOUNT,
      dm: [{ conversationId: 'c1', key: KEY }],
    };
    await expect(sendE2eKeysToMain(input)).resolves.toEqual({
      ok: false,
      error: 'not_running',
    });
    await expect(sendE2eKeysToMain(input)).resolves.toEqual({
      ok: false,
      error: 'refused',
    });
    await expect(sendE2eKeysToMain(input)).resolves.toEqual({
      ok: false,
      error: 'ipc_failed',
    });
  });
});

describe('subscribeE2eKeysNeeded', () => {
  it('passes well-formed requests on, and none while locked', () => {
    let listener: ((need: unknown) => void) | undefined;
    const off = vi.fn();
    setApi({
      onKeysNeeded: vi.fn((cb) => {
        listener = cb;
        return off;
      }),
    });
    const cb = vi.fn();
    const unsubscribe = subscribeE2eKeysNeeded(cb);
    listener?.({ groupId: 7, scope: 'a', keyNumber: 3 });
    listener?.({ groupId: 0, scope: 'g', keyNumber: 3 });
    listener?.({ groupId: 7, scope: 'd', keyNumber: 3 });
    listener?.({ groupId: 7, scope: 'g', keyNumber: 1_000_000_000 });
    listener?.(null);
    getDefaultStore().set(appLockedAtom, true);
    listener?.({ groupId: 8, scope: 'g', keyNumber: 1 });
    expect(cb).toHaveBeenCalledTimes(1);
    expect(cb).toHaveBeenCalledWith({ groupId: 7, scope: 'a', keyNumber: 3 });
    unsubscribe();
    expect(off).toHaveBeenCalledTimes(1);
  });
});

describe('marked groups', () => {
  it('keeps a failed read apart from an empty list', async () => {
    const getE2eGroups = vi
      .fn()
      .mockResolvedValueOnce({ success: true, groupIds: [7, 0, -1, 9.5, 12] })
      .mockResolvedValueOnce({ success: false, groupIds: [], error: 'x' })
      .mockRejectedValueOnce(new Error('gone'))
      .mockResolvedValueOnce({ success: true, groupIds: [] });
    setApi({ getE2eGroups });
    await expect(getE2eMarkedGroupsResult()).resolves.toEqual({
      ok: true,
      groupIds: [7, 12],
    });
    await expect(getE2eMarkedGroupsResult()).resolves.toEqual({
      ok: false,
      error: 'x',
    });
    await expect(getE2eMarkedGroupsResult()).resolves.toEqual({
      ok: false,
      error: 'ipc_failed',
    });
    await expect(getE2eMarkedGroupsResult()).resolves.toEqual({
      ok: true,
      groupIds: [],
    });
  });

  it('getE2eMarkedGroups answers [] when the read fails', async () => {
    setApi({ getE2eGroups: vi.fn().mockRejectedValue(new Error('gone')) });
    await expect(getE2eMarkedGroups()).resolves.toEqual([]);
  });

  it('marks only a valid group with a known reason', async () => {
    const mark = vi.fn(async () => ({ success: true }));
    setApi({ markE2eGroup: mark });
    await expect(markE2eGroup(7, 'key_notice')).resolves.toBe(true);
    await expect(markE2eGroup(0, 'recipients')).resolves.toBe(false);
    await expect(
      markE2eGroup(7, 'envelope_stored' as 'recipients')
    ).resolves.toBe(false);
    expect(mark).toHaveBeenCalledTimes(1);
    expect(mark).toHaveBeenCalledWith(7, 'key_notice');
    mark.mockResolvedValueOnce({ success: false } as never);
    await expect(markE2eGroup(8, 'recipients')).resolves.toBe(false);
  });
});

describe('subscribeE2eMainReady', () => {
  it('calls back only when main becomes ready', () => {
    let listener: ((status: unknown) => void) | undefined;
    setApi({
      onReadinessChanged: vi.fn((cb) => {
        listener = cb;
        return () => {};
      }),
    });
    const cb = vi.fn();
    subscribeE2eMainReady(cb);
    listener?.({ state: 'starting', revision: 1 });
    listener?.({ state: 'ready', revision: 2 });
    listener?.({ state: 'failed', revision: 3 });
    expect(cb).toHaveBeenCalledTimes(1);
  });
});
