import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import { NotificationSettingsSubmenu } from './NotificationSettingsSubmenu';
import { myGroupsWhereIAmAdminAtom } from '../atoms/global';

const { getNotifyOnAccessRequests, setNotifyOnAccessRequests } = vi.hoisted(
  () => ({
    getNotifyOnAccessRequests: vi.fn(async (_groupId: unknown) => true),
    setNotifyOnAccessRequests: vi.fn(
      async (_groupId: unknown, _value: boolean) => undefined
    ),
  })
);

vi.mock('../utils/qChatNotificationSettings', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    getNotifyOnAccessRequests,
    setNotifyOnAccessRequests,
    getScopeChannelIds: async () => [],
    getGroupNotificationStore: async () => ({ channels: {} }),
  };
});
vi.mock('react-contexify', () => ({
  Item: ({ children, onClick }: any) => (
    <div data-testid="contexify-item" onClick={onClick}>
      {children}
    </div>
  ),
  Separator: () => null,
  Submenu: ({ children }: any) => <div>{children}</div>,
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

const LABEL = 'group:notification_settings.notify_on_access_requests';

function renderFor(groupId: number, adminOf: number[], sectionId?: string) {
  const store = createStore();
  store.set(
    myGroupsWhereIAmAdminAtom,
    adminOf.map((id) => ({ groupId: id })) as any
  );
  return render(
    <Provider store={store}>
      <NotificationSettingsSubmenu scope={{ groupId, sectionId }} />
    </Provider>
  );
}

beforeEach(() => {
  getNotifyOnAccessRequests.mockReset();
  getNotifyOnAccessRequests.mockImplementation(async () => true);
  setNotifyOnAccessRequests.mockReset();
  setNotifyOnAccessRequests.mockImplementation(async () => undefined);
});

afterEach(() => {
  cleanup();
});

describe('the join and group key requests setting', () => {
  it('is offered in the group menu of a group the account administers', async () => {
    renderFor(7, [7]);
    await act(async () => undefined);
    expect(screen.getByText(LABEL)).toBeTruthy();
  });

  it('is not offered to members, or in a section menu', async () => {
    renderFor(7, [8]);
    await act(async () => undefined);
    expect(screen.queryByText(LABEL)).toBeNull();
    cleanup();
    renderFor(7, [7], 'section-1');
    await act(async () => undefined);
    expect(screen.queryByText(LABEL)).toBeNull();
  });

  it('switches off, and back when the save fails', async () => {
    renderFor(7, [7]);
    await act(async () => undefined);
    const item = screen.getByText(LABEL).closest('[data-testid]')!;
    const box = () =>
      item.querySelector('input[type="checkbox"]') as HTMLInputElement;
    expect(box().checked).toBe(true);
    await act(async () => {
      fireEvent.click(item);
    });
    expect(setNotifyOnAccessRequests).toHaveBeenCalledWith(7, false);
    expect(box().checked).toBe(false);

    setNotifyOnAccessRequests.mockRejectedValueOnce(new Error('not saved'));
    await act(async () => {
      fireEvent.click(item);
    });
    expect(setNotifyOnAccessRequests).toHaveBeenLastCalledWith(7, true);
    expect(box().checked).toBe(false);
  });
});
