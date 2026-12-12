import { act, cleanup, renderHook } from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../constants/featureFlags', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../constants/featureFlags')>()),
  qchatE2eGroupSend: true,
}));

import { keyFingerprint } from '../../../electron/src/reticulum-e2e';
import { groupsPropertiesAtom, userInfoAtom } from '../../atoms/global';
import { groupE2eKeyStatesAtom } from '../../atoms/groupE2eKeys';
import { appLockedAtom } from '../../atoms/presence';
import {
  dropGroupSendingKeys,
  setGroupSendingKey,
} from '../../lib/reticulum/e2eGroupKeys';
import type { GroupKeyStateInfo } from '../Group/groupE2eKeyLoader';
import {
  qortalLandGroupIsPrivate,
  qortalLandWaitTextKey,
  useQortalLandGroupSend,
} from './useQortalLandGroupSend';
import en from '../../i18n/locales/en/group.json';

const ME = 'QmeBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB';
const GROUP = 1224;

function hold(keyNumber: number, fill = 5) {
  const key = new Uint8Array(32).fill(fill);
  key[0] = 1;
  setGroupSendingKey({
    account: ME,
    groupId: GROUP,
    scope: 'g',
    key: { keyNumber, fingerprint: keyFingerprint(key), key },
  });
}

function setup(options: {
  isOpen?: boolean;
  g?: GroupKeyStateInfo;
  account?: string;
  locked?: boolean;
  userInfo?: { address: string; name?: string } | null;
}) {
  const store = createStore();
  if (options.userInfo !== undefined) {
    store.set(userInfoAtom, options.userInfo as never);
  }
  if (options.isOpen !== undefined) {
    store.set(groupsPropertiesAtom as any, {
      [String(GROUP)]: { isOpen: options.isOpen },
    });
  }
  store.set(groupE2eKeyStatesAtom, {
    account: options.account ?? ME,
    states: options.g ? { [String(GROUP)]: { g: options.g } } : {},
  });
  store.set(appLockedAtom, options.locked === true);
  const wrapper = ({ children }: { children: ReactNode }) => (
    <Provider store={store}>{children}</Provider>
  );
  const hook = renderHook(() => useQortalLandGroupSend(GROUP, ME), {
    wrapper,
  });
  return { store, ...hook };
}

afterEach(() => {
  // Unmounted first: dropping the keys notifies mounted hooks.
  cleanup();
  dropGroupSendingKeys();
});

describe('Q-Land chat follows the group key', () => {
  it('stays plain in a public group', () => {
    const { result } = setup({ isOpen: true });
    expect(result.current.decide()).toEqual({ mode: 'plain' });
    expect(result.current.waitReason).toBeNull();
    expect(result.current.encrypts).toBe(false);
  });

  it('seals with the held sending key in a group that encrypts', () => {
    hold(3);
    const { result } = setup({
      isOpen: false,
      g: { state: 'covered', marked: true, keyNumber: 3 },
    });
    const decision = result.current.decide();
    expect(decision).toMatchObject({ mode: 'seal', scope: 'g' });
    if (decision.mode === 'seal') expect(decision.key.keyNumber).toBe(3);
    expect(result.current.waitReason).toBeNull();
    expect(result.current.encrypts).toBe(true);
  });

  it('says why a member the key leaves out can not send, until the key comes', () => {
    const { result, store } = setup({
      isOpen: false,
      g: { state: 'not_covered', marked: true, keyNumber: 4 },
    });
    expect(result.current.waitReason).toBe('not_covered');
    expect(result.current.decide()).toMatchObject({
      mode: 'wait',
      reason: 'not_covered',
    });
    // A key held while the newest file leaves this account out doesn't make
    // it send: the file that names it does.
    act(() => hold(4));
    expect(result.current.waitReason).toBe('not_covered');
    act(() =>
      store.set(groupE2eKeyStatesAtom, {
        account: ME,
        states: {
          [String(GROUP)]: {
            g: { state: 'covered', marked: true, keyNumber: 4 },
          },
        },
      })
    );
    expect(result.current.waitReason).toBeNull();
    expect(result.current.decide()).toMatchObject({ mode: 'seal' });
  });

  it('tells an admin by the admin key slot Hub keeps only for admins', () => {
    const member = setup({
      isOpen: false,
      g: { state: 'error', errorReason: 'no_file', marked: true },
    });
    expect(member.result.current.adminKeyLoaded).toBe(false);
    cleanup();
    const { result, store } = setup({ isOpen: false });
    act(() =>
      store.set(groupE2eKeyStatesAtom, {
        account: ME,
        states: {
          [String(GROUP)]: {
            g: { state: 'error', errorReason: 'no_file', marked: true },
            a: { state: 'no_key', marked: true },
          },
        },
      })
    );
    expect(result.current.adminKeyLoaded).toBe(true);
  });

  it("ignores another account's key states", () => {
    hold(3);
    const { result } = setup({
      isOpen: false,
      account: 'QsomeoneElseCCCCCCCCCCCCCCCCCCCCC',
      g: { state: 'covered', marked: true, keyNumber: 3 },
    });
    expect(result.current.decide()).toMatchObject({ mode: 'wait' });
    expect(result.current.encrypts).toBe(false);
  });

  it('waits while Hub is locked', () => {
    hold(3);
    const { result } = setup({
      isOpen: false,
      locked: true,
      g: { state: 'covered', marked: true, keyNumber: 3 },
    });
    expect(result.current.waitReason).toBe('locked');
  });

  it('waits while the group is not known to be private or public', () => {
    const { result } = setup({});
    expect(result.current.waitReason).toBe('privacy_unknown');
    expect(qortalLandGroupIsPrivate(0, {})).toBe(false);
  });

  it('has an English text for every reason', () => {
    const texts = en.qland_e2e.waiting as Record<string, string>;
    for (const reason of [
      'privacy_unknown',
      'checking',
      'check_failed',
      'not_covered',
      'awaiting_key',
      'no_admin_key',
      'newest_key_not_current',
      'locked',
    ] as const) {
      const key = qortalLandWaitTextKey(reason);
      expect(key).toBe(`group:qland_e2e.waiting.${reason}`);
      expect(texts[reason]).toBeTruthy();
    }
  });

  it('tells members the admins need to make the key, and admins that they can', () => {
    const texts = en.qland_e2e.waiting as Record<string, string>;
    const text = (key: string) =>
      texts[key.replace('group:qland_e2e.waiting.', '')];
    // No key file: a member is told an admin needs to make it.
    expect(text(qortalLandWaitTextKey('no_file'))).toBe(
      "The group key wasn't found, so nothing can be sent yet. An admin needs to make it."
    );
    expect(text(qortalLandWaitTextKey('no_file', { isAdmin: true }))).toBe(
      "The group key wasn't found, so nothing can be sent yet. You can make the group key."
    );
    // The newest key from a former admin: an admin who can make a new key is
    // told to; anyone else that a current admin makes one in the group's
    // admin panel (no admin is prompted where none kept the former admin's
    // file).
    const member =
      "The newest group key is no longer published by a current admin, so nothing can be sent until a current admin makes a new key in the group's admin panel.";
    expect(text(qortalLandWaitTextKey('newest_key_not_current'))).toBe(member);
    expect(
      text(qortalLandWaitTextKey('newest_key_not_current', { isAdmin: true }))
    ).toBe(member);
    expect(
      text(
        qortalLandWaitTextKey('newest_key_not_current', {
          isAdmin: true,
          canUpdateKey: true,
        })
      )
    ).toBe(
      'The newest group key is no longer published by a current admin. Make a new group key to send here.'
    );
    // An admin without a registered name can't make a key (it is published
    // under one): told what members are; not known yet, as an admin.
    for (const [reason, admin] of [
      ['no_file', { isAdmin: true }],
      ['newest_key_not_current', { isAdmin: true, canUpdateKey: true }],
    ] as const) {
      expect(
        qortalLandWaitTextKey(reason, { ...admin, hasRegisteredName: false })
      ).toBe(qortalLandWaitTextKey(reason));
      expect(
        qortalLandWaitTextKey(reason, { ...admin, hasRegisteredName: null })
      ).toBe(qortalLandWaitTextKey(reason, admin));
      expect(qortalLandWaitTextKey(reason, admin)).not.toBe(
        qortalLandWaitTextKey(reason)
      );
    }
  });

  it('says whether this account has a registered name to publish a key under (null: not known)', () => {
    for (const [userInfo, expected] of [
      [{ address: ME, name: 'Tester' }, true],
      [{ address: ME }, false],
      [{ address: ME, name: '' }, false],
      [{ address: 'QsomeoneElseCCCCCCCCCCCCCCCCCCCCC', name: 'Other' }, null],
      [null, null],
    ] as const) {
      const { result } = setup({ isOpen: false, userInfo });
      expect(result.current.hasRegisteredName).toBe(expected);
      cleanup();
    }
  });

  it('waits for a member the newest key file leaves out in a group this PC has not recorded', () => {
    hold(2);
    const { result } = setup({
      isOpen: false,
      g: { state: 'not_covered', marked: false, envelopeStored: false },
    });
    expect(result.current.waitReason).toBe('not_covered');
    expect(result.current.decide()).toEqual({
      mode: 'wait',
      reason: 'not_covered',
    });
    // Not called encrypted: whether it is can't be told here.
    expect(result.current.encrypts).toBe(false);
  });

  it('waits for a new key where the newest came from a former admin, and says whether this account can make one', () => {
    hold(3);
    const g: GroupKeyStateInfo = {
      state: 'covered',
      marked: true,
      keyNumber: 5,
      currentKeyNumber: 3,
      sendingKeyWithheld: 'newest_key_not_current',
    };
    const { result } = setup({ isOpen: false, g });
    expect(result.current.waitReason).toBe('newest_key_not_current');
    expect(result.current.decide()).toEqual({
      mode: 'wait',
      reason: 'newest_key_not_current',
    });
    expect(result.current.canUpdateGroupKey).toBe(true);
    cleanup();
    const left = setup({
      isOpen: false,
      g: { ...g, state: 'not_covered' },
    });
    expect(left.result.current.canUpdateGroupKey).toBe(false);
  });
});
