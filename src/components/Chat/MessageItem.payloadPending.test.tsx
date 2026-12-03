import { act, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
// Initialises the shared i18n instance so useTranslation resolves real strings.
import '../../i18n/i18n';
import { MessageItemComponent } from './MessageItem';

// The shared background mock has no node address; the item only builds
// links with it.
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
  message: '',
  messageText: '',
  text: '',
};

const renderItem = async (message: Record<string, unknown>) => {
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
        reticulumChatEnabled
        scrollToItem={vi.fn()}
      />
    );
  });
};

describe('MessageItem: end-to-end messages not open here', () => {
  it('says the message is waiting for its key instead of "no message"', async () => {
    await renderItem({
      ...baseMessage,
      reticulumPayloadPending: 'waiting_key',
    });
    expect(
      screen.getByText('Waiting for the key to show this message')
    ).toBeTruthy();
    expect(screen.queryByText(/no message/i)).toBeNull();
  });

  it("says a message that can't be opened here can't be opened", async () => {
    await renderItem({ ...baseMessage, reticulumPayloadPending: 'unreadable' });
    expect(screen.getByText("This message can't be opened")).toBeTruthy();
    expect(screen.queryByText(/no message/i)).toBeNull();
  });
});
