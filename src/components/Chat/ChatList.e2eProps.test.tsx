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
  MessageItem: (props: {
    message: { signature?: string };
    isNotEncrypted?: boolean;
    e2eScope?: string | null;
    payloadState?: string;
  }) => (
    <div
      data-testid={'message-' + props.message.signature}
      data-not-encrypted={String(props.isNotEncrypted)}
      data-scope={String(props.e2eScope)}
      data-payload-state={String(props.payloadState)}
    />
  ),
}));

vi.mock('./ChatOptions', () => ({
  ChatOptions: () => null,
}));

// ChatList hands MessageItem the encryption fields of each Reticulum group
// item (docs/qchat-encryption.md, "Encrypted group messages").

const item = (signature: string, fields: Record<string, unknown>) => ({
  signature,
  id: signature,
  message: signature,
  messageText: signature,
  sender: 'Qremote',
  timestamp: Number(signature.replace(/\D/g, '')) || 1,
  reticulumChat: true,
  ...fields,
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

const renderList = async (
  initialMessages: Record<string, unknown>[],
  chatReferences: Record<string, unknown> = {}
) => {
  const { container } = render(
    <ChatList
      {...baseProps}
      chatId="group-1:general"
      initialMessages={initialMessages}
      chatReferences={chatReferences}
    />
  );
  await act(async () => undefined);
  return (signature: string, field: string) =>
    container
      .querySelector(`[data-testid="message-${signature}"]`)
      ?.getAttribute(`data-${field}`);
};

describe('ChatList: encryption fields of Reticulum group items', () => {
  beforeEach(() => {
    vi.stubGlobal('requestAnimationFrame', () => 1);
    vi.stubGlobal('cancelAnimationFrame', () => undefined);
  });

  it('passes the payload state, the scope and the "Not encrypted" mark', async () => {
    const read = await renderList([
      item('message-1', {
        payloadState: 'opened',
        e2eScope: 'a',
        isNotEncrypted: false,
      }),
      item('message-2', { payloadState: 'plain', isNotEncrypted: true }),
      item('message-3', { payloadState: 'waiting_key', e2eScope: 'g' }),
    ]);
    expect(read('message-1', 'payload-state')).toBe('opened');
    expect(read('message-1', 'scope')).toBe('a');
    expect(read('message-1', 'not-encrypted')).toBe('false');
    expect(read('message-2', 'payload-state')).toBe('plain');
    expect(read('message-2', 'scope')).toBe('null');
    expect(read('message-2', 'not-encrypted')).toBe('true');
    expect(read('message-3', 'payload-state')).toBe('waiting_key');
    expect(read('message-3', 'scope')).toBe('g');
  });

  it("falls back to main's reticulumPayloadState and drops unknown values", async () => {
    const read = await renderList([
      item('message-4', { reticulumPayloadState: 'unreadable' }),
      item('message-5', {
        payloadState: 'opened-ish',
        e2eScope: 'admins',
        isNotEncrypted: 'yes',
      }),
    ]);
    expect(read('message-4', 'payload-state')).toBe('unreadable');
    expect(read('message-5', 'payload-state')).toBe('undefined');
    expect(read('message-5', 'scope')).toBe('null');
    expect(read('message-5', 'not-encrypted')).toBe('false');
  });

  it('takes the mark from the edit shown when the edit carries one', async () => {
    const read = await renderList(
      [
        item('message-6', { payloadState: 'plain', isNotEncrypted: true }),
        item('message-7', { payloadState: 'plain', isNotEncrypted: true }),
      ],
      {
        'message-6': {
          edit: {
            message: 'edit',
            messageText: 'edit',
            timestamp: 20,
            isNotEncrypted: false,
          },
        },
        'message-7': {
          edit: { message: 'edit', messageText: 'edit', timestamp: 21 },
        },
      }
    );
    expect(read('message-6', 'not-encrypted')).toBe('false');
    expect(read('message-7', 'not-encrypted')).toBe('true');
  });
});
