import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { installFakeImages } from '../../test/fakeImages';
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

import {
  groupAvatarAdminNamesAtom,
  groupsPropertiesAtom,
} from '../../atoms/global';
import { lightTheme } from '../../styles/theme-light';
import { executeEvent } from '../../utils/events';
import {
  NULL_OWNER_ADDRESS,
  forgetGroupAvatarSearches,
} from './groupAvatarName';
import {
  GROUP_PICTURE_RETRY_DELAYS_MS,
  forgetGroupPictures,
} from './groupAvatarPicture';
import { ReticulumGroupAboutModal } from './ReticulumGroupAbout';
import { ReturningUserActivityDashboard } from './ReturningUserActivityDashboard';

i18n.init({ lng: 'en', fallbackLng: 'en', resources: { en: { core: {} } } });

const ADMIN_ONE = 'QAdminOne';
const OWNER = 'QNamedOwner';

type Node = {
  groups: Record<string, { owner: string; ownerPrimaryName?: string }>;
  pictures: { name: string; groupId: number; updated: number }[];
  admins: Record<string, { member: string; primaryName?: string }[]>;
  names: Record<string, string>;
};

let node: Node;
let store: ReturnType<typeof createStore>;
let images: ReturnType<typeof installFakeImages>;

const json = (body: unknown, status = 200) =>
  ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  }) as Response;

beforeEach(() => {
  forgetGroupAvatarSearches();
  forgetGroupPictures();
  vi.useFakeTimers({ shouldAdvanceTime: true });
  images = installFakeImages();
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
      if (url.pathname.startsWith('/arbitrary/resource/status/THUMBNAIL/')) {
        // Core still builds every picture it is asked for, except under a
        // name this node blocks.
        return json({
          status: url.pathname.includes('/Admin-Two/') ? 'BLOCKED' : 'BUILDING',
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
  // Unmount first: forgetting the pictures re-renders the views shown.
  cleanup();
  forgetGroupPictures();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const wrap = (children: ReactNode) => (
  <Provider store={store}>
    <ThemeProvider theme={lightTheme}>
      <I18nextProvider i18n={i18n}>{children}</I18nextProvider>
    </ThemeProvider>
  </Provider>
);

const groupPicture = (container: ParentNode, groupId: number) =>
  container.querySelector<HTMLImageElement>(
    `img[src*="qortal_group_avatar_${groupId}?"]`
  );

const openAbout = async (groupId: number) => {
  render(wrap(<ReticulumGroupAboutModal />));
  await act(async () => {
    executeEvent('openReticulumGroupAbout', { group: { groupId } });
  });
};

const ownerPicture = (groupId: number) =>
  `http://node/arbitrary/THUMBNAIL/Owner-Name/qortal_group_avatar_${groupId}?async=true`;

/** Core answers 404 to the first load: it is still building the picture. */
const failFirstLoad = async (url: string) => {
  await waitFor(() => expect(images.asked()).toContain(url));
  images.fail(url);
  await waitFor(() =>
    expect(
      vi
        .mocked(fetch)
        .mock.calls.some(([input]) =>
          String(input).includes('/arbitrary/resource/status/THUMBNAIL/')
        )
    ).toBe(true)
  );
};

const tryAgainLater = () =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(GROUP_PICTURE_RETRY_DELAYS_MS[0]);
  });

describe('a group picture Core is still building', () => {
  it("shows in a group's About window once a try again loads it", async () => {
    node.groups['102'] = { owner: OWNER, ownerPrimaryName: 'Owner-Name' };
    await openAbout(102);
    await waitFor(() =>
      expect(groupPicture(document, 102)?.getAttribute('src')).toBe(
        ownerPicture(102)
      )
    );

    await failFirstLoad(ownerPicture(102));
    await waitFor(() => expect(groupPicture(document, 102)).toBeNull());

    await tryAgainLater();
    expect(images.load(`${ownerPicture(102)}&_retry=1`)).toBe(1);
    await waitFor(() =>
      expect(groupPicture(document, 102)?.getAttribute('src')).toBe(
        `${ownerPicture(102)}&_retry=1`
      )
    );
  });

  it("shows on Home's activity cards once a try again loads it", async () => {
    node.admins['104'] = [{ member: ADMIN_ONE, primaryName: 'Owner-Name' }];
    node.pictures = [{ name: 'Owner-Name', groupId: 104, updated: 1_000 }];
    store.set(groupsPropertiesAtom, {
      '104': { groupId: 104, owner: NULL_OWNER_ADDRESS },
    });
    const { container } = render(
      wrap(
        <ReturningUserActivityDashboard
          displayName="Tester"
          groups={[
            {
              groupId: 104,
              groupName: 'Group 104',
              reticulumChatSummary: { unreadCount: 1, mentionCount: 1 },
            },
          ]}
          onBrowseCommunities={() => {}}
          onSelectGroup={() => {}}
        />
      )
    );

    await failFirstLoad(ownerPicture(104));
    await waitFor(() => expect(groupPicture(container, 104)).toBeNull());

    await tryAgainLater();
    expect(images.load(`${ownerPicture(104)}&_retry=1`)).toBe(1);
    await waitFor(() =>
      expect(groupPicture(container, 104)?.getAttribute('src')).toBe(
        `${ownerPicture(104)}&_retry=1`
      )
    );
  });
});

describe("a group's About window whose picture address changes", () => {
  it("shows the group's faded logo, not a person icon, when the newer address has no picture", async () => {
    node.groups['105'] = { owner: NULL_OWNER_ADDRESS };
    node.admins['105'] = [{ member: ADMIN_ONE, primaryName: 'Owner-Name' }];
    node.pictures = [{ name: 'Owner-Name', groupId: 105, updated: 1_000 }];
    await openAbout(105);
    await waitFor(() =>
      expect(groupPicture(document, 105)?.getAttribute('src')).toBe(
        ownerPicture(105)
      )
    );
    images.load(ownerPicture(105));
    act(() => {
      groupPicture(document, 105)?.dispatchEvent(new Event('load'));
    });
    expect(document.querySelector('[data-testid="PersonIcon"]')).toBeNull();

    // A newer copy, under a name this node blocks, is taken as the group's.
    act(() => {
      store.set(groupAvatarAdminNamesAtom, {
        '105': { name: 'Admin-Two', base: 'http://node', at: Date.now() + 1 },
      });
    });
    const second =
      'http://node/arbitrary/THUMBNAIL/Admin-Two/qortal_group_avatar_105?async=true';
    await waitFor(() => expect(images.asked()).toContain(second));
    // The browser's own error for a shown picture element of that address.
    act(() => {
      document
        .querySelectorAll(`img[src="${second}"]`)
        .forEach((img) => img.dispatchEvent(new Event('error')));
    });
    images.fail(second);
    await waitFor(() => expect(groupPicture(document, 105)).toBeNull());

    expect(document.querySelector('[data-testid="PersonIcon"]')).toBeNull();
  });
});
