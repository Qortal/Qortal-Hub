import { act, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
// Initialises the shared i18n instance so useTranslation resolves real strings.
import '../../i18n/i18n';
import { MessageItemComponent } from './MessageItem';

// The "Not encrypted" mark on a plain Reticulum DM in a conversation that
// encrypts (useReticulumDirectChat sets `reticulumNotEncrypted`).

vi.mock('../../utils/globalApi', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getBaseApiReact: () => 'http://node',
}));

const baseMessage = {
  signature: 'event-1',
  id: 'event-1',
  sender: 'Qpeer',
  senderName: 'Publisher',
  timestamp: 1_700_000_000_000,
  eventType: 'message',
  reticulumChat: true,
  reticulumDirect: true,
  decryptedData: {},
  message: '<p>hello</p>',
  messageText: '<p>hello</p>',
  text: '<p>hello</p>',
};

const renderItem = async (message: Record<string, unknown>) => {
  await act(async () => {
    render(
      <MessageItemComponent
        handleReaction={vi.fn()}
        isLast={false}
        isPrivate={false}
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

describe('MessageItem: plain DMs in an encrypted conversation', () => {
  it('marks a plain DM "Not encrypted"', async () => {
    await renderItem({ ...baseMessage, reticulumNotEncrypted: true });
    expect(screen.getByTitle('Not encrypted')).toBeTruthy();
  });

  it('leaves other DMs and group messages unmarked', async () => {
    await renderItem({ ...baseMessage, reticulumNotEncrypted: false });
    expect(screen.queryByTitle('Not encrypted')).toBeNull();
    await renderItem({
      ...baseMessage,
      reticulumDirect: false,
      reticulumNotEncrypted: true,
    });
    expect(screen.queryByTitle('Not encrypted')).toBeNull();
  });
});
