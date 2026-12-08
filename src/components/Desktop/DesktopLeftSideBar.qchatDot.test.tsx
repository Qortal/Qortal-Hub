import { ThemeProvider } from '@mui/material/styles';
import { cleanup, render } from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import { afterEach, describe, expect, it, vi } from 'vitest';
// Initialises the shared i18n instance so useTranslation resolves real strings.
import '../../i18n/i18n';
import {
  groupChatTimestampsAtom,
  memberGroupsAtom,
  notificationSettingsCacheAtom,
  reticulumChatEnabledAtom,
  reticulumChatSummariesAtom,
  userInfoAtom,
} from '../../atoms/global';
import { darkTheme } from '../../styles/theme-dark';
import { DesktopSideBar } from './DesktopLeftSideBar';

vi.mock('../CoreSyncStatus', () => ({
  CoreSyncStatus: ({ renderIcon }: { renderIcon?: React.ReactNode }) => (
    <span data-testid="core-sync-status">{renderIcon ?? null}</span>
  ),
}));
vi.mock('../Language/LanguageSelector', () => ({
  default: () => <div>language selector</div>,
}));
vi.mock('../Theme/ThemeSelector', () => ({
  default: () => <div>theme selector</div>,
}));
vi.mock('../../utils/globalApi', () => ({
  getBaseApiReactForAvatar: () => 'http://node',
}));

// The red dot on Q-Chat in the side panel: it calls for attention only for
// unread DMs and for mentions of you and replies to you in groups. Other
// unread group messages show inside Q-Chat only.

const ME = 'QmeAddress000000000000000000000000';

const channel = (
  channelId: string,
  unreadCount: number,
  mentionCount = 0,
  replyCount = 0
) => ({
  channelId,
  unreadCount,
  mentionCount,
  replyCount,
  hasUnreadMention: mentionCount > 0,
});

const summaryOf = (groupId: number, channels: any[]) => ({
  groupId,
  channels,
  unreadCount: channels.reduce((n, c) => n + c.unreadCount, 0),
  mentionCount: channels.reduce((n, c) => n + c.mentionCount, 0),
  replyCount: channels.reduce((n, c) => n + c.replyCount, 0),
  hasUnreadMention: channels.some((c) => c.mentionCount > 0),
  updatedAt: 1_000 + groupId,
});

const renderPanel = ({
  summaries = {},
  mutes = {},
  hasUnreadDirects = false,
}: {
  summaries?: Record<string, unknown>;
  mutes?: Record<string, unknown>;
  hasUnreadDirects?: boolean;
}) => {
  const store = createStore();
  store.set(userInfoAtom, { address: ME, name: 'me' });
  store.set(reticulumChatEnabledAtom, true);
  store.set(memberGroupsAtom, [
    { groupId: 101, groupName: 'Alpha' },
    { groupId: 102, groupName: 'Bravo' },
  ] as any);
  store.set(reticulumChatSummariesAtom, summaries as any);
  store.set(notificationSettingsCacheAtom, mutes as any);
  render(
    <Provider store={store}>
      <ThemeProvider theme={darkTheme}>
        <DesktopSideBar
          desktopViewMode="home"
          goToHome={vi.fn()}
          hasUnreadDirects={hasUnreadDirects}
          isApps={false}
          setAppsModeDev={vi.fn()}
          setDesktopViewMode={vi.fn()}
        />
      </ThemeProvider>
    </Provider>
  );
};

const qChatDot = () => document.querySelector('.qChatUnreadDot');

afterEach(() => {
  cleanup();
  localStorage.clear();
});

describe('DesktopSideBar: the Q-Chat dot', () => {
  it('stays off for unread group messages that are not for you', () => {
    renderPanel({
      summaries: {
        '101': summaryOf(101, [channel('general', 37)]),
        '102': summaryOf(102, [channel('general', 4), channel('news', 9)]),
      },
    });
    expect(qChatDot()).toBeNull();
  });

  it('shows for a mention of you in a group', () => {
    renderPanel({
      summaries: {
        '101': summaryOf(101, [channel('general', 37)]),
        '102': summaryOf(102, [channel('general', 3, 1, 0)]),
      },
    });
    expect(qChatDot()).not.toBeNull();
  });

  it('shows for a reply to you in a group', () => {
    renderPanel({
      summaries: {
        '101': summaryOf(101, [channel('general', 2, 0, 1)]),
      },
    });
    expect(qChatDot()).not.toBeNull();
  });

  it('shows for unread DMs', () => {
    renderPanel({
      summaries: {
        '101': summaryOf(101, [channel('general', 37)]),
      },
      hasUnreadDirects: true,
    });
    expect(qChatDot()).not.toBeNull();
  });

  it('stays off for a mention in a muted channel', () => {
    renderPanel({
      summaries: {
        '101': summaryOf(101, [
          channel('general', 5),
          channel('news', 2, 1, 1),
        ]),
      },
      mutes: { '101': { channels: { news: { mutedUntil: null } } } },
    });
    expect(qChatDot()).toBeNull();
  });

  it('keeps any unread group message for legacy group chat, which has no mentions or replies', () => {
    const store = createStore();
    store.set(userInfoAtom, { address: ME, name: 'me' });
    store.set(reticulumChatEnabledAtom, false);
    const sentAt = Date.now() - 1_000;
    store.set(memberGroupsAtom, [
      {
        groupId: 101,
        groupName: 'Alpha',
        data: 'encrypted-chat-data',
        sender: 'QsomeoneElse0000000000000000000000',
        timestamp: sentAt,
      },
    ] as any);
    store.set(groupChatTimestampsAtom, { 101: sentAt } as any);
    render(
      <Provider store={store}>
        <ThemeProvider theme={darkTheme}>
          <DesktopSideBar
            desktopViewMode="home"
            goToHome={vi.fn()}
            hasUnreadDirects={false}
            isApps={false}
            setAppsModeDev={vi.fn()}
            setDesktopViewMode={vi.fn()}
          />
        </ThemeProvider>
      </Provider>
    );
    expect(qChatDot()).not.toBeNull();
  });
});
