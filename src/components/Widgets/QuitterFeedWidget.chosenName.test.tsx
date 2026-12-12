import { ThemeProvider } from '@mui/material/styles';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
// Initialises the shared i18n instance so useTranslation resolves real strings.
import '../../i18n/i18n';
import { userInfoAtom } from '../../atoms/global';
import { lightTheme } from '../../styles/theme-light';
import {
  chooseName,
  rememberAccountNames,
  resetChosenNameMemory,
} from '../../utils/chosenName';
import {
  fetchQuitterFeedPage,
  fetchQuitterFollowedNames,
} from './quitter/quitterFeedApi';
import { fetchTorqHiddenUsers } from './quitter/torqFeed';
import { QuitterFeedWidget } from './QuitterFeedWidget';

vi.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: ({ count }: { count: number }) => ({
    getTotalSize: () => count * 100,
    getVirtualItems: () =>
      Array.from({ length: count }, (_, index) => ({
        index,
        key: index,
        start: index * 100,
      })),
    measureElement: () => {},
  }),
}));

vi.mock('./quitter/quitterFeedApi', () => ({
  fetchQuitterFeedPage: vi.fn(),
  fetchQuitterFollowedNames: vi.fn(),
}));

vi.mock('./quitter/torqFeed', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./quitter/torqFeed')>()),
  fetchTorqHiddenUsers: vi.fn(),
}));

// tiptap needs a real browser; a textarea stands in for the Torq editor. It
// starts from the composer's draft, as the real editor does.
vi.mock('./quitter/TorqTextEditor', async () => {
  const { plainTextToTorqDoc, torqDocToPostBody } =
    await import('./quitter/torqRichText');
  return {
    TorqTextEditor: ({
      initialDoc,
      onChange,
    }: {
      initialDoc: ReturnType<typeof plainTextToTorqDoc>;
      onChange: (doc: ReturnType<typeof plainTextToTorqDoc>) => void;
    }) => (
      <textarea
        aria-label="Post text"
        defaultValue={torqDocToPostBody(initialDoc).text}
        onChange={(event) => onChange(plainTextToTorqDoc(event.target.value))}
      />
    ),
  };
});

const ADDRESS = 'QViewerAddress000000000000000000';

beforeEach(() => {
  localStorage.clear();
  resetChosenNameMemory();
  vi.mocked(fetchQuitterFollowedNames).mockResolvedValue([]);
  vi.mocked(fetchQuitterFeedPage).mockResolvedValue({
    hasMore: false,
    items: [],
    nextOffset: 0,
  });
  vi.mocked(fetchTorqHiddenUsers).mockResolvedValue([]);
});

afterEach(() => {
  localStorage.clear();
  vi.restoreAllMocks();
});

describe('Home Torq composer and the name chosen in the account panel', () => {
  it('keeps a half-written post when the account switches to another of its names', async () => {
    rememberAccountNames(ADDRESS, ['Publisher', 'Second Name']);
    const store = createStore();
    store.set(userInfoAtom, { address: ADDRESS, name: 'Publisher' });
    render(
      <Provider store={store}>
        <ThemeProvider theme={lightTheme}>
          <QuitterFeedWidget />
        </ThemeProvider>
      </Provider>
    );

    fireEvent.click(
      await screen.findByRole('button', { name: 'Post to Torq' })
    );
    fireEvent.change(screen.getByRole('textbox', { name: 'Post text' }), {
      target: { value: 'half-written post' },
    });

    // The user switches name in the top bar's account panel, for instance to
    // post this under it.
    act(() => chooseName(ADDRESS, 'Second Name', 'Publisher'));

    // Wherever the composer is now, the draft is still there.
    if (!screen.queryByRole('textbox', { name: 'Post text' })) {
      fireEvent.click(screen.getByRole('button', { name: 'Post to Torq' }));
    }
    expect(screen.getByRole('textbox', { name: 'Post text' })).toHaveValue(
      'half-written post'
    );
  });
});
