import { render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  appTabIdsOutsideStrip,
  reloadAppOutsideStrip,
  resetAppsOutsideStrip,
} from '../../hooks/useAppsOutsideStrip';
import AppViewerContainer from './AppViewerContainer';

vi.mock('./AppViewer', () => ({ AppViewer: () => null }));
vi.mock('../Desktop/CustomTitleBar', () => ({ appChromeOffsetPx: '0px' }));

const Q_MANAGER = {
  name: 'Q-Manager',
  path: '?groupId=1',
  service: 'APP',
  tabId: '5558588',
};

const refreshed: unknown[] = [];
const onRefresh = (event: Event) =>
  refreshed.push((event as CustomEvent).detail);

afterEach(() => {
  refreshed.length = 0;
  document.removeEventListener('refreshApp', onRefresh);
  resetAppsOutsideStrip();
});

describe('a Q-App viewer shown outside the tab strip', () => {
  it('is listed for the account panel while mounted, which can reload it', () => {
    const { unmount } = render(
      <AppViewerContainer
        app={Q_MANAGER}
        customHeight="100%"
        hide={false}
        isDevMode={false}
        isSelected
        outsideStrip
      />
    );
    expect(appTabIdsOutsideStrip()).toEqual(['5558588']);

    document.addEventListener('refreshApp', onRefresh);
    expect(reloadAppOutsideStrip('5558588')).toBe(true);
    expect(refreshed).toEqual([{ tabId: '5558588' }]);

    unmount();
    expect(appTabIdsOutsideStrip()).toEqual([]);
    expect(reloadAppOutsideStrip('5558588')).toBe(false);
  });

  it('is not listed in the tab strip', () => {
    render(
      <AppViewerContainer
        app={{ ...Q_MANAGER, tabId: 'strip-tab' }}
        hide={false}
        isDevMode={false}
        isSelected
      />
    );
    expect(appTabIdsOutsideStrip()).toEqual([]);
  });
});
