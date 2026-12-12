import { getDefaultStore } from 'jotai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  bytesToBase64,
  serializeE2eEnvelope,
} from '../../../electron/src/reticulum-e2e';
import { appLockedAtom } from '../../atoms/presence';
import {
  getE2eMarkedGroups,
  getE2eMarkedGroupsResult,
  markE2eGroup,
  sendE2eKeysToMain,
  sendGroupKeyNotice,
  subscribeE2eKeysNeeded,
  subscribeE2eMainReady,
  subscribeGroupEnvelopeEvents,
  subscribeGroupKeyNotices,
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

describe("main's request for a key by its fingerprint", () => {
  it('passes the fingerprint on, and drops a request whose fingerprint isn’t one', () => {
    let listener: ((need: unknown) => void) | undefined;
    setApi({
      onKeysNeeded: vi.fn((cb) => {
        listener = cb;
        return () => {};
      }),
    });
    const cb = vi.fn();
    subscribeE2eKeysNeeded(cb);
    const fingerprint = '0123456789abcdef';
    listener?.({ groupId: 7, scope: 'g', keyNumber: 3, fingerprint, extra: 1 });
    listener?.({ groupId: 7, scope: 'g', keyNumber: 3, fingerprint: 'ABC' });
    listener?.({ groupId: 7, scope: 'g', keyNumber: 3, fingerprint: 5 });
    expect(cb).toHaveBeenCalledTimes(1);
    expect(cb).toHaveBeenCalledWith({
      groupId: 7,
      scope: 'g',
      keyNumber: 3,
      fingerprint,
    });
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

  it('passes on which recorded groups hold sealed events stored here', async () => {
    const getE2eGroups = vi
      .fn()
      .mockResolvedValueOnce({
        success: true,
        groupIds: [7, 12],
        envelopeStoredGroupIds: [12, 0, 'x', 3.5],
      })
      .mockResolvedValueOnce({ success: true, groupIds: [7] })
      .mockResolvedValueOnce({
        success: true,
        groupIds: [7, 12],
        envelopeStoredGroupIds: [12],
      });
    setApi({ getE2eGroups });
    await expect(getE2eMarkedGroupsResult()).resolves.toEqual({
      ok: true,
      groupIds: [7, 12],
      envelopeStoredGroupIds: [12],
    });
    // A main that doesn't say leaves it unknown: no list, not an empty one.
    const silent = await getE2eMarkedGroupsResult();
    expect(silent).toEqual({ ok: true, groupIds: [7] });
    expect('envelopeStoredGroupIds' in silent).toBe(false);
    // The older read keeps its contract: the IDs alone.
    await expect(getE2eMarkedGroups()).resolves.toEqual([7, 12]);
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

describe('subscribeGroupEnvelopeEvents', () => {
  const envelope = (scope: 'g' | 'a' | 'd') =>
    serializeE2eEnvelope({
      e2e: 1,
      s: scope,
      ...(scope === 'd' ? {} : { kn: 2, kf: '0123456789abcdef' }),
      n: bytesToBase64(new Uint8Array(24).fill(3)),
      c: bytesToBase64(new Uint8Array(40).fill(4)),
    } as never);

  it('passes on the group of each group envelope main hands the window, nothing else', () => {
    let listener: ((payload: unknown) => void) | undefined;
    const unsubscribe = vi.fn();
    setApi({
      onEvent: vi.fn((cb) => {
        listener = cb;
        return unsubscribe;
      }),
    });
    const cb = vi.fn();
    const off = subscribeGroupEnvelopeEvents(cb);
    listener?.({ event: { groupId: 7, encryptedPayload: envelope('g') } });
    listener?.({ event: { groupId: 8, encryptedPayload: envelope('a') } });
    // A DM envelope, a plain payload, a near-miss, a bad group: nothing.
    listener?.({ event: { groupId: 9, encryptedPayload: envelope('d') } });
    listener?.({ event: { groupId: 9, encryptedPayload: '{"text":"hi"}' } });
    listener?.({
      event: { groupId: 9, encryptedPayload: `${envelope('g')} ` },
    });
    listener?.({ event: { groupId: 0, encryptedPayload: envelope('g') } });
    listener?.({ event: { groupId: '7', encryptedPayload: envelope('g') } });
    listener?.({});
    expect(cb.mock.calls).toEqual([[7], [8]]);
    off();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it('is a no-op without Reticulum chat', () => {
    setApi(undefined);
    expect(subscribeGroupEnvelopeEvents(vi.fn())).toBeTypeOf('function');
  });
});

const NOTICE = {
  groupId: 7,
  scope: 'g' as const,
  keyNumber: 3,
  fingerprint: '0011223344556677',
  memberCount: 4,
  kind: 'n' as const,
};

describe('sendGroupKeyNotice', () => {
  it('passes only the notice fields to main, and its answer back', async () => {
    const send = vi.fn(async () => ({
      success: true,
      routed: true,
      direct: 3,
    }));
    setApi({ sendGroupKeyNotice: send });
    await expect(
      sendGroupKeyNotice({
        ...NOTICE,
        signer: 'Qforged',
        extra: 'x',
      } as typeof NOTICE)
    ).resolves.toEqual({ ok: true, routed: true, direct: 3 });
    expect(send).toHaveBeenCalledWith(NOTICE);
  });

  it('counts no direct copies from an odd answer, and a routed copy only when main says so', async () => {
    setApi({
      sendGroupKeyNotice: vi.fn(async () => ({ success: true, direct: 1.5 })),
    });
    await expect(sendGroupKeyNotice(NOTICE)).resolves.toEqual({
      ok: true,
      routed: false,
      direct: 0,
    });
  });

  it('sends nothing while Hub is locked', async () => {
    const send = vi.fn(async () => ({ success: true }));
    setApi({ sendGroupKeyNotice: send });
    getDefaultStore().set(appLockedAtom, true);
    await expect(sendGroupKeyNotice(NOTICE)).resolves.toEqual({
      ok: false,
      error: 'locked',
    });
    expect(send).not.toHaveBeenCalled();
  });

  it.each([
    ['group', { groupId: 0 }],
    ['scope', { scope: 'd' }],
    ['key number', { keyNumber: 1_000_000_000 }],
    ['fingerprint', { fingerprint: '0011' }],
    ['upper-case fingerprint', { fingerprint: '00112233445566AA' }],
    ['member count', { memberCount: -1 }],
    ['kind', { kind: 'x' }],
  ])('sends nothing with a bad %s', async (_name, bad) => {
    const send = vi.fn(async () => ({ success: true }));
    setApi({ sendGroupKeyNotice: send });
    await expect(
      sendGroupKeyNotice({ ...NOTICE, ...bad } as typeof NOTICE)
    ).resolves.toEqual({ ok: false, error: 'invalid' });
    expect(send).not.toHaveBeenCalled();
  });

  it("passes main's refusal on, and a failed call as ipc_failed", async () => {
    const send = vi
      .fn()
      .mockResolvedValueOnce({ success: false, error: 'not_admin' })
      .mockResolvedValueOnce({ success: false })
      .mockRejectedValueOnce(new Error('denied'));
    setApi({ sendGroupKeyNotice: send });
    await expect(sendGroupKeyNotice(NOTICE)).resolves.toEqual({
      ok: false,
      error: 'not_admin',
    });
    await expect(sendGroupKeyNotice(NOTICE)).resolves.toEqual({
      ok: false,
      error: 'refused',
    });
    await expect(sendGroupKeyNotice(NOTICE)).resolves.toEqual({
      ok: false,
      error: 'ipc_failed',
    });
  });

  it('answers unavailable without Reticulum chat', async () => {
    setApi(undefined);
    await expect(sendGroupKeyNotice(NOTICE)).resolves.toEqual({
      ok: false,
      error: 'unavailable',
    });
  });
});

describe('subscribeGroupKeyNotices', () => {
  const subscribe = () => {
    let listener: ((notice: unknown) => void) | undefined;
    const off = vi.fn();
    setApi({
      onGroupKeyNotice: vi.fn((cb) => {
        listener = cb;
        return off;
      }),
    });
    const cb = vi.fn();
    const unsubscribe = subscribeGroupKeyNotices(cb);
    return {
      emit: (notice: unknown) => listener?.(notice),
      cb,
      off,
      unsubscribe,
    };
  };

  it('passes a validated notice on, field by field', () => {
    const { emit, cb, off, unsubscribe } = subscribe();
    emit({ ...NOTICE, signer: 'QadminTwo', receivedAt: 55, extra: 'x' });
    expect(cb).toHaveBeenCalledWith({
      ...NOTICE,
      signer: 'QadminTwo',
      receivedAt: 55,
    });
    unsubscribe();
    expect(off).toHaveBeenCalledTimes(1);
  });

  it('passes nothing on while Hub is locked', () => {
    const { emit, cb } = subscribe();
    getDefaultStore().set(appLockedAtom, true);
    emit({ ...NOTICE, signer: 'QadminTwo', receivedAt: 1 });
    expect(cb).not.toHaveBeenCalled();
  });

  it('drops a malformed notice and one without a signer', () => {
    const { emit, cb } = subscribe();
    emit({ ...NOTICE, scope: 'x', signer: 'QadminTwo' });
    emit({ ...NOTICE, keyNumber: 0, signer: 'QadminTwo' });
    emit({ ...NOTICE, fingerprint: 'zz', signer: 'QadminTwo' });
    emit({ ...NOTICE });
    emit({ ...NOTICE, signer: '' });
    emit({ ...NOTICE, signer: 7 });
    emit(null);
    expect(cb).not.toHaveBeenCalled();
  });

  it('counts an odd receive time as 0', () => {
    const { emit, cb } = subscribe();
    emit({ ...NOTICE, signer: 'QadminTwo', receivedAt: 'soon' });
    expect(cb).toHaveBeenCalledWith(expect.objectContaining({ receivedAt: 0 }));
  });

  it('is a no-op without Reticulum chat', () => {
    setApi(undefined);
    const off = subscribeGroupKeyNotices(vi.fn());
    expect(typeof off).toBe('function');
    off();
  });
});
