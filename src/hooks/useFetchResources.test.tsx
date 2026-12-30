import type { ReactNode } from 'react';
import { act, cleanup, renderHook } from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resourceDownloadControllerAtom } from '../atoms/global';
import type { ResourceStatus } from '../types/resources';
import { useFetchResources } from './useFetchResources';

vi.mock('../App', () => ({
  getBaseApiReact: () => 'http://localhost:12391',
}));

type Answer = Partial<ResourceStatus>;

const downloading: Answer = {
  localChunkCount: 12,
  percentLoaded: 12,
  status: 'DOWNLOADING',
  totalChunkCount: 100,
};

/** A node that answers each status request with the next answer in the list. */
const startNode = (answers: (Answer | Error)[]) => {
  const requests: string[] = [];
  const left = [...answers];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      const path = url.replace('http://localhost:12391/arbitrary/', '');
      if (path.startsWith('resource/request/peers/')) {
        return { json: async () => ({ peerCount: 1, peers: [] }) };
      }
      requests.push(path);
      if (!path.startsWith('resource/status/')) {
        return { json: async () => ({ error: 1401, message: 'not here yet' }) };
      }
      const answer = left.length > 1 ? left.shift() : left[0];
      if (answer instanceof Error) throw answer;
      return { json: async () => answer };
    })
  );
  return requests;
};

const startDownload = async (service = 'VIDEO', before?: Answer) => {
  const store = createStore();
  if (before) {
    store.set(resourceDownloadControllerAtom, {
      [`${service}-Publisher-clip`]: { isFetching: false, status: before },
    });
  }
  const { result } = renderHook(() => useFetchResources(), {
    wrapper: ({ children }: { children: ReactNode }) => (
      <Provider store={store}>{children}</Provider>
    ),
  });
  const metadata = { identifier: 'clip', name: 'Publisher', service };
  await act(async () => {
    await result.current(metadata);
    await vi.advanceTimersByTimeAsync(0);
  });
  return {
    again: () => act(() => result.current(metadata)),
    cancel: () => act(() => result.current.cancelResourceDownload(metadata)),
    entry: () =>
      (
        store.get(resourceDownloadControllerAtom) as Record<
          string,
          { isFetching: boolean; status: ResourceStatus }
        >
      )[`${service}-Publisher-clip`],
  };
};

const wait = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });

const STATUS = 'resource/status/VIDEO/Publisher/clip';
const START = 'VIDEO/Publisher/clip?async=true';

describe('useFetchResources, a video that plays during its download', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('notices within a second that a video can start', async () => {
    const requests = startNode([
      { status: 'PUBLISHED' },
      { ...downloading, streamable: false },
      { ...downloading, streamable: false },
      { ...downloading, localChunkCount: 13, streamable: true },
    ]);
    const download = await startDownload();
    expect(requests).toEqual([STATUS, START]);

    await wait(2000);
    expect(requests).toEqual([STATUS, START, STATUS, STATUS]);
    expect(download.entry().status.streamable).toBeUndefined();

    await wait(1000);
    expect(download.entry()).toMatchObject({
      isFetching: true,
      status: { streamable: true },
    });
    const asked = requests.length;
    await wait(1900);
    expect(requests).toHaveLength(asked);

    // The polls go on for the rest of it.
    await wait(100);
    expect(requests).toHaveLength(asked + 1);
    expect(download.entry().status.localChunkCount).toBe(13);
  });

  it('asks a node that doesn’t stream only once more than before', async () => {
    const requests = startNode([{ status: 'PUBLISHED' }, downloading]);
    const download = await startDownload();

    await wait(4900);
    expect(requests).toEqual([STATUS, START, STATUS]);
    await wait(5000);
    expect(requests).toEqual([STATUS, START, STATUS, STATUS]);
    expect(download.entry().status).not.toHaveProperty('streamable', true);
  });

  it('looks for the start of videos only', async () => {
    const requests = startNode([
      { status: 'PUBLISHED' },
      { ...downloading, streamable: false },
    ]);
    await startDownload('IMAGE');
    await wait(4900);
    expect(requests).toHaveLength(2);
  });

  it('looks for the start every second for a minute at most', async () => {
    const requests = startNode([
      { status: 'PUBLISHED' },
      { ...downloading, streamable: false },
    ]);
    await startDownload();
    await wait(60_000);
    const statusRequests = () =>
      requests.filter((path) => path === STATUS).length;
    // The first one, 12 polls and 60 checks.
    expect(statusRequests()).toBe(73);
    await wait(10_000);
    expect(statusRequests()).toBe(75);
  });

  it('looks again a second later when a check gets no answer', async () => {
    vi.spyOn(console, 'debug').mockImplementation(() => {});
    const requests = startNode([
      { status: 'PUBLISHED' },
      new Error('no answer'),
      // What a node says when something went wrong: nothing about the video.
      { error: 5, message: 'repository issue' } as Answer,
      { ...downloading, streamable: true },
    ]);
    const download = await startDownload();
    await wait(2000);
    expect(requests).toEqual([STATUS, START, STATUS, STATUS]);
    expect(download.entry().status.streamable).toBeUndefined();
    await wait(1000);
    expect(download.entry().status.streamable).toBe(true);
  });

  it('stops looking after a minute too when no check gets an answer', async () => {
    vi.spyOn(console, 'debug').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const requests = startNode([
      { status: 'PUBLISHED' },
      new Error('no answer'),
    ]);
    const download = await startDownload();
    await wait(60_000);
    const asked = requests.length;
    expect(asked).toBe(74);
    await wait(10_000);
    expect(requests).toHaveLength(asked + 2);

    await download.cancel();
    await wait(10_000);
    expect(requests).toHaveLength(asked + 2);
  });

  it('keeps no request of a check that failed', async () => {
    vi.spyOn(console, 'debug').mockImplementation(() => {});
    const abort = vi.spyOn(AbortController.prototype, 'abort');
    startNode([{ status: 'PUBLISHED' }, new Error('no answer')]);
    const download = await startDownload();
    await wait(3000);
    abort.mockClear();
    await download.cancel();
    expect(abort).not.toHaveBeenCalled();
  });

  it('looks for the start also when the node didn’t answer the request for it', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const requests = startNode([
      { status: 'PUBLISHED' },
      { ...downloading, streamable: true },
    ]);
    const answer = vi.mocked(fetch).getMockImplementation();
    vi.mocked(fetch).mockImplementation(async (url, init) => {
      if (String(url).endsWith('?async=true')) throw new Error('no answer');
      return answer(url, init);
    });
    const download = await startDownload();
    expect(requests).toEqual([STATUS]);
    await wait(1000);
    expect(download.entry().status.streamable).toBe(true);
  });

  it('asks again for a download when the first request gets no answer', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const requests = startNode([{ status: 'PUBLISHED', streamable: false }]);
    const answer = vi.mocked(fetch).getMockImplementation();
    let starts = 0;
    vi.mocked(fetch).mockImplementation(async (url, init) => {
      if (String(url).endsWith('?async=true')) {
        starts += 1;
        if (starts === 1) throw new Error('no answer');
      }
      return answer(url, init);
    });
    await startDownload();
    await wait(4900);
    expect(starts).toBe(1);
    await wait(100);
    expect(starts).toBe(2);

    // Once it's asked for, no more, and nothing is looked for twice.
    const asked = requests.length;
    await wait(10_000);
    expect(starts).toBe(2);
    expect(requests).toHaveLength(asked + 12);
  });

  describe('a check that is on its way when the download ends', () => {
    /** It ends after 5.3 seconds; the check gets its answer after 5.5. */
    const endDuringCheck = async (streamable: boolean) => {
      let status: Answer = { status: 'PUBLISHED' };
      const requests = startNode([status]);
      const answer = vi.mocked(fetch).getMockImplementation();
      // The node takes a moment, and says how it was when it was asked.
      vi.mocked(fetch).mockImplementation(async (url, init) => {
        if (!String(url).includes('/resource/status/'))
          return answer(url, init);
        requests.push(STATUS);
        const asked = status;
        await new Promise((resolve) => setTimeout(resolve, 300));
        return { json: async () => asked } as Response;
      });
      const download = await startDownload();
      status = { ...downloading, streamable: false };
      await wait(4950);
      status = { status: 'READY' };
      await wait(150);
      status = { ...downloading, streamable };
      await wait(300);
      expect(download.entry()).toMatchObject({ isFetching: false });
      status = { ...downloading, streamable: false };
      requests.length = 0;
      await download.again();
      return { ...download, requests };
    };

    it('starts no other, also when the video is asked for again', async () => {
      const { requests } = await endDuringCheck(false);
      // The new download's own: at once, and after 1.3, 2.6 and 3.9 seconds.
      await wait(4900);
      expect(requests.filter((path) => path === STATUS)).toHaveLength(4);
    });

    it('says nothing about the next download of that video', async () => {
      const { entry } = await endDuringCheck(true);
      await wait(200);
      expect(entry()).toMatchObject({ isFetching: true });
      expect(entry().status.streamable).toBeUndefined();
    });
  });

  it('forgets it when the node says so no more', async () => {
    startNode([
      { status: 'PUBLISHED' },
      { ...downloading, streamable: true },
      downloading,
    ]);
    const download = await startDownload();
    await wait(1000);
    expect(download.entry().status.streamable).toBe(true);

    // The node has restarted, say: the field is missing.
    await wait(4000);
    expect(download.entry().status.status).toBe('DOWNLOADING');
    expect(download.entry().status.streamable).toBeUndefined();
  });

  it('forgets it when the download is stopped', async () => {
    const requests = startNode([
      { status: 'PUBLISHED' },
      { ...downloading, streamable: true },
    ]);
    const download = await startDownload();
    await wait(1000);
    expect(download.entry().status.streamable).toBe(true);

    download.cancel();
    expect(download.entry().status.status).toBe('FAILED_TO_DOWNLOAD');
    expect(download.entry().status.streamable).toBeUndefined();
    const asked = requests.length;
    await wait(10_000);
    expect(requests).toHaveLength(asked);
  });

  it('doesn’t take it over from a download that failed', async () => {
    // A node that doesn't answer yet.
    vi.stubGlobal(
      'fetch',
      vi.fn(() => new Promise(() => undefined))
    );
    const download = await startDownload('VIDEO', {
      ...downloading,
      status: 'FAILED_TO_DOWNLOAD',
      streamable: true,
    });
    expect(download.entry().status.status).toBe('SEARCHING');
    expect(download.entry().status.streamable).toBeUndefined();
  });

  it('stops looking for the start when the download is stopped', async () => {
    const requests = startNode([
      { status: 'PUBLISHED' },
      { ...downloading, streamable: false },
    ]);
    const download = await startDownload();
    await wait(1500);
    download.cancel();
    const asked = requests.length;
    await wait(10_000);
    expect(requests).toHaveLength(asked);
  });

  it('goes on when asking again for a stalled download gets no answer', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    let isComplete = false;
    let starts = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.endsWith('?async=true')) {
          starts += 1;
          if (starts === 2) throw new Error('no answer');
          return { json: async () => ({ error: 1401 }) };
        }
        return {
          json: async () => (isComplete ? { status: 'READY' } : downloading),
        };
      })
    );
    const download = await startDownload();
    // Nothing new for a while: it's asked for again, and the node is gone.
    await wait(30_000);
    expect(starts).toBe(2);

    isComplete = true;
    await wait(5000);
    expect(download.entry()).toMatchObject({
      isFetching: false,
      status: { status: 'READY' },
    });
  });

  it('leaves a complete video as it is', async () => {
    const requests = startNode([
      { status: 'PUBLISHED' },
      { ...downloading, streamable: false },
      { ...downloading, streamable: false },
      { ...downloading, streamable: false },
      { ...downloading, streamable: false },
      { status: 'READY' },
    ]);
    const download = await startDownload();
    await wait(5000);
    expect(download.entry()).toMatchObject({
      isFetching: false,
      status: { status: 'READY' },
    });
    // 4 checks and the poll that found it complete.
    expect(requests).toEqual([STATUS, START, ...Array(5).fill(STATUS)]);
    await wait(10_000);
    expect(requests).toHaveLength(7);
    expect(download.entry().isFetching).toBe(false);
  });
});
