/**
 * The members panel (ManageMembers -> ListOfMembers: the "Admins" section,
 * the Admin label, the owner, the member count) shows the open group's
 * members and roles that Group reads from Core and keeps current. Core's
 * answer changes while the panel stays open: a member is made an admin, an
 * admin is demoted, a member is kicked.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { createContext } from 'react';
import { Provider, createStore } from 'jotai';

const OWNER = 'QownerAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const ME = 'QmeBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB';
const OTHER = 'QotherCCCCCCCCCCCCCCCCCCCCCCCCCCCC';
const GROUP = 7;

vi.mock('../../App', () => ({
  QORTAL_APP_CONTEXT: createContext({ show: async () => undefined }),
  getBaseApiReact: () => 'http://node',
}));
vi.mock('../../background/background.ts', () => ({
  getFee: vi.fn(async () => ({ fee: 0.01 })),
}));
// The member list draws each member with the role the panel hands it.
vi.mock('./ListOfMembers', () => ({
  default: (props: {
    members: { member: string; isAdmin?: boolean }[];
    ownerAddress?: string;
  }) => (
    <ul>
      {props.members.map((member) => (
        <li key={member.member} data-testid={`row-${member.member}`}>
          {member.member === props.ownerAddress
            ? 'Owner'
            : member.isAdmin
              ? 'Admin'
              : 'Member'}
        </li>
      ))}
    </ul>
  ),
}));
vi.mock('./InviteMember', () => ({ InviteMember: () => null }));
vi.mock('./ListOfInvites', () => ({ ListOfInvites: () => null }));
vi.mock('./ListOfBans', () => ({ ListOfBans: () => null }));
vi.mock('./ListOfJoinRequests', () => ({ ListOfJoinRequests: () => null }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

import { ManageMembers } from './ManageMembers';
import { GROUP_ROLES_CHANGED_EVENT } from './useOpenGroupRoles';

/** Group's answer: Core's details and members of a group. */
const rolesFor = (
  admins: string[],
  members = [OWNER, ME, OTHER],
  groupId = GROUP
) => ({
  groupId,
  group: {
    groupId,
    groupName: 'Seven',
    owner: OWNER,
    memberCount: members.length,
  },
  members: members.map((member) => ({
    member,
    joined: 1,
    isAdmin: admins.includes(member),
  })),
});

// The Q-Chat members sidebar, or the group's Members section.
const panel = (groupRoles: unknown, sidebar = true) => (
  <ManageMembers
    inline
    reticulumSidebar={sidebar}
    isPrivate
    open
    setOpen={() => undefined}
    selectedGroup={{ groupId: GROUP }}
    isAdmin
    isOwner={false}
    onJoinRequestCountChange={() => undefined}
    groupRoles={groupRoles as never}
  />
);

const openPanel = (groupRoles: unknown, sidebar = true) => {
  const store = createStore();
  const view = render(
    <Provider store={store}>{panel(groupRoles, sidebar)}</Provider>
  );
  return {
    /** Group's next read, handed to the open panel. */
    receive: (next: unknown) =>
      view.rerender(<Provider store={store}>{panel(next, sidebar)}</Provider>),
  };
};

const role = (address: string) =>
  screen.queryByTestId(`row-${address}`)?.textContent ?? null;

afterEach(() => {
  cleanup();
});

describe('ManageMembers: roles while the panel stays open', () => {
  it('shows a member made an admin', () => {
    const view = openPanel(rolesFor([OWNER, ME]));
    expect(role(OTHER)).toBe('Member');

    view.receive(rolesFor([OWNER, ME, OTHER]));
    expect(role(OTHER)).toBe('Admin');
  });

  it('drops the Admin label of a member who was demoted', () => {
    const view = openPanel(rolesFor([OWNER, ME, OTHER]));
    expect(role(OTHER)).toBe('Admin');

    view.receive(rolesFor([OWNER, ME]));
    expect(role(OTHER)).toBe('Member');
  });

  it('takes a kicked member and the member count from the same answer', () => {
    const view = openPanel(rolesFor([OWNER]), false);
    expect(role(OWNER)).toBe('Owner');
    expect(role(OTHER)).toBe('Member');
    expect(screen.getByText(/group:group.member_number/).textContent).toBe(
      'group:group.member_number: 3'
    );

    view.receive(rolesFor([OWNER], [OWNER, ME]));
    expect(role(OTHER)).toBeNull();
    expect(screen.getByText(/group:group.member_number/).textContent).toBe(
      'group:group.member_number: 2'
    );
  });

  it("shows nothing from another group's answer", () => {
    const view = openPanel(rolesFor([OWNER, OTHER], undefined, GROUP + 1));
    expect(role(OTHER)).toBeNull();

    view.receive(rolesFor([OWNER]));
    expect(role(OTHER)).toBe('Member');
  });
});

describe('ManageMembers: reading the roles when it opens', () => {
  const refreshGroupRoles = vi.fn(async () => undefined);
  const members = (props: {
    open: boolean;
    inline: boolean;
    groupId: number;
  }) => (
    <Provider store={createStore()}>
      <ManageMembers
        inline={props.inline}
        reticulumSidebar={props.inline}
        isPrivate
        open={props.open}
        setOpen={() => undefined}
        selectedGroup={{ groupId: props.groupId }}
        isAdmin
        isOwner={false}
        onJoinRequestCountChange={() => undefined}
        groupRoles={rolesFor([OWNER], undefined, props.groupId) as never}
        refreshGroupRoles={refreshGroupRoles}
      />
    </Provider>
  );

  afterEach(() => {
    refreshGroupRoles.mockClear();
  });

  it('reads them as the members sidebar opens, and for another group in it', () => {
    const view = render(members({ open: true, inline: true, groupId: GROUP }));
    expect(refreshGroupRoles.mock.calls).toEqual([[GROUP]]);

    view.rerender(members({ open: true, inline: true, groupId: GROUP + 1 }));
    expect(refreshGroupRoles.mock.calls).toEqual([[GROUP], [GROUP + 1]]);
  });

  it('reads them as the members dialog opens, not while it is closed', () => {
    const view = render(
      members({ open: false, inline: false, groupId: GROUP })
    );
    expect(refreshGroupRoles).not.toHaveBeenCalled();

    view.rerender(members({ open: true, inline: false, groupId: GROUP }));
    expect(refreshGroupRoles.mock.calls).toEqual([[GROUP]]);
  });
});

describe('ManageMembers: leaving the group', () => {
  it('asks for the roles again once leaving was sent', async () => {
    const sendMessage = vi.fn(async () => ({ signature: 'sig' }));
    (window as unknown as { sendMessage: unknown }).sendMessage = sendMessage;
    const changed = vi.fn();
    document.addEventListener(GROUP_ROLES_CHANGED_EVENT, changed);
    try {
      openPanel(rolesFor([OWNER]), false);
      fireEvent.click(
        screen.getByRole('button', { name: 'group:action.leave_group' })
      );

      await waitFor(() =>
        expect(sendMessage).toHaveBeenCalledWith('leaveGroup', {
          groupId: GROUP,
        })
      );
      await waitFor(() => expect(changed).toHaveBeenCalledTimes(1));
      expect((changed.mock.calls[0][0] as CustomEvent).detail).toEqual({
        groupId: GROUP,
      });
    } finally {
      document.removeEventListener(GROUP_ROLES_CHANGED_EVENT, changed);
      delete (window as unknown as { sendMessage?: unknown }).sendMessage;
    }
  });
});
