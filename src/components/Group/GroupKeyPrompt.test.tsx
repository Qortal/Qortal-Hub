import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { createStore, getDefaultStore, Provider } from 'jotai';

const mocks = vi.hoisted(() => ({
  fetch: vi.fn(),
  buttons: [] as Record<string, unknown>[],
  notify: [] as Record<string, unknown>[],
}));
vi.mock('../../App', () => ({ getBaseApiReact: () => 'http://node' }));
vi.mock('./GroupKeyPublishButton', () => ({
  GroupKeyPublishButton: (props: Record<string, unknown>) => {
    mocks.buttons.push(props);
    return <button>{`publish:${props.scope}:${props.kind}`}</button>;
  },
}));
vi.mock('./NotifyAdminsButton', () => ({
  NotifyAdminsButton: (props: Record<string, unknown>) => {
    mocks.notify.push(props);
    return <button>{`notify:${props.reason}:${props.groupName}`}</button>;
  },
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
// For the admin panel's key update: the signed-in account is ME.
vi.mock('../../background/background.ts', () => ({
  getSaveWallet: vi.fn(async () => ({ address0: 'Qadmin' })),
}));
vi.mock('./groupKeyUnionLoader', () => ({ loadGroupKeyUnion: vi.fn() }));

import { memberGroupsAtom } from '../../atoms/global';
import {
  groupE2eKeyStatesAtom,
  groupKeyAdminRemovalsAtom,
  groupKeyPromptHoldsAtom,
} from '../../atoms/groupE2eKeys';
import enGroup from '../../i18n/locales/en/group.json';
import type { GroupKeyStates } from './groupE2eKeyLoader';
import { GroupKeyPrompt } from './GroupKeyPrompt.tsx';
import {
  clearPendingGroupKeyPublishes,
  publishGroupKeyUpdate,
} from './groupKeyPublish';

const ME = 'Qadmin';
let members: string[];
let admins: string[];

const covered = (recipients: string[], keyNumber = 2) => ({
  state: 'covered' as const,
  keyNumber,
  currentKeyNumber: keyNumber,
  newestPublishedAt: 500,
  recipients,
  marked: true,
});

const view = (
  keyState: GroupKeyStates[string] | null,
  store = createStore(),
  groupId = 5,
  hasRegisteredName: boolean | null = null
) => {
  const element = (state: GroupKeyStates[string] | null, id: number) => (
    <Provider store={store}>
      <GroupKeyPrompt
        groupId={id}
        myAddress={ME}
        keyState={state}
        hasRegisteredName={hasRegisteredName}
      />
    </Provider>
  );
  const result = render(element(keyState, groupId));
  return {
    ...result,
    store,
    update: (state: GroupKeyStates[string] | null, id = groupId) =>
      result.rerender(element(state, id)),
  };
};

beforeEach(() => {
  members = ['Qowner', ME, 'Qnew'];
  admins = ['Qowner', ME];
  mocks.buttons.length = 0;
  mocks.notify.length = 0;
  mocks.fetch.mockReset().mockImplementation(async (url: string) => ({
    ok: true,
    json: async () => ({
      members: (url.includes('onlyAdmins') ? admins : members).map(
        (member) => ({ member, joined: 10 })
      ),
    }),
  }));
  vi.stubGlobal('fetch', mocks.fetch);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('the key prompt in a private group', () => {
  it("compares the newest key with Core's lists, says why, and offers the one-click update", async () => {
    view({ g: covered(['Qowner', ME]) });
    expect(
      await screen.findByText('group:key_prompt.members_waiting')
    ).toBeInTheDocument();
    expect(screen.getByText('publish:g:update')).toBeInTheDocument();
    expect(mocks.buttons[mocks.buttons.length - 1]).toMatchObject({
      groupId: 5,
      scope: 'g',
      kind: 'update',
    });
    const urls = mocks.fetch.mock.calls.map(([url]) => url);
    expect(urls).toEqual(
      expect.arrayContaining([
        'http://node/groups/members/5?limit=0',
        'http://node/groups/members/5?limit=0&onlyAdmins=true',
      ])
    );
  });

  it('names the members waiting, with their pictures, under that reason', async () => {
    // A member no other test names (names are kept for the session).
    members = ['Qowner', ME, 'Qfresh'];
    mocks.fetch.mockImplementation(async (url: string) => ({
      ok: true,
      json: async () =>
        url.includes('/names/primary/Qfresh')
          ? { name: 'New-Member' }
          : {
              members: (url.includes('onlyAdmins') ? admins : members).map(
                (member) => ({ member, joined: 10 })
              ),
            },
    }));
    view({ g: covered(['Qowner', ME]) });
    const list = await screen.findByRole('list', {
      name: 'group:key_prompt.waiting_members',
    });
    expect(await within(list).findByText('New-Member')).toBeInTheDocument();
    expect(
      within(list).getByRole('img', { name: 'New-Member' })
    ).toHaveAttribute(
      'src',
      'http://node/arbitrary/THUMBNAIL/New-Member/qortal_avatar?async=true'
    );
    // Only those waiting: not the owner or this admin.
    expect(within(list).getAllByRole('listitem')).toHaveLength(1);
  });

  it("names no one where only the old key file's count says members wait", async () => {
    view({
      g: { ...covered([]), recipients: undefined, memberCount: 1 },
    });
    expect(
      await screen.findByText('group:key_prompt.members_waiting')
    ).toBeInTheDocument();
    expect(
      screen.queryByRole('list', { name: 'group:key_prompt.waiting_members' })
    ).toBeNull();
  });

  it('shows nothing when the key covers exactly the members', async () => {
    view({ g: covered(['Qowner', ME, 'Qnew']) });
    await waitFor(() => expect(mocks.fetch).toHaveBeenCalledTimes(2));
    await act(async () => undefined);
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });

  it("shows nothing when Core's lists can't be read", async () => {
    mocks.fetch.mockResolvedValue({ ok: false, json: async () => ({}) });
    view({ g: covered(['Qowner', ME]) });
    await waitFor(() => expect(mocks.fetch).toHaveBeenCalled());
    await act(async () => undefined);
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });

  it('asks an admin the newest key file misses to ask another admin, with no publish button', async () => {
    view({ g: { state: 'not_covered', marked: true } });
    expect(
      await screen.findByText('group:key_prompt.ask_another_admin_group_key')
    ).toBeInTheDocument();
    expect(mocks.buttons).toHaveLength(0);
  });

  it('tells an admin without a registered name to ask an admin who has one, with no button', async () => {
    view({ g: covered(['Qowner', ME]) }, createStore(), 5, false);
    expect(
      await screen.findByText('group:key_prompt.members_waiting')
    ).toBeInTheDocument();
    expect(
      screen.getByText('group:key_prompt.ask_admin_with_name')
    ).toBeInTheDocument();
    expect(mocks.buttons).toHaveLength(0);
  });

  it('offers the button to an admin with a registered name', async () => {
    view({ g: covered(['Qowner', ME]) }, createStore(), 5, true);
    expect(await screen.findByText('publish:g:update')).toBeInTheDocument();
    expect(
      screen.queryByText('group:key_prompt.ask_admin_with_name')
    ).not.toBeInTheDocument();
  });

  it("says plainly when the newest key isn't published by a current admin any more", async () => {
    view({
      g: {
        ...covered(['Qowner', ME, 'Qnew']),
        keyNumber: 4,
        sendingKeyWithheld: 'newest_key_not_current',
      },
    });
    expect(
      await screen.findByText('group:key_prompt.newest_key_not_current_group')
    ).toBeInTheDocument();
    expect(
      screen.queryByText('group:key_prompt.admin_removed_group')
    ).not.toBeInTheDocument();
    expect(screen.getByText('publish:g:update')).toBeInTheDocument();
  });

  it('offers "Notify the admins" (the r note) beside "ask another admin", once', async () => {
    const store = createStore();
    store.set(memberGroupsAtom as never, [
      { groupId: 5, groupName: 'qchat-e2e-test-1' },
    ]);
    view(
      {
        g: { state: 'not_covered', marked: true },
        a: { state: 'not_covered', marked: true },
      },
      store
    );
    expect(
      await screen.findByText('group:key_prompt.ask_another_admin_group_key')
    ).toBeInTheDocument();
    expect(
      screen.getByText('group:key_prompt.ask_another_admin_admin_key')
    ).toBeInTheDocument();
    expect(screen.getAllByText('notify:r:qchat-e2e-test-1')).toHaveLength(1);
    expect(mocks.notify[mocks.notify.length - 1]).toMatchObject({
      groupId: 5,
      groupName: 'qchat-e2e-test-1',
      reason: 'r',
    });
  });

  it('offers no "Notify the admins" where only the admin key is asked for (the r note names the group key)', async () => {
    view({
      g: covered(['Qowner', ME]),
      a: { state: 'not_covered', marked: true },
    });
    expect(
      await screen.findByText('group:key_prompt.ask_another_admin_admin_key')
    ).toBeInTheDocument();
    expect(screen.queryByText(/^notify:/)).not.toBeInTheDocument();
  });

  it('offers no "Notify the admins" where the admin can update the key', async () => {
    view({ g: covered(['Qowner', ME]) });
    expect(await screen.findByText('publish:g:update')).toBeInTheDocument();
    expect(screen.queryByText(/^notify:/)).not.toBeInTheDocument();
  });

  it("doesn't ask for an admin key where none exists yet, only for the group key", async () => {
    view({
      g: covered(['Qowner', ME, 'Qnew', 'Qgone']),
      a: { state: 'error', errorReason: 'no_file', marked: true },
    });
    expect(
      await screen.findByText('group:key_prompt.someone_left')
    ).toBeInTheDocument();
    expect(screen.getByText('publish:g:update')).toBeInTheDocument();
    expect(screen.queryByText(/^publish:a:/)).not.toBeInTheDocument();
  });

  it('offers both keys when an admin was removed', async () => {
    view({
      g: { ...covered(['Qowner', ME, 'Qnew']), newestPublishedAt: 300 },
      a: covered(['Qowner', ME, 'Qdemoted']),
    });
    expect(
      await screen.findByText('group:key_prompt.admin_removed_group')
    ).toBeInTheDocument();
    expect(
      screen.getByText('group:key_prompt.admin_removed_admin')
    ).toBeInTheDocument();
    expect(screen.getByText('publish:g:update')).toBeInTheDocument();
    expect(screen.getByText('publish:a:update')).toBeInTheDocument();
  });

  it('keeps asking for the group key after the admin key alone was updated, for each admin removed', async () => {
    // The demoted admin is still a member: the group key's recipients match
    // Core's members, so only the admin removal asks for a group key.
    members = ['Qowner', ME, 'Qdemoted', 'Qnew'];
    const groupKey = (keyNumber: number, newestPublishedAt: number) => ({
      ...covered(members, keyNumber),
      newestPublishedAt,
    });
    const { update } = view({
      g: groupKey(2, 300),
      a: covered(['Qowner', ME, 'Qdemoted']),
    });
    expect(
      await screen.findByText('group:key_prompt.admin_removed_group')
    ).toBeInTheDocument();
    expect(
      screen.getByText('group:key_prompt.admin_removed_admin')
    ).toBeInTheDocument();
    // "Update the admin key" first: the new admin key lists only the current
    // admins; the group key wasn't updated.
    const adminKey = { ...covered(['Qowner', ME], 3), newestPublishedAt: 700 };
    update({ g: groupKey(2, 300), a: adminKey });
    await waitFor(() =>
      expect(
        screen.queryByText('group:key_prompt.admin_removed_admin')
      ).not.toBeInTheDocument()
    );
    expect(
      screen.getByText('group:key_prompt.admin_removed_group')
    ).toBeInTheDocument();
    expect(screen.getByText('publish:g:update')).toBeInTheDocument();
    // A newer group key file ends it.
    update({ g: groupKey(3, 800), a: adminKey });
    await waitFor(() =>
      expect(screen.queryByRole('status')).not.toBeInTheDocument()
    );
    // Another admin removed later is asked for again, and kept again past
    // an admin key update.
    admins = [ME];
    update({
      g: groupKey(3, 800),
      a: { ...covered(['Qowner', ME], 4), newestPublishedAt: 900 },
    });
    expect(
      await screen.findByText('group:key_prompt.admin_removed_group')
    ).toBeInTheDocument();
    update({
      g: groupKey(3, 800),
      a: { ...covered([ME], 5), newestPublishedAt: 1_000 },
    });
    await waitFor(() =>
      expect(
        screen.queryByText('group:key_prompt.admin_removed_admin')
      ).not.toBeInTheDocument()
    );
    expect(
      screen.getByText('group:key_prompt.admin_removed_group')
    ).toBeInTheDocument();
  });

  it('is held back while a newer key spreads, and comes back once it is held', async () => {
    const store = createStore();
    store.set(groupKeyPromptHoldsAtom, {
      account: ME,
      holds: { '5:g': { keyNumber: 3, until: Date.now() + 60_000 } },
    });
    const { update } = view({ g: covered(['Qowner', ME]) }, store);
    await waitFor(() => expect(mocks.fetch).toHaveBeenCalledTimes(2));
    await act(async () => undefined);
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    // Key 3 arrived, still missing a member: the prompt is back.
    update({ g: covered(['Qowner', ME], 3) });
    expect(
      await screen.findByText('group:key_prompt.members_waiting')
    ).toBeInTheDocument();
  });

  it('comes back when the hold runs out', async () => {
    const store = createStore();
    store.set(groupKeyPromptHoldsAtom, {
      account: ME,
      holds: { '5:g': { keyNumber: 3, until: Date.now() + 200 } },
    });
    view({ g: covered(['Qowner', ME]) }, store);
    await waitFor(() => expect(mocks.fetch).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    expect(
      await screen.findByText(
        'group:key_prompt.members_waiting',
        {},
        { timeout: 2_000 }
      )
    ).toBeInTheDocument();
  });

  it("ignores another account's holds", async () => {
    const store = createStore();
    store.set(groupKeyPromptHoldsAtom, {
      account: 'Qsomeone',
      holds: { '5:g': { keyNumber: 3, until: Date.now() + 60_000 } },
    });
    view({ g: covered(['Qowner', ME]) }, store);
    expect(
      await screen.findByText('group:key_prompt.members_waiting')
    ).toBeInTheDocument();
  });

  it('hides until another group is opened', async () => {
    const { update } = view({ g: covered(['Qowner', ME]) });
    fireEvent.click(
      await screen.findByRole('button', { name: 'core:action.hide' })
    );
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    update({ g: covered(['Qowner', ME]) }, 6);
    expect(
      await screen.findByText('group:key_prompt.members_waiting')
    ).toBeInTheDocument();
  });
});

describe('a group that encrypts with no group key at all', () => {
  const noFile = { state: 'error' as const, errorReason: 'no_file' as const };

  it('asks an admin to make the group key, with the one-click button', async () => {
    view({ g: { ...noFile, marked: true }, a: { ...noFile, marked: true } });
    expect(
      await screen.findByText('group:key_prompt.no_key_yet')
    ).toBeInTheDocument();
    expect(screen.getByText('publish:g:update')).toBeInTheDocument();
    expect(screen.queryByText(/^publish:a:/)).not.toBeInTheDocument();
    expect(mocks.buttons[mocks.buttons.length - 1]).toMatchObject({
      groupId: 5,
      scope: 'g',
      kind: 'update',
    });
  });

  it('tells an admin without a registered name to ask one who has it', async () => {
    view({ g: { ...noFile, marked: true } }, createStore(), 5, false);
    expect(
      await screen.findByText('group:key_prompt.no_key_yet')
    ).toBeInTheDocument();
    expect(
      screen.getByText('group:key_prompt.ask_admin_with_name')
    ).toBeInTheDocument();
    expect(mocks.buttons).toHaveLength(0);
  });

  it('says only what is true wherever it shows: the group is set to encrypt and has no key; it promises no wait', () => {
    // It shows for a group this PC records as encrypting, also where nothing
    // waits for the key (this PR sends chat as before).
    expect(enGroup.key_prompt.no_key_yet).toMatch(/set to encrypt/);
    expect(enGroup.key_prompt.no_key_yet).toMatch(/no group key yet/);
    expect(enGroup.key_prompt.no_key_yet).not.toMatch(/wait/i);
    // An admin without a name reads it for a key that doesn't exist yet too.
    expect(enGroup.key_prompt.ask_admin_with_name).not.toMatch(/update/i);
  });

  it("shows nothing when the key couldn't be checked", async () => {
    view({ g: { state: 'error', errorReason: 'network', marked: true } });
    await waitFor(() => expect(mocks.fetch).toHaveBeenCalledTimes(2));
    await act(async () => undefined);
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });
});

describe('an admin key updated from the admin panel', () => {
  const store = getDefaultStore();

  beforeEach(() => {
    clearPendingGroupKeyPublishes();
  });

  afterEach(() => {
    // Unmounted first: the window's store is reset with no prompt reading it.
    cleanup();
    store.set(groupKeyAdminRemovalsAtom, { account: '', groups: {} });
    store.set(groupE2eKeyStatesAtom, { account: '', states: {} });
  });

  it('leaves the group key asked for in the chat when it left out a removed admin', async () => {
    // Qdemoted was demoted and is still a member: the group key's
    // recipients match Core's members, so only the removal asks for it.
    members = ['Qowner', ME, 'Qdemoted', 'Qnew'];
    const groupKey = { ...covered(members, 2), newestPublishedAt: 300 };
    store.set(groupE2eKeyStatesAtom, {
      account: ME,
      states: {
        '5': { g: groupKey, a: covered(['Qowner', ME, 'Qdemoted']) },
      },
    });
    // "Update the admin key" in the admin panel: the group's chat, and its
    // key prompt, aren't open.
    const result = await publishGroupKeyUpdate(
      { groupId: 5, scope: 'a', account: ME },
      {
        load: async () => ({
          status: 'ok',
          groupId: 5,
          scope: 'a',
          entries: [
            {
              keyNumber: 2,
              fingerprint: '0000000000000002',
              entry: { messageKey: 'K2' },
              publisher: 'Owner',
              publishedAt: 500,
              current: true,
            },
          ],
          collisions: [],
          newestPublishedAt: 500,
          recipients: ['Qowner', ME, 'Qdemoted'],
        }),
        publish: async () => ({
          signature: 'TX',
          groupKey: {
            keyNumber: 3,
            fingerprint: '0000000000000003',
            memberCount: 2,
            recipients: ['Qowner', ME],
            first: false,
          },
        }),
        sendNotice: async () => ({ ok: true }),
      }
    );
    expect(result).toMatchObject({ ok: true, keyNumber: 3 });
    // The chat opens later, with the new admin key loaded: it no longer
    // lists the removed admin. The group key is still asked for.
    view(
      {
        g: groupKey,
        a: { ...covered(['Qowner', ME], 3), newestPublishedAt: 700 },
      },
      store
    );
    expect(
      await screen.findByText('group:key_prompt.admin_removed_group')
    ).toBeInTheDocument();
    expect(screen.getByText('publish:g:update')).toBeInTheDocument();
    expect(
      screen.queryByText('group:key_prompt.admin_removed_admin')
    ).not.toBeInTheDocument();
  });
});
