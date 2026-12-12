/**
 * A private group's admins are told who waits for the group key: found by
 * their own Hub (Core's members against the newest key), so members on any
 * Hub version are named. One bell entry per group; a pop-up only for someone
 * new, or for a member's "Notify the admins".
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { getDefaultStore } from 'jotai';

const {
  adminGroupsAtomHolder,
  fireOsNotificationPayment,
  getNotifyOnAccessRequests,
  notificationsAtomHolder,
} = vi.hoisted(() => ({
  adminGroupsAtomHolder: { atom: null as any },
  fireOsNotificationPayment: vi.fn(),
  getNotifyOnAccessRequests: vi.fn(async (_groupId: unknown) => true),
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
        options.second ?? '',
        options.third ?? '',
        options.count ?? '',
        options.group ?? '',
      ].join('|'),
  },
  supportedLanguages: { en: { name: 'English' } },
}));
vi.mock('../../utils/qChatNotificationSettings', () => ({
  getNotifyOnAccessRequests,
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
import type { GroupKeyStateInfo } from './groupE2eKeyLoader';
import {
  GROUP_KEY_WAITING_CHECK_MS,
  tellGroupKeyWaitingNote,
  useGroupKeyWaitingNotifications,
} from './useGroupKeyWaitingNotifications';

const ADMIN = 'QAdminAccountPlaceholder000000000';
const OTHER_ADMIN = 'QOtherAdminPlaceholder00000000000';
const ALICE = 'QAlicePlaceholder0000000000000000';
const BOB = 'QBobPlaceholder000000000000000000';
const CAROL = 'QCarolPlaceholder0000000000000000';
const SEEN_KEY = (address: string) =>
  `qortal-group-key-waiting-seen-v1-${address}`;
const NAMES: Record<string, string> = { [ALICE]: 'Alice', [BOB]: 'Bob' };

let members: Record<number, string[]>;
let failMembers: boolean;
let release: (() => void) | null;

function respond(body: unknown, ok = true) {
  return { ok, status: ok ? 200 : 500, json: async () => body };
}

async function flush() {
  await act(async () => {
    for (let i = 0; i < 60; i += 1) await Promise.resolve();
  });
}

const store = () => getDefaultStore();
const inApp = () => store().get(notificationsAtomHolder.atom) as any[];
const bellTexts = () => inApp().map((item) => String(item?.message?.en));
const osTexts = () =>
  fireOsNotificationPayment.mock.calls.map((call) => String(call[2]));
const memberReads = () =>
  (fetch as any).mock.calls.filter((call: unknown[]) =>
    String(call[0]).includes('/groups/members/')
  ).length;

const covered = (recipients: string[], keyNumber = 1): GroupKeyStateInfo => ({
  state: 'covered',
  marked: true,
  keyNumber,
  currentKeyNumber: keyNumber,
  newestPublishedAt: 1_000,
  recipients,
});

const setKeys = (states: Record<number, GroupKeyStateInfo>, account = ADMIN) =>
  act(async () => {
    store().set(groupE2eKeyStatesAtom, {
      account,
      states: Object.fromEntries(
        Object.entries(states).map(([groupId, g]) => [groupId, { g }])
      ),
    });
  });

const setAdminGroups = (groupIds: number[]) =>
  act(async () => {
    store().set(
      adminGroupsAtomHolder.atom,
      groupIds.map((groupId) => ({ groupId }))
    );
  });

const tick = async () => {
  await act(async () => {
    vi.advanceTimersByTime(GROUP_KEY_WAITING_CHECK_MS);
  });
  await flush();
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
  window.localStorage.clear();
  store().set(notificationsAtomHolder.atom, []);
  store().set(adminGroupsAtomHolder.atom, []);
  store().set(groupE2eKeyStatesAtom, { account: '', states: {} });
  store().set(groupKeyPromptHoldsAtom, { account: '', holds: {} });
  fireOsNotificationPayment.mockReset();
  getNotifyOnAccessRequests.mockReset();
  getNotifyOnAccessRequests.mockImplementation(async () => true);
  members = {};
  failMembers = false;
  release = null;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      const path = String(url).replace('http://node', '');
      const list = path.match(/^\/groups\/members\/(\d+)/);
      if (list) {
        if (release) {
          await new Promise<void>((resolve) => {
            const previous = release;
            release = () => {
              previous?.();
              resolve();
            };
          });
        }
        if (failMembers) return respond({}, false);
        return respond({
          members: (members[Number(list[1])] ?? []).map((member, index) => ({
            member,
            joined: 100 + index,
          })),
        });
      }
      const group = path.match(/^\/groups\/(\d+)$/);
      if (group) return respond({ groupName: `Group ${group[1]}` });
      const name = path.match(/^\/names\/primary\/(.+)$/);
      if (name) return respond({ name: NAMES[decodeURIComponent(name[1])] });
      return respond({ error: 'not found' }, false);
    })
  );
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** An admin of group 7, covered by its key, with Alice not in it. */
async function adminWithAliceWaiting() {
  members = { 7: [ADMIN, ALICE] };
  await setAdminGroups([7]);
  await setKeys({ 7: covered([ADMIN]) });
  const hook = renderHook(
    ({ address }) => useGroupKeyWaitingNotifications(address),
    { initialProps: { address: ADMIN } }
  );
  await flush();
  return hook;
}

describe('members waiting for the group key, for its admins', () => {
  it("shows the first check's waiting members in the bell, without a pop-up", async () => {
    await adminWithAliceWaiting();
    expect(bellTexts()).toEqual(['key_waiting_one_name|Alice||||Group 7']);
    expect(inApp()[0].data).toMatchObject({
      groupId: 7,
      qChatKeyRequest: true,
      keyWaiting: [ALICE],
      keyWaitingMembers: [{ address: ALICE, name: 'Alice' }],
    });
    expect(osTexts()).toEqual([]);
  });

  it('pops up when someone new starts waiting, naming everyone in one entry', async () => {
    await adminWithAliceWaiting();
    members = { 7: [ADMIN, ALICE, BOB] };
    await tick();
    expect(bellTexts()).toEqual(['key_waiting_two_names|Alice|Bob|||Group 7']);
    expect(osTexts()).toEqual(['key_waiting_two_names|Alice|Bob|||Group 7']);
    // A click opens the group, where the key prompt is.
    expect(fireOsNotificationPayment.mock.calls[0][5]).toEqual({
      from: 7,
      qChatKeyRequest: true,
    });

    // The same people at the next check: nothing new.
    await tick();
    expect(osTexts()).toHaveLength(1);
    expect(inApp()).toHaveLength(1);
  });

  it('names an address it has no name for', async () => {
    members = { 7: [ADMIN, CAROL] };
    await setAdminGroups([7]);
    await setKeys({ 7: covered([ADMIN]) });
    renderHook(() => useGroupKeyWaitingNotifications(ADMIN));
    await flush();
    expect(bellTexts()).toEqual([
      'key_waiting_one_name|QCarolP…00000||||Group 7',
    ]);
  });

  it('takes the entry down once a new key covers everyone', async () => {
    await adminWithAliceWaiting();
    await setKeys({ 7: covered([ADMIN, ALICE], 2) });
    await flush();
    expect(inApp()).toEqual([]);
    // Someone who waits after that is news again.
    members = { 7: [ADMIN, ALICE, BOB] };
    await tick();
    expect(osTexts()).toEqual(['key_waiting_one_name|Bob||||Group 7']);
  });

  it("doesn't pop up again after a restart for people already told about", async () => {
    const first = await adminWithAliceWaiting();
    members = { 7: [ADMIN, ALICE, BOB] };
    await tick();
    expect(osTexts()).toHaveLength(1);
    first.unmount();
    store().set(notificationsAtomHolder.atom, []);

    renderHook(() => useGroupKeyWaitingNotifications(ADMIN));
    await flush();
    // The bell shows who still waits; no pop-up.
    expect(bellTexts()).toEqual(['key_waiting_two_names|Alice|Bob|||Group 7']);
    expect(osTexts()).toHaveLength(1);
  });

  it('leaves a dismissed entry gone until who waits changes', async () => {
    await adminWithAliceWaiting();
    store().set(notificationsAtomHolder.atom, []);
    await tick();
    expect(inApp()).toEqual([]);
    members = { 7: [ADMIN, ALICE, BOB] };
    await tick();
    expect(bellTexts()).toEqual(['key_waiting_two_names|Alice|Bob|||Group 7']);
  });

  it('updates the entry quietly when someone stops waiting', async () => {
    members = { 7: [ADMIN, ALICE, BOB] };
    await setAdminGroups([7]);
    await setKeys({ 7: covered([ADMIN]) });
    renderHook(() => useGroupKeyWaitingNotifications(ADMIN));
    await flush();
    const created = inApp()[0].data.created;
    vi.setSystemTime(Date.now() + 60_000);
    members = { 7: [ADMIN, ALICE] };
    await tick();
    expect(bellTexts()).toEqual(['key_waiting_one_name|Alice||||Group 7']);
    expect(inApp()[0].data.created).toBe(created);
    expect(osTexts()).toEqual([]);
  });

  it("gives the entry the first three waiting members' names for their pictures", async () => {
    members = {
      7: [ADMIN, ALICE, CAROL, BOB, 'QDave0000000000000000000000000000'],
    };
    await setAdminGroups([7]);
    await setKeys({ 7: covered([ADMIN]) });
    renderHook(() => useGroupKeyWaitingNotifications(ADMIN));
    await flush();
    expect(inApp()[0].data.keyWaitingMembers).toEqual([
      { address: ALICE, name: 'Alice' },
      { address: CAROL, name: '' },
      { address: BOB, name: 'Bob' },
    ]);
  });

  it('counts the rest after two names', async () => {
    members = {
      7: [ADMIN, ALICE, BOB, CAROL, 'QDave0000000000000000000000000000'],
    };
    await setAdminGroups([7]);
    await setKeys({ 7: covered([ADMIN]) });
    renderHook(() => useGroupKeyWaitingNotifications(ADMIN));
    await flush();
    expect(bellTexts()).toEqual([
      'key_waiting_two_names_and_others|Alice|Bob||2|Group 7',
    ]);
  });

  it('tells only an admin the newest key covers', async () => {
    members = { 7: [ADMIN, ALICE] };
    await setAdminGroups([7]);
    await setKeys({
      7: { ...covered([OTHER_ADMIN]), state: 'not_covered' },
    });
    renderHook(() => useGroupKeyWaitingNotifications(ADMIN));
    await flush();
    await tick();
    expect(memberReads()).toBe(0);
    expect(inApp()).toEqual([]);
  });

  it("tells nobody who isn't an admin of the group", async () => {
    members = { 7: [ADMIN, ALICE] };
    await setKeys({ 7: covered([ADMIN]) });
    renderHook(() => useGroupKeyWaitingNotifications(ADMIN));
    await flush();
    expect(memberReads()).toBe(0);
    // Made an admin: checked at once.
    await setAdminGroups([7]);
    await flush();
    expect(bellTexts()).toEqual(['key_waiting_one_name|Alice||||Group 7']);
  });

  it('waits while a newer key spreads (the prompt is held back)', async () => {
    members = { 7: [ADMIN, ALICE] };
    await setAdminGroups([7]);
    await act(async () => {
      store().set(groupKeyPromptHoldsAtom, {
        account: ADMIN,
        holds: { '7:g': { keyNumber: 2, until: Date.now() + 600_000 } },
      });
    });
    await setKeys({ 7: covered([ADMIN]) });
    renderHook(() => useGroupKeyWaitingNotifications(ADMIN));
    await flush();
    expect(inApp()).toEqual([]);
    expect(memberReads()).toBe(0);
  });

  it('follows the group\'s "Join and group key requests" setting', async () => {
    getNotifyOnAccessRequests.mockImplementation(async () => false);
    await adminWithAliceWaiting();
    members = { 7: [ADMIN, ALICE, BOB] };
    await tick();
    expect(inApp()).toEqual([]);
    expect(osTexts()).toEqual([]);
  });

  it("keeps nothing it found from Core's member list it couldn't read", async () => {
    failMembers = true;
    await adminWithAliceWaiting();
    expect(inApp()).toEqual([]);
    expect(window.localStorage.getItem(SEEN_KEY(ADMIN))).toBeNull();
  });

  it('shows and records nothing after the account changed', async () => {
    members = { 7: [ADMIN, ALICE] };
    await setAdminGroups([7]);
    await setKeys({ 7: covered([ADMIN]) });
    release = () => undefined;
    const { rerender } = renderHook(
      ({ address }) => useGroupKeyWaitingNotifications(address),
      { initialProps: { address: ADMIN } }
    );
    await flush();
    rerender({ address: OTHER_ADMIN });
    await act(async () => release?.());
    release = null;
    await flush();
    expect(inApp()).toEqual([]);
    expect(window.localStorage.getItem(SEEN_KEY(ADMIN))).toBeNull();
  });
});

describe('a key from an older Hub (no recipient list)', () => {
  const olderKey = (memberCount: number): GroupKeyStateInfo => ({
    state: 'covered',
    marked: true,
    keyNumber: 1,
    currentKeyNumber: 1,
    // Every member below joined before it (100 on).
    newestPublishedAt: 1_000,
    memberCount,
  });

  it('pops up only when more members wait than before', async () => {
    members = { 7: [ADMIN, ALICE, BOB, CAROL] };
    await setAdminGroups([7]);
    await setKeys({ 7: olderKey(2) });
    renderHook(() => useGroupKeyWaitingNotifications(ADMIN));
    await flush();
    expect(bellTexts()).toEqual(['key_waiting_unnamed||||2|Group 7']);

    // One left: fewer wait. The entry changes quietly.
    members = { 7: [ADMIN, ALICE, BOB] };
    await tick();
    expect(bellTexts()).toEqual(['key_waiting_unnamed||||1|Group 7']);
    expect(osTexts()).toEqual([]);

    members = { 7: [ADMIN, ALICE, BOB, CAROL] };
    await tick();
    expect(osTexts()).toEqual(['key_waiting_unnamed||||2|Group 7']);
  });
});

describe('an admin who can no longer update the key', () => {
  it('loses the entry when no longer an admin', async () => {
    await adminWithAliceWaiting();
    await setAdminGroups([]);
    await flush();
    expect(inApp()).toEqual([]);
  });

  it('loses the entry when a new key leaves it out', async () => {
    await adminWithAliceWaiting();
    await setKeys({
      7: { ...covered([OTHER_ADMIN], 2), state: 'not_covered' },
    });
    await flush();
    expect(inApp()).toEqual([]);
  });

  it('keeps the entry while Hub is locked (keys loading)', async () => {
    await adminWithAliceWaiting();
    await setKeys({ 7: { state: 'loading', marked: true } });
    await flush();
    await tick();
    expect(bellTexts()).toEqual(['key_waiting_one_name|Alice||||Group 7']);
  });
});

describe('a check that ends after the account changed', () => {
  it('records nothing, also when nobody waits', async () => {
    members = { 7: [ADMIN] };
    await setAdminGroups([7]);
    await setKeys({ 7: covered([ADMIN]) });
    release = () => undefined;
    const { rerender } = renderHook(
      ({ address }) => useGroupKeyWaitingNotifications(address),
      { initialProps: { address: ADMIN } }
    );
    await flush();
    rerender({ address: OTHER_ADMIN });
    await act(async () => release?.());
    release = null;
    await flush();
    expect(window.localStorage.getItem(SEEN_KEY(ADMIN))).toBeNull();
  });
});

describe('a member pressing "Notify the admins"', () => {
  it('pops up the group entry again, which names them', async () => {
    await adminWithAliceWaiting();
    let named = false;
    await act(async () => {
      named = await tellGroupKeyWaitingNote(ADMIN, 7, ALICE);
    });
    expect(named).toBe(true);
    expect(osTexts()).toEqual(['key_waiting_one_name|Alice||||Group 7']);
    expect(inApp()).toHaveLength(1);
  });

  it("is left to its own entry where this Hub doesn't find them waiting", async () => {
    await adminWithAliceWaiting();
    const results: boolean[] = [];
    await act(async () => {
      // Covered by the newest key, as far as this Hub can tell.
      results.push(await tellGroupKeyWaitingNote(ADMIN, 7, ADMIN));
      // A group this Hub doesn't watch.
      results.push(await tellGroupKeyWaitingNote(ADMIN, 8, ALICE));
      // Another account's note.
      results.push(await tellGroupKeyWaitingNote(OTHER_ADMIN, 7, ALICE));
    });
    expect(results).toEqual([false, false, false]);
  });

  it('is left to its own entry with no admin signed in', async () => {
    await expect(tellGroupKeyWaitingNote(ADMIN, 7, ALICE)).resolves.toBe(false);
  });
});
