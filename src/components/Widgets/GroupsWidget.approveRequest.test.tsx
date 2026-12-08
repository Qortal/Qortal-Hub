/**
 * Home's groups widget: approving a join request adds the member once the
 * transaction is in a block, so the open group's members and roles are read
 * until Core shows it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { createContext } from 'react';
import { ThemeProvider } from '@mui/material/styles';
import { Provider, createStore } from 'jotai';

vi.mock('../../App', () => ({
  QORTAL_APP_CONTEXT: createContext({ show: async () => true }),
  getArbitraryEndpointReact: () => '/arbitrary/resources/searchsimple',
  getArbitrarySearchSimpleEndpointReact: () => '/arbitrary/resources/search',
  getBaseApiReact: () => 'http://node',
  getBaseApiReactForPrimaryName: () => 'http://node',
}));
vi.mock('../../background/background', () => ({
  getFee: vi.fn(async () => ({ fee: 0.01 })),
}));
// Every row is drawn (jsdom has no layout to measure).
vi.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: ({
    count,
    getItemKey,
  }: {
    count: number;
    getItemKey: (index: number) => string;
  }) => ({
    getTotalSize: () => count * 200,
    getVirtualItems: () =>
      Array.from({ length: count }, (_, index) => ({
        index,
        key: getItemKey(index),
        size: 200,
        start: index * 200,
      })),
    measureElement: () => undefined,
  }),
}));
vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (key: string) => key }),
}));

import { GroupsWidget } from './GroupsWidget';
import { myGroupsWhereIAmAdminAtom } from '../../atoms/global';
import { lightTheme } from '../../styles/theme-light';
import { GROUP_ROLES_CHANGED_EVENT } from '../Group/useOpenGroupRoles';

const GROUP = 7;
const ME = 'QmeBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB';
const JOINER = 'QjoinerDDDDDDDDDDDDDDDDDDDDDDDDDDD';

const sendMessage = vi.fn(async (_action: string, _payload: unknown) => ({
  signature: 'sig',
}));
const changed = vi.fn();

beforeEach(() => {
  // The empty list's picture moves (jsdom has no Web Animations).
  Element.prototype.animate = vi.fn(
    () => ({ cancel: () => undefined }) as unknown as Animation
  );
  (window as unknown as { sendMessage: unknown }).sendMessage = sendMessage;
  document.addEventListener(GROUP_ROLES_CHANGED_EVENT, changed);
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      if (String(url).includes(`/groups/joinrequests/admin/${ME}`)) {
        return new Response(
          JSON.stringify([
            {
              group: { groupId: GROUP, groupName: 'Seven' },
              joinRequests: [{ groupId: GROUP, joiner: JOINER }],
            },
          ])
        );
      }
      return new Response(JSON.stringify([]));
    })
  );
});

afterEach(() => {
  cleanup();
  document.removeEventListener(GROUP_ROLES_CHANGED_EVENT, changed);
  sendMessage.mockClear();
  changed.mockClear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete (Element.prototype as { animate?: unknown }).animate;
  delete (window as unknown as { sendMessage?: unknown }).sendMessage;
});

describe('GroupsWidget: approving a join request', () => {
  it('asks for the roles again once it was sent', async () => {
    const store = createStore();
    store.set(myGroupsWhereIAmAdminAtom, [
      { groupId: GROUP, groupName: 'Seven' },
    ] as never);
    render(
      <Provider store={store}>
        <ThemeProvider theme={lightTheme}>
          <GroupsWidget displayMode="expanded" myAddress={ME} />
        </ThemeProvider>
      </Provider>
    );
    fireEvent.click(screen.getByText('groups_widget.tab_requests'));
    fireEvent.click(
      await screen.findByRole('button', { name: 'groups_widget.approve' })
    );

    await waitFor(() =>
      expect(sendMessage).toHaveBeenCalledWith(
        'inviteToGroup',
        expect.objectContaining({ groupId: GROUP, qortalAddress: JOINER })
      )
    );
    await waitFor(() => expect(changed).toHaveBeenCalledTimes(1));
    expect((changed.mock.calls[0][0] as CustomEvent).detail).toEqual({
      groupId: GROUP,
    });
  });
});
