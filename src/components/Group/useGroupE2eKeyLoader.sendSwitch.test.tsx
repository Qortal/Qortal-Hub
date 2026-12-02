/**
 * The window's group key loader is told the group send switch: with it on, a
 * member the newest key file leaves out waits for the key in any group,
 * recorded or not, so the loader looks for that key every 2 minutes there too
 * (groupE2eKeyLoader.record.test.ts).
 */
import { createElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import type { GroupKeyLoaderDeps } from './groupE2eKeyLoader';

const { flags, made } = vi.hoisted(() => ({
  flags: { groupSend: false },
  made: [] as GroupKeyLoaderDeps[],
}));

vi.mock('../../constants/featureFlags', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../constants/featureFlags')>();
  return {
    ...actual,
    get qchatE2eGroupSend() {
      return flags.groupSend;
    },
  };
});

vi.mock('./groupKeyUnionLoader', () => ({
  loadGroupKeyUnion: vi.fn(async (groupId: number, scope: 'g' | 'a') => ({
    status: 'no_file',
    groupId,
    scope,
    entries: [],
    collisions: [],
  })),
}));

vi.mock('./groupE2eKeyLoader', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./groupE2eKeyLoader')>();
  class RecordingLoader extends actual.GroupE2eKeyLoader {
    constructor(deps: GroupKeyLoaderDeps) {
      super(deps);
      made.push(deps);
    }
  }
  return { ...actual, GroupE2eKeyLoader: RecordingLoader };
});

import { useGroupE2eKeyLoader } from './useGroupE2eKeyLoader';

const unsubscribe = () => () => undefined;

beforeEach(() => {
  made.length = 0;
  (window as unknown as { reticulumChat: unknown }).reticulumChat = {
    setE2eKeys: vi.fn(async () => ({ success: true })),
    onKeysNeeded: vi.fn(unsubscribe),
    getE2eGroups: vi.fn(async () => ({ success: true, groupIds: [] })),
    markE2eGroup: vi.fn(async () => ({ success: true })),
    onReadinessChanged: vi.fn(unsubscribe),
    onGroupKeyNotice: vi.fn(unsubscribe),
  };
});

afterEach(() => {
  delete (window as unknown as { reticulumChat?: unknown }).reticulumChat;
});

const sendSwitchSeen = async (on: boolean) => {
  flags.groupSend = on;
  const store = createStore();
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(Provider, { store }, children);
  const view = renderHook(
    () =>
      useGroupE2eKeyLoader({
        account: 'QaccountOne',
        groups: [{ groupId: 5, isAdmin: false }],
        locked: false,
      }),
    { wrapper }
  );
  await act(async () => {
    for (let i = 0; i < 20; i++) await Promise.resolve();
  });
  view.unmount();
  expect(made).toHaveLength(1);
  return made[0].sendSwitchOn;
};

describe('the group key loader in the window and the group send switch', () => {
  it('is told the switch is on', async () => {
    expect(await sendSwitchSeen(true)).toBe(true);
  });

  it('is told the switch is off', async () => {
    expect(await sendSwitchSeen(false)).toBe(false);
  });
});
