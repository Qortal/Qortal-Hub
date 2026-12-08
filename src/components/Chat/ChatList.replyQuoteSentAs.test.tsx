import { render } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
// Initialises the shared i18n instance so useTranslation resolves real strings.
import '../../i18n/i18n';

const shown = vi.hoisted(() => ({
  replyQuotes: new Map<string, Record<string, unknown> | null>(),
}));

// jsdom has no layout: every row of the list is drawn.
vi.mock('@tanstack/react-virtual', () => ({
  defaultRangeExtractor: ({ count }: { count: number }) =>
    Array.from({ length: count }, (_, index) => index),
  useVirtualizer: ({ count }: { count: number }) => ({
    getTotalSize: () => count * 80,
    getVirtualItems: () =>
      Array.from({ length: count }, (_, index) => ({
        index,
        key: index,
        size: 80,
        start: index * 80,
      })),
    getOffsetForIndex: () => [0, 'start'],
    isScrolling: false,
    measureElement: () => undefined,
    scrollToIndex: () => undefined,
    scrollToOffset: () => undefined,
  }),
}));
vi.mock('./MessageItem', () => ({
  MessageItem: ({
    message,
    replyExpiredMeta,
  }: {
    message: { signature: string };
    replyExpiredMeta: Record<string, unknown> | null;
  }) => {
    shown.replyQuotes.set(message.signature, replyExpiredMeta);
    return null;
  },
}));
vi.mock('./ChatOptions', () => ({ ChatOptions: () => null }));

import { ChatList } from './ChatList';

const SENDER = 'QSenderAddress000000000000000000';

describe('a reply to a message that is not in the loaded list', () => {
  it('quotes it with the name its edit says it was sent as', () => {
    render(
      <ChatList
        chatId="7:general"
        chatReferences={{
          'sig-1': {
            edit: {
              asName: 'Second Name',
              messageText: '<p>hello, edited</p>',
              sender: SENDER,
              senderName: 'Primary Name',
              timestamp: 1_700_000_000_002,
            },
          },
        }}
        handleReaction={vi.fn()}
        initialMessages={[
          {
            id: 'sig-2',
            messageText: '<p>hi back</p>',
            repliedTo: 'sig-1',
            sender: 'QReplierAddress00000000000000000',
            senderName: 'Replier',
            signature: 'sig-2',
            timestamp: 1_700_000_000_001,
          },
        ]}
        myAddress="QReaderAddress00000000000000000000"
        onEdit={vi.fn()}
        onReply={vi.fn()}
        reticulumChatEnabled
        reticulumInitialHistoryReady
        tempChatReferences={[]}
        tempMessages={[]}
      />
    );

    // MessageItem names it by that name once Core confirms the sender owns
    // it (MessageItem.sentAs.test.tsx).
    expect(shown.replyQuotes.get('sig-2')).toMatchObject({
      asName: 'Second Name',
      sender: SENDER,
      senderName: 'Primary Name',
    });
  });
});
