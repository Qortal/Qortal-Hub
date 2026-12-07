import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ThemeProvider, createTheme } from '@mui/material/styles';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));
vi.mock('../../../App', () => ({
  getBaseApiReact: () => 'http://node',
}));
vi.mock('../../../hooks/useAppRatings', () => ({
  useAppRating: () => ({ rating: null, containerRef: { current: null } }),
}));

import { AppCardEnhanced } from '../AppCard/AppCardEnhanced';
import { AppDetailsCard } from '../AppPage/AppDetailsCard';
import { filterAndSortApps } from '../../../atoms/appsAtoms';

afterEach(cleanup);

const app = (status: string) => ({
  name: 'Opened-App',
  service: 'APP',
  metadata: { title: 'Opened-App', description: 'about it' },
  status: { status },
});

const inTheme = (node: React.ReactNode) =>
  render(<ThemeProvider theme={createTheme()}>{node}</ThemeProvider>);

describe('an app whose files are all on the node, in every view', () => {
  it.each([
    ['grid', 'DOWNLOADED'],
    ['list', 'BUILDING'],
  ] as const)('the library’s %s card shows Open for %s', (view, status) => {
    inTheme(<AppCardEnhanced app={app(status)} myName="" view={view} />);
    expect(
      screen.getByRole('button', { name: 'core:action.open' })
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'core:action.download' })).toBe(
      null
    );
  });

  it('the library’s card still shows Download while Core downloads it', () => {
    inTheme(<AppCardEnhanced app={app('DOWNLOADING')} myName="" />);
    expect(
      screen.getByRole('button', { name: 'core:action.download' })
    ).toBeInTheDocument();
  });

  it('the app page’s details say it is ready', () => {
    inTheme(<AppDetailsCard app={app('DOWNLOADED')} version="" />);
    expect(
      screen.getByText('core:app_detail.status_ready')
    ).toBeInTheDocument();
  });

  it('the library’s Installed filter takes it', () => {
    const apps = [app('DOWNLOADED'), app('BUILDING'), app('PUBLISHED')];
    const options = {
      sort: 'alphabetical' as const,
      category: 'all',
      search: '',
    };
    expect(
      filterAndSortApps(apps, { ...options, status: 'installed' }).map(
        (item) => item.status.status
      )
    ).toEqual(['DOWNLOADED', 'BUILDING']);
    expect(
      filterAndSortApps(apps, { ...options, status: 'not_installed' }).map(
        (item) => item.status.status
      )
    ).toEqual(['PUBLISHED']);
  });
});
