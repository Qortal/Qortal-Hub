import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, within } from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import { ThemeProvider } from '@mui/material/styles';
import { lightTheme } from '../../styles/theme-light';
import {
  memberGroupsAtom,
  memberGroupsWithReticulumChatAtom,
  muteExpiryTickAtom,
  notificationSettingsCacheAtom,
  reticulumChatEnabledAtom,
  reticulumChatSummariesAtom,
  userInfoAtom,
} from '../../atoms/global';
import { GroupList } from './GroupList';
import { ReturningUserActivityDashboard } from './ReturningUserActivityDashboard';
import { GroupsWidget } from '../Widgets/GroupsWidget';

// One `t` for every render, as react-i18next gives: components that list it
// in an effect's dependencies would otherwise re-run that effect each render.
const translation = vi.hoisted(() => ({
  t: (key: string, options?: { count?: number }) =>
    options?.count != null ? `${key}:${options.count}` : key,
  i18n: { language: 'en' },
}));

vi.mock('react-i18next', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-i18next')>();
  return {
    ...actual,
    useTranslation: () => translation,
  };
});

vi.mock('../../App', async () => {
  const { createContext } = await import('react');
  return {
    getBaseApiReact: () => 'http://localhost:12391',
    getArbitraryEndpointReact: () => '/arbitrary/resources/search',
    QORTAL_APP_CONTEXT: createContext({ show: vi.fn() }),
  };
});

vi.mock('../../background/background', () => ({
  getFee: vi.fn(async () => ({ fee: '0.01' })),
}));

const ME = 'QmyAddressForTests';
const MUTED_NEWS = { '301': { channels: { news: { mutedUntil: null } } } };

// Group Activity's empty state animates its picture, which jsdom can't.
const jsdomAnimate = Element.prototype.animate;

beforeEach(() => {
  global.fetch = vi.fn(
    async () => new Response(JSON.stringify([]))
  ) as unknown as typeof fetch;
  Element.prototype.animate = (() =>
    ({
      cancel: () => undefined,
    }) as unknown as Animation) as typeof jsdomAnimate;
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  Element.prototype.animate = jsdomAnimate;
});

const channelSummary = (
  channelId: string,
  unreadCount: number,
  mentionCount = 0
) => ({
  channelId,
  unreadCount,
  mentionCount,
  replyCount: 0,
  mentionOrReplyCount: mentionCount,
  hasUnreadMention: mentionCount > 0,
  updatedAt: 1_000,
});

// Group 301: `generalUnread` plain unread messages in #general, and a mention
// of the reader in #news.
const seedStore = ({
  generalUnread,
  mutes,
}: {
  generalUnread: number;
  mutes: Record<string, unknown>;
}) => {
  const channels = [
    channelSummary('general', generalUnread),
    channelSummary('news', 1, 1),
  ];
  const store = createStore();
  store.set(userInfoAtom, { address: ME } as any);
  store.set(memberGroupsAtom, [{ groupId: 301, groupName: 'Kilo' }] as any);
  store.set(reticulumChatEnabledAtom, true);
  store.set(reticulumChatSummariesAtom, {
    '301': {
      groupId: 301,
      channels,
      unreadCount: generalUnread + 1,
      mentionCount: 1,
      replyCount: 0,
      mentionOrReplyCount: 1,
      hasUnreadMention: true,
      updatedAt: 1_000,
    },
  } as any);
  store.set(notificationSettingsCacheAtom, mutes as any);
  return store;
};

// The rail, Q-Chat's activity dashboard and Home's Group Activity, side by
// side as the user can see them.
const renderViews = (store: ReturnType<typeof createStore>) => {
  const { container } = render(
    <ThemeProvider theme={lightTheme}>
      <Provider store={store}>
        <div data-testid="rail">
          <GroupList
            selectGroupFunc={() => {}}
            setDesktopSideView={() => {}}
            desktopSideView="groups"
            directChatHasUnread={false}
            directChatUnreadCount={0}
            chatMode="groups"
            selectedGroup={null}
            getUserSettings={() => {}}
            setOpenAddGroup={() => {}}
            setOpenFindGroup={() => {}}
            setIsOpenBlockedUserModal={() => {}}
            myAddress={ME}
            reticulumChatEnabled
          />
        </div>
        <div data-testid="dashboard">
          <ReturningUserActivityDashboard
            groups={store.get(memberGroupsWithReticulumChatAtom) as any}
            onBrowseCommunities={() => {}}
            onSelectGroup={() => {}}
          />
        </div>
        <div data-testid="home-window">
          <GroupsWidget displayMode="expanded" myAddress={ME} />
        </div>
      </Provider>
    </ThemeProvider>
  );
  const view = (testId: string) => within(container).getByTestId(testId);
  return {
    railShowsMention: () => {
      const item = [...view('rail').querySelectorAll('li')].find(
        (li) => li.querySelector('.MuiAvatar-root')?.textContent === 'K'
      );
      if (!item) throw new Error('no rail item for the group');
      return item.querySelector('[data-testid="AlternateEmailIcon"]') !== null;
    },
    dashboardLists: () =>
      within(view('dashboard')).queryByText('Kilo') !== null,
    dashboardShowsMention: () =>
      within(view('dashboard')).queryByText('@ 1') !== null,
    homeLists: () => within(view('home-window')).queryByText('Kilo') !== null,
    homeShowsMention: () =>
      within(view('home-window')).queryByText('@ 1') !== null,
  };
};

describe('a mention in a muted channel, in the rail and the activity views', () => {
  it('shows the @ in all three while the channel is not muted', () => {
    const views = renderViews(seedStore({ generalUnread: 2, mutes: {} }));
    expect(views.railShowsMention()).toBe(true);
    expect(views.dashboardShowsMention()).toBe(true);
    expect(views.homeShowsMention()).toBe(true);
  });

  it("is left out of Q-Chat's activity dashboard, as the rail leaves out its @", () => {
    const views = renderViews(
      seedStore({ generalUnread: 2, mutes: MUTED_NEWS })
    );
    expect(views.railShowsMention()).toBe(false);
    // The group is still listed for #general's messages.
    expect(views.dashboardLists()).toBe(true);
    expect(views.dashboardShowsMention()).toBe(false);
  });

  it("is left out of Home's Group Activity, as the rail leaves out its @", () => {
    const views = renderViews(
      seedStore({ generalUnread: 2, mutes: MUTED_NEWS })
    );
    expect(views.railShowsMention()).toBe(false);
    expect(views.homeLists()).toBe(true);
    expect(views.homeShowsMention()).toBe(false);
  });

  it('lists no group whose only unread message is that mention', () => {
    const views = renderViews(
      seedStore({ generalUnread: 0, mutes: MUTED_NEWS })
    );
    expect(views.railShowsMention()).toBe(false);
    expect(views.dashboardLists()).toBe(false);
    expect(views.homeLists()).toBe(false);
  });

  it('goes from all three as soon as the channel is muted', () => {
    const store = seedStore({ generalUnread: 2, mutes: {} });
    const views = renderViews(store);
    expect(views.dashboardShowsMention()).toBe(true);
    expect(views.homeShowsMention()).toBe(true);

    act(() => {
      store.set(notificationSettingsCacheAtom, MUTED_NEWS as any);
    });

    expect(views.railShowsMention()).toBe(false);
    expect(views.dashboardShowsMention()).toBe(false);
    expect(views.homeShowsMention()).toBe(false);
  });

  it.each([
    ['with other unread messages', 2],
    ['as the only unread message', 0],
  ])(
    'comes back in all three when a timed mute runs out, %s',
    (_case, generalUnread) => {
      vi.useFakeTimers({ toFake: ['Date'] });
      const mutedUntil = Date.now() + 60_000;
      const store = seedStore({
        generalUnread,
        mutes: { '301': { channels: { news: { mutedUntil } } } },
      });
      const views = renderViews(store);
      expect(views.railShowsMention()).toBe(false);
      expect(views.dashboardShowsMention()).toBe(false);
      expect(views.homeShowsMention()).toBe(false);

      // The mute runs out; the next mute tick re-evaluates it.
      vi.setSystemTime(mutedUntil + 1_000);
      act(() => {
        store.set(muteExpiryTickAtom, (tick) => tick + 1);
      });

      expect({
        rail: views.railShowsMention(),
        dashboard: views.dashboardShowsMention(),
        home: views.homeShowsMention(),
      }).toEqual({ rail: true, dashboard: true, home: true });
    }
  );
});
