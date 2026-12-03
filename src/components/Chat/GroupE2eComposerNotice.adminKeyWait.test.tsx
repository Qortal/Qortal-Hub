/**
 * The composer notice where an admin waits for the admin key: "Notify the
 * admins" sends the `r` note, which every Hub shows as waiting for the group
 * key, and with no admin's Hub reached also a direct message asking the
 * owner for a new group key. So it isn't offered there.
 *
 * Real GroupE2eComposerNotice, NotifyAdminsButton and notifyGroupAdmins;
 * Core (fetch), main's note sender and the wallet's message sender are
 * stand-ins that record what they were asked.
 */
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { Provider, createStore } from 'jotai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../App', () => ({ getBaseApiReact: () => 'http://node' }));
vi.mock('../Group/GroupKeyPublishButton', () => ({
  GroupKeyPublishButton: () => <div data-testid="publish-button" />,
}));

import '../../i18n/i18n';
import { memberGroupsAtom, userInfoAtom } from '../../atoms/global';
import { groupE2eKeyStatesAtom } from '../../atoms/groupE2eKeys';
import type { GroupKeyStateInfo } from '../Group/groupE2eKeyLoader';
import { resetNotifyAdminsCooldowns } from '../Group/notifyGroupAdmins';
import { GroupE2eComposerNotice } from './GroupE2eComposerNotice';
import type { GroupSendScope, GroupSendWaitReason } from './groupE2eSendPolicy';

const ME = 'QadminMeAAAAAAAAAAAAAAAAAAAAAAAAAA';
const OTHER_ADMIN = 'QadminOtherBBBBBBBBBBBBBBBBBBBBBBB';
const GROUP = 4242;
const GROUP_NAME = 'group-four';

const covered = {
  state: 'covered',
  marked: true,
  keyNumber: 3,
} as GroupKeyStateInfo;

let store: ReturnType<typeof createStore>;
let notes: Array<{ groupId: number; reason: string; targets: string[] }>;
let walletCalls: Array<{ action: string; payload: unknown }>;

const setKeyStates = (pair: { g?: GroupKeyStateInfo; a?: GroupKeyStateInfo }) =>
  store.set(groupE2eKeyStatesAtom, {
    account: ME,
    states: { [String(GROUP)]: pair },
  } as never);

beforeEach(() => {
  resetNotifyAdminsCooldowns();
  notes = [];
  walletCalls = [];
  store = createStore();
  store.set(userInfoAtom, { address: ME, name: 'admin-me' } as never);
  store.set(memberGroupsAtom, [
    { groupId: GROUP, groupName: GROUP_NAME },
  ] as never);
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      const body = String(url).includes('onlyAdmins=true')
        ? { members: [{ member: ME }, { member: OTHER_ADMIN }] }
        : { groupId: GROUP, owner: OTHER_ADMIN, groupName: GROUP_NAME };
      return { ok: true, status: 200, json: async () => body };
    })
  );
  (window as any).reticulumChat = {
    sendGroupAccessPing: vi.fn(
      async (groupId: number, reason: string, targets: string[]) => {
        notes.push({ groupId, reason, targets });
        // No admin's Hub confirmed it: the `r` path also sends today's DM.
        return { ok: true, reachedAdmins: 0, routed: true };
      }
    ),
  };
  (window as any).sendMessage = vi.fn(
    async (action: string, payload: unknown) => {
      walletCalls.push({ action, payload });
      return true;
    }
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  delete (window as any).reticulumChat;
  delete (window as any).sendMessage;
});

const show = async (
  reason: GroupSendWaitReason,
  scope: GroupSendScope,
  isAdmin = true
) => {
  await act(async () => {
    render(
      <Provider store={store}>
        <GroupE2eComposerNotice
          groupId={GROUP}
          isAdmin={isAdmin}
          reason={reason}
          scope={scope}
        />
      </Provider>
    );
  });
};

const notifyButton = () =>
  screen.queryByRole('button', { name: 'Notify the admins' });

describe('"Notify the admins" in the composer notice', () => {
  it.each([
    [
      'the newest admin key file leaves this admin out',
      { g: covered, a: { state: 'not_covered', marked: true } },
      'no_admin_key',
      'Admins-only messages need the admin key. Another admin can add you to it.',
      true,
    ],
    [
      'no admin key yet, and this admin has no registered name',
      { g: covered, a: { state: 'no_key', marked: true } },
      'no_admin_key',
      "Admins-only messages need an admin key, and this group doesn't have one yet.",
      false,
    ],
    [
      "the newest admin key is a former admin's, and this admin can't make a new one",
      {
        g: covered,
        a: {
          state: 'not_covered',
          marked: true,
          keyNumber: 5,
          currentKeyNumber: 3,
          sendingKeyWithheld: 'newest_key_not_current',
        },
      },
      'newest_key_not_current',
      'Admins-only messages need the admin key. Another admin can add you to it.',
      true,
    ],
  ] as const)(
    "isn't offered where an admin waits for the admin key (%s): its note would ask for the group key",
    async (_label, pair, reason, text, hasName) => {
      if (!hasName) store.set(userInfoAtom, { address: ME } as never);
      setKeyStates(pair as { g?: GroupKeyStateInfo; a?: GroupKeyStateInfo });
      await show(reason, 'a');
      expect(screen.getByText(text)).toBeTruthy();
      expect(notifyButton()).toBeNull();
      expect(notes).toEqual([]);
      expect(walletCalls).toEqual([]);
    }
  );

  it('is offered where a member waits for the group key, and sends the r note', async () => {
    setKeyStates({ g: { ...covered, state: 'not_covered' } });
    await show('not_covered', 'g', false);
    await act(async () => {
      fireEvent.click(notifyButton() as HTMLElement);
    });
    await waitFor(() => expect(notes).toHaveLength(1));
    expect(notes[0]).toMatchObject({ groupId: GROUP, reason: 'r' });
  });
});
