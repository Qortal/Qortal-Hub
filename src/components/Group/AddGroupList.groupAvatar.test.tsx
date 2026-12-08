import { createContext, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { createStore, Provider } from 'jotai';
import i18n from 'i18next';
import { I18nextProvider } from 'react-i18next';

vi.mock('../../App', () => ({
  QORTAL_APP_CONTEXT: createContext({ show: vi.fn() }),
  getBaseApiReact: () => 'http://node',
}));
vi.mock('../../background/background.ts', () => ({
  getFee: vi.fn(async () => ({ fee: '0.01' })),
}));
vi.mock('./reticulumGroupScore', () => ({
  ensureReticulumGroupScore: () => undefined,
  useReticulumGroupScoreSnapshot: () => ({ groups: {} }),
}));
// jsdom lays nothing out, so the virtual list gets a size of its own.
vi.mock('react-virtualized', () => ({
  AutoSizer: ({
    children,
  }: {
    children: (size: { height: number; width: number }) => ReactNode;
  }) => children({ height: 800, width: 600 }),
  List: ({
    rowCount,
    rowRenderer,
  }: {
    rowCount: number;
    rowRenderer: (row: {
      index: number;
      key: string;
      parent: unknown;
      style: object;
    }) => ReactNode;
  }) => (
    <div>
      {Array.from({ length: rowCount }, (_, index) =>
        rowRenderer({ index, key: String(index), parent: null, style: {} })
      )}
    </div>
  ),
}));

import { memberGroupsAtom } from '../../atoms/global';
import { lightTheme } from '../../styles/theme-light';
import { AddGroupList } from './AddGroupList';
import {
  NULL_OWNER_ADDRESS,
  forgetGroupAvatarSearches,
} from './groupAvatarName';
import { forgetGroupPictures } from './groupAvatarPicture';

i18n.init({ lng: 'en', fallbackLng: 'en', resources: { en: { core: {} } } });

const FORMER_OWNER = 'QFormerOwner';
const ADMIN_ONE = 'QAdminOne';

type Group = {
  groupId: number;
  groupName: string;
  owner: string;
  ownerPrimaryName?: string | null;
  memberCount: number;
  isOpen: boolean;
};

let groups: Group[];
let pictures: { name: string; groupId: number; updated: number }[];
let admins: Record<string, { member: string; primaryName?: string }[]>;
let store: ReturnType<typeof createStore>;

const json = (body: unknown, status = 200) =>
  ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  }) as Response;

beforeEach(() => {
  forgetGroupAvatarSearches();
  forgetGroupPictures();
  store = createStore();
  groups = [];
  pictures = [];
  admins = {};
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string) => {
      const url = new URL(input);
      if (url.pathname === '/groups/') return json(groups);
      const group = url.pathname.match(/^\/groups\/(\d+)$/);
      if (group) {
        const found = groups.find((item) => String(item.groupId) === group[1]);
        return found ? json(found) : json({}, 404);
      }
      if (url.pathname === '/arbitrary/resources/search') {
        return json(
          pictures.map((picture) => ({
            name: picture.name,
            service: 'THUMBNAIL',
            identifier: `qortal_group_avatar_${picture.groupId}`,
            created: picture.updated,
            updated: picture.updated,
          }))
        );
      }
      const members = url.pathname.match(/^\/groups\/members\/(\d+)$/);
      if (members) {
        return json({
          members: (admins[members[1]] ?? []).map((admin) => ({
            ...admin,
            isAdmin: true,
          })),
        });
      }
      return json({}, 404);
    })
  );
});

afterEach(() => {
  cleanup();
  forgetGroupPictures();
  vi.unstubAllGlobals();
});

const renderList = () =>
  render(
    <Provider store={store}>
      <ThemeProvider theme={lightTheme}>
        <I18nextProvider i18n={i18n}>
          <AddGroupList
            onJoinedGroupOpen={vi.fn()}
            onOverviewClose={vi.fn()}
            setInfoSnack={vi.fn()}
            setOpenSnack={vi.fn()}
          />
        </I18nextProvider>
      </ThemeProvider>
    </Provider>
  );

const groupPictures = (container: ParentNode, groupId: number) =>
  [
    ...container.querySelectorAll<HTMLImageElement>(
      `img[src*="qortal_group_avatar_${groupId}?"]`
    ),
  ].map((image) => image.getAttribute('src'));

describe("the add-group list's group pictures", () => {
  it("shows an admin's picture for a group owned by the null account", async () => {
    groups = [
      {
        groupId: 7,
        groupName: 'Admin Run',
        owner: NULL_OWNER_ADDRESS,
        ownerPrimaryName: null,
        memberCount: 50,
        isOpen: true,
      },
    ];
    pictures = [{ name: 'Admin-One', groupId: 7, updated: 2_000 }];
    admins['7'] = [{ member: ADMIN_ONE, primaryName: 'Admin-One' }];

    const { container } = renderList();

    await waitFor(() =>
      expect(groupPictures(container, 7)).toEqual([
        'http://node/arbitrary/THUMBNAIL/Admin-One/qortal_group_avatar_7?async=true',
      ])
    );
  });

  it("drops the former owner's picture once the list reads the group as handed to the null account", async () => {
    groups = [
      {
        groupId: 7,
        groupName: 'Handed Over',
        owner: FORMER_OWNER,
        ownerPrimaryName: 'Former-Owner',
        memberCount: 50,
        isOpen: true,
      },
    ];
    pictures = [{ name: 'Former-Owner', groupId: 7, updated: 2_000 }];
    admins['7'] = [{ member: ADMIN_ONE, primaryName: 'Admin-One' }];

    const { container } = renderList();
    await waitFor(() =>
      expect(groupPictures(container, 7)).toEqual([
        'http://node/arbitrary/THUMBNAIL/Former-Owner/qortal_group_avatar_7?async=true',
      ])
    );

    // Handed over; the list reads the groups again after a join.
    groups = [
      { ...groups[0], owner: NULL_OWNER_ADDRESS, ownerPrimaryName: null },
    ];
    await act(async () => {
      store.set(memberGroupsAtom, [{ groupId: 99 }] as never);
    });

    await waitFor(() => expect(groupPictures(container, 7)).toEqual([]));
  });
});
