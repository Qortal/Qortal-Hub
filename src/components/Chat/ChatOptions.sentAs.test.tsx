import { ThemeProvider } from '@mui/material/styles';
import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
// Initialises the shared i18n instance so useTranslation resolves real strings.
import '../../i18n/i18n';
import { lightTheme } from '../../styles/theme-light';
import { resetSentAsNameCache } from './sentAsName';

vi.mock('../../App', () => ({ getBaseApiReact: () => 'http://node.test' }));
vi.mock('../../utils/globalApi', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../utils/globalApi')>()),
  getBaseApiReact: () => 'http://node.test',
}));
// jsdom has no layout: every row of a list is drawn.
vi.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: ({ count }: { count: number }) => ({
    getTotalSize: () => count * 80,
    getVirtualItems: () =>
      Array.from({ length: count }, (_, index) => ({
        index,
        key: index,
        start: index * 80,
      })),
    measureElement: () => undefined,
    scrollToIndex: () => undefined,
  }),
}));

import { ChatOptions } from './ChatOptions';

const SENDER = 'QSenderAddress000000000000000000';

const fetchMock = vi.fn(async (url: string) =>
  String(url).endsWith('/names/Second%20Name')
    ? new Response(JSON.stringify({ name: 'Second Name', owner: SENDER }))
    : new Response('{}', { status: 404 })
);

const mentionOfMe = (asName?: string) => ({
  ...(asName ? { asName } : {}),
  messageText: '<p>hello @reader</p>',
  sender: SENDER,
  senderName: 'Primary Name',
  signature: 'sig-1',
  timestamp: 1_700_000_000_000,
});

const renderMentions = (message: Record<string, unknown>) => {
  render(
    <ThemeProvider theme={lightTheme}>
      <ChatOptions
        goToMessage={vi.fn()}
        isPrivate={false}
        members={[]}
        messages={[message]}
        myName="Reader"
        openQManager={vi.fn()}
        selectedGroup={7}
      />
    </ThemeProvider>
  );
  fireEvent.click(
    screen.getByTestId('AlternateEmailIcon').closest('button') as HTMLElement
  );
};

describe('chat options: a message sent as another of its sender’s names', () => {
  beforeEach(() => {
    resetSentAsNameCache();
    fetchMock.mockClear();
    vi.stubGlobal('fetch', fetchMock);
    (window as any).sendMessage = vi.fn(async () => ({}));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    delete (window as any).sendMessage;
    delete (window as any).reticulumChat;
  });

  it('is listed under that name once Core confirms the sender owns it', async () => {
    renderMentions(mentionOfMe('Second Name'));
    expect(await screen.findByText('Second Name')).toBeTruthy();
    expect(screen.queryByText('Primary Name')).toBeNull();
  });

  it('is listed under the primary name for a name the sender does not own', async () => {
    renderMentions(mentionOfMe('Unknown Name'));
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(await screen.findByText('Primary Name')).toBeTruthy();
    expect(screen.queryByText('Unknown Name')).toBeNull();
  });

  it('lists a search result that is not loaded under that name once confirmed', async () => {
    (window as any).reticulumChat = {
      search: vi.fn(async () => [
        {
          event: {
            authorAddress: SENDER,
            authorPrimaryName: 'Primary Name',
            encryptedPayload: JSON.stringify({
              asName: 'Second Name',
              messageText: '<p>hello all</p>',
            }),
            eventId: 'sig-9',
            timestamp: 1_700_000_000_000,
          },
          snippet: 'hello all',
        },
      ]),
    };
    render(
      <ThemeProvider theme={lightTheme}>
        <ChatOptions
          goToMessage={vi.fn()}
          isPrivate={false}
          members={[]}
          messages={[]}
          myName="Reader"
          openQManager={vi.fn()}
          reticulumChatEnabled
          selectedGroup={7}
        />
      </ThemeProvider>
    );
    fireEvent.click(
      screen.getByTestId('SearchIcon').closest('button') as HTMLElement
    );
    fireEvent.change(screen.getByRole('textbox'), {
      target: { value: 'hello' },
    });

    expect(
      await screen.findByText('Second Name', undefined, { timeout: 10_000 })
    ).toBeTruthy();
    expect(screen.queryByText('Primary Name')).toBeNull();
  });
});
