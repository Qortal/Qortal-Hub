import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import { createTheme, ThemeProvider } from '@mui/material';
import { installFakeImages } from '../../test/fakeImages';

vi.mock('react-i18next', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-i18next')>();
  return {
    ...actual,
    useTranslation: () => ({ t: (key: string) => key }),
  };
});
vi.mock('../../App', async () => {
  const { createContext } = await import('react');
  return {
    getArbitraryEndpointReact: () => '/arbitrary/resources/searchsimple',
    getBaseApiReact: () => 'http://node',
    QORTAL_APP_CONTEXT: createContext({ show: vi.fn() }),
  };
});
vi.mock('../../background/background.ts', () => ({ getFee: vi.fn() }));
vi.mock('../../utils/fileReading', () => ({
  fileToBase64: vi.fn(async () => 'bmV3LXBpY3R1cmU='),
}));
vi.mock('../../common/ImageUploader', () => ({
  default: ({
    children,
    onPick,
  }: {
    children: ReactNode;
    onPick: (file: File) => void;
  }) => (
    <div>
      {children}
      <button
        onClick={() =>
          onPick(new File(['picture'], 'picture.webp', { type: 'image/webp' }))
        }
      >
        pick test picture
      </button>
    </div>
  ),
}));

import { QORTAL_APP_CONTEXT } from '../../App';
import {
  groupsOwnerNamesAtom,
  groupsPropertiesAtom,
  memberGroupsAtom,
} from '../../atoms/global';
import { getFee } from '../../background/background.ts';
import { useModal } from '../../hooks/useModal';
import { GroupAvatarAdminDialog } from './GroupAvatarAdminDialog';
import {
  NULL_OWNER_ADDRESS,
  forgetGroupAvatarSearches,
} from './groupAvatarName';
import {
  GROUP_PICTURE_RETRY_DELAYS_MS,
  forgetGroupPictures,
} from './groupAvatarPicture';
import { createdGroupAvatarPreviewsAtom } from './groupCreation';
import { GroupList } from './GroupList';

const ME = 'QMyAddress';
const SECOND = 'QSecondAddress';
const FORMER_OWNER = 'QFormerOwner';
// The picture this account picked when it created the group, this session.
const PICKED_AT_CREATE = 'data:image/webp;base64,b2xkLXBpY3R1cmU=';

const json = (body: unknown, status = 200) =>
  ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  }) as Response;

type Node = {
  admins: { member: string; primaryName?: string }[];
  pictures: { name: string; updated: number }[];
  names: Record<string, string>;
};
let node: Node;
let sendMessage: ReturnType<typeof vi.fn>;

beforeEach(() => {
  forgetGroupAvatarSearches();
  forgetGroupPictures();
  node = { admins: [], pictures: [], names: {} };
  vi.mocked(getFee).mockResolvedValue({ fee: '0.01' } as never);
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string) => {
      const url = new URL(input);
      if (url.pathname === '/groups/7') {
        return json({ groupId: 7, owner: NULL_OWNER_ADDRESS });
      }
      if (url.pathname === '/groups/members/7') {
        return json({
          members: node.admins.map((admin) => ({ ...admin, isAdmin: true })),
        });
      }
      if (url.pathname === '/arbitrary/resources/search') {
        return json(
          node.pictures.map((picture) => ({
            name: picture.name,
            service: 'THUMBNAIL',
            identifier: 'qortal_group_avatar_7',
            created: picture.updated,
            updated: picture.updated,
          }))
        );
      }
      if (url.pathname.startsWith('/arbitrary/resource/status/THUMBNAIL/')) {
        // Core still builds every picture it is asked for.
        return json({ status: 'BUILDING' });
      }
      const name = url.pathname.match(/^\/names\/(.+)$/);
      if (name) {
        const owner = node.names[decodeURIComponent(name[1])];
        return owner ? json({ owner }) : json({}, 404);
      }
      return json({}, 404);
    })
  );
  sendMessage = vi.fn(async () => ({ signature: 'published' }));
  (window as unknown as { sendMessage: unknown }).sendMessage = sendMessage;
});

afterEach(() => {
  // Unmount first: forgetting the pictures re-renders the views shown.
  cleanup();
  forgetGroupPictures();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  delete (window as unknown as { sendMessage?: unknown }).sendMessage;
  window.localStorage.clear();
});

/** Hub's fee confirmation, as App provides it through its context. */
const FeeDialog = ({ children }: { children: ReactNode }) => {
  const { show, onOk, isShow } = useModal();
  return (
    <QORTAL_APP_CONTEXT.Provider value={{ show } as never}>
      {children}
      {isShow && <button onClick={() => onOk(undefined)}>accept fee</button>}
    </QORTAL_APP_CONTEXT.Provider>
  );
};

const renderList = (
  store: ReturnType<typeof createStore>,
  extra: ReactNode = null
) =>
  render(
    <ThemeProvider theme={createTheme({ palette: { mode: 'dark' } })}>
      <Provider store={store}>
        <FeeDialog>
          <GroupList
            chatMode="groups"
            desktopSideView="groups"
            directChatHasUnread={false}
            directChatUnreadCount={0}
            getUserSettings={vi.fn()}
            myAddress={ME}
            reticulumChatEnabled
            selectGroupFunc={vi.fn()}
            selectedGroup={null}
            setDesktopSideView={vi.fn()}
            setIsOpenBlockedUserModal={vi.fn()}
            setOpenAddGroup={vi.fn()}
            setOpenFindGroup={vi.fn()}
          />
          {extra}
        </FeeDialog>
      </Provider>
    </ThemeProvider>
  );

const pictureSources = (container: HTMLElement) =>
  Array.from(container.querySelectorAll('img')).map((img) =>
    img.getAttribute('src')
  );

describe('GroupList, a group owned by the null account', () => {
  it('shows the picture an admin publishes with Change group avatar, not the one picked when the group was created', async () => {
    // This account created group 7 this session (Create keeps its picture
    // as a preview), then made the null account its owner with Update group;
    // Core keeps the former owner as an admin.
    node.admins = [
      { member: NULL_OWNER_ADDRESS },
      { member: ME, primaryName: 'My-Name' },
    ];
    node.pictures = [{ name: 'My-Name', updated: 1_000 }];
    const store = createStore();
    store.set(memberGroupsAtom, [{ groupId: 7, groupName: 'Test Group' }]);
    store.set(groupsPropertiesAtom, {
      '7': { groupId: 7, owner: NULL_OWNER_ADDRESS },
    });
    store.set(createdGroupAvatarPreviewsAtom, { '7': PICKED_AT_CREATE });
    const onClose = vi.fn();
    const { container } = renderList(
      store,
      <GroupAvatarAdminDialog
        balance={5}
        currentAvatarName="My-Name"
        groupId={7}
        groupName="Test Group"
        myAddress={ME}
        myName="My-Name"
        onClose={onClose}
        open
      />
    );

    fireEvent.click(screen.getByText('pick test picture'));
    const publish = screen.getByRole('button', { name: /publish_avatar/ });
    await waitFor(() => expect(publish).toBeEnabled());
    fireEvent.click(publish);
    fireEvent.click(await screen.findByText('accept fee'));
    await waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    await act(async () => {});

    // The group's picture in the list is no longer the one replaced: it is
    // the one just published, at once, before the node serves it.
    expect(pictureSources(container)).not.toContain(PICKED_AT_CREATE);
    expect(pictureSources(container)).toEqual([
      'data:image/webp;base64,bmV3LXBpY3R1cmU=',
    ]);
  });

  it("shows a current admin's picture once the group's owner is the null account, not the former owner's", async () => {
    // Group 7 was handed to the null account while Hub ran: Group keeps the
    // owner names it once read (it only adds names), while the group's
    // properties now say the null account owns it.
    node.admins = [
      { member: NULL_OWNER_ADDRESS },
      { member: SECOND, primaryName: 'Second' },
    ];
    node.pictures = [
      { name: 'Former-Owner', updated: 1_000 },
      { name: 'Second', updated: 2_000 },
    ];
    node.names['Former-Owner'] = FORMER_OWNER;
    const store = createStore();
    store.set(memberGroupsAtom, [{ groupId: 7, groupName: 'Test Group' }]);
    store.set(groupsPropertiesAtom, {
      '7': { groupId: 7, owner: NULL_OWNER_ADDRESS },
    });
    store.set(groupsOwnerNamesAtom, { '7': 'Former-Owner' });

    const { container } = renderList(store);

    // As the Explorer's card and the About window show it for the group.
    await waitFor(
      () =>
        expect(pictureSources(container)).toEqual([
          'http://node/arbitrary/THUMBNAIL/Second/qortal_group_avatar_7?async=true',
        ]),
      { timeout: 2_000 }
    );
  });
});

describe('GroupList, a group picture Core is still building', () => {
  it("shows it once a try again loads it, with the group's letter meanwhile", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const images = installFakeImages();
    const picture =
      'http://node/arbitrary/THUMBNAIL/Owner-Name/qortal_group_avatar_7?async=true';
    const store = createStore();
    store.set(memberGroupsAtom, [{ groupId: 7, groupName: 'Test Group' }]);
    store.set(groupsPropertiesAtom, {
      '7': { groupId: 7, owner: FORMER_OWNER },
    });
    store.set(groupsOwnerNamesAtom, { '7': 'Owner-Name' });
    const { container } = renderList(store);
    await waitFor(() => expect(pictureSources(container)).toEqual([picture]));

    images.fail(picture);
    await waitFor(() => expect(pictureSources(container)).toEqual([]));
    await waitFor(() =>
      expect(
        vi
          .mocked(fetch)
          .mock.calls.some(([input]) =>
            String(input).includes('/arbitrary/resource/status/THUMBNAIL/')
          )
      ).toBe(true)
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(GROUP_PICTURE_RETRY_DELAYS_MS[0]);
    });
    expect(images.load(`${picture}&_retry=1`)).toBe(1);
    await waitFor(() =>
      expect(pictureSources(container)).toEqual([`${picture}&_retry=1`])
    );
  });
});

describe('GroupList, a group picture slower than every try', () => {
  it('shows it once Core has it, 10 minutes later, while the list stays shown', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const images = installFakeImages();
    const picture =
      'http://node/arbitrary/THUMBNAIL/Owner-Name/qortal_group_avatar_7?async=true';
    const store = createStore();
    store.set(memberGroupsAtom, [{ groupId: 7, groupName: 'Test Group' }]);
    store.set(groupsPropertiesAtom, {
      '7': { groupId: 7, owner: FORMER_OWNER },
    });
    store.set(groupsOwnerNamesAtom, { '7': 'Owner-Name' });
    const { container } = renderList(store);
    await waitFor(() => expect(pictureSources(container)).toEqual([picture]));

    // Core still fetches it from its peers for longer than every try.
    images.fail(picture);
    for (const [index, delay] of GROUP_PICTURE_RETRY_DELAYS_MS.entries()) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(delay + 100);
      });
      expect(images.fail(`${picture}&_retry=${index + 1}`)).toBe(1);
    }
    await waitFor(() => expect(pictureSources(container)).toEqual([]));
    const asked = images.asked().length;

    await act(async () => {
      await vi.advanceTimersByTimeAsync(11 * 60_000);
    });
    expect(images.asked().length).toBeGreaterThan(asked);
  });
});
