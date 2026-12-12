/**
 * The seam between the group key loader and the chat's send policy: the loader
 * (the real hook, as Group.tsx runs it) feeds the sending keys and the key
 * states, and `decideGroupSend` seals with exactly those keys, for the group
 * key and the admin key; the keys go on lock, sign-out and account switch;
 * a notice's wait for a newer key holds one (group, scope) only, and ends
 * when the loader holds that key. Only the window's IPC and the key file
 * reads are stand-ins.
 */
import { createElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { createStore, Provider } from 'jotai';

const { load } = vi.hoisted(() => ({ load: vi.fn() }));
vi.mock('../Group/groupKeyUnionLoader', () => ({ loadGroupKeyUnion: load }));

import {
  bytesToBase64,
  keyFingerprint,
} from '../../../electron/src/reticulum-e2e';
import { groupE2eKeyStatesAtom } from '../../atoms/groupE2eKeys';
import {
  dropGroupSendingKeys,
  getGroupSendingKey,
} from '../../lib/reticulum/e2eGroupKeys';
import { executeEvent } from '../../utils/events';
import {
  GROUP_KEY_NOTICE_EVENT,
  useGroupE2eKeyLoader,
} from '../Group/useGroupE2eKeyLoader';
import { decideGroupSend } from './groupE2eSendPolicy';

const A = 'QaccountAAAAAAAAAAAAAAAAAAAAAAAAAA';
const B = 'QaccountBBBBBBBBBBBBBBBBBBBBBBBBBB';
const ENCRYPTING = 5;
const RECORDED_FROM_KEY = 6;

const keyOf = (fill: number) => new Uint8Array(32).fill(fill);
/** The key a list holds: one per (group, scope), numbered as asked. */
const fillFor = (groupId: number, scope: 'g' | 'a', keyNumber: number) =>
  groupId * 10 + (scope === 'a' ? 5 : 0) + keyNumber;

let adminKeyNumber: number;
let keyNotice: ((notice: unknown) => void) | null;

const result = (groupId: number, scope: 'g' | 'a', keyNumber: number) => {
  const key = keyOf(fillFor(groupId, scope, keyNumber));
  return {
    status: 'ok',
    groupId,
    scope,
    collisions: [],
    entries: [
      {
        keyNumber,
        fingerprint: keyFingerprint(key),
        entry: { messageKey: bytesToBase64(key), recipients: [A] },
        publisher: 'Admin One',
        publishedAt: 1,
        current: true,
      },
    ],
  };
};

const settle = () =>
  act(async () => {
    for (let i = 0; i < 30; i++) await Promise.resolve();
  });

beforeEach(() => {
  adminKeyNumber = 1;
  keyNotice = null;
  (window as unknown as { reticulumChat: unknown }).reticulumChat = {
    setE2eKeys: vi.fn(async () => ({ success: true })),
    onKeysNeeded: vi.fn(() => () => {}),
    getE2eGroups: vi.fn(async () => ({
      success: true,
      groupIds: [ENCRYPTING, RECORDED_FROM_KEY],
      envelopeStoredGroupIds: [ENCRYPTING],
    })),
    markE2eGroup: vi.fn(async () => ({ success: true })),
    onReadinessChanged: vi.fn(() => () => {}),
    onGroupKeyNotice: vi.fn((cb) => {
      keyNotice = cb;
      return () => {
        keyNotice = null;
      };
    }),
  };
  load
    .mockReset()
    .mockImplementation(async (groupId: number, scope: 'g' | 'a') =>
      result(groupId, scope, scope === 'a' ? adminKeyNumber : 1)
    );
});

afterEach(() => {
  delete (window as unknown as { reticulumChat?: unknown }).reticulumChat;
  dropGroupSendingKeys();
});

const run = (account = A) => {
  const store = createStore();
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(Provider, { store }, children);
  const view = renderHook(
    (props: { account: string; locked: boolean }) =>
      useGroupE2eKeyLoader({
        account: props.account,
        locked: props.locked,
        groups: [
          { groupId: ENCRYPTING, isAdmin: true },
          { groupId: RECORDED_FROM_KEY, isAdmin: false },
        ],
      }),
    { initialProps: { account, locked: false }, wrapper }
  );
  const decide = (
    groupId: number,
    wantScope: 'g' | 'a',
    over: { account?: string; sendSwitchOn?: boolean; locked?: boolean } = {}
  ) => {
    const states = store.get(groupE2eKeyStatesAtom);
    const forAccount = over.account ?? account;
    return decideGroupSend({
      sendSwitchOn: over.sendSwitchOn ?? true,
      isPrivate: true,
      keyState:
        states.account === forAccount
          ? (states.states[String(groupId)] ?? null)
          : null,
      wantScope,
      account: forAccount,
      groupId,
      locked: over.locked ?? false,
      now: Date.now(),
    });
  };
  return { ...view, store, decide };
};

const sealedWith = (
  decision: ReturnType<typeof decideGroupSend>,
  groupId: number,
  scope: 'g' | 'a',
  keyNumber: number
) => {
  expect(decision).toMatchObject({ mode: 'seal', scope });
  if (decision.mode !== 'seal') return;
  expect(decision.key.keyNumber).toBe(keyNumber);
  expect(decision.key.fingerprint).toBe(
    keyFingerprint(keyOf(fillFor(groupId, scope, keyNumber)))
  );
  decision.key.key.fill(0);
};

describe("the loader's keys seal", () => {
  it('seals with the loaded group key and, for an admin, the loaded admin key', async () => {
    const { decide } = run();
    await settle();
    sealedWith(decide(ENCRYPTING, 'g'), ENCRYPTING, 'g', 1);
    sealedWith(decide(ENCRYPTING, 'a'), ENCRYPTING, 'a', 1);
    // A member's Hub loads no admin key: admins-only messages wait.
    expect(decide(RECORDED_FROM_KEY, 'a')).toEqual({
      mode: 'wait',
      reason: 'no_admin_key',
    });
  });

  it('with the send switch off seals only where sealed events were stored here', async () => {
    const { decide, store } = run();
    await settle();
    expect(
      store.get(groupE2eKeyStatesAtom).states[String(RECORDED_FROM_KEY)].g
    ).toMatchObject({ marked: true, envelopeStored: false });
    sealedWith(
      decide(ENCRYPTING, 'g', { sendSwitchOn: false }),
      ENCRYPTING,
      'g',
      1
    );
    expect(decide(RECORDED_FROM_KEY, 'g', { sendSwitchOn: false })).toEqual({
      mode: 'plain',
    });
    sealedWith(decide(RECORDED_FROM_KEY, 'g'), RECORDED_FROM_KEY, 'g', 1);
  });

  it.each([
    [
      'locked',
      (view: ReturnType<typeof run>) =>
        view.rerender({ account: A, locked: true }),
    ],
    [
      'signed out',
      (view: ReturnType<typeof run>) =>
        view.rerender({ account: '', locked: false }),
    ],
    [
      'another account signed in',
      (view: ReturnType<typeof run>) =>
        view.rerender({ account: B, locked: false }),
    ],
    ['unmounted', (view: ReturnType<typeof run>) => view.unmount()],
  ])(
    'drops the keys when %s: nothing seals for that account',
    async (_name, act_) => {
      const view = run();
      await settle();
      expect(
        getGroupSendingKey({ account: A, groupId: ENCRYPTING, scope: 'g' })
      ).not.toBeNull();
      act(() => act_(view));
      await settle();
      for (const scope of ['g', 'a'] as const) {
        expect(
          getGroupSendingKey({ account: A, groupId: ENCRYPTING, scope })
        ).toBeNull();
      }
      // Even with key states still showing the group as covered.
      const decision = decideGroupSend({
        sendSwitchOn: true,
        isPrivate: true,
        keyState: {
          g: { state: 'covered', marked: true, keyNumber: 1 },
          a: { state: 'covered', marked: true, keyNumber: 1 },
        },
        wantScope: 'g',
        account: A,
        groupId: ENCRYPTING,
        locked: false,
        now: Date.now(),
      });
      expect(decision).toEqual({ mode: 'wait', reason: 'checking' });
    }
  );

  it("a notice's wait for a newer key holds that (group, scope) only, until the loader holds it", async () => {
    const { decide, store } = run();
    await settle();
    act(() =>
      keyNotice?.({
        groupId: ENCRYPTING,
        scope: 'a',
        keyNumber: 2,
        fingerprint: '0011223344556677',
        memberCount: 2,
        kind: 'n',
        signer: 'QadminTwo',
        receivedAt: 1,
      })
    );
    await settle();
    const states = store.get(groupE2eKeyStatesAtom).states[String(ENCRYPTING)];
    expect(states.a?.awaitingKey?.keyNumber).toBe(2);
    expect(states.g?.awaitingKey).toBeUndefined();
    const waiting = decide(ENCRYPTING, 'a');
    expect(waiting).toMatchObject({ mode: 'wait', reason: 'awaiting_key' });
    expect((waiting as { until?: number }).until).toBe(
      states.a?.awaitingKey?.until
    );
    sealedWith(decide(ENCRYPTING, 'g'), ENCRYPTING, 'g', 1);
    sealedWith(decide(RECORDED_FROM_KEY, 'g'), RECORDED_FROM_KEY, 'g', 1);

    // The new admin key file arrives: the next load holds key 2.
    adminKeyNumber = 2;
    act(() => executeEvent(GROUP_KEY_NOTICE_EVENT, { groupId: ENCRYPTING }));
    await settle();
    expect(
      store.get(groupE2eKeyStatesAtom).states[String(ENCRYPTING)].a?.awaitingKey
    ).toBeUndefined();
    sealedWith(decide(ENCRYPTING, 'a'), ENCRYPTING, 'a', 2);
  });
});
