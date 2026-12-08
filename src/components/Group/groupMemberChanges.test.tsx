/**
 * Changes this Hub makes to a group's members besides the owner's actions in
 * the members list: accepting a join request in the members panel, inviting,
 * and leaving from the group list's menu. Once one was sent, the open group's
 * members and roles are read until Core shows it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { createContext, type ReactNode } from 'react';
import { Provider, createStore } from 'jotai';

vi.mock('../../App', () => ({
  QORTAL_APP_CONTEXT: createContext({ show: async () => true }),
  getArbitrarySearchSimpleEndpointReact: () => '/arbitrary/resources/search',
  getBaseApiReact: () => 'http://node',
  getBaseApiReactForPrimaryName: () => 'http://node',
}));
vi.mock('../../background/background.ts', () => ({
  getFee: vi.fn(async () => ({ fee: 0.01 })),
}));
// The join requests list looks names up through Group.
vi.mock('./Group', () => ({ getNameInfo: vi.fn(async () => '') }));
vi.mock('./reticulumGroupScore', () => ({
  useReticulumGroupScore: () => null,
}));
vi.mock('react-virtualized', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-virtualized')>()),
  AutoSizer: ({
    children,
  }: {
    children: (size: { height: number; width: number }) => ReactNode;
  }) => children({ height: 480, width: 360 }),
}));
vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (key: string) => key }),
}));

import { ListOfJoinRequests } from './ListOfJoinRequests';
import { InviteMember } from './InviteMember';
import { ContextMenu } from '../ContextMenu';
import { GROUP_ROLES_CHANGED_EVENT } from './useOpenGroupRoles';

const GROUP = 7;
const ME = 'QmeBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB';
const OWNER = 'QownerAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const JOINER = 'QjoinerDDDDDDDDDDDDDDDDDDDDDDDDDDD';

const sendMessage = vi.fn(async (_action: string, _payload: unknown) => ({
  signature: 'sig',
}));
const show = vi.fn(async () => true);
const changed = vi.fn();

const inHub = (children: ReactNode) =>
  render(<Provider store={createStore()}>{children}</Provider>);

beforeEach(() => {
  sendMessage.mockClear();
  show.mockClear();
  changed.mockClear();
  (window as unknown as { sendMessage: unknown }).sendMessage = sendMessage;
  document.addEventListener(GROUP_ROLES_CHANGED_EVENT, changed);
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      const text = String(url);
      if (text.includes(`/groups/joinrequests/${GROUP}`)) {
        return new Response(
          JSON.stringify([{ groupId: GROUP, joiner: JOINER }])
        );
      }
      if (text.endsWith(`/groups/${GROUP}`)) {
        return new Response(
          JSON.stringify({ groupId: GROUP, groupName: 'Seven', owner: OWNER })
        );
      }
      return new Response(JSON.stringify([]));
    })
  );
});

afterEach(() => {
  cleanup();
  document.removeEventListener(GROUP_ROLES_CHANGED_EVENT, changed);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete (window as unknown as { sendMessage?: unknown }).sendMessage;
});

const rolesAskedFor = () =>
  changed.mock.calls.map(([event]) => (event as CustomEvent).detail);

describe('changes to the members that ask for the roles again', () => {
  it('accepting a join request', async () => {
    inHub(
      <ListOfJoinRequests
        groupId={GROUP}
        show={show}
        setInfoSnack={() => undefined}
        setOpenSnack={() => undefined}
        onCountChange={() => undefined}
      />
    );
    fireEvent.click(await screen.findByText(JOINER));
    fireEvent.click(screen.getByRole('button', { name: 'core:action.accept' }));

    await waitFor(() =>
      expect(sendMessage).toHaveBeenCalledWith(
        'inviteToGroup',
        expect.objectContaining({ groupId: GROUP, qortalAddress: JOINER })
      )
    );
    await waitFor(() => expect(rolesAskedFor()).toEqual([{ groupId: GROUP }]));
  });

  it('inviting', async () => {
    inHub(
      <InviteMember
        groupId={GROUP}
        show={show}
        setInfoSnack={() => undefined}
        setOpenSnack={() => undefined}
      />
    );
    fireEvent.change(screen.getByPlaceholderText('Name or address'), {
      target: { value: JOINER },
    });
    fireEvent.click(screen.getByRole('button', { name: 'core:action.invite' }));

    await waitFor(() =>
      expect(sendMessage).toHaveBeenCalledWith(
        'inviteToGroup',
        expect.objectContaining({ groupId: GROUP, qortalAddress: JOINER })
      )
    );
    await waitFor(() => expect(rolesAskedFor()).toEqual([{ groupId: GROUP }]));
  });

  it("leaving from the group list's menu", async () => {
    inHub(
      <ContextMenu
        groupId={GROUP}
        myAddress={ME}
        getUserSettings={async () => ({})}
        reticulumGroup={{ groupId: GROUP, groupName: 'Seven' }}
        showStandardActions={false}
      >
        <span>Seven</span>
      </ContextMenu>
    );
    fireEvent.contextMenu(screen.getByText('Seven'));
    fireEvent.click(await screen.findByText('group:context_menu.leave_group'));

    await waitFor(() =>
      expect(sendMessage).toHaveBeenCalledWith('leaveGroup', {
        groupId: GROUP,
      })
    );
    await waitFor(() => expect(rolesAskedFor()).toEqual([{ groupId: GROUP }]));
  });

  it('nothing when the node refused it', async () => {
    sendMessage.mockImplementationOnce(
      async () => ({ error: 'refused' }) as never
    );
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    inHub(
      <ListOfJoinRequests
        groupId={GROUP}
        show={show}
        setInfoSnack={() => undefined}
        setOpenSnack={() => undefined}
        onCountChange={() => undefined}
      />
    );
    fireEvent.click(await screen.findByText(JOINER));
    fireEvent.click(screen.getByRole('button', { name: 'core:action.accept' }));
    await waitFor(() => expect(sendMessage).toHaveBeenCalled());
    await act(async () => undefined);
    expect(changed).not.toHaveBeenCalled();
  });
});
