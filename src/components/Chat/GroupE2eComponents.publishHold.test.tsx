/**
 * After "Turn on encryption" or "Create the admin key" succeeds, the chat's
 * places offer nothing while the new key is on its way (the publish's hold,
 * set by the real key loader hook from the publish): the key list here
 * doesn't hold the new file yet, so the state still asks for a first key,
 * and a second click would pay for another key. The button says the new key is coming,
 * and comes back once the hold ends with no file. Only the fee, the publish
 * action's network part, the window's IPC and the key file reads are
 * stand-ins; the button, the hook, the loader and the strings are real.
 */
import type { ReactElement } from 'react';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from '@testing-library/react';
import { Provider, createStore } from 'jotai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  fee: vi.fn(),
  publish: vi.fn(),
  show: vi.fn(),
  load: vi.fn(),
}));
vi.mock('../../App', async () => ({
  QORTAL_APP_CONTEXT: (await import('react')).createContext(null),
  pauseAllQueues: vi.fn(),
  resumeAllQueues: vi.fn(),
  getBaseApiReact: () => 'http://node',
}));
vi.mock('../../background/background.ts', () => ({ getFee: mocks.fee }));
vi.mock('../Group/groupKeyPublish', () => ({
  publishGroupKeyUpdate: mocks.publish,
  groupKeyPublishFailureKey: (code: string) => `failure:${code}`,
}));
vi.mock('../Group/groupKeyUnionLoader', () => ({
  loadGroupKeyUnion: mocks.load,
}));
vi.mock('../Group/NotifyAdminsButton', () => ({
  NotifyAdminsButton: () => null,
}));

// Initialises the shared i18n instance so the real strings resolve.
import '../../i18n/i18n';
import {
  bytesToBase64,
  keyFingerprint,
} from '../../../electron/src/reticulum-e2e';
import { QORTAL_APP_CONTEXT } from '../../App';
import { memberGroupsAtom, userInfoAtom } from '../../atoms/global';
import { dropGroupSendingKeys } from '../../lib/reticulum/e2eGroupKeys';
import { executeEvent } from '../../utils/events';
import { GROUP_KEY_PUBLISHED_EVENT } from '../Group/groupKeyEvents';
import {
  GROUP_KEY_PROMPT_HOLD_MS,
  useGroupE2eKeyLoader,
} from '../Group/useGroupE2eKeyLoader';
import { GroupE2eComposerNotice } from './GroupE2eComposerNotice';
import { GroupE2eHeaderStatus } from './GroupE2eHeaderStatus';

const ACCOUNT = 'QaccountAAAAAAAAAAAAAAAAAAAAAAAAAA';
const GROUP = 1224;

let store: ReturnType<typeof createStore>;

/** The key loader as Group.tsx runs it, for an admin of the group. */
function Loader() {
  useGroupE2eKeyLoader({
    account: ACCOUNT,
    locked: false,
    groups: [{ groupId: GROUP, isAdmin: true }],
  });
  return null;
}

async function show(ui: ReactElement) {
  await act(async () => {
    render(
      <Provider store={store}>
        <QORTAL_APP_CONTEXT.Provider value={{ show: mocks.show } as never}>
          <Loader />
          {ui}
        </QORTAL_APP_CONTEXT.Provider>
      </Provider>
    );
  });
  await settle();
}

const settle = () =>
  act(async () => {
    for (let i = 0; i < 30; i++) await Promise.resolve();
  });

const groupKey = (groupId: number, scope: 'g' | 'a') => {
  const key = new Uint8Array(32).fill(7);
  return {
    status: 'ok',
    groupId,
    scope,
    collisions: [],
    entries: [
      {
        keyNumber: 3,
        fingerprint: keyFingerprint(key),
        entry: { messageKey: bytesToBase64(key) },
        publisher: 'Admin One',
        publishedAt: 1,
        current: true,
      },
    ],
  };
};

const noFile = (groupId: number, scope: 'g' | 'a') => ({
  status: 'no_file',
  groupId,
  scope,
  entries: [],
  collisions: [],
});

let marked: number[];

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  store = createStore();
  // An account with a registered name: a key is published under one.
  store.set(userInfoAtom, { address: ACCOUNT, name: 'Tester' } as never);
  store.set(memberGroupsAtom, [
    { groupId: GROUP, groupName: 'qchat-e2e-test-1' },
  ] as never);
  marked = [];
  (window as unknown as { reticulumChat: unknown }).reticulumChat = {
    setE2eKeys: vi.fn(async () => ({ success: true })),
    onKeysNeeded: vi.fn(() => () => {}),
    getE2eGroups: vi.fn(async () => ({
      success: true,
      groupIds: marked,
      envelopeStoredGroupIds: marked,
    })),
    markE2eGroup: vi.fn(async () => ({ success: true })),
    onReadinessChanged: vi.fn(() => () => {}),
    onGroupKeyNotice: vi.fn(() => () => {}),
  };
  mocks.fee.mockReset().mockResolvedValue({ fee: '0.01' });
  mocks.show.mockReset().mockResolvedValue(undefined);
  // The publish succeeds and says so as the real one does; the new file
  // isn't listed on QDN yet, so loads keep finding the old state.
  mocks.publish.mockReset().mockImplementation(async ({ groupId, scope }) => {
    executeEvent(GROUP_KEY_PUBLISHED_EVENT, {
      account: ACCOUNT,
      groupId,
      scope,
      keyNumber: 1,
    });
    return {
      ok: true,
      account: ACCOUNT,
      groupId,
      scope,
      keyNumber: 1,
      fingerprint: '0011223344556677',
      memberCount: 3,
      first: true,
      response: { signature: 'TX' },
      notice: { ok: true },
    };
  });
  mocks.load.mockReset();
});

afterEach(() => {
  cleanup();
  delete (window as unknown as { reticulumChat?: unknown }).reticulumChat;
  dropGroupSendingKeys();
  vi.useRealTimers();
});

const click = async (name: string) => {
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name }));
  });
  await settle();
};

describe('a key publish that succeeded is not offered again while its key is on its way', () => {
  it('"Turn on encryption" in the header', async () => {
    mocks.load.mockImplementation(async (groupId, scope) =>
      noFile(groupId, scope)
    );
    await show(
      <GroupE2eHeaderStatus
        groupId={GROUP}
        isAdmin
        status="not_encrypted_yet"
      />
    );
    // No admin key file either: the same click makes the admin key too.
    const turnOn = 'Turn on encryption (0.01 QORT + 0.01 QORT)';
    await click(turnOn);
    expect(mocks.publish.mock.calls).toEqual([
      [{ groupId: GROUP, scope: 'g' }],
      [{ groupId: GROUP, scope: 'a', firstOnly: true }],
    ]);
    const waiting = screen.getByRole('button', {
      name: 'Getting the new group key…',
    });
    expect(waiting).toHaveProperty('disabled', true);
    await act(async () => {
      fireEvent.click(waiting);
    });
    await settle();
    expect(mocks.publish).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('button', { name: turnOn })).toBeNull();
    // The hold ends with no file found: the offer comes back.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(GROUP_KEY_PROMPT_HOLD_MS + 100);
    });
    await settle();
    expect(screen.getByRole('button', { name: turnOn })).toHaveProperty(
      'disabled',
      false
    );
  });

  it('"Create the admin key" in the composer notice', async () => {
    // The group key covers this admin; no admin key file yet.
    marked = [GROUP];
    mocks.load.mockImplementation(async (groupId, scope) =>
      scope === 'g' ? groupKey(groupId, scope) : noFile(groupId, scope)
    );
    await show(
      <GroupE2eComposerNotice groupId={GROUP} isAdmin reason="no_admin_key" />
    );
    await click('Create the admin key (0.01 QORT)');
    expect(mocks.publish).toHaveBeenCalledTimes(1);
    expect(mocks.publish).toHaveBeenCalledWith({ groupId: GROUP, scope: 'a' });
    const waiting = screen.getByRole('button', {
      name: 'Getting the new admin key…',
    });
    expect(waiting).toHaveProperty('disabled', true);
    await act(async () => {
      fireEvent.click(waiting);
    });
    await settle();
    expect(mocks.publish).toHaveBeenCalledTimes(1);
  });
});
