/**
 * The owner's actions on a member in the members list (kick, ban, make admin,
 * remove admin). The rows move while the list is open (a member comes online
 * or goes offline in Q-Chat's list, the list is read again), so the open
 * actions must stay with the member they were opened for.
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
import type { ReactNode } from 'react';
import { Provider, createStore } from 'jotai';

vi.mock('../../App', () => ({
  getArbitrarySearchSimpleEndpointReact: () => '/arbitrary/resources/search',
  getBaseApiReact: () => 'http://node',
  getBaseApiReactForPrimaryName: () => 'http://node',
}));
vi.mock('../../background/background.ts', () => ({
  getFee: vi.fn(async () => ({ fee: 0.01 })),
}));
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
// Q-Chat's list wraps each row in the user card; the row's own right-click
// opens the owner's actions.
vi.mock('../WrapperUserAction', () => ({
  WrapperUserAction: ({ children }: { children: ReactNode }) => children,
}));

import ListOfMembers from './ListOfMembers';
import { statusMapAtom, type UserStatus } from '../../atoms/presence';

const GROUP = 7;
const OWNER = 'QownerAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const ADA = 'QadaBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB';
const BEA = 'QbeaCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC';
const CAL = 'QcalDDDDDDDDDDDDDDDDDDDDDDDDDDDDDD';
const DOT = 'QdotEEEEEEEEEEEEEEEEEEEEEEEEEEEEEE';
const NAMES: Record<string, string> = {
  [OWNER]: 'name-owner',
  [ADA]: 'name-ada',
  [BEA]: 'name-bea',
  [CAL]: 'name-cal',
  [DOT]: 'name-dot',
};

const membersWith = (admins: string[], addresses = Object.keys(NAMES)) =>
  addresses.map((member) => ({
    member,
    primaryName: NAMES[member],
    isAdmin: member === OWNER || admins.includes(member),
  }));

const sendMessage = vi.fn(async (_action: string, _payload: unknown) => ({
  signature: 'sig',
}));
const show = vi.fn(async () => true);

const openList = (
  members: ReturnType<typeof membersWith>,
  { qchat = false } = {}
) => {
  const store = createStore();
  const list = (next: ReturnType<typeof membersWith>) => (
    <Provider store={store}>
      <ListOfMembers
        members={next}
        groupId={GROUP}
        setInfoSnack={() => undefined}
        setOpenSnack={() => undefined}
        isAdmin
        isOwner
        show={show}
        ownerAddress={OWNER}
        compact={qchat}
        reticulumUserCards={qchat}
      />
    </Provider>
  );
  const view = render(list(members));
  return {
    /** The list's next read reaches it. */
    receive: (next: ReturnType<typeof membersWith>) =>
      view.rerender(list(next)),
    /** Members come online (their status arrives). */
    online: (addresses: string[]) =>
      act(() => {
        store.set(
          statusMapAtom,
          new Map(addresses.map((address) => [address, 'online' as UserStatus]))
        );
      }),
  };
};

const openActionsFor = (address: string) => {
  fireEvent.click(screen.getByText(NAMES[address]));
};

beforeEach(() => {
  sendMessage.mockClear();
  show.mockClear();
  (window as unknown as { sendMessage: unknown }).sendMessage = sendMessage;
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete (window as unknown as { sendMessage?: unknown }).sendMessage;
});

describe('ListOfMembers: the owner changing a member', () => {
  it('keeps the open actions on their member when the list moves', async () => {
    const view = openList(membersWith([]));
    // Owner, then name-ada, name-bea, name-cal, name-dot.
    openActionsFor(BEA);
    expect(
      screen.getByRole('button', { name: 'group:action.kick_member' })
    ).toBeInTheDocument();

    // The next read: name-dot was made an admin and moves up.
    view.receive(membersWith([DOT]));
    fireEvent.click(
      screen.getByRole('button', { name: 'group:action.kick_member' })
    );

    await waitFor(() =>
      expect(sendMessage).toHaveBeenCalledWith(
        'kickFromGroup',
        expect.objectContaining({ qortalAddress: BEA })
      )
    );
    expect(sendMessage).toHaveBeenCalledTimes(1);
  });

  it("keeps Q-Chat's open actions on their member when another comes online", async () => {
    const view = openList(membersWith([]), { qchat: true });
    // All offline, by name: name-ada, name-bea, name-cal, name-dot, name-owner.
    fireEvent.contextMenu(screen.getByText(NAMES[BEA]));
    expect(
      screen.getByRole('button', { name: 'group:action.kick_member' })
    ).toBeInTheDocument();

    // name-cal comes online and moves up out of the offline members.
    await view.online([CAL]);
    fireEvent.click(
      screen.getByRole('button', { name: 'group:action.kick_member' })
    );

    await waitFor(() =>
      expect(sendMessage).toHaveBeenCalledWith(
        'kickFromGroup',
        expect.objectContaining({ qortalAddress: BEA })
      )
    );
    expect(sendMessage).toHaveBeenCalledTimes(1);
  });

  it('closes the open actions when their member leaves the list', () => {
    const view = openList(membersWith([]));
    openActionsFor(BEA);

    view.receive(membersWith([], [OWNER, ADA, CAL, DOT]));
    expect(
      screen.queryByRole('button', { name: 'group:action.kick_member' })
    ).toBeNull();

    // Back in the list: the actions don't open by themselves.
    view.receive(membersWith([]));
    expect(
      screen.queryByRole('button', { name: 'group:action.kick_member' })
    ).toBeNull();
  });
});
