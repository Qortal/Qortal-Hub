import { ThemeProvider } from '@mui/material/styles';
import { act, render, screen, waitFor } from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import { createContext } from 'react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
// Initialises the shared i18n instance so useTranslation resolves real strings.
import '../../i18n/i18n';
import { userInfoAtom } from '../../atoms/global';
import { onlineAddressesAtom } from '../../atoms/presence';
import { lightTheme } from '../../styles/theme-light';
import {
  chooseName,
  rememberAccountNames,
  resetChosenNameMemory,
} from '../../utils/chosenName';
import {
  resetMemberChosenNames,
  useMemberChosenName,
  useNoteMemberPosts,
} from '../Chat/memberChosenNames';
import { resetSentAsNameCache } from '../Chat/sentAsName';

vi.mock('../../App', () => ({
  getBaseApiReact: () => 'http://node.test',
  QORTAL_APP_CONTEXT: createContext({ show: vi.fn() }),
}));
vi.mock('../../utils/globalApi', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../utils/globalApi')>()),
  getBaseApiReact: () => 'http://node.test',
}));
vi.mock('../../background/background.ts', () => ({ getFee: vi.fn() }));
// jsdom has no layout: the list gets a size so its rows are drawn.
vi.mock('react-virtualized', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-virtualized')>()),
  AutoSizer: ({
    children,
  }: {
    children: (size: { height: number; width: number }) => unknown;
  }) => children({ height: 800, width: 400 }),
}));
vi.mock('./groupApi', () => ({
  getGroupMembers: vi.fn(async () => ({ members: MEMBERS })),
}));

import ListOfMembers from './ListOfMembers';
import { QortalLandMembers } from '../QortalLand/QortalLandMembers';

const ME = 'QtestAddressOfTheSignedInAccount00';
const PEER = 'QtestAddressOfAnotherGroupMember0';
const THIRD = 'QtestAddressOfAThirdGroupMember00';
const ANOTHER_ACCOUNT = 'QtestAddressOfAnotherAccountHere0';
const GROUP = 7;
const OTHER_GROUP = 8;

const MEMBERS = [
  { member: ME, primaryName: 'My Primary' },
  { member: PEER, primaryName: 'Peer Primary' },
  { member: THIRD, primaryName: 'Third Primary' },
];

/** Core's answers to /names/{name}: who owns it. */
const OWNERS: Record<string, string> = {
  'Second Name': PEER,
  'Someone Else’s Name': ANOTHER_ACCOUNT,
};
const fetchMock = vi.fn(async (url: string) => {
  const name = decodeURIComponent(String(url).split('/names/')[1] ?? '');
  const owner = OWNERS[name];
  return (
    owner
      ? { ok: true, status: 200, json: async () => ({ name, owner }) }
      : { ok: false, status: 404, json: async () => ({}) }
  ) as Response;
});

type Post = {
  sender: string;
  senderName?: string;
  signature: string;
  text: string;
  timestamp: number;
  asName?: string;
  reticulumChat?: true;
  groupId?: number;
  channelId?: string;
  txGroupId?: number;
};
const written = (sender: string, timestamp: number, asName?: string) => ({
  sender,
  senderName: MEMBERS.find((item) => item.member === sender)?.primaryName,
  text: '<p>hello</p>',
  timestamp,
  ...(asName ? { asName } : {}),
});
/** A Reticulum post, with the group and channel of its verified event. */
const post = (
  sender: string,
  timestamp: number,
  asName?: string,
  { groupId = GROUP, channelId = 'general' } = {}
): Post => ({
  ...written(sender, timestamp, asName),
  signature: `sig-${groupId}-${sender}-${timestamp}`,
  reticulumChat: true,
  groupId,
  channelId,
});
/** A Core (on-chain) post: Core gives its group as `txGroupId`. */
const corePost = (
  sender: string,
  timestamp: number,
  asName?: string,
  txGroupId = GROUP
): Post => ({
  ...written(sender, timestamp, asName),
  signature: `sig-core-${txGroupId}-${sender}-${timestamp}`,
  txGroupId,
});

/** The group's chat, as far as the member list is concerned. */
const GroupChat = ({
  account,
  groupId,
  messages,
}: {
  account: string;
  groupId: number;
  messages: Post[];
}) => {
  useNoteMemberPosts(account, groupId, messages);
  return null;
};

/** What the member list would show next to a member's primary name. */
const ShownName = ({
  account,
  groupId,
  member,
  primaryName,
}: {
  account: string;
  groupId: number;
  member: string;
  primaryName: string;
}) => (
  <span data-testid="shown-name">
    {useMemberChosenName(account, groupId)(member, primaryName) ?? ''}
  </span>
);

const renderMembers = (
  messages: Post[],
  {
    chat = { account: ME, groupId: GROUP },
    compact = false,
  }: { chat?: { account: string; groupId: number }; compact?: boolean } = {}
) => {
  const store = createStore();
  store.set(userInfoAtom, { address: ME, name: 'My Primary' });
  let shownChat = chat;
  const page = (loaded: Post[]) => (
    <Provider store={store}>
      <ThemeProvider theme={lightTheme}>
        <GroupChat {...shownChat} messages={loaded} />
        <ShownName {...shownChat} member={PEER} primaryName="Peer Primary" />
        <ListOfMembers
          compact={compact}
          groupId={GROUP}
          isAdmin={false}
          isOwner={false}
          members={MEMBERS}
          ownerAddress={THIRD}
          reticulumUserCards={compact}
          setInfoSnack={vi.fn()}
          setOpenSnack={vi.fn()}
          show={vi.fn()}
        />
      </ThemeProvider>
    </Provider>
  );
  const view = render(page(messages));
  return {
    loadMore: (loaded: Post[]) => view.rerender(page(loaded)),
    /** The same chat, switched to another group, with `loaded` in it. */
    switchTo: (groupId: number, loaded: Post[]) => {
      shownChat = { ...shownChat, groupId };
      view.rerender(page(loaded));
    },
  };
};

/** Lets checks of names Core has already answered for finish. */
const settle = () =>
  act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));

/** A member's row label, found by their primary name. */
const label = (primaryName: string) =>
  document.getElementById(primaryName)?.textContent;

beforeEach(() => {
  localStorage.clear();
  resetChosenNameMemory();
  resetSentAsNameCache();
  resetMemberChosenNames();
  fetchMock.mockClear();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe('the group member list', () => {
  it('shows a member by the name of their latest post here, with the primary name in brackets', async () => {
    renderMembers([
      post(PEER, 1_000),
      post(PEER, 2_000, 'Second Name'),
      post(THIRD, 3_000, 'Someone Else’s Name'),
    ]);

    await waitFor(() =>
      expect(label('Peer Primary')).toBe('Second Name (Peer Primary)')
    );
    expect(label('Third Primary')).toBe('Third Primary');
    expect(label('My Primary')).toBe('My Primary');
  });

  it('shows it in the chat’s member panel too', async () => {
    renderMembers([post(PEER, 2_000, 'Second Name')], { compact: true });

    await waitFor(() =>
      expect(label('Peer Primary')).toContain('Second Name (Peer Primary)')
    );
  });

  it('goes back to the primary name once their latest post is under it', async () => {
    const earlier = post(PEER, 1_000, 'Second Name');
    const { loadMore } = renderMembers([earlier]);
    await waitFor(() =>
      expect(label('Peer Primary')).toBe('Second Name (Peer Primary)')
    );

    loadMore([post(PEER, 2_000), earlier]);

    await waitFor(() => expect(label('Peer Primary')).toBe('Peer Primary'));
  });

  it('keeps a member’s confirmed name when a later check of it gets no answer from Core', async () => {
    const earlier = post(PEER, 2_000, 'Second Name');
    const { loadMore } = renderMembers([earlier]);
    await waitFor(() =>
      expect(label('Peer Primary')).toBe('Second Name (Peer Primary)')
    );

    // Core's kept answer has run out, and Core can't be read now.
    resetSentAsNameCache();
    fetchMock.mockImplementationOnce(async () => {
      throw new Error('Core is not answering');
    });
    loadMore([earlier, post(THIRD, 3_000)]);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    await settle();

    expect(label('Peer Primary')).toBe('Second Name (Peer Primary)');
  });

  it('shows the signed-in account by the name chosen in the account panel', async () => {
    rememberAccountNames(ME, ['My Primary', 'My Second']);
    chooseName(ME, 'My Second', 'My Primary');
    renderMembers([]);

    expect(label('My Primary')).toBe('My Second (My Primary)');

    act(() => chooseName(ME, 'My Primary', 'My Primary'));
    expect(label('My Primary')).toBe('My Primary');
  });

  it('keeps what another account’s chat saw to that account', async () => {
    renderMembers([post(PEER, 2_000, 'Second Name')], {
      chat: { account: ANOTHER_ACCOUNT, groupId: GROUP },
    });

    // That account's chat noted the name; this account's list doesn't show it.
    await waitFor(() =>
      expect(screen.getByTestId('shown-name').textContent).toBe('Second Name')
    );
    expect(label('Peer Primary')).toBe('Peer Primary');
  });

  it('keeps what another group’s chat saw to that group', async () => {
    renderMembers(
      [post(PEER, 2_000, 'Second Name', { groupId: OTHER_GROUP })],
      { chat: { account: ME, groupId: OTHER_GROUP } }
    );

    await waitFor(() =>
      expect(screen.getByTestId('shown-name').textContent).toBe('Second Name')
    );
    expect(label('Peer Primary')).toBe('Peer Primary');
  });

  it('doesn’t note the previous group’s posts in the next group when the chat switches groups', async () => {
    const inOtherGroup = [
      post(PEER, 5_000, 'Second Name', { groupId: OTHER_GROUP }),
    ];
    const { switchTo } = renderMembers(inOtherGroup, {
      chat: { account: ME, groupId: OTHER_GROUP },
    });
    await waitFor(() =>
      expect(screen.getByTestId('shown-name').textContent).toBe('Second Name')
    );

    // The chat stays mounted: it still holds the other group's messages when
    // it first renders the new group, and clears them after that.
    switchTo(GROUP, inOtherGroup);
    switchTo(GROUP, []);
    await settle();

    expect(screen.getByTestId('shown-name').textContent).toBe('');
    expect(label('Peer Primary')).toBe('Peer Primary');
  });

  it('after a switch, shows the name of a member’s posts in this group, also older ones than their post in the previous group', async () => {
    const inOtherGroup = [
      post(PEER, 5_000, undefined, { groupId: OTHER_GROUP }),
    ];
    const { switchTo } = renderMembers(inOtherGroup, {
      chat: { account: ME, groupId: OTHER_GROUP },
    });

    switchTo(GROUP, inOtherGroup);
    switchTo(GROUP, []);
    switchTo(GROUP, [post(PEER, 1_000, 'Second Name')]);

    await waitFor(() =>
      expect(label('Peer Primary')).toBe('Second Name (Peer Primary)')
    );
  });

  it('counts a Core (on-chain) group message by the group Core gives it', async () => {
    const { loadMore } = renderMembers([
      corePost(PEER, 2_000, 'Second Name', OTHER_GROUP),
    ]);
    await settle();
    expect(label('Peer Primary')).toBe('Peer Primary');

    loadMore([corePost(PEER, 1_000, 'Second Name')]);

    await waitFor(() =>
      expect(label('Peer Primary')).toBe('Second Name (Peer Primary)')
    );
  });

  it('keeps a member’s name when the chat moves to another channel of the group', async () => {
    const { loadMore } = renderMembers([post(PEER, 2_000, 'Second Name')]);
    await waitFor(() =>
      expect(label('Peer Primary')).toBe('Second Name (Peer Primary)')
    );

    // The chat clears, then loads the other channel's messages.
    loadMore([]);
    loadMore([post(PEER, 1_000, undefined, { channelId: 'other' })]);
    await settle();
    expect(label('Peer Primary')).toBe('Second Name (Peer Primary)');

    loadMore([post(PEER, 3_000, undefined, { channelId: 'other' })]);
    await waitFor(() => expect(label('Peer Primary')).toBe('Peer Primary'));
  });

  it('is fed by the messages the group chat has loaded', () => {
    const chatGroup = readFileSync(
      resolve(__dirname, '../Chat/ChatGroup.tsx'),
      'utf8'
    );
    expect(chatGroup).toContain(
      'useNoteMemberPosts(myAddress, selectedGroup, messages);'
    );
  });
});

describe('the Q-Land member list', () => {
  it('shows a member by the name of their latest post in the group, with the primary name in brackets', async () => {
    const store = createStore();
    store.set(userInfoAtom, { address: ME, name: 'My Primary' });
    store.set(onlineAddressesAtom, new Set([PEER, THIRD]));
    render(
      <Provider store={store}>
        <ThemeProvider theme={lightTheme}>
          <GroupChat
            account={ME}
            groupId={GROUP}
            messages={[post(PEER, 2_000, 'Second Name')]}
          />
          <QortalLandMembers groupId={GROUP} myAddress={ME} />
        </ThemeProvider>
      </Provider>
    );

    expect(
      await screen.findByTitle('Second Name (Peer Primary)')
    ).toHaveTextContent('Second Name (Peer Primary)');
    expect(screen.getByTitle('Third Primary')).toHaveTextContent(
      'Third Primary'
    );
  });
});
