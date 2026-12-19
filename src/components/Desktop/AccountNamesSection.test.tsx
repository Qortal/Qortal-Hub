import { ThemeProvider } from '@mui/material/styles';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
// Initialises the shared i18n instance so useTranslation resolves real strings.
import '../../i18n/i18n';
import { lightTheme } from '../../styles/theme-light';
import { resetChosenNameMemory } from '../../utils/chosenName';
import { AccountNamesSection } from './AccountNamesSection';

vi.mock('../../utils/globalApi', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../utils/globalApi')>()),
  getBaseApiReactForAvatar: () => 'http://node.test',
}));

const ADDRESS = 'QOwnAddress0000000000000000000000';
const names = (count: number) => [
  'Publisher',
  ...Array.from({ length: count - 1 }, (_, index) => `Name ${index + 1}`),
];

beforeEach(() => {
  localStorage.clear();
  resetChosenNameMemory();
});
afterEach(() => localStorage.clear());

describe('the name search in the account panel', () => {
  it('lists every name again once the search field goes away', () => {
    const ui = (list: string[], status: 'loading' | 'ready') => (
      <ThemeProvider theme={lightTheme}>
        <AccountNamesSection
          address={ADDRESS}
          names={list}
          onRetry={vi.fn()}
          openTabIds={[]}
          primaryName="Publisher"
          shownName="Publisher"
          status={status}
        />
      </ThemeProvider>
    );
    // 21 names from the read at sign-in; the panel reads them again as it
    // opens, and the user searches meanwhile.
    const view = render(ui(names(21), 'loading'));
    fireEvent.click(screen.getByRole('button', { name: 'Switch name' }));
    fireEvent.change(
      screen.getByRole('textbox', { name: 'Search your names' }),
      { target: { value: 'name 2' } }
    );

    // That read answers: one name was sold elsewhere, 20 are left.
    view.rerender(ui(names(20), 'ready'));

    const searchField = screen.queryByRole('textbox', {
      name: 'Search your names',
    });
    const listed = within(
      screen.getByRole('group', { name: 'Your names' })
    ).getAllByRole('button');
    // No filter the user can no longer see or clear.
    expect(searchField).toBeNull();
    expect(listed).toHaveLength(20);
  });
});
