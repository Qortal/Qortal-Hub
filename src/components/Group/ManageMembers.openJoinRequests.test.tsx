/**
 * A join-request notification opens the group's members panel on its join
 * requests, once that panel shows the group and its account may review them.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import { createContext } from 'react';
import { Provider, createStore } from 'jotai';
import { joinRequestsOpenGroupIdAtom } from '../../atoms/global';

vi.mock('../../App', () => ({
  QORTAL_APP_CONTEXT: createContext({ show: async () => undefined }),
  getBaseApiReact: () => 'http://node',
}));
vi.mock('./Group', () => ({
  getGroupMembers: vi.fn(async () => ({ members: [] })),
  getNames: vi.fn(async () => []),
}));
vi.mock('../../background/background.ts', () => ({
  getFee: vi.fn(async () => ({ fee: 0.01 })),
}));
vi.mock('./ListOfMembers', () => ({
  default: () => <div data-testid="members-list" />,
}));
vi.mock('./InviteMember', () => ({ InviteMember: () => null }));
vi.mock('./ListOfInvites', () => ({ ListOfInvites: () => null }));
vi.mock('./ListOfBans', () => ({ ListOfBans: () => null }));
vi.mock('./ListOfJoinRequests', () => ({
  ListOfJoinRequests: ({ groupId }: { groupId: number }) => (
    <div data-testid="join-requests">{String(groupId)}</div>
  ),
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

import { ManageMembers } from './ManageMembers';

beforeEach(() => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => ({ ok: true, json: async () => ({}) }))
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

let store: ReturnType<typeof createStore>;

beforeEach(() => {
  store = createStore();
});

const panel = (props: Record<string, unknown>) => (
  <Provider store={store}>
    <ManageMembers
      inline
      reticulumSidebar
      isPrivate
      open
      setOpen={() => undefined}
      selectedGroup={{ groupId: 7 }}
      isAdmin
      isOwner={false}
      {...(props as any)}
    />
  </Provider>
);

describe("the members panel's join requests, from a notification", () => {
  it('opens them for the requested group, once', async () => {
    store.set(joinRequestsOpenGroupIdAtom, 7);
    render(panel({}));
    await act(async () => undefined);
    expect(screen.getByTestId('join-requests').textContent).toBe('7');
    expect(store.get(joinRequestsOpenGroupIdAtom)).toBeNull();
  });

  it('waits while another group is shown', async () => {
    store.set(joinRequestsOpenGroupIdAtom, 7);
    const { rerender } = render(panel({ selectedGroup: { groupId: 8 } }));
    await act(async () => undefined);
    expect(screen.queryByTestId('join-requests')).toBeNull();
    expect(store.get(joinRequestsOpenGroupIdAtom)).toBe(7);
    rerender(panel({}));
    await act(async () => undefined);
    expect(screen.getByTestId('join-requests')).toBeTruthy();
  });

  it('waits until the account is known to administer the group', async () => {
    store.set(joinRequestsOpenGroupIdAtom, 7);
    const { rerender } = render(panel({ isAdmin: false }));
    await act(async () => undefined);
    expect(store.get(joinRequestsOpenGroupIdAtom)).toBe(7);
    rerender(panel({}));
    await act(async () => undefined);
    expect(screen.getByTestId('join-requests')).toBeTruthy();
    expect(store.get(joinRequestsOpenGroupIdAtom)).toBeNull();
  });

  it('opens on the member list without a request', async () => {
    render(panel({}));
    await act(async () => undefined);
    expect(screen.queryByTestId('join-requests')).toBeNull();
  });
});
