/**
 * The members panel with Group's read of the open group's members and roles,
 * as Group draws it: the owner makes a member an admin, or removes one, and
 * Core shows it once the transaction is in a block (20 s later here). The
 * open panel follows without being opened again: admins are listed first.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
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
// Group.tsx is not drawn here; the panel's tabs import helpers from it.
vi.mock('./Group', async () => {
  const groupApi =
    await vi.importActual<typeof import('./groupApi')>('./groupApi');
  return {
    getGroupMembers: groupApi.getGroupMembers,
    getNameInfo: async () => '',
    getNames: async (members: unknown) => members,
  };
});
vi.mock('./InviteMember', () => ({ InviteMember: () => null }));
vi.mock('./ListOfInvites', () => ({ ListOfInvites: () => null }));
vi.mock('./ListOfBans', () => ({ ListOfBans: () => null }));
vi.mock('./ListOfJoinRequests', () => ({ ListOfJoinRequests: () => null }));
vi.mock('../../hooks/usePresence', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../hooks/usePresence')>()),
  useOnlineAddresses: () => new Set<string>(),
}));
vi.mock('react-virtualized', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-virtualized')>()),
  AutoSizer: ({
    children,
  }: {
    children: (size: { height: number; width: number }) => ReactNode;
  }) => children({ height: 640, width: 360 }),
}));
vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (key: string) => key }),
}));

import { ManageMembers } from './ManageMembers';
import { useOpenGroupRoles } from './useOpenGroupRoles';

const GROUP = 7;
const OWNER = 'QownerAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const ADA = 'QadaBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB';
const ZED = 'QzedCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC';
const NAMES: Record<string, string> = {
  [OWNER]: 'name-owner',
  [ADA]: 'name-ada',
  [ZED]: 'name-zed',
};

/** What Core answers now. */
const core = { admins: new Set<string>() };

const sendMessage = vi.fn(async (_action: string, _payload: unknown) => ({
  signature: 'sig',
}));

/** The owner's Q-Chat: Group's read handed to the members panel. */
const OwnersPanel = () => {
  const { roles, refresh } = useOpenGroupRoles(GROUP, { shown: true });
  return (
    <ManageMembers
      inline
      open
      setOpen={() => undefined}
      selectedGroup={{ groupId: GROUP, groupName: 'Seven' }}
      isAdmin
      isOwner
      onJoinRequestCountChange={() => undefined}
      groupRoles={roles}
      refreshGroupRoles={refresh}
    />
  );
};

const advance = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });

/** The members as listed, top to bottom. */
const listed = () =>
  screen
    .getAllByText(/^name-/)
    .map((element) => element.textContent)
    .filter((name, index, names) => names.indexOf(name) === index);

beforeEach(() => {
  vi.useFakeTimers();
  sendMessage.mockClear();
  (window as unknown as { sendMessage: unknown }).sendMessage = sendMessage;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      const text = String(url);
      if (text.includes(`/groups/members/${GROUP}?`)) {
        return new Response(
          JSON.stringify({
            members: [OWNER, ADA, ZED].map((member) => ({
              member,
              primaryName: NAMES[member],
              joined: 1,
              isAdmin: member === OWNER || core.admins.has(member),
            })),
          })
        );
      }
      if (text.endsWith(`/groups/${GROUP}`)) {
        return new Response(
          JSON.stringify({
            groupId: GROUP,
            groupName: 'Seven',
            owner: OWNER,
            memberCount: 3,
          })
        );
      }
      return new Response(JSON.stringify([]));
    })
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
  delete (window as unknown as { sendMessage?: unknown }).sendMessage;
});

describe("ManageMembers: the owner's change while the panel stays open", () => {
  it.each([
    {
      action: 'group:action.make_admin',
      before: [] as string[],
      after: [ZED],
      listedAfter: ['name-owner', 'name-zed', 'name-ada'],
    },
    {
      action: 'group:action.remove_admin',
      before: [ZED],
      after: [] as string[],
      listedAfter: ['name-owner', 'name-ada', 'name-zed'],
    },
  ])(
    'follows "$action" once Core shows it',
    async ({ action, before, after, listedAfter }) => {
      core.admins = new Set(before);
      render(
        <Provider store={createStore()}>
          <OwnersPanel />
        </Provider>
      );
      await advance(0);
      const listedBefore = listed();

      fireEvent.click(screen.getByText('name-zed'));
      fireEvent.click(screen.getByRole('button', { name: action }));
      await advance(0);
      expect(sendMessage).toHaveBeenCalledWith(
        action === 'group:action.make_admin' ? 'makeAdmin' : 'removeAdmin',
        expect.objectContaining({ groupId: GROUP, qortalAddress: ZED })
      );

      // Not in a block yet.
      await advance(10_000);
      expect(listed()).toEqual(listedBefore);
      // In a block 20 s after it was sent.
      await advance(10_000);
      core.admins = new Set(after);
      await advance(15_000);
      expect(listed()).toEqual(listedAfter);
    }
  );
});
