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
// Initialises the shared i18n instance so useTranslation resolves real strings.
import '../../i18n/i18n';
import { memberGroupsAtom, userInfoAtom } from '../../atoms/global';
import { groupE2eKeyStatesAtom } from '../../atoms/groupE2eKeys';
import type { GroupKeyStateInfo } from '../Group/groupE2eKeyLoader';
import { AdminsOnlyBadge } from './AdminsOnlyBadge';
import { GroupE2eComposerNotice } from './GroupE2eComposerNotice';
import { GroupE2eHeaderStatus } from './GroupE2eHeaderStatus';
import { GroupE2eNotCoveredPanel } from './GroupE2eNotCoveredPanel';
import { canCreateAdminKey } from './groupE2eUi';
import type { GroupSendWaitReason } from './groupE2eSendPolicy';

// The group encryption states people see (docs/qchat-encryption.md,
// "Encrypted group messages"). The key publish button and "Notify the
// admins" are stand-ins that show what they were given.

vi.mock('../Group/GroupKeyPublishButton', () => ({
  GroupKeyPublishButton: (props: Record<string, unknown>) => (
    <div
      data-group={String(props.groupId)}
      data-kind={String(props.kind)}
      data-scope={String(props.scope)}
      data-testid="publish-button"
    />
  ),
}));

vi.mock('../Group/NotifyAdminsButton', () => ({
  NotifyAdminsButton: (props: Record<string, unknown>) => (
    <div
      data-group={String(props.groupId)}
      data-group-name={String(props.groupName)}
      data-reason={String(props.reason)}
      data-testid="notify-admins"
    />
  ),
}));

const ACCOUNT = 'QaccountAAAAAAAAAAAAAAAAAAAAAAAAAA';
const GROUP = 1224;

let store: ReturnType<typeof createStore>;

const covered: GroupKeyStateInfo = {
  state: 'covered',
  marked: true,
  keyNumber: 3,
};

function setKeyStates(
  pair: { g?: GroupKeyStateInfo; a?: GroupKeyStateInfo },
  account = ACCOUNT
) {
  store.set(groupE2eKeyStatesAtom, {
    account,
    states: { [String(GROUP)]: pair },
  });
}

async function show(ui: ReactElement) {
  await act(async () => {
    render(<Provider store={store}>{ui}</Provider>);
  });
}

beforeEach(() => {
  store = createStore();
  // An account with a registered name: a key is published under one.
  store.set(userInfoAtom, { address: ACCOUNT, name: 'Tester' } as never);
  store.set(memberGroupsAtom, [
    { groupId: GROUP, groupName: 'qchat-e2e-test-1' },
    { groupId: 7, groupName: 'other' },
  ] as never);
});

afterEach(() => {
  cleanup();
});

describe('AdminsOnlyBadge', () => {
  it('says "Admins only" on a message and in a chip, with who can read it', async () => {
    for (const variant of ['message', 'chip'] as const) {
      await show(<AdminsOnlyBadge variant={variant} />);
      expect(screen.getByText('Admins only')).toBeTruthy();
      expect(
        screen.getByLabelText("Only the group's admins can read this")
      ).toBeTruthy();
      cleanup();
    }
  });

  it("shows the shield alone on a channel's row, still labelled", async () => {
    await show(<AdminsOnlyBadge variant="channel" />);
    expect(screen.queryByText('Admins only')).toBeNull();
    expect(
      screen.getByRole('img', { name: "Only the group's admins can read this" })
    ).toBeTruthy();
  });
});

describe('GroupE2eComposerNotice', () => {
  const notice = (
    reason: GroupSendWaitReason,
    isAdmin = false,
    onRetry?: () => void
  ) => (
    <GroupE2eComposerNotice
      groupId={GROUP}
      isAdmin={isAdmin}
      onRetry={onRetry}
      reason={reason}
    />
  );

  it.each([
    ['privacy_unknown', 'Checking whether this group is private…'],
    ['checking', 'Checking the group key…'],
    ['awaiting_key', 'Getting the new group key…'],
    ['locked', 'Hub is locked. Unlock it to send messages here.'],
  ] as const)(
    'says what is happening while %s, with no action',
    async (reason, text) => {
      await show(notice(reason));
      expect(screen.getByText(text)).toBeTruthy();
      expect(screen.queryByRole('button')).toBeNull();
      expect(screen.queryByTestId('notify-admins')).toBeNull();
      expect(screen.queryByTestId('publish-button')).toBeNull();
    }
  );

  it.each([
    ['a', 'Getting the new admin key…'],
    ['g', 'Getting the new group key…'],
  ] as const)(
    'names the key a newer key wait is for (scope %s)',
    async (scope, text) => {
      await show(
        <GroupE2eComposerNotice
          groupId={GROUP}
          isAdmin
          reason="awaiting_key"
          scope={scope}
        />
      );
      expect(screen.getByText(text)).toBeTruthy();
      expect(screen.queryByRole('button')).toBeNull();
    }
  );

  it.each([
    [
      'a',
      "This group isn't encrypted, so admins-only messages can't be sent here.",
    ],
    [
      'g',
      "This group isn't encrypted now, so a reply to or an edit of an encrypted message can't be sent here.",
    ],
  ] as const)(
    'says a message that must be sealed (scope %s) can not be sent where the group does not encrypt',
    async (scope, text) => {
      await show(
        <GroupE2eComposerNotice
          groupId={GROUP}
          isAdmin
          reason="not_encrypted"
          scope={scope}
        />
      );
      expect(screen.getByText(text)).toBeTruthy();
      expect(screen.queryByRole('button')).toBeNull();
      expect(screen.queryByTestId('notify-admins')).toBeNull();
      expect(screen.queryByTestId('publish-button')).toBeNull();
    }
  );

  it('offers Retry when the key could not be checked', async () => {
    const onRetry = vi.fn();
    await show(notice('check_failed', false, onRetry));
    expect(
      screen.getByText(
        "Couldn't check the group key, so messages can't be sent here yet."
      )
    ).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('has no Retry without a retry action', async () => {
    await show(notice('check_failed'));
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('lets a member waiting for the key notify the admins, naming the group', async () => {
    await show(notice('not_covered'));
    expect(
      screen.getByText(
        "You'll be able to write here once an admin adds you to the group key."
      )
    ).toBeTruthy();
    const button = screen.getByTestId('notify-admins');
    expect(button.getAttribute('data-reason')).toBe('r');
    expect(button.getAttribute('data-group')).toBe(String(GROUP));
    expect(button.getAttribute('data-group-name')).toBe('qchat-e2e-test-1');
  });

  it('tells members the admins need to make the key when no key file is found, with "Notify the admins"', async () => {
    await show(notice('no_file', false, vi.fn()));
    expect(
      screen.getByText(
        "This group's key wasn't found, so messages can't be sent here yet. An admin needs to make it."
      )
    ).toBeTruthy();
    expect(
      screen.getByTestId('notify-admins').getAttribute('data-reason')
    ).toBe('r');
    // A member's one action is asking the admins: no Retry, no key to make.
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    expect(screen.queryByTestId('publish-button')).toBeNull();
  });

  it('offers an admin the button that makes the group key beside Retry when no key file is found', async () => {
    const onRetry = vi.fn();
    await show(notice('no_file', true, onRetry));
    expect(
      screen.getByText(
        "This group's key wasn't found, so messages can't be sent here yet. You can make the group key, or look for it again."
      )
    ).toBeTruthy();
    const button = screen.getByTestId('publish-button');
    expect(button.getAttribute('data-kind')).toBe('turn_on');
    expect(button.getAttribute('data-scope')).toBe('g');
    expect(button.getAttribute('data-group')).toBe(String(GROUP));
    expect(screen.queryByTestId('notify-admins')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  describe("a newest key held only in a former admin's file", () => {
    const withheld = {
      ...covered,
      keyNumber: 5,
      currentKeyNumber: 3,
      sendingKeyWithheld: 'newest_key_not_current',
    } as GroupKeyStateInfo;
    const memberText =
      "The newest group key is no longer published by a current admin, so messages can't be sent here until a current admin makes a new key in the group's admin panel.";

    it('tells a member an admin needs to make a new key, with "Notify the admins"', async () => {
      setKeyStates({ g: withheld });
      await show(notice('newest_key_not_current'));
      expect(screen.getByText(memberText)).toBeTruthy();
      expect(
        screen.getByTestId('notify-admins').getAttribute('data-reason')
      ).toBe('r');
      expect(screen.queryByTestId('publish-button')).toBeNull();
    });

    it('offers an admin who holds the list the button that puts a new key on top', async () => {
      for (const g of [
        withheld,
        // a newer file this admin kept holds every key to carry over
        { ...withheld, state: 'not_covered', newerKeptFile: true },
      ] as GroupKeyStateInfo[]) {
        setKeyStates({ g });
        await show(notice('newest_key_not_current', true));
        const button = screen.getByTestId('publish-button');
        expect(button.getAttribute('data-kind')).toBe('update');
        expect(button.getAttribute('data-scope')).toBe('g');
        expect(
          screen.getByText(
            'The newest group key is no longer published by a current admin. Make a new group key to send messages here.'
          )
        ).toBeTruthy();
        expect(screen.queryByTestId('notify-admins')).toBeNull();
        cleanup();
      }
    });

    it('makes the admin key where the admins-only send waits on it', async () => {
      setKeyStates({ g: covered, a: withheld });
      // The composer's scope says which list; without it, the list whose
      // state says so.
      for (const scope of ['a', undefined] as const) {
        await show(
          <GroupE2eComposerNotice
            groupId={GROUP}
            isAdmin
            reason="newest_key_not_current"
            scope={scope}
          />
        );
        const button = screen.getByTestId('publish-button');
        expect(button.getAttribute('data-kind')).toBe('update');
        expect(button.getAttribute('data-scope')).toBe('a');
        expect(
          screen.getByText(
            'The newest admin key is no longer published by a current admin. Make a new admin key to send admins-only messages.'
          )
        ).toBeTruthy();
        cleanup();
      }
    });

    it('asks another admin when this admin can not put a new key on top', async () => {
      // The newest current file leaves this admin out, and no newer kept
      // file holds the keys to carry over: the key publish refuses there.
      setKeyStates({
        g: { ...withheld, state: 'not_covered' },
        a: { ...withheld, state: 'not_covered' },
      });
      await show(notice('newest_key_not_current', true));
      expect(screen.getByText(memberText)).toBeTruthy();
      expect(screen.getByTestId('notify-admins')).toBeTruthy();
      expect(screen.queryByTestId('publish-button')).toBeNull();
      cleanup();
      await show(
        <GroupE2eComposerNotice
          groupId={GROUP}
          isAdmin
          reason="newest_key_not_current"
          scope="a"
        />
      );
      expect(
        screen.getByText(
          'Admins-only messages need the admin key. Another admin can add you to it.'
        )
      ).toBeTruthy();
      // Not for the admin key: the note would ask for the group key.
      expect(screen.queryByTestId('notify-admins')).toBeNull();
      expect(screen.queryByTestId('publish-button')).toBeNull();
    });
  });

  describe('an admin without a registered name (a key is published under one)', () => {
    const askText =
      'You need a registered name to make a new key. Ask an admin who has one.';
    const withheld = {
      ...covered,
      keyNumber: 5,
      currentKeyNumber: 3,
      sendingKeyWithheld: 'newest_key_not_current',
    } as GroupKeyStateInfo;

    beforeEach(() => {
      store.set(userInfoAtom, { address: ACCOUNT } as never);
    });

    it.each([
      [
        'no_file',
        { g: covered },
        "This group's key wasn't found, so messages can't be sent here yet. An admin needs to make it.",
      ],
      [
        'newest_key_not_current',
        { g: withheld },
        "The newest group key is no longer published by a current admin, so messages can't be sent here until a current admin makes a new key in the group's admin panel.",
      ],
      [
        'no_admin_key',
        { g: covered, a: { state: 'no_key', marked: true } },
        "Admins-only messages need an admin key, and this group doesn't have one yet.",
      ],
    ] as const)(
      'is asked to ask an admin who has one where %s would offer the button, with "Notify the admins" for the group key',
      async (reason, pair, text) => {
        setKeyStates(pair as { g?: GroupKeyStateInfo; a?: GroupKeyStateInfo });
        await show(notice(reason, true, vi.fn()));
        expect(screen.getByText(text)).toBeTruthy();
        expect(screen.getByText(askText)).toBeTruthy();
        // Not for the admin key: the note would ask for the group key.
        if (reason === 'no_admin_key') {
          expect(screen.queryByTestId('notify-admins')).toBeNull();
        } else {
          expect(
            screen.getByTestId('notify-admins').getAttribute('data-reason')
          ).toBe('r');
        }
        expect(screen.queryByTestId('publish-button')).toBeNull();
        // Not "You can make the group key…"
        expect(screen.queryByText(/You can make|Make a new/)).toBeNull();
      }
    );

    it('keeps the button while the name is not known yet, as the key prompt does', async () => {
      store.set(userInfoAtom, null as never);
      setKeyStates({ g: covered });
      await show(notice('no_file', true, vi.fn()));
      expect(screen.getByTestId('publish-button')).toBeTruthy();
      expect(screen.queryByText(askText)).toBeNull();
    });

    it('sees in the header what members see', async () => {
      await show(
        <GroupE2eHeaderStatus groupId={GROUP} isAdmin status="no_file" />
      );
      expect(screen.getByText('No group key yet')).toBeTruthy();
      expect(screen.queryByTestId('publish-button')).toBeNull();
      cleanup();
      await show(
        <GroupE2eHeaderStatus
          groupId={GROUP}
          isAdmin
          status="not_encrypted_yet"
        />
      );
      expect(screen.getByText('Not encrypted yet')).toBeTruthy();
      expect(screen.queryByTestId('publish-button')).toBeNull();
    });
  });

  it('offers "Create the admin key" to a covered admin of a group without one', async () => {
    for (const a of [
      { state: 'no_key', marked: true } as GroupKeyStateInfo,
      {
        state: 'error',
        errorReason: 'no_file',
        marked: true,
      } as GroupKeyStateInfo,
    ]) {
      setKeyStates({ g: covered, a });
      await show(notice('no_admin_key', true));
      const button = screen.getByTestId('publish-button');
      expect(button.getAttribute('data-kind')).toBe('create_admin_key');
      expect(button.getAttribute('data-scope')).toBe('a');
      expect(button.getAttribute('data-group')).toBe(String(GROUP));
      expect(
        screen.getByText(
          "Admins-only messages need an admin key, and this group doesn't have one yet."
        )
      ).toBeTruthy();
      cleanup();
    }
  });

  it('asks another admin when this admin may not create the admin key', async () => {
    for (const pair of [
      // The group key doesn't cover this admin.
      {
        g: { ...covered, state: 'not_covered' } as GroupKeyStateInfo,
        a: { state: 'no_key', marked: true } as GroupKeyStateInfo,
      },
      // An admin key exists that doesn't include this admin.
      {
        g: covered,
        a: { ...covered, state: 'not_covered' } as GroupKeyStateInfo,
      },
      // The admin key couldn't be checked.
      {
        g: covered,
        a: {
          state: 'error',
          errorReason: 'network',
          marked: true,
        } as GroupKeyStateInfo,
      },
      // The admin list isn't known.
      { g: covered },
    ]) {
      setKeyStates(pair);
      await show(notice('no_admin_key', true));
      expect(screen.queryByTestId('publish-button')).toBeNull();
      expect(
        screen.getByText(
          'Admins-only messages need the admin key. Another admin can add you to it.'
        )
      ).toBeTruthy();
      expect(screen.queryByTestId('notify-admins')).toBeNull();
      cleanup();
    }
  });

  it("ignores another account's key states", async () => {
    setKeyStates(
      { g: covered, a: { state: 'no_key', marked: true } },
      'QotherBBBBBBBBBBBBBBBBBBBBBBBBBBBB'
    );
    await show(notice('no_admin_key', true));
    expect(screen.queryByTestId('publish-button')).toBeNull();
  });

  it('tells a member that only admins send admins-only messages', async () => {
    setKeyStates({ g: covered, a: { state: 'no_key', marked: true } });
    await show(notice('no_admin_key', false));
    expect(
      screen.getByText("Only the group's admins can send admins-only messages.")
    ).toBeTruthy();
    expect(screen.queryByTestId('publish-button')).toBeNull();
    expect(screen.queryByTestId('notify-admins')).toBeNull();
  });
});

describe('canCreateAdminKey', () => {
  it('needs the group key covered and no admin key file', () => {
    expect(canCreateAdminKey(null)).toBe(false);
    expect(
      canCreateAdminKey({ g: covered, a: { state: 'loading', marked: true } })
    ).toBe(false);
    expect(
      canCreateAdminKey({ g: covered, a: { state: 'no_key', marked: false } })
    ).toBe(true);
  });
});

describe('GroupE2eNotCoveredPanel', () => {
  it('says why the chat is closed and offers "Notify the admins"', async () => {
    await show(<GroupE2eNotCoveredPanel groupId={GROUP} />);
    expect(
      screen.getByText(
        "You'll be able to read and write here once an admin adds you to the group key."
      )
    ).toBeTruthy();
    const button = screen.getByTestId('notify-admins');
    expect(button.getAttribute('data-reason')).toBe('r');
    expect(button.getAttribute('data-group-name')).toBe('qchat-e2e-test-1');
  });

  it("gives an empty name for a group the account's list doesn't hold", async () => {
    await show(<GroupE2eNotCoveredPanel groupId={99} />);
    expect(
      screen.getByTestId('notify-admins').getAttribute('data-group-name')
    ).toBe('');
  });
});

describe('GroupE2eHeaderStatus', () => {
  it('says "End-to-end encrypted" once the group encrypts', async () => {
    for (const isAdmin of [false, true]) {
      await show(
        <GroupE2eHeaderStatus
          groupId={GROUP}
          isAdmin={isAdmin}
          status="encrypted"
        />
      );
      expect(screen.getByText('End-to-end encrypted')).toBeTruthy();
      expect(screen.queryByTestId('publish-button')).toBeNull();
      cleanup();
    }
  });

  it('shows members a quiet "Not encrypted yet"', async () => {
    await show(
      <GroupE2eHeaderStatus
        groupId={GROUP}
        isAdmin={false}
        status="not_encrypted_yet"
      />
    );
    expect(screen.getByText('Not encrypted yet')).toBeTruthy();
    expect(screen.queryByTestId('publish-button')).toBeNull();
  });

  it('offers admins "Turn on encryption" for the group key', async () => {
    await show(
      <GroupE2eHeaderStatus
        groupId={GROUP}
        isAdmin
        status="not_encrypted_yet"
      />
    );
    const button = screen.getByTestId('publish-button');
    expect(button.getAttribute('data-kind')).toBe('turn_on');
    expect(button.getAttribute('data-scope')).toBe('g');
    expect(screen.queryByText('Not encrypted yet')).toBeNull();
  });

  it('says "Waiting for the group key" to anyone the newest key leaves out', async () => {
    for (const isAdmin of [false, true]) {
      await show(
        <GroupE2eHeaderStatus
          groupId={GROUP}
          isAdmin={isAdmin}
          status="not_covered"
        />
      );
      expect(screen.getByText('Waiting for the group key')).toBeTruthy();
      expect(
        screen
          .getByTestId('group-e2e-header-status')
          .getAttribute('data-status')
      ).toBe('not_covered');
      expect(screen.queryByText('Not encrypted yet')).toBeNull();
      expect(screen.queryByTestId('publish-button')).toBeNull();
      cleanup();
    }
  });

  it("says in its tooltip only that sending waits: where it can't be told whether the group encrypts, others may still send plain", async () => {
    await show(
      <GroupE2eHeaderStatus
        groupId={GROUP}
        isAdmin={false}
        status="not_covered"
      />
    );
    const label = screen
      .getByTestId('group-e2e-header-status')
      .getAttribute('aria-label');
    expect(label).toBe(
      "The newest group key doesn't include you yet, so you can't send messages here until an admin adds you."
    );
    expect(label).not.toMatch(/read/i);
  });

  it('offers admins the button that makes the group key where none was found; members see "No group key yet"', async () => {
    await show(
      <GroupE2eHeaderStatus groupId={GROUP} isAdmin status="no_file" />
    );
    const button = screen.getByTestId('publish-button');
    expect(button.getAttribute('data-kind')).toBe('turn_on');
    expect(button.getAttribute('data-scope')).toBe('g');
    cleanup();
    await show(
      <GroupE2eHeaderStatus groupId={GROUP} isAdmin={false} status="no_file" />
    );
    expect(screen.getByText('No group key yet')).toBeTruthy();
    expect(screen.queryByTestId('publish-button')).toBeNull();
  });

  it('shows nothing otherwise', async () => {
    await show(<GroupE2eHeaderStatus groupId={GROUP} isAdmin status="none" />);
    expect(screen.queryByTestId('group-e2e-header-status')).toBeNull();
    expect(screen.queryByTestId('publish-button')).toBeNull();
  });
});
