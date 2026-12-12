import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
// Initialises the shared i18n instance so useTranslation resolves real strings.
import '../../i18n/i18n';
import { MessageItemComponent } from './MessageItem';

// Encrypted group messages in MessageItem (docs/qchat-encryption.md,
// "Encrypted group messages"): the "Not encrypted" mark, the placeholders for
// messages not opened here, and the "Admins only" badge.

vi.mock('../../utils/globalApi', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getBaseApiReact: () => 'http://node',
}));

const baseMessage = {
  signature: 'event-1',
  id: 'event-1',
  sender: 'Qauthor',
  senderName: 'Publisher',
  timestamp: 1_700_000_000_000,
  groupId: 42,
  channelId: 'general',
  eventType: 'message',
  reticulumChat: true,
  decryptedData: {},
  message: '<p>hello</p>',
  messageText: '<p>hello</p>',
  text: '<p>hello</p>',
};

type E2eProps = {
  isNotEncrypted?: boolean;
  e2eScope?: 'g' | 'a' | null;
  payloadState?: 'plain' | 'opened' | 'waiting_key' | 'unreadable';
  reticulumChatEnabled?: boolean;
};

const renderItem = async (
  message: Record<string, unknown>,
  { reticulumChatEnabled = true, ...props }: E2eProps = {}
) => {
  await act(async () => {
    render(
      <MessageItemComponent
        handleReaction={vi.fn()}
        isLast={false}
        isPrivate
        isTemp={false}
        isUpdating={false}
        lastSignature=""
        message={message as any}
        myAddress="Qreader"
        onEdit={vi.fn()}
        onReply={vi.fn()}
        onSeen={vi.fn()}
        reactions={null}
        reply={null}
        replyIndex={-1}
        reticulumChatEnabled={reticulumChatEnabled}
        scrollToItem={vi.fn()}
        {...props}
      />
    );
  });
};

afterEach(() => {
  cleanup();
});

describe('MessageItem: the "Not encrypted" mark in a group that encrypts', () => {
  it('marks a plain group message', async () => {
    await renderItem(baseMessage, {
      isNotEncrypted: true,
      payloadState: 'plain',
    });
    expect(screen.getByTitle('Not encrypted')).toBeTruthy();
  });

  it('marks it when no payload state is given', async () => {
    await renderItem(baseMessage, { isNotEncrypted: true });
    expect(screen.getByTitle('Not encrypted')).toBeTruthy();
  });

  it('leaves messages without the mark unmarked', async () => {
    await renderItem(baseMessage, { payloadState: 'plain' });
    expect(screen.queryByTitle('Not encrypted')).toBeNull();
    cleanup();
    await renderItem(baseMessage, {
      isNotEncrypted: false,
      payloadState: 'plain',
    });
    expect(screen.queryByTitle('Not encrypted')).toBeNull();
  });

  it('never marks a message that came encrypted', async () => {
    await renderItem(baseMessage, {
      isNotEncrypted: true,
      payloadState: 'opened',
    });
    expect(screen.queryByTitle('Not encrypted')).toBeNull();
  });

  it('never marks a calendar reminder shown in the chat', async () => {
    await renderItem(
      {
        ...baseMessage,
        sender: '__qortal_calendar_system__',
        eventType: 'calendar_system',
        syntheticReticulumCalendarSystem: true,
        isNotEncrypted: true,
      },
      { isNotEncrypted: true }
    );
    expect(screen.queryByTitle('Not encrypted')).toBeNull();
    expect(screen.queryByTitle('Unencrypted')).toBeNull();
  });

  it('does not take the group mark for a DM', async () => {
    await renderItem(
      { ...baseMessage, reticulumDirect: true },
      { isNotEncrypted: true, payloadState: 'plain' }
    );
    expect(screen.queryByTitle('Not encrypted')).toBeNull();
  });

  it('does not show the group mark with Reticulum chat off', async () => {
    await renderItem(baseMessage, {
      isNotEncrypted: true,
      reticulumChatEnabled: false,
    });
    expect(screen.queryByTitle('Not encrypted')).toBeNull();
  });
});

describe('MessageItem: group messages not opened here', () => {
  const empty = { ...baseMessage, message: '', messageText: '', text: '' };

  it('says a message waits for its key', async () => {
    await renderItem(empty, { payloadState: 'waiting_key' });
    expect(
      screen.getByText('Waiting for the key to show this message')
    ).toBeTruthy();
  });

  it("says a message can't be opened", async () => {
    await renderItem(empty, { payloadState: 'unreadable' });
    expect(screen.getByText("This message can't be opened")).toBeTruthy();
  });

  it("follows the payload state over the item's older field", async () => {
    await renderItem(
      { ...baseMessage, reticulumPayloadPending: 'waiting_key' },
      { payloadState: 'opened' }
    );
    expect(screen.queryByTestId('reticulum-payload-pending')).toBeNull();
    expect(screen.getByText('hello')).toBeTruthy();
  });
});

describe('MessageItem: the "Admins only" badge', () => {
  it('shows on a message sealed with the admin key', async () => {
    await renderItem(baseMessage, { e2eScope: 'a', payloadState: 'opened' });
    expect(screen.getByTestId('admins-only-badge')).toBeTruthy();
    expect(screen.getByText('Admins only')).toBeTruthy();
  });

  it('shows on one still waiting for the admin key', async () => {
    await renderItem(
      { ...baseMessage, message: '', messageText: '', text: '' },
      { e2eScope: 'a', payloadState: 'waiting_key' }
    );
    expect(screen.getByTestId('admins-only-badge')).toBeTruthy();
    expect(
      screen.getByText('Waiting for the key to show this message')
    ).toBeTruthy();
  });

  it('never shows on group-key or plain messages', async () => {
    await renderItem(baseMessage, { e2eScope: 'g', payloadState: 'opened' });
    expect(screen.queryByTestId('admins-only-badge')).toBeNull();
    cleanup();
    // A plain payload can't make itself look admins only.
    await renderItem(baseMessage, { e2eScope: 'a', payloadState: 'plain' });
    expect(screen.queryByTestId('admins-only-badge')).toBeNull();
    cleanup();
    await renderItem(baseMessage, { e2eScope: 'a' });
    expect(screen.queryByTestId('admins-only-badge')).toBeNull();
  });

  it('never shows on a DM', async () => {
    await renderItem(
      { ...baseMessage, reticulumDirect: true },
      { e2eScope: 'a', payloadState: 'opened' }
    );
    expect(screen.queryByTestId('admins-only-badge')).toBeNull();
  });
});
