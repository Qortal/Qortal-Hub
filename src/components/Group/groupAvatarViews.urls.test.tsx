import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, waitFor } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { createStore, Provider } from 'jotai';
import i18n from 'i18next';
import { I18nextProvider } from 'react-i18next';

vi.mock('../../App', () => ({ getBaseApiReact: () => 'http://node' }));
vi.mock('./groupApi', () => ({ getNameInfo: vi.fn(async () => '') }));
vi.mock('./reticulumGroupScore', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./reticulumGroupScore')>()),
  useReticulumGroupScore: () => null,
}));
vi.mock('../WrapperUserAction', () => ({
  WrapperUserAction: ({ children }: { children: ReactNode }) => <>{children}</>,
}));

import { groupsPropertiesAtom } from '../../atoms/global';
import { lightTheme } from '../../styles/theme-light';
import { executeEvent } from '../../utils/events';
import {
  NULL_OWNER_ADDRESS,
  forgetGroupAvatarSearches,
} from './groupAvatarName';
import { forgetGroupPictures } from './groupAvatarPicture';
import { ReticulumGroupAboutModal } from './ReticulumGroupAbout';
import { ReturningUserActivityDashboard } from './ReturningUserActivityDashboard';

i18n.init({ lng: 'en', fallbackLng: 'en', resources: { en: { core: {} } } });

const ADMIN_ONE = 'QAdminOne';

type Node = {
  groups: Record<string, { owner: string; ownerPrimaryName?: string }>;
  pictures: { name: string; groupId: number; updated: number }[];
  admins: Record<string, { member: string; primaryName?: string }[]>;
  names: Record<string, string>;
};

let node: Node;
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
  node = { groups: {}, pictures: [], admins: {}, names: {} };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string) => {
      const url = new URL(input);
      const group = url.pathname.match(/^\/groups\/(\d+)$/);
      if (group && node.groups[group[1]]) {
        return json({
          groupId: Number(group[1]),
          groupName: `Group ${group[1]}`,
          memberCount: 3,
          ...node.groups[group[1]],
        });
      }
      if (url.pathname === '/arbitrary/resources/search') {
        return json(
          node.pictures.map((picture) => ({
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
          members: (node.admins[members[1]] ?? []).map((admin) => ({
            ...admin,
            isAdmin: true,
          })),
        });
      }
      const name = url.pathname.match(/^\/names\/(.+)$/);
      if (name) {
        const owner = node.names[decodeURIComponent(name[1])];
        return owner ? json({ owner }) : json({}, 404);
      }
      return json({}, 404);
    })
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const wrap = (children: ReactNode) => (
  <Provider store={store}>
    <ThemeProvider theme={lightTheme}>
      <I18nextProvider i18n={i18n}>{children}</I18nextProvider>
    </ThemeProvider>
  </Provider>
);

const openAbout = async (groupId: number) => {
  render(wrap(<ReticulumGroupAboutModal />));
  await act(async () => {
    executeEvent('openReticulumGroupAbout', { group: { groupId } });
  });
};

// Name characters that change a URL's meaning when left as they are.
const SPECIAL_NAME = 'Admin #1 ?/%';
const ENCODED = encodeURIComponent(SPECIAL_NAME);

describe('group avatar addresses for an admin name with URL characters', () => {
  it("About window: puts the admin's name into the picture's address encoded", async () => {
    node.groups['201'] = { owner: NULL_OWNER_ADDRESS };
    node.admins['201'] = [{ member: ADMIN_ONE, primaryName: SPECIAL_NAME }];
    node.pictures = [{ name: SPECIAL_NAME, groupId: 201, updated: 1_000 }];

    await openAbout(201);

    await waitFor(() =>
      expect(
        document.querySelector<HTMLImageElement>(
          'img[src*="/arbitrary/THUMBNAIL/"]'
        )
      ).not.toBeNull()
    );
    expect(
      document
        .querySelector<HTMLImageElement>('img[src*="/arbitrary/THUMBNAIL/"]')
        ?.getAttribute('src')
    ).toBe(
      `http://node/arbitrary/THUMBNAIL/${ENCODED}/qortal_group_avatar_201?async=true`
    );
  });

  it("Home's activity cards: put the admin's name into the picture's address encoded", async () => {
    node.admins['202'] = [{ member: ADMIN_ONE, primaryName: SPECIAL_NAME }];
    node.pictures = [{ name: SPECIAL_NAME, groupId: 202, updated: 1_000 }];
    store.set(groupsPropertiesAtom, {
      '202': { groupId: 202, owner: NULL_OWNER_ADDRESS },
    });

    const { container } = render(
      wrap(
        <ReturningUserActivityDashboard
          displayName="Tester"
          groups={[
            {
              groupId: 202,
              groupName: 'Group 202',
              reticulumChatSummary: { unreadCount: 1, mentionCount: 1 },
            },
          ]}
          onBrowseCommunities={() => {}}
          onSelectGroup={() => {}}
        />
      )
    );

    await waitFor(() =>
      expect(
        container.querySelector<HTMLImageElement>(
          'img[src*="/arbitrary/THUMBNAIL/"]'
        )
      ).not.toBeNull()
    );
    expect(
      container
        .querySelector<HTMLImageElement>('img[src*="/arbitrary/THUMBNAIL/"]')
        ?.getAttribute('src')
    ).toBe(
      `http://node/arbitrary/THUMBNAIL/${ENCODED}/qortal_group_avatar_202?async=true`
    );
  });
});
