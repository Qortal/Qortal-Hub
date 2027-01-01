import { cleanup, render, screen } from '@testing-library/react';
import { getContrastRatio, ThemeProvider } from '@mui/material/styles';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { darkTheme } from '../../styles/theme-dark';
import { lightTheme } from '../../styles/theme-light';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('../NotAuthenticated', () => ({ manifestData: { version: '1.2.3' } }));

import { HubCrashPage } from './HubCrashPage';

describe('the page in place of a Hub that cannot be drawn', () => {
  afterEach(cleanup);

  it.each([
    ['dark', darkTheme],
    ['light', lightTheme],
  ])('has buttons one can read, in the %s theme', (_name, theme) => {
    render(
      <ThemeProvider theme={theme}>
        <HubCrashPage error={new Error('x')} />
      </ThemeProvider>
    );
    // The button's own colour, or else the one it takes from the page.
    const color = [
      screen.getByText('core:runtime_fault.copy_details'),
      screen.getByRole('alert'),
    ]
      .map((element) => getComputedStyle(element).color)
      .find((value) => value !== 'inherit');
    expect(
      getContrastRatio(color, theme.palette.background.paper)
    ).toBeGreaterThan(4.5);
  });

  it('scrolls in a window too low for it: what is around it does not', () => {
    render(<HubCrashPage error={new Error('x')} />);
    expect(screen.getByRole('alert')).toHaveStyle({ overflow: 'auto' });
  });
});
