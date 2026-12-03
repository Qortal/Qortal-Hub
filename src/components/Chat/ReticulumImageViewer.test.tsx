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
import { ReticulumImageViewer } from './ReticulumImageViewer';

class FakeClipboardItem {
  constructor(public items: Record<string, Blob>) {}
}

let written: FakeClipboardItem[][] = [];

beforeEach(() => {
  written = [];
  vi.stubGlobal('ClipboardItem', FakeClipboardItem);
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    }
  );
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: {
      write: vi.fn(async (items: FakeClipboardItem[]) => {
        written.push(items);
      }),
    },
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const renderViewer = () => {
  const container = document.createElement('div');
  document.body.appendChild(container);
  return render(
    <ThemeProvider theme={createTheme()}>
      <ReticulumImageViewer
        containerElement={container}
        onClose={vi.fn()}
        open
        src="blob:viewer-image"
      />
    </ThemeProvider>
  );
};

describe('ReticulumImageViewer copying', () => {
  it('copies the image from its Copy image button', async () => {
    const png = new Blob(['png-bytes'], { type: 'image/png' });
    vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      blob: async () => png,
    } as Response);
    renderViewer();

    fireEvent.click(screen.getByRole('button', { name: 'Copy image' }));

    await waitFor(() => expect(written).toHaveLength(1));
    expect(written[0][0].items['image/png']).toBe(png);
    expect(await screen.findByText('Image copied')).toBeTruthy();
  });

  it('offers Copy image, in the reader’s language, on a right-click', async () => {
    const png = new Blob(['png-bytes'], { type: 'image/png' });
    vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      blob: async () => png,
    } as Response);
    renderViewer();

    fireEvent.contextMenu(screen.getByRole('img'), {
      clientX: 10,
      clientY: 10,
    });
    const menuButton = screen
      .getAllByText('Copy image')
      .map((node) => node.closest('button'))
      .find((button) => button && !button.getAttribute('aria-label'));
    expect(menuButton).toBeTruthy();
    fireEvent.click(menuButton!);

    await waitFor(() => expect(written).toHaveLength(1));
    expect(written[0][0].items['image/png']).toBe(png);
  });

  it('says it could not copy when the image cannot be read', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: false,
      blob: async () => new Blob([]),
    } as Response);
    renderViewer();

    fireEvent.click(screen.getByRole('button', { name: 'Copy image' }));

    expect(await screen.findByText('Unable to copy image')).toBeTruthy();
    expect(written).toHaveLength(0);
  });

  it('leaves text copied while the image is read on the clipboard', async () => {
    let finishRead: (value: Response) => void = () => {};
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          finishRead = resolve;
        })
    );
    renderViewer();

    fireEvent.click(screen.getByRole('button', { name: 'Copy image' }));
    await waitFor(() => expect(globalThis.fetch).toHaveBeenCalled());
    // Ctrl+C on selected text somewhere else in Hub.
    const note = document.body.appendChild(document.createElement('p'));
    note.textContent = 'some text';
    window.getSelection()?.selectAllChildren(note);
    fireEvent.copy(note);
    await act(async () => {
      finishRead({
        ok: true,
        blob: async () => new Blob(['png-bytes'], { type: 'image/png' }),
      } as Response);
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    expect(written).toHaveLength(0);
    expect(screen.queryByText('Image copied')).toBeNull();
    expect(screen.queryByText('Unable to copy image')).toBeNull();
  });
});
