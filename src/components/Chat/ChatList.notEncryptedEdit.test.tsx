import { act, render } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
// Initialises the shared i18n instance so useTranslation resolves real strings
// rather than returning raw keys.
import '../../i18n/i18n';
import { ChatList } from './ChatList';

const virtualizer = vi.hoisted(() => ({
  count: 0,
  getTotalSize: () => virtualizer.count * 80,
  getVirtualItems: () =>
    Array.from({ length: virtualizer.count }, (_, index) => ({
      index,
      key: index,
      size: 80,
      start: index * 80,
    })),
  isScrolling: false,
  useAnimationFrameWithResizeObserver: false,
  getOffsetForIndex: vi.fn(
    (index: number, align: 'start' | 'end') => [index * 80, align] as const
  ),
  measureElement: vi.fn(),
  scrollToIndex: vi.fn(),
  scrollToOffset: vi.fn(),
  rangeExtractor: null as
    | null
    | ((range: {
        startIndex: number;
        endIndex: number;
        overscan: number;
        count: number;
      }) => number[]),
  shouldAdjustScrollPositionOnItemSizeChange: null as
    | null
    | ((
        item: { start: number },
        delta: number,
        instance: {
          getScrollOffset: () => number;
          scrollAdjustments: number;
        }
      ) => boolean),
}));

vi.mock('@tanstack/react-virtual', () => ({
  defaultRangeExtractor: (range: {
    startIndex: number;
    endIndex: number;
    overscan: number;
    count: number;
  }) => {
    const start = Math.max(0, range.startIndex - range.overscan);
    const end = Math.min(range.count - 1, range.endIndex + range.overscan);
    return Array.from(
      { length: Math.max(0, end - start + 1) },
      (_, offset) => start + offset
    );
  },
  useVirtualizer: (options: {
    count: number;
    useAnimationFrameWithResizeObserver?: boolean;
    rangeExtractor?: typeof virtualizer.rangeExtractor;
    shouldAdjustScrollPositionOnItemSizeChange?: typeof virtualizer.shouldAdjustScrollPositionOnItemSizeChange;
  }) => {
    const { count } = options;
    virtualizer.count = count;
    virtualizer.useAnimationFrameWithResizeObserver =
      options.useAnimationFrameWithResizeObserver ?? false;
    virtualizer.shouldAdjustScrollPositionOnItemSizeChange =
      options.shouldAdjustScrollPositionOnItemSizeChange ?? null;
    virtualizer.rangeExtractor = options.rangeExtractor ?? null;
    return virtualizer;
  },
}));

vi.mock('./MessageItem', () => ({
  MessageItem: ({
    message,
  }: {
    message: { signature?: string; reticulumNotEncrypted?: boolean };
  }) => (
    <div
      data-testid={'message-' + message.signature}
      data-not-encrypted={String(message.reticulumNotEncrypted)}
    />
  ),
}));

vi.mock('./ChatOptions', () => ({
  ChatOptions: () => null,
}));

// A Reticulum DM's "Not encrypted" mark (docs/qchat-encryption.md, "Encrypted
// DMs") follows the edit that is shown in place of the message.

const dm = (signature: string, notEncrypted: boolean) => ({
  signature,
  id: signature,
  message: signature,
  messageText: signature,
  sender: 'Qremote',
  timestamp: Number(signature.replace(/\D/g, '')) || 1,
  reticulumDirect: true,
  reticulumNotEncrypted: notEncrypted,
});

const baseProps = {
  handleReaction: vi.fn(),
  myAddress: 'Qme',
  onDelete: vi.fn(),
  onEdit: vi.fn(),
  onReply: vi.fn(),
  reticulumChatEnabled: true,
  reticulumInitialHistoryReady: true,
  reticulumUnreadCount: 0,
  reticulumViewActive: true,
  tempChatReferences: [],
  tempMessages: [],
};

describe('the "Not encrypted" mark on an edited Reticulum DM', () => {
  beforeEach(() => {
    vi.stubGlobal('requestAnimationFrame', () => 1);
    vi.stubGlobal('cancelAnimationFrame', () => undefined);
  });

  it('is taken from the edit shown', async () => {
    const { container } = render(
      <ChatList
        {...baseProps}
        chatId="dm:peer"
        initialMessages={[dm('message-1', false), dm('message-2', true)]}
        chatReferences={{
          // A plain edit of a sealed message, a sealed edit of a plain one.
          'message-1': {
            edit: {
              message: 'plain edit',
              messageText: 'plain edit',
              timestamp: 10,
              reticulumNotEncrypted: true,
            },
          },
          'message-2': {
            edit: {
              message: 'sealed edit',
              messageText: 'sealed edit',
              timestamp: 11,
              reticulumNotEncrypted: false,
            },
          },
        }}
      />
    );
    await act(async () => undefined);
    const markOf = (signature: string) =>
      container
        .querySelector(`[data-testid="message-${signature}"]`)
        ?.getAttribute('data-not-encrypted');
    expect(markOf('message-1')).toBe('true');
    expect(markOf('message-2')).toBe('false');
  });

  it("keeps the message's own mark when the edit has none", async () => {
    const { container } = render(
      <ChatList
        {...baseProps}
        chatId="group-1:general"
        initialMessages={[dm('message-3', true)]}
        chatReferences={{
          'message-3': {
            edit: { message: 'edit', messageText: 'edit', timestamp: 12 },
          },
        }}
      />
    );
    await act(async () => undefined);
    expect(
      container
        .querySelector('[data-testid="message-message-3"]')
        ?.getAttribute('data-not-encrypted')
    ).toBe('true');
  });
});
