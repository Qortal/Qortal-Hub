import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import { createTheme, ThemeProvider } from '@mui/material';
import { memberGroupsAtom } from '../../atoms/global';
import {
  createdGroupAvatarPreviewsAtom,
  groupCreationsAtom,
  type GroupCreation,
} from './groupCreation';
import { GroupList } from './GroupList';

vi.mock('react-i18next', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-i18next')>();
  return {
    ...actual,
    useTranslation: () => ({
      t: (key: string, options?: Record<string, unknown>) =>
        options?.group_name ? `${key}|${options.group_name}` : key,
    }),
  };
});

vi.mock('../../App', async () => {
  const { createContext } = await import('react');
  return {
    getArbitraryEndpointReact: () => '/arbitrary/resources/searchsimple',
    getBaseApiReact: () => 'http://127.0.0.1:12391',
    QORTAL_APP_CONTEXT: createContext({ show: vi.fn() }),
  };
});

const ME = 'QMyAddress1111111111111111111111111';
const OTHER = 'QOtherAddress111111111111111111111';
const PREVIEW = 'data:image/webp;base64,UklGRgAAAABXRUJQ';

const creation = (overrides: Partial<GroupCreation>): GroupCreation => ({
  createdAt: 1,
  creatorAddress: ME,
  groupName: 'Day Birds',
  isOpen: true,
  signature: 'sig-pending',
  status: 'pending',
  ...overrides,
});

const renderList = ({
  railMode,
  mode = 'dark',
}: {
  railMode: boolean;
  mode?: 'dark' | 'light';
}) => {
  const store = createStore();
  store.set(memberGroupsAtom, [{ groupId: 42, groupName: 'Night Owls' }]);
  store.set(createdGroupAvatarPreviewsAtom, { '42': PREVIEW });
  store.set(groupCreationsAtom, [
    creation({
      avatar: {
        base64: 'UklGRgAAAABXRUJQ',
        mimeType: 'image/webp',
        status: 'waiting',
      },
    }),
    creation({
      groupName: 'Lost Group',
      signature: 'sig-failed',
      status: 'failed',
    }),
    creation({
      groupId: 42,
      groupName: 'Night Owls',
      signature: 'sig-confirmed',
      status: 'confirmed',
    }),
    creation({
      creatorAddress: OTHER,
      groupName: 'Not Mine',
      signature: 'sig-other',
    }),
  ]);
  const view = render(
    <ThemeProvider theme={createTheme({ palette: { mode } })}>
      <Provider store={store}>
        <GroupList
          chatMode="groups"
          desktopSideView="groups"
          directChatHasUnread={false}
          directChatUnreadCount={0}
          getUserSettings={vi.fn()}
          myAddress={ME}
          reticulumChatEnabled={railMode}
          selectGroupFunc={vi.fn()}
          selectedGroup={null}
          setDesktopSideView={vi.fn()}
          setIsOpenBlockedUserModal={vi.fn()}
          setOpenAddGroup={vi.fn()}
          setOpenFindGroup={vi.fn()}
        />
      </Provider>
    </ThemeProvider>
  );
  return { store, ...view };
};

const creationRows = (container: HTMLElement) =>
  Array.from(container.querySelectorAll('[data-group-creation]'));

afterEach(() => {
  window.localStorage.clear();
});

describe('GroupList, groups being created', () => {
  it.each(['dark', 'light'] as const)(
    'rail (%s): pending and failed entries come first, only for this account',
    (mode) => {
      const { container } = renderList({ mode, railMode: true });
      const rows = creationRows(container);
      expect(
        rows.map((row) => row.getAttribute('data-group-creation'))
      ).toEqual(['pending', 'failed']);
      expect(rows[0].getAttribute('aria-label')).toBe(
        'group:add_group.pending_tooltip|Day Birds'
      );
      expect(rows[1].getAttribute('aria-label')).toBe(
        'group:add_group.failed_tooltip|Lost Group'
      );
      expect(rows[0].getAttribute('aria-busy')).toBe('true');
      expect(rows[0].getAttribute('role')).toBe('status');
      // The picked picture is shown while waiting.
      expect(rows[0].querySelector('img')?.getAttribute('src')).toBe(PREVIEW);
      expect(rows[1].getAttribute('role')).toBe('button');
      expect(container.textContent).not.toContain('Not Mine');
      // Listed before the member groups.
      const list = container.querySelector('.group-list')!;
      expect(list.firstElementChild).toBe(rows[0]);
    }
  );

  it('rail: the confirmed group shows the picture picked at Create', () => {
    const { container } = renderList({ railMode: true });
    const images = Array.from(container.querySelectorAll('img')).map((img) =>
      img.getAttribute('src')
    );
    // Once for the pending entry, once for the confirmed group 42.
    expect(images.filter((src) => src === PREVIEW)).toHaveLength(2);
  });

  it('rail: a failed entry can be removed from its menu', async () => {
    const { container, store } = renderList({ railMode: true });
    const failed = creationRows(container)[1] as HTMLElement;
    fireEvent.click(failed);
    const item = await screen.findByRole('menuitem', {
      name: 'group:add_group.remove_failed',
    });
    await act(async () => {
      fireEvent.click(item);
    });
    expect(
      store.get(groupCreationsAtom).map((entry) => entry.signature)
    ).toEqual(['sig-pending', 'sig-confirmed', 'sig-other']);
  });

  it('rail: Enter on a failed entry opens the same menu', async () => {
    const { container } = renderList({ railMode: true });
    fireEvent.keyDown(creationRows(container)[1], { key: 'Enter' });
    expect(
      await screen.findByRole('menuitem', {
        name: 'group:add_group.remove_failed',
      })
    ).toBeTruthy();
  });

  it.each(['dark', 'light'] as const)(
    'list (%s): rows say creating or not created, and a failed one can be removed',
    async (mode) => {
      const { container, store } = renderList({ mode, railMode: false });
      const rows = creationRows(container) as HTMLElement[];
      expect(rows).toHaveLength(2);
      expect(within(rows[0]).getByText('Day Birds')).toBeTruthy();
      expect(
        within(rows[0]).getByText('group:add_group.pending_status')
      ).toBeTruthy();
      expect(
        within(rows[1]).getByText('group:add_group.failed_tooltip|Lost Group')
      ).toBeTruthy();
      await act(async () => {
        fireEvent.click(
          within(rows[1]).getByRole('button', {
            name: 'group:add_group.remove_failed',
          })
        );
      });
      expect(
        store
          .get(groupCreationsAtom)
          .some((entry) => entry.signature === 'sig-failed')
      ).toBe(false);
      expect(creationRows(container)).toHaveLength(1);
    }
  );
});
