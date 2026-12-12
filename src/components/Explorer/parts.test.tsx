import { ThemeProvider, type Theme } from '@mui/material/styles';
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { darkTheme } from '../../styles/theme-dark';
import { lightTheme } from '../../styles/theme-light';
import { chipAccent, StatusChip, type ChipKind } from './parts';

// A status chip takes its colour from the theme, light and dark. A kind
// with no colour of its own gets the theme's secondary text colour, as a
// transaction family with none does (txLook.tsx).

describe('status chips', () => {
  it.each<[string, Theme]>([
    ['dark', darkTheme],
    ['light', lightTheme],
  ])(
    '%s theme: a kind with no colour of its own shows in the secondary text colour',
    (_, theme) => {
      const kind = 'not_a_kind' as ChipKind;
      expect(chipAccent(theme, kind)).toBe(theme.palette.text.secondary);
      render(
        <ThemeProvider theme={theme}>
          <StatusChip kind={kind} label="A chip" />
        </ThemeProvider>
      );
      expect(screen.getByText('A chip')).toBeInTheDocument();
    }
  );
});
