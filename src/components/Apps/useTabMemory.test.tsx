import { act, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TAB_MEMORY_ANSWER_MS } from './tabMemory';
import {
  TAB_MEMORY_EVERY_MS,
  useTabMemory,
  type TabMemoryState,
} from './useTabMemory';

/** A tab's webview whose page answers `figures` after 10 ms, or never. */
const pageAnswering = () => {
  let figures: { footprintKB: number; heapUsedKB: number } | null = {
    footprintKB: 2_048,
    heapUsedKB: 1_024,
  };
  const view = Object.assign(new EventTarget(), {
    isConnected: true,
    send: vi.fn(async (channel: string, request: { requestId: number }) => {
      const now = figures;
      if (!now) return;
      setTimeout(() => {
        view.dispatchEvent(
          Object.assign(new Event('ipc-message'), {
            channel,
            args: [{ requestId: request.requestId, ...now }],
          })
        );
      }, 10);
    }),
  });
  return {
    view,
    silence: () => {
      figures = null;
    },
  };
};

/** Every state the hook gives, render by render. */
const Probe = ({
  active,
  getView,
  seen,
}: {
  active: boolean;
  getView?: () => unknown;
  seen: TabMemoryState[];
}) => {
  seen.push(useTabMemory(getView, active));
  return null;
};

const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const last = (seen: TabMemoryState[]) => seen[seen.length - 1];

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
});
afterEach(() => {
  vi.useRealTimers();
});

describe('useTabMemory', () => {
  it('reads nothing without a webview to ask, or while inactive', async () => {
    const page = pageAnswering();
    const seen: TabMemoryState[] = [];
    const { rerender } = render(<Probe active seen={seen} />);
    rerender(<Probe active={false} getView={() => page.view} seen={seen} />);
    await wait(TAB_MEMORY_EVERY_MS * 2);

    expect(seen.every((state) => state.status === 'off')).toBe(true);
    expect(page.view.send).not.toHaveBeenCalled();
  });

  it('never gives the figures of an earlier read once it starts again', async () => {
    const page = pageAnswering();
    const seen: TabMemoryState[] = [];
    const getView = () => page.view;
    const { rerender } = render(<Probe active getView={getView} seen={seen} />);
    await wait(10);
    expect(last(seen)).toEqual({
      status: 'measured',
      memory: { footprintKB: 2_048, heapUsedKB: 1_024 },
    });

    rerender(<Probe active={false} getView={getView} seen={seen} />);
    page.silence();
    const from = seen.length;
    rerender(<Probe active getView={getView} seen={seen} />);
    await wait(10);

    expect(seen.slice(from).map((state) => state.status)).not.toContain(
      'measured'
    );
    expect(last(seen)).toEqual({ status: 'measuring' });
  });

  it('says when there is no page to ask yet, and reads it once there is', async () => {
    const page = pageAnswering();
    let view: unknown = null;
    const seen: TabMemoryState[] = [];
    render(<Probe active getView={() => view} seen={seen} />);
    await wait(0);
    expect(last(seen)).toEqual({ status: 'not-loaded' });

    view = page.view;
    await wait(TAB_MEMORY_EVERY_MS + 10);
    expect(last(seen)).toEqual({
      status: 'measured',
      memory: { footprintKB: 2_048, heapUsedKB: 1_024 },
    });
  });

  it('gives nothing for a page that answers without figures', async () => {
    const view = Object.assign(new EventTarget(), {
      isConnected: true,
      send: vi.fn(async (channel: string, request: { requestId: number }) => {
        setTimeout(() => {
          view.dispatchEvent(
            Object.assign(new Event('ipc-message'), {
              channel,
              args: [{ requestId: request.requestId }],
            })
          );
        }, 10);
      }),
    });
    const seen: TabMemoryState[] = [];
    render(<Probe active getView={() => view} seen={seen} />);
    await wait(10);

    expect(view.send).toHaveBeenCalledTimes(1);
    expect(last(seen)).toEqual({ status: 'off' });
  });

  it('asks one read at a time of a page that is slow to answer', async () => {
    const page = pageAnswering();
    page.silence();
    const seen: TabMemoryState[] = [];
    render(<Probe active getView={() => page.view} seen={seen} />);

    await wait(TAB_MEMORY_ANSWER_MS + TAB_MEMORY_EVERY_MS - 1);
    expect(page.view.send).toHaveBeenCalledTimes(1);
    expect(last(seen)).toEqual({ status: 'no-answer' });

    await wait(1);
    expect(page.view.send).toHaveBeenCalledTimes(2);
  });
});
