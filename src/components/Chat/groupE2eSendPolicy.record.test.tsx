/**
 * Main's record of encrypting groups, as the group chat and Q-Land chat get
 * it (docs/qchat-encryption.md, "When a group encrypts"): through the real
 * key loader hook and its atom, with the send switch set off here. A group
 * whose privacy isn't known yet (Core's group list not in) but whose sealed
 * events were stored here waits, in the chat and in Q-Land; main becoming
 * ready, and a sealed event arriving in the window, read the record again at
 * once. Only the window's IPC and the key file reads are stand-ins.
 */
import { createElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { createStore, Provider } from 'jotai';

const { load } = vi.hoisted(() => ({ load: vi.fn() }));
vi.mock('../Group/groupKeyUnionLoader', () => ({ loadGroupKeyUnion: load }));
vi.mock('../../constants/featureFlags', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../constants/featureFlags')>()),
  qchatE2eGroupSend: false,
}));

import {
  bytesToBase64,
  keyFingerprint,
  serializeE2eEnvelope,
} from '../../../electron/src/reticulum-e2e';
import { groupE2eKeyStatesAtom } from '../../atoms/groupE2eKeys';
import { dropGroupSendingKeys } from '../../lib/reticulum/e2eGroupKeys';
import { useGroupE2eKeyLoader } from '../Group/useGroupE2eKeyLoader';
import { useQortalLandGroupSend } from '../QortalLand/useQortalLandGroupSend';
import { decideGroupSend } from './groupE2eSendPolicy';

const ME = 'QaccountAAAAAAAAAAAAAAAAAAAAAAAAAA';
const STORED_HERE = 11;
const FROM_KEY = 12;
const PRIVATE = 13;

type Record_ = { groupIds: number[]; envelopeStoredGroupIds: number[] };
let record: Record_ | null;
let ready: ((status: { state: string }) => void) | null;
let chatEvent: ((payload: { event: unknown }) => void) | null;
let getE2eGroups: ReturnType<typeof vi.fn>;

const covered = (groupId: number, scope: 'g' | 'a') => {
  const key = new Uint8Array(32).fill(groupId);
  return {
    status: 'ok',
    groupId,
    scope,
    collisions: [],
    entries: [
      {
        keyNumber: 1,
        fingerprint: keyFingerprint(key),
        entry: { messageKey: bytesToBase64(key) },
        publisher: 'Admin One',
        publishedAt: 1,
        current: true,
      },
    ],
  };
};

const envelope = (scope: 'g' | 'a' | 'd') =>
  serializeE2eEnvelope({
    e2e: 1,
    s: scope,
    ...(scope === 'd' ? {} : { kn: 1, kf: '0123456789abcdef' }),
    n: bytesToBase64(new Uint8Array(24).fill(1)),
    c: bytesToBase64(new Uint8Array(40).fill(2)),
  } as never);

const settle = () =>
  act(async () => {
    for (let i = 0; i < 30; i++) await Promise.resolve();
  });

beforeEach(() => {
  record = {
    groupIds: [STORED_HERE, FROM_KEY],
    envelopeStoredGroupIds: [STORED_HERE],
  };
  ready = null;
  chatEvent = null;
  getE2eGroups = vi.fn(async () =>
    record
      ? { success: true, ...record }
      : { success: false, groupIds: [], error: 'not_running' }
  );
  (window as unknown as { reticulumChat: unknown }).reticulumChat = {
    setE2eKeys: vi.fn(async () => ({ success: true })),
    onKeysNeeded: vi.fn(() => () => {}),
    getE2eGroups,
    markE2eGroup: vi.fn(async () => ({ success: true })),
    onReadinessChanged: vi.fn((cb) => {
      ready = cb;
      return () => {
        ready = null;
      };
    }),
    onGroupKeyNotice: vi.fn(() => () => {}),
    onEvent: vi.fn((cb) => {
      chatEvent = cb;
      return () => {
        chatEvent = null;
      };
    }),
  };
  load
    .mockReset()
    .mockImplementation(async (groupId: number, scope: 'g' | 'a') =>
      covered(groupId, scope)
    );
});

afterEach(() => {
  vi.useRealTimers();
  delete (window as unknown as { reticulumChat?: unknown }).reticulumChat;
  dropGroupSendingKeys();
});

/**
 * The loader as Group.tsx runs it while Core's group list isn't in (no
 * private group known), and Q-Land chat in the same store.
 */
const run = (groups: { groupId: number; isAdmin: boolean }[] = []) => {
  const store = createStore();
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(Provider, { store }, children);
  renderHook(
    () => useGroupE2eKeyLoader({ account: ME, locked: false, groups }),
    { wrapper }
  );
  /** The group chat's decision: Group.tsx hands it the atom's state. */
  const chatDecides = (
    groupId: number,
    isPrivate: boolean | null = null,
    sendSwitchOn = false
  ) => {
    const states = store.get(groupE2eKeyStatesAtom);
    const decision = decideGroupSend({
      sendSwitchOn,
      isPrivate,
      keyState:
        states.account === ME ? (states.states[String(groupId)] ?? null) : null,
      wantScope: 'g',
      account: ME,
      groupId,
      locked: false,
      now: Date.now(),
    });
    if (decision.mode === 'seal') {
      decision.key.key.fill(0);
      return { mode: 'seal', scope: decision.scope };
    }
    return decision;
  };
  const qortalLand = (groupId: number) =>
    renderHook(() => useQortalLandGroupSend(groupId, ME), { wrapper });
  return { store, chatDecides, qortalLand };
};

describe("a group whose privacy isn't known yet (switch off)", () => {
  it('waits in the chat and in Q-Land where sealed events were stored here; elsewhere as before', async () => {
    const { chatDecides, qortalLand } = run();
    await settle();
    expect(load).not.toHaveBeenCalled();
    expect(chatDecides(STORED_HERE)).toEqual({
      mode: 'wait',
      reason: 'privacy_unknown',
    });
    expect(chatDecides(FROM_KEY)).toEqual({ mode: 'plain' });
    expect(chatDecides(99)).toEqual({ mode: 'plain' });

    const land = qortalLand(STORED_HERE);
    expect(land.result.current.decide()).toEqual({
      mode: 'wait',
      reason: 'privacy_unknown',
    });
    expect(land.result.current.waitReason).toBe('privacy_unknown');
    expect(qortalLand(FROM_KEY).result.current.decide()).toEqual({
      mode: 'plain',
    });
  });
});

describe('the record is read again at once', () => {
  it('when main becomes ready after answering that it was not running', async () => {
    vi.useFakeTimers();
    record = null;
    const { chatDecides } = run([{ groupId: PRIVATE, isAdmin: false }]);
    await settle();
    expect(chatDecides(PRIVATE, true)).toEqual({
      mode: 'wait',
      reason: 'check_failed',
    });
    record = { groupIds: [], envelopeStoredGroupIds: [] };
    const reads = getE2eGroups.mock.calls.length;
    // No timer runs here: the readiness itself reads it.
    await act(async () => {
      ready?.({ state: 'ready' });
    });
    await settle();
    expect(getE2eGroups.mock.calls.length).toBe(reads + 1);
    expect(chatDecides(PRIVATE, true)).toEqual({ mode: 'plain' });
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('when a sealed event of a group arrives: its chat seals from then on', async () => {
    record = { groupIds: [PRIVATE], envelopeStoredGroupIds: [] };
    const { chatDecides } = run([{ groupId: PRIVATE, isAdmin: false }]);
    await settle();
    expect(chatDecides(PRIVATE, true)).toEqual({ mode: 'plain' });
    const reads = getE2eGroups.mock.calls.length;
    // A plain event and a DM envelope say nothing about the group.
    await act(async () => {
      chatEvent?.({
        event: { groupId: PRIVATE, encryptedPayload: '{"messageText":1}' },
      });
      chatEvent?.({
        event: { groupId: PRIVATE, encryptedPayload: envelope('d') },
      });
    });
    await settle();
    expect(getE2eGroups.mock.calls.length).toBe(reads);
    // Main stored a sealed event and upgraded its record.
    record = { groupIds: [PRIVATE], envelopeStoredGroupIds: [PRIVATE] };
    await act(async () => {
      chatEvent?.({
        event: { groupId: PRIVATE, encryptedPayload: envelope('g') },
      });
    });
    await settle();
    expect(getE2eGroups.mock.calls.length).toBe(reads + 1);
    expect(chatDecides(PRIVATE, true)).toEqual({ mode: 'seal', scope: 'g' });
  });
});
