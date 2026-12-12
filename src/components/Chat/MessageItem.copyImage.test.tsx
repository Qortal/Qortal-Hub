import {
  act,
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
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  );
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

// The chat's own root element: the image viewer opens inside it.
const messageTree = (message: Record<string, unknown>) => (
  <ThemeProvider theme={createTheme()}>
    <div data-reticulum-chat-root="true">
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
    </div>
  </ThemeProvider>
);

const renderMessage = (message: Record<string, unknown>) =>
  render(messageTree(message));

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

describe('MessageItem: another copy while Copy image is still busy', () => {
  // Reading a large picture and turning it into a PNG takes a moment; the
  // read or the address request is held open here.
  const finishPending = async (finish: () => void) => {
    await act(async () => {
      finish();
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
  };

  it('keeps the message text copied meanwhile on the clipboard', async () => {
    let finishRead: (value: Response) => void = () => {};
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          finishRead = resolve;
        })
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
    await waitFor(() => expect(globalThis.fetch).toHaveBeenCalled());
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());

    fireEvent.contextMenu(screen.getByText('look at this'), {
      clientX: 40,
      clientY: 50,
    });
    fireEvent.click(
      await screen.findByRole('menuitem', { name: /Copy Message/ })
    );
    await waitFor(() =>
      expect(navigator.clipboard.writeText).toHaveBeenCalledWith('look at this')
    );

    await finishPending(() =>
      finishRead({
        ok: true,
        blob: async () => new Blob(['png-bytes'], { type: 'image/png' }),
      } as Response)
    );

    expect(written).toHaveLength(0);
    expect(notes).toEqual([]);
  });

  it('keeps text copied with the keyboard while the address is asked for again', async () => {
    const fetchSpy = serve(new Blob(['png-bytes'], { type: 'image/png' }));
    let answerFreshUrl: (value: unknown) => void = () => {};
    const getUrl = vi
      .fn()
      .mockResolvedValueOnce({
        success: true,
        url: 'qortal-reticulum-resource://hash-3?shown',
      })
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            answerFreshUrl = resolve;
          })
      );
    (window as any).reticulumResources = { getUrl };
    stubResourceRequests();
    const { container } = renderMessage({
      ...baseMessage,
      images: [
        {
          reticulumResource: true,
          fileHash: 'hash-3',
          fileName: 'picture.png',
          mimeType: 'image/png',
          sizeBytes: 2_000,
        },
      ],
    });
    await waitFor(() =>
      expect(messageImage(container).getAttribute('src')).toBe(
        'qortal-reticulum-resource://hash-3?shown'
      )
    );

    fireEvent.contextMenu(messageImage(container), {
      clientX: 40,
      clientY: 50,
    });
    fireEvent.click(
      await screen.findByRole('menuitem', { name: 'Copy image' })
    );
    await waitFor(() => expect(getUrl).toHaveBeenCalledTimes(2));

    // Ctrl+C on the message's text, which is selected.
    window.getSelection()?.selectAllChildren(screen.getByText('look at this'));
    fireEvent.copy(screen.getByText('look at this'));

    await finishPending(() =>
      answerFreshUrl({
        success: true,
        url: 'qortal-reticulum-resource://hash-3?fresh',
      })
    );

    expect(written).toHaveLength(0);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(notes).toEqual([]);
  });
});

describe('MessageItem: copies that put nothing on the clipboard', () => {
  // Starts a Copy image that waits for the address, and returns the way to
  // let it finish.
  const startBusyImageCopy = async () => {
    const fetchSpy = serve(new Blob(['png-bytes'], { type: 'image/png' }));
    let answerFreshUrl: (value: unknown) => void = () => {};
    const getUrl = vi
      .fn()
      .mockResolvedValueOnce({
        success: true,
        url: 'qortal-reticulum-resource://hash-5?shown',
      })
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            answerFreshUrl = resolve;
          })
      );
    (window as any).reticulumResources = { getUrl };
    stubResourceRequests();
    const { container } = renderMessage({
      ...baseMessage,
      images: [
        {
          reticulumResource: true,
          fileHash: 'hash-5',
          fileName: 'picture.png',
          mimeType: 'image/png',
          sizeBytes: 2_000,
        },
      ],
    });
    await waitFor(() =>
      expect(messageImage(container).getAttribute('src')).toBe(
        'qortal-reticulum-resource://hash-5?shown'
      )
    );
    fireEvent.contextMenu(messageImage(container), {
      clientX: 40,
      clientY: 50,
    });
    fireEvent.click(
      await screen.findByRole('menuitem', { name: 'Copy image' })
    );
    await waitFor(() => expect(getUrl).toHaveBeenCalledTimes(2));
    return {
      fetchSpy,
      finish: () =>
        act(async () => {
          answerFreshUrl({
            success: true,
            url: 'qortal-reticulum-resource://hash-5?fresh',
          });
          await new Promise((resolve) => setTimeout(resolve, 20));
        }),
    };
  };

  it('still copies the image after Ctrl+C with nothing selected', async () => {
    const { finish } = await startBusyImageCopy();
    window.getSelection()?.removeAllRanges();

    fireEvent.copy(document.body);
    fireEvent.cut(document.body);
    await finish();

    expect(written).toHaveLength(1);
    expect(notes).toEqual([{ message: 'Image copied', type: 'success' }]);
  });

  it('gives way to a copy that a handler filled', async () => {
    const { fetchSpy, finish } = await startBusyImageCopy();
    window.getSelection()?.removeAllRanges();
    const fill = (event: Event) => {
      (event as ClipboardEvent).clipboardData?.setData('text/plain', 'x');
      event.preventDefault();
    };
    document.addEventListener('copy', fill);

    fireEvent.copy(document.body);
    document.removeEventListener('copy', fill);
    await finish();

    expect(written).toHaveLength(0);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(notes).toEqual([]);
  });
});

describe('MessageItem: the sender edits the picture away while its address is asked for again', () => {
  const resourceImage = (fileHash: string) => ({
    reticulumResource: true,
    fileHash,
    fileName: 'picture.png',
    mimeType: 'image/png',
    sizeBytes: 2_000,
  });
  const shownImage = (container: HTMLElement) =>
    container.querySelector<HTMLImageElement>(
      'img[data-reticulum-message-image]'
    );

  // The node shows each picture at once; the second address asked for
  // hash-1 (by Copy image or by opening the viewer) is answered later.
  const holdSecondAddress = () => {
    let answer: (value: unknown) => void = () => {};
    let asked = 0;
    const getUrl = vi.fn((fileHash: string) => {
      if (fileHash === 'hash-1') {
        asked += 1;
        if (asked === 2) {
          return new Promise((resolve) => {
            answer = resolve;
          });
        }
      }
      return Promise.resolve({
        success: true,
        url: `qortal-reticulum-resource://${fileHash}?shown`,
      });
    });
    (window as any).reticulumResources = { getUrl };
    stubResourceRequests();
    return {
      getUrl,
      answerOldAddress: async () => {
        await act(async () => {
          answer({
            success: true,
            url: 'qortal-reticulum-resource://hash-1?fresh',
          });
          await new Promise((resolve) => setTimeout(resolve, 20));
        });
      },
    };
  };

  const original = { ...baseMessage, images: [resourceImage('hash-1')] };
  const edited = (images: unknown[]) => ({
    ...baseMessage,
    text: '<p>look at this (edited)</p>',
    messageText: '<p>look at this (edited)</p>',
    images,
    isEdit: true,
  });

  it('does not bring a removed picture back, nor copy it, after Copy image', async () => {
    const fetchSpy = serve(new Blob(['png-bytes'], { type: 'image/png' }));
    const { getUrl, answerOldAddress } = holdSecondAddress();
    const { container, rerender } = renderMessage(original);
    await waitFor(() => expect(shownImage(container)).toBeTruthy());

    fireEvent.contextMenu(messageImage(container), {
      clientX: 40,
      clientY: 50,
    });
    fireEvent.click(
      await screen.findByRole('menuitem', { name: 'Copy image' })
    );
    await waitFor(() => expect(getUrl).toHaveBeenCalledTimes(2));

    rerender(messageTree(edited([])));
    await waitFor(() => expect(shownImage(container)).toBeNull());
    await answerOldAddress();

    expect(shownImage(container)).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(written).toHaveLength(0);
    expect(notes).toEqual([{ message: 'Unable to copy image', type: 'error' }]);
  });

  it('copies nothing of the old picture when the edit replaced it', async () => {
    const fetchSpy = serve(new Blob(['png-bytes'], { type: 'image/png' }));
    const { getUrl, answerOldAddress } = holdSecondAddress();
    const { container, rerender } = renderMessage(original);
    await waitFor(() => expect(shownImage(container)).toBeTruthy());

    fireEvent.contextMenu(messageImage(container), {
      clientX: 40,
      clientY: 50,
    });
    fireEvent.click(
      await screen.findByRole('menuitem', { name: 'Copy image' })
    );
    await waitFor(() => expect(getUrl).toHaveBeenCalledTimes(2));

    rerender(messageTree(edited([resourceImage('hash-4')])));
    await waitFor(() =>
      expect(shownImage(container)?.getAttribute('src')).toBe(
        'qortal-reticulum-resource://hash-4?shown'
      )
    );
    await answerOldAddress();

    expect(shownImage(container)?.getAttribute('src')).toBe(
      'qortal-reticulum-resource://hash-4?shown'
    );
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(written).toHaveLength(0);
  });

  it('does not bring a removed picture back, nor open it, when it was clicked', async () => {
    const { getUrl, answerOldAddress } = holdSecondAddress();
    const { container, rerender } = renderMessage(original);
    await waitFor(() => expect(shownImage(container)).toBeTruthy());

    fireEvent.click(messageImage(container));
    await waitFor(() => expect(getUrl).toHaveBeenCalledTimes(2));

    rerender(messageTree(edited([])));
    await waitFor(() => expect(shownImage(container)).toBeNull());
    await answerOldAddress();

    expect(shownImage(container)).toBeNull();
    expect(
      screen.queryByRole('button', { name: 'Close image viewer' })
    ).toBeNull();
  });
});
