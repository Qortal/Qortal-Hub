import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTheme, ThemeProvider } from '@mui/material';
// Initialises the shared i18n instance so useTranslation resolves real strings.
import '../../i18n/i18n';
import { subscribeToEvent, unsubscribeFromEvent } from '../../utils/events';

vi.mock('../../App', async () => {
  const { createContext } = await import('react');
  return {
    getBaseApiReact: () => 'http://localhost:12391',
    QORTAL_APP_CONTEXT: createContext({
      getIndividualUserInfo: async () => null,
    }),
  };
});

import { MessageItemComponent } from './MessageItem';

class FakeClipboardItem {
  constructor(public items: Record<string, Blob>) {}
}

const PNG_DATA_URL = 'data:image/png;base64,iVBORw0KGgo=';

let written: FakeClipboardItem[][] = [];
let notes: Array<{ message?: string; type?: string }> = [];
const recordNote = (event: Event) => {
  const detail = (event as CustomEvent).detail ?? {};
  notes.push(detail.data ?? detail);
};

beforeEach(() => {
  written = [];
  notes = [];
  vi.stubGlobal('ClipboardItem', FakeClipboardItem);
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: {
      write: vi.fn(async (items: FakeClipboardItem[]) => {
        written.push(items);
      }),
      writeText: vi.fn(async () => {}),
    },
  });
  subscribeToEvent('openGlobalSnackBar', recordNote);
});

afterEach(() => {
  unsubscribeFromEvent('openGlobalSnackBar', recordNote);
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete (window as any).reticulumResources;
  delete (window as any).reticulumChat;
});

// The node is asked to fetch a received image; it answers that it will.
const stubResourceRequests = () => {
  (window as any).reticulumChat = {
    requestResource: vi.fn(async () => ({ success: true })),
  };
};

const baseMessage = {
  signature: 'sig-image-message',
  sender: 'QsenderAddressForTests',
  senderName: 'Sender',
  timestamp: Date.now(),
  groupId: 7,
  reticulumChat: true,
  text: '<p>look at this</p>',
  messageText: '<p>look at this</p>',
};

const renderMessage = (message: Record<string, unknown>) =>
  render(
    <ThemeProvider theme={createTheme()}>
      <MessageItemComponent
        handleReaction={vi.fn()}
        isLast={false}
        isShowingAsReply={false}
        isTemp={false}
        isUpdating={false}
        lastSignature=""
        // The prop is typed as a string; a message is an object.
        message={message as never}
        myAddress="QmyAddressForTests"
        onEdit={vi.fn()}
        onDelete={vi.fn()}
        onReply={vi.fn()}
        onSeen={vi.fn()}
        reactions={{}}
        reply={null}
        replyIndex={-1}
        reticulumChatEnabled
        scrollToItem={vi.fn()}
        selectedGroup={7}
        secretKeyObject={null}
        isPrivate={false}
      />
    </ThemeProvider>
  );

const messageImage = (container: HTMLElement) => {
  const image = container.querySelector<HTMLImageElement>(
    'img[data-reticulum-message-image]'
  );
  if (!image) throw new Error('the message shows no image');
  return image;
};

const serve = (blob: Blob) =>
  vi.spyOn(globalThis, 'fetch').mockResolvedValue({
    ok: true,
    blob: async () => blob,
  } as Response);

describe('MessageItem: Copy image in the right-click menu', () => {
  it('copies the image right from the menu, without opening it', async () => {
    const png = new Blob(['png-bytes'], { type: 'image/png' });
    const fetchSpy = serve(png);
    const { container } = renderMessage({
      ...baseMessage,
      images: [{ dataUrl: PNG_DATA_URL }],
    });

    fireEvent.contextMenu(messageImage(container), {
      clientX: 40,
      clientY: 50,
    });
    const item = await screen.findByRole('menuitem', { name: 'Copy image' });
    // It comes first, before the message's own text.
    const items = screen.getAllByRole('menuitem');
    expect(items[0]).toBe(item);
    expect(items[1]).toHaveTextContent('Copy Message');

    fireEvent.click(item);

    await waitFor(() => expect(written).toHaveLength(1));
    expect(fetchSpy).toHaveBeenCalledWith(PNG_DATA_URL);
    expect(written[0][0].items['image/png']).toBe(png);
    expect(notes).toEqual([{ message: 'Image copied', type: 'success' }]);
    // The image viewer stayed closed.
    expect(
      screen.queryByRole('button', { name: 'Close image viewer' })
    ).toBeNull();
    await waitFor(() =>
      expect(screen.queryByRole('menuitem', { name: 'Copy image' })).toBeNull()
    );
  });

  it('offers no Copy image when the right-click is on the text', async () => {
    serve(new Blob(['png-bytes'], { type: 'image/png' }));
    renderMessage({
      ...baseMessage,
      images: [{ dataUrl: PNG_DATA_URL }],
    });

    fireEvent.contextMenu(screen.getByText('look at this'), {
      clientX: 40,
      clientY: 50,
    });

    await screen.findByRole('menuitem', { name: /Copy Message/ });
    expect(screen.queryByRole('menuitem', { name: 'Copy image' })).toBeNull();
  });

  it('forgets the image when the next right-click is on the text', async () => {
    serve(new Blob(['png-bytes'], { type: 'image/png' }));
    const { container } = renderMessage({
      ...baseMessage,
      images: [{ dataUrl: PNG_DATA_URL }],
    });

    fireEvent.contextMenu(messageImage(container), {
      clientX: 40,
      clientY: 50,
    });
    await screen.findByRole('menuitem', { name: 'Copy image' });
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());

    fireEvent.contextMenu(screen.getByText('look at this'), {
      clientX: 40,
      clientY: 50,
    });
    await screen.findByRole('menuitem', { name: /Copy Message/ });
    expect(screen.queryByRole('menuitem', { name: 'Copy image' })).toBeNull();
  });

  it('reads a received image from a freshly asked URL', async () => {
    const png = new Blob(['png-bytes'], { type: 'image/png' });
    const fetchSpy = serve(png);
    const getUrl = vi
      .fn()
      .mockResolvedValueOnce({
        success: true,
        url: 'qortal-reticulum-resource://hash-1?shown',
      })
      .mockResolvedValue({
        success: true,
        url: 'qortal-reticulum-resource://hash-1?fresh',
      });
    (window as any).reticulumResources = { getUrl };
    stubResourceRequests();
    const { container } = renderMessage({
      ...baseMessage,
      images: [
        {
          reticulumResource: true,
          fileHash: 'hash-1',
          fileName: 'picture.png',
          mimeType: 'image/png',
          sizeBytes: 2_000,
        },
      ],
    });

    await waitFor(() =>
      expect(messageImage(container).getAttribute('src')).toBe(
        'qortal-reticulum-resource://hash-1?shown'
      )
    );
    fireEvent.contextMenu(messageImage(container), {
      clientX: 40,
      clientY: 50,
    });
    fireEvent.click(
      await screen.findByRole('menuitem', { name: 'Copy image' })
    );

    await waitFor(() => expect(written).toHaveLength(1));
    expect(fetchSpy).toHaveBeenCalledWith(
      'qortal-reticulum-resource://hash-1?fresh'
    );
    expect(written[0][0].items['image/png']).toBe(png);
  });

  it('says so, and copies nothing, when the image is no longer served', async () => {
    const fetchSpy = serve(new Blob(['png-bytes'], { type: 'image/png' }));
    const getUrl = vi
      .fn()
      .mockResolvedValueOnce({
        success: true,
        url: 'qortal-reticulum-resource://hash-2?shown',
      })
      .mockResolvedValue({ success: false });
    (window as any).reticulumResources = { getUrl };
    stubResourceRequests();
    const { container } = renderMessage({
      ...baseMessage,
      images: [
        {
          reticulumResource: true,
          fileHash: 'hash-2',
          fileName: 'picture.png',
          mimeType: 'image/png',
          sizeBytes: 2_000,
        },
      ],
    });

    await waitFor(() =>
      expect(messageImage(container).getAttribute('src')).toBe(
        'qortal-reticulum-resource://hash-2?shown'
      )
    );
    fireEvent.contextMenu(messageImage(container), {
      clientX: 40,
      clientY: 50,
    });
    fireEvent.click(
      await screen.findByRole('menuitem', { name: 'Copy image' })
    );

    await waitFor(() =>
      expect(notes).toEqual([
        { message: 'Unable to copy image', type: 'error' },
      ])
    );
    expect(written).toHaveLength(0);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('says so when the clipboard refuses the image', async () => {
    serve(new Blob(['png-bytes'], { type: 'image/png' }));
    (navigator.clipboard.write as ReturnType<typeof vi.fn>).mockRejectedValue(
      new Error('denied')
    );
    const { container } = renderMessage({
      ...baseMessage,
      images: [{ dataUrl: PNG_DATA_URL }],
    });

    fireEvent.contextMenu(messageImage(container), {
      clientX: 40,
      clientY: 50,
    });
    fireEvent.click(
      await screen.findByRole('menuitem', { name: 'Copy image' })
    );

    await waitFor(() =>
      expect(notes).toEqual([
        { message: 'Unable to copy image', type: 'error' },
      ])
    );
  });
});
