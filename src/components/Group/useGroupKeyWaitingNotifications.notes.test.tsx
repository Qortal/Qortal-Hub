/**
 * A member's "Notify the admins" note and the admin Hub's own check meet in
 * one bell entry per group: the note pops it up again instead of adding an
 * entry of its own. Both hooks are real here, as WebSocketNotifications runs
 * them side by side.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { getDefaultStore } from 'jotai';

const {
  adminGroupsAtomHolder,
  fireOsNotificationPayment,
  notificationsAtomHolder,
} = vi.hoisted(() => ({
  adminGroupsAtomHolder: { atom: null as any },
  fireOsNotificationPayment: vi.fn(),
  notificationsAtomHolder: { atom: null as any },
}));

vi.mock('../../App', () => ({ getBaseApiReact: () => 'http://node' }));
vi.mock('../../background/background', () => ({ fireOsNotificationPayment }));
vi.mock('../../i18n/i18n', () => ({
  default: {
    language: 'en',
    t: (key: string, options: Record<string, unknown> = {}) =>
      [
        key.replace('group:access_requests.', ''),
        options.name ?? options.first ?? '',
        options.group ?? '',
      ].join('|'),
  },
  supportedLanguages: { en: { name: 'English' } },
}));
vi.mock('../../utils/qChatNotificationSettings', () => ({
  getNotifyOnAccessRequests: async () => true,
  getNotificationDeliveryMethod: async () => 'native',
}));
vi.mock('../../utils/reticulumDmNotifications', () => ({
  isHubBeingViewed: () => false,
}));
vi.mock('../../atoms/global', async () => {
  const { atom } = await import('jotai');
  notificationsAtomHolder.atom = atom<any[]>([]);
  adminGroupsAtomHolder.atom = atom<any[]>([]);
  return {
    myGroupsWhereIAmAdminAtom: adminGroupsAtomHolder.atom,
    paymentNotificationsAtom: notificationsAtomHolder.atom,
  };
});

import {
  groupE2eKeyStatesAtom,
  groupKeyPromptHoldsAtom,
} from '../../atoms/groupE2eKeys';
import { useGroupAccessNotifications } from './useGroupAccessNotifications';
import { useGroupKeyWaitingNotifications } from './useGroupKeyWaitingNotifications';

const ADMIN = 'QAdminAccountPlaceholder000000000';
const ALICE = 'QAlicePlaceholder0000000000000000';
const BOB = 'QBobPlaceholder000000000000000000';

let accessListener: ((payload: unknown) => void) | null;

function respond(body: unknown, ok = true) {
  return { ok, status: ok ? 200 : 500, json: async () => body };
}

async function flush() {
  await act(async () => {
    for (let i = 0; i < 80; i += 1) await Promise.resolve();
  });
}

const store = () => getDefaultStore();
const inApp = () => store().get(notificationsAtomHolder.atom) as any[];
const ids = () => inApp().map((item) => item.notificationId);
const osTexts = () =>
  fireOsNotificationPayment.mock.calls.map((call) => String(call[2]));

const note = (groupId: number, requester: string) =>
  act(async () => {
    accessListener?.({
      groupId,
      adminAddress: ADMIN,
      requesterAddress: requester,
      reason: 'key',
    });
  });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
  window.localStorage.clear();
  store().set(notificationsAtomHolder.atom, []);
  store().set(adminGroupsAtomHolder.atom, [{ groupId: 7 }, { groupId: 8 }]);
  // Group 7: the newest key covers this admin, and not Alice. Group 8: this
  // admin's Hub has no key state for it.
  store().set(groupE2eKeyStatesAtom, {
    account: ADMIN,
    states: {
      '7': {
        g: {
          state: 'covered',
          marked: true,
          keyNumber: 1,
          currentKeyNumber: 1,
          newestPublishedAt: 1_000,
          recipients: [ADMIN, BOB],
        },
      },
    },
  });
  store().set(groupKeyPromptHoldsAtom, { account: '', holds: {} });
  fireOsNotificationPayment.mockReset();
  accessListener = null;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      const path = String(url).replace('http://node', '');
      if (path.startsWith('/groups/joinrequests/')) return respond([]);
      if (path.startsWith('/groups/members/7')) {
        return respond({
          members: [ADMIN, ALICE, BOB].map((member) => ({
            member,
            joined: 10,
          })),
        });
      }
      const group = path.match(/^\/groups\/(\d+)$/);
      if (group) return respond({ groupName: `Group ${group[1]}` });
      if (path.includes(ALICE)) return respond({ name: 'Alice' });
      if (path.includes(BOB)) return respond({ name: 'Bob' });
      return respond({ error: 'not found' }, false);
    })
  );
  (window as any).reticulumChat = {
    onGroupAccessRequest: (cb: (payload: unknown) => void) => {
      accessListener = cb;
      return () => {
        accessListener = null;
      };
    },
  };
  // Core confirms the member.
  (window as any).sendMessage = vi.fn(
    async (_action: string, input: { addresses: string[] }) =>
      input.addresses.map((address) => ({ address, isMember: true }))
  );
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  delete (window as any).reticulumChat;
});

const renderBoth = async () => {
  renderHook(() => {
    useGroupAccessNotifications(ADMIN);
    useGroupKeyWaitingNotifications(ADMIN);
  });
  await flush();
};

describe('"Notify the admins" for the group key, on an admin Hub that checks', () => {
  it('pops up the one group entry instead of adding one for the member', async () => {
    await renderBoth();
    expect(ids()).toEqual(['group-key-waiting-7']);
    expect(osTexts()).toEqual([]);

    await note(7, ALICE);
    await flush();
    expect(ids()).toEqual(['group-key-waiting-7']);
    expect(osTexts()).toEqual(['key_waiting_one_name|Alice|Group 7']);
  });

  it("keeps the member's own entry where this Hub doesn't find them waiting", async () => {
    await renderBoth();
    // Bob is in the newest key, as far as this Hub can tell.
    await note(7, BOB);
    // Group 8 has no key state here.
    await note(8, ALICE);
    await flush();
    expect(ids().sort()).toEqual([
      `group-key-requests-7-${BOB}`,
      `group-key-requests-8-${ALICE}`,
      'group-key-waiting-7',
    ]);
  });

  it("takes down a member's own entry once the group entry names them", async () => {
    // The note came before this Hub's check found Alice (its key state
    // wasn't loaded yet).
    const keys = store().get(groupE2eKeyStatesAtom);
    store().set(groupE2eKeyStatesAtom, { account: ADMIN, states: {} });
    await renderBoth();
    await note(7, ALICE);
    await flush();
    expect(ids()).toEqual([`group-key-requests-7-${ALICE}`]);

    await act(async () => {
      store().set(groupE2eKeyStatesAtom, keys);
    });
    await flush();
    expect(ids()).toEqual(['group-key-waiting-7']);
  });

  it('pops the group entry up for a note that comes while Hub is locked', async () => {
    await renderBoth();
    const keys = store().get(groupE2eKeyStatesAtom);
    await act(async () => {
      store().set(groupE2eKeyStatesAtom, {
        account: ADMIN,
        states: { '7': { g: { state: 'loading', marked: true } } },
      });
    });
    await note(7, ALICE);
    await flush();
    expect(ids()).toEqual(['group-key-waiting-7']);
    expect(osTexts()).toEqual(['key_waiting_one_name|Alice|Group 7']);

    // Unlocked: still the one entry.
    await act(async () => {
      store().set(groupE2eKeyStatesAtom, keys);
    });
    await flush();
    expect(ids()).toEqual(['group-key-waiting-7']);
  });

  it('pops the group entry up for a note that comes while a newer key spreads', async () => {
    await renderBoth();
    await act(async () => {
      store().set(groupKeyPromptHoldsAtom, {
        account: ADMIN,
        holds: { '7:g': { keyNumber: 2, until: Date.now() + 600_000 } },
      });
    });
    await flush();
    await note(7, ALICE);
    await flush();
    expect(ids()).toEqual(['group-key-waiting-7']);
    expect(osTexts()).toEqual(['key_waiting_one_name|Alice|Group 7']);
  });
});
