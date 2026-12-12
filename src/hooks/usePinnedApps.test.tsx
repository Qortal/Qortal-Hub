import { act, renderHook } from '@testing-library/react';
import { Provider, createStore } from 'jotai';
import type { ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../components/Apps/AppsNavBarDesktop', () => ({
  saveToLocalStorage: vi.fn(),
}));

import { sortablePinnedAppsAtom } from '../atoms/global';
import { saveToLocalStorage } from '../components/Apps/AppsNavBarDesktop';
import {
  isPinnedApp,
  pinnedAppOfTab,
  useTogglePinnedApp,
} from './usePinnedApps';

const privatePin = (name: string, identifier = 'app-id') => ({
  isPrivate: true,
  isPreview: true,
  privateAppProperties: {
    service: 'DOCUMENT',
    name,
    identifier,
    groupId: 42,
    appName: 'Publisher Tool',
  },
});
const publicPin = { name: 'Q-Mail', service: 'APP' };
/** The app's tab, opened with its name as the node writes it. */
const tab = {
  tabId: 'tab-1',
  isPrivate: true,
  isPreview: true,
  privateAppProperties: privatePin('Publisher').privateAppProperties,
};

describe('a private app’s tab and its pin', () => {
  it('shows as pinned when it was pinned with its name written another way', () => {
    expect(isPinnedApp([privatePin('publisher')], pinnedAppOfTab(tab))).toBe(
      true
    );
    expect(
      isPinnedApp([privatePin('Publisher', 'other-id')], pinnedAppOfTab(tab))
    ).toBe(false);
  });

  it('is unpinned by its pin button, every way its name was written', () => {
    const store = createStore();
    store.set(sortablePinnedAppsAtom, [
      privatePin('publisher'),
      publicPin,
      privatePin('Publisher'),
    ] as never);
    const wrapper = ({ children }: { children: ReactNode }) => (
      <Provider store={store}>{children}</Provider>
    );
    const { result } = renderHook(() => useTogglePinnedApp(), { wrapper });

    act(() => result.current(pinnedAppOfTab(tab)));

    expect(store.get(sortablePinnedAppsAtom)).toEqual([publicPin]);
    expect(saveToLocalStorage).toHaveBeenLastCalledWith(
      'ext_saved_settings',
      'sortablePinnedApps',
      [publicPin]
    );
  });

  it('shows as unpinned when its only pin can’t be shown, and its pin button pins it', () => {
    const atDefault = {
      ...tab,
      privateAppProperties: privatePin('Publisher', 'default')
        .privateAppProperties,
    };
    const withoutIdentifier = privatePin('Publisher', '');
    expect(isPinnedApp([withoutIdentifier], pinnedAppOfTab(atDefault))).toBe(
      false
    );

    const store = createStore();
    store.set(sortablePinnedAppsAtom, [withoutIdentifier] as never);
    const wrapper = ({ children }: { children: ReactNode }) => (
      <Provider store={store}>{children}</Provider>
    );
    const { result } = renderHook(() => useTogglePinnedApp(), { wrapper });

    act(() => result.current(pinnedAppOfTab(atDefault)));

    expect(store.get(sortablePinnedAppsAtom)).toEqual([
      withoutIdentifier,
      pinnedAppOfTab(atDefault),
    ]);
  });
});
