import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render } from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import { createTheme, ThemeProvider } from '@mui/material';
import {
  memberGroupsAtom,
  notificationSettingsCacheAtom,
  reticulumChatEnabledAtom,
  reticulumChatSummariesAtom,
  unreadWelcomeEventIdsAtom,
} from '../../atoms/global';
import { GroupList } from './GroupList';

vi.mock('react-i18next', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-i18next')>();
  return {
    ...actual,
    useTranslation: () => ({
      t: (key: string) => key,
    }),
  };
});

vi.mock('../../App', async () => {
  const { createContext } = await import('react');
  return {
    getBaseApiReact: () => 'http://localhost:12391',
    QORTAL_APP_CONTEXT: createContext({ show: vi.fn() }),
  };
});

afterEach(() => {
  cleanup();
});

const noop = () => {};

const renderRail = ({
  groups,
  summaries,
  mutes = {},
  welcome = {},
  directChatHasUnread = false,
  directChatUnreadCount = 0,
}: {
  groups: Array<{ groupId: number; groupName: string }>;
  summaries: Record<string, any>;
  mutes?: Record<string, any>;
  welcome?: Record<string, Set<string>>;
  directChatHasUnread?: boolean;
  directChatUnreadCount?: number;
}) => {
  const store = createStore();
  store.set(memberGroupsAtom, groups as any);
  store.set(reticulumChatEnabledAtom, true);
  store.set(reticulumChatSummariesAtom, summaries as any);
  store.set(notificationSettingsCacheAtom, mutes as any);
  store.set(unreadWelcomeEventIdsAtom, welcome);
  return render(
    <ThemeProvider theme={createTheme()}>
      <Provider store={store}>
        <GroupList
          selectGroupFunc={noop}
          setDesktopSideView={noop}
          desktopSideView="groups"
          directChatHasUnread={directChatHasUnread}
          directChatUnreadCount={directChatUnreadCount}
          chatMode="groups"
          selectedGroup={null}
          getUserSettings={noop}
          setOpenAddGroup={noop}
          setOpenFindGroup={noop}
          setIsOpenBlockedUserModal={noop}
          myAddress="QmyAddressForTests"
          reticulumChatEnabled
        />
      </Provider>
    </ThemeProvider>
  );
};

// The group icons in Q-Chat's left rail. The number inside a group's red badge
// counts only mentions of you and replies to you; any other unread message
// shows the badge as a dot, without a number.
const railItemOf = (container: HTMLElement, letter: string) => {
  const item = [...container.querySelectorAll('li')].find(
    (li) => li.querySelector('.MuiAvatar-root')?.textContent === letter
  );
  if (!item) throw new Error(`no rail item for ${letter}`);
  return item;
};

const railBadgeOf = (container: HTMLElement, letter: string) =>
  railItemOf(container, letter).querySelector<HTMLElement>(
    'span[aria-hidden="true"]'
  );

const railMentionMarkerOf = (container: HTMLElement, letter: string) =>
  railItemOf(container, letter).querySelector(
    '[data-testid="AlternateEmailIcon"]'
  );

// As main reports a channel: `mentionOrReplyCount` counts each message once,
// so a reply that also mentions you is 1 there and 1 in each of the others.
const channelSummary = (
  channelId: string,
  unreadCount: number,
  mentionCount = 0,
  replyCount = 0,
  mentionOrReplyCount = mentionCount + replyCount
) => ({
  channelId,
  unreadCount,
  mentionCount,
  replyCount,
  mentionOrReplyCount,
  hasUnreadMention: mentionCount > 0,
});

const groupSummary = (groupId: number, channels: any[]) => ({
  groupId,
  channels,
  unreadCount: channels.reduce((n, c) => n + c.unreadCount, 0),
  mentionCount: channels.reduce((n, c) => n + c.mentionCount, 0),
  replyCount: channels.reduce((n, c) => n + c.replyCount, 0),
  mentionOrReplyCount: channels.reduce((n, c) => n + c.mentionOrReplyCount, 0),
  hasUnreadMention: channels.some((c) => c.mentionCount > 0),
  updatedAt: 1_000 + groupId,
});

describe('GroupList rail badge numbers', () => {
  it('shows a dot without a number for plain unread messages', () => {
    const { container } = renderRail({
      groups: [{ groupId: 101, groupName: 'Alpha' }],
      summaries: {
        '101': groupSummary(101, [
          channelSummary('general', 30),
          channelSummary('random', 7),
        ]),
      },
    });
    const badge = railBadgeOf(container, 'A');
    expect(badge).not.toBeNull();
    expect(badge?.textContent).toBe('');
  });

  it('shows the number of mentions and replies, not of all unread messages', () => {
    const { container } = renderRail({
      groups: [{ groupId: 102, groupName: 'Bravo' }],
      summaries: {
        '102': groupSummary(102, [
          channelSummary('general', 8, 2, 0),
          channelSummary('random', 4, 0, 1),
        ]),
      },
    });
    expect(railBadgeOf(container, 'B')?.textContent).toBe('3');
  });

  it("leaves a muted channel's mentions and replies out of the number", () => {
    const { container } = renderRail({
      groups: [{ groupId: 103, groupName: 'Charlie' }],
      summaries: {
        '103': groupSummary(103, [
          channelSummary('general', 5, 0, 1),
          channelSummary('news', 6, 4, 2),
        ]),
      },
      mutes: { '103': { channels: { news: { mutedUntil: null } } } },
    });
    expect(railBadgeOf(container, 'C')?.textContent).toBe('1');
  });

  it('shows no badge once everything is read', () => {
    const { container } = renderRail({
      groups: [{ groupId: 104, groupName: 'Delta' }],
      summaries: {
        '104': groupSummary(104, [channelSummary('general', 0)]),
      },
    });
    expect(railBadgeOf(container, 'D')).toBeNull();
  });

  it('gives each group its own badge', () => {
    const { container } = renderRail({
      groups: [
        { groupId: 101, groupName: 'Alpha' },
        { groupId: 102, groupName: 'Bravo' },
      ],
      summaries: {
        '101': groupSummary(101, [channelSummary('general', 12)]),
        '102': groupSummary(102, [channelSummary('general', 3, 1, 1)]),
      },
    });
    expect(railBadgeOf(container, 'A')?.textContent).toBe('');
    expect(railBadgeOf(container, 'B')?.textContent).toBe('2');
  });

  it('shows 1, not 2, for one unread reply that also mentions you', () => {
    const { container } = renderRail({
      groups: [{ groupId: 201, groupName: 'Echo' }],
      summaries: {
        '201': groupSummary(201, [channelSummary('general', 1, 1, 1, 1)]),
      },
    });
    expect(railBadgeOf(container, 'E')?.textContent).toBe('1');
  });

  it("numbers your mention while other members' welcome posts are unread", () => {
    // Welcome posts are set not to notify, two members joined and someone
    // mentioned you. A welcome post mentions only the member who joined.
    const { container } = renderRail({
      groups: [{ groupId: 202, groupName: 'Foxtrot' }],
      summaries: {
        '202': groupSummary(202, [channelSummary('general', 3, 1, 0)]),
      },
      mutes: { '202': { channels: {}, notifyOnWelcomePosts: false } },
      welcome: { '202': new Set(['welcome-one', 'welcome-two']) },
    });
    expect(railBadgeOf(container, 'F')?.textContent).toBe('1');
    expect(railMentionMarkerOf(container, 'F')).not.toBeNull();
  });

  it('shows the @ marker with the number for a mention of you', () => {
    const { container } = renderRail({
      groups: [{ groupId: 204, groupName: 'Hotel' }],
      summaries: {
        '204': groupSummary(204, [channelSummary('general', 4, 1, 0)]),
      },
    });
    expect(railBadgeOf(container, 'H')?.textContent).toBe('1');
    expect(railMentionMarkerOf(container, 'H')).not.toBeNull();
  });

  it('shows no @ marker for a mention in a muted channel, which the number leaves out', () => {
    const { container } = renderRail({
      groups: [{ groupId: 203, groupName: 'Golf' }],
      summaries: {
        '203': groupSummary(203, [
          channelSummary('general', 2),
          channelSummary('news', 1, 1, 0),
        ]),
      },
      mutes: { '203': { channels: { news: { mutedUntil: null } } } },
    });
    expect(railBadgeOf(container, 'G')?.textContent).toBe('');
    expect(railMentionMarkerOf(container, 'G')).toBeNull();
  });

  it('keeps the unread count on the DM button, as every DM is written to you', () => {
    const { container } = renderRail({
      groups: [{ groupId: 101, groupName: 'Alpha' }],
      summaries: {},
      directChatHasUnread: true,
      directChatUnreadCount: 7,
    });
    const dmButton = container.querySelector(
      '[data-tour="hub-direct-messages"]'
    );
    expect(
      dmButton?.querySelector('span[aria-hidden="true"]')?.textContent
    ).toBe('7');
  });
});
