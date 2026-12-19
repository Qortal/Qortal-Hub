import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const stored = vi.hoisted(() => ({ value: null as unknown }));

// Hub's node and API key: none unless a test gives one.
vi.mock('../../background/background', () => ({
  getApiKeyFromStorage: vi.fn(async () => stored.value),
}));

import {
  getNodeJson,
  useNodeOverviewData,
  useNodeRead,
} from './useNodeOverviewData';

const NODE = 'https://127.0.0.1:12391';
const OTHER_NODE = 'https://192.168.1.20:12391';

const answer = (body: unknown, ok = true) =>
  ({
    json: async () => body,
    ok,
    status: ok ? 200 : 500,
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  }) as Response;

afterEach(() => {
  stored.value = null;
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('useNodeRead', () => {
  it('is loading, then holds the answer', async () => {
    const load = vi.fn(async () => 7);
    const { result } = renderHook(() => useNodeRead(NODE, load, 0));
    expect(result.current.status).toBe('loading');
    expect(result.current.value).toBeNull();
    await waitFor(() => expect(result.current.status).toBe('ok'));
    expect(result.current.value).toBe(7);
    expect(load).toHaveBeenCalledWith(NODE, expect.any(AbortSignal));
  });

  it('keeps the last answer when a refresh fails, and never turns it into nothing', async () => {
    let fail = false;
    const load = vi.fn(async () => {
      if (fail) throw new Error('down');
      return ['peer'];
    });
    const { result } = renderHook(() => useNodeRead(NODE, load, 0));
    await waitFor(() => expect(result.current.status).toBe('ok'));
    const readAt = result.current.at;

    fail = true;
    act(() => result.current.retry());
    await waitFor(() => expect(result.current.status).toBe('error'));
    expect(result.current.value).toEqual(['peer']);
    expect(result.current.at).toBe(readAt);
  });

  it('reads again on Retry after a failure', async () => {
    let fail = true;
    const load = vi.fn(async () => {
      if (fail) throw new Error('down');
      return 'answer';
    });
    const { result } = renderHook(() => useNodeRead(NODE, load, 0));
    await waitFor(() => expect(result.current.status).toBe('error'));
    expect(result.current.value).toBeNull();

    fail = false;
    act(() => result.current.retry());
    await waitFor(() => expect(result.current.status).toBe('ok'));
    expect(result.current.value).toBe('answer');
  });

  it('reads every interval while mounted, and stops after', async () => {
    vi.useFakeTimers();
    const load = vi.fn(async () => 1);
    const { unmount } = renderHook(() => useNodeRead(NODE, load, 1000));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(load).toHaveBeenCalledTimes(4);
    unmount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(load).toHaveBeenCalledTimes(4);
  });

  it('drops a late answer from the node it used before', async () => {
    let answerFirstNode: (value: string) => void = () => undefined;
    const load = vi.fn(
      (base: string) =>
        new Promise<string>((resolve) => {
          if (base === NODE) answerFirstNode = resolve;
          else resolve('other node');
        })
    );
    const { rerender, result } = renderHook(
      ({ base }) => useNodeRead(base, load, 0),
      { initialProps: { base: NODE } }
    );
    rerender({ base: OTHER_NODE });
    await waitFor(() => expect(result.current.value).toBe('other node'));

    await act(async () => {
      answerFirstNode('first node');
    });
    expect(result.current.value).toBe('other node');
  });

  it('reads nothing without a reader', () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const { result } = renderHook(() => useNodeRead(NODE, null, 1000));
    expect(result.current.status).toBe('loading');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('getNodeJson', () => {
  it("takes Core's error answers for failures", async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        answer({ error: 4, message: "Missing 'X-API-KEY' header" })
      )
    );
    await expect(
      getNodeJson(NODE, '/admin/info', new AbortController().signal)
    ).rejects.toThrow();
  });

  it('takes a failed request for a failure', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => answer('oops', false))
    );
    await expect(
      getNodeJson(NODE, '/peers', new AbortController().signal)
    ).rejects.toThrow();
  });

  it("refuses a path that would leave the node's own paths", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    await expect(
      getNodeJson(
        NODE,
        '/names/primary/../admin/stop',
        new AbortController().signal
      )
    ).rejects.toThrow();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('useNodeOverviewData', () => {
  const answers: Record<string, unknown> = {
    '/admin/info': { buildVersion: 'qortal-6.1.9-a', uptime: 1000 },
    '/admin/mintingaccounts': [{ publicKey: 'key' }],
    '/admin/settings/apiWhitelistEnabled': 'true',
    '/admin/settings/autoUpdateEnabled': 'oops',
    '/admin/settings/listenPort': 'null',
    '/admin/settings/maxDataPeers': '64',
    '/admin/settings/relayModeEnabled': 'true',
    '/admin/settings/uPnPEnabled': 'true',
    '/admin/summary': { blockCount: 1440 },
    '/admin/systeminfo': { availableProcessors: 8 },
    '/blocks/last': { height: 2000, timestamp: 1 },
    '/peers': [],
    '/peers/data': [],
  };
  const stubNode = () => {
    const fetchMock = vi.fn(async (url: string) => {
      const path = url.replace(/^https:\/\/[^/]+/, '').split('?')[0];
      if (path in answers) return answer(answers[path]);
      if (path.startsWith('/blocks/')) return answer([]);
      return answer({ error: 1, message: 'nope' });
    });
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  };
  const paths = (fetchMock: ReturnType<typeof vi.fn>) =>
    fetchMock.mock.calls.map(([url]) =>
      String(url).replace(/^https:\/\/[^/]+/, '')
    );

  it("reads the node's own settings, a failed one as unknown", async () => {
    stubNode();
    const { result } = renderHook(() => useNodeOverviewData(NODE, false));
    await waitFor(() => expect(result.current.settings.status).toBe('ok'));
    expect(result.current.settings.value).toEqual({
      apiWhitelistEnabled: true,
      autoUpdateEnabled: null,
      listenPort: null,
      maxDataPeers: 64,
      relayModeEnabled: true,
      uPnPEnabled: true,
      // An answer it can't use is the node not saying, not a failed read.
      unread: [],
    });
    await waitFor(() => expect(result.current.mintingKeys.value).toBe(1));
  });

  it('counts the settings whose requests failed, and fails with none read', async () => {
    const failing = new Set(['/admin/settings/maxDataPeers']);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        const path = url.replace(/^https:\/\/[^/]+/, '').split('?')[0];
        if (failing.has(path)) return answer('unavailable', false);
        if (path in answers) return answer(answers[path]);
        if (path.startsWith('/blocks/')) return answer([]);
        return answer({ error: 1, message: 'nope' });
      })
    );
    const { result } = renderHook(() => useNodeOverviewData(NODE, false));
    await waitFor(() => expect(result.current.settings.status).toBe('ok'));
    expect(result.current.settings.value).toMatchObject({
      maxDataPeers: null,
      relayModeEnabled: true,
      unread: ['maxDataPeers'],
    });

    for (const path of Object.keys(answers))
      if (path.startsWith('/admin/settings/')) failing.add(path);
    act(() => result.current.settings.retry());
    await waitFor(() => expect(result.current.settings.status).toBe('error'));
  });

  it("doesn't read the public node's keys, settings or memory", async () => {
    const fetchMock = stubNode();
    const { result } = renderHook(() =>
      useNodeOverviewData('https://ext-node.qortal.link', true)
    );
    await waitFor(() => expect(result.current.info.status).toBe('ok'));
    await waitFor(() => expect(result.current.peers.status).toBe('ok'));
    const read = paths(fetchMock);
    expect(read).toContain('/admin/info');
    expect(read.some((path) => path.startsWith('/admin/settings'))).toBe(false);
    expect(read).not.toContain('/admin/mintingaccounts');
    expect(read).not.toContain('/admin/systeminfo');
    expect(result.current.settings.status).toBe('loading');
  });

  it('adds up the minters online now, skipping entries without a count', async () => {
    answers['/addresses/online/levels'] = [
      { count: 2, level: 0 },
      { count: 'many', level: 3 },
      { level: 4 },
      { count: 40, level: 10 },
    ];
    stubNode();
    const { result } = renderHook(() => useNodeOverviewData(NODE, false));
    await waitFor(() => expect(result.current.onlineMinters.value).toBe(42));
  });

  it('reads the newest blocks and the one a day back from the last height', async () => {
    const fetchMock = stubNode();
    const { result } = renderHook(() => useNodeOverviewData(NODE, false));
    await waitFor(() => expect(result.current.recentBlocks.status).toBe('ok'));
    await waitFor(() => expect(result.current.dayOldBlock.status).toBe('ok'));
    const read = paths(fetchMock);
    expect(read).toContain('/blocks/summaries?start=1991&end=2001');
    expect(read).toContain('/blocks/byheight/560');
  });

  it('reads nothing while another section is shown, and keeps what it read', async () => {
    const fetchMock = stubNode();
    const { rerender, result } = renderHook(
      ({ active }: { active: boolean }) =>
        useNodeOverviewData(NODE, false, active),
      { initialProps: { active: false } }
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(fetchMock).not.toHaveBeenCalled();

    rerender({ active: true });
    await waitFor(() => expect(result.current.info.status).toBe('ok'));
    await waitFor(() => expect(result.current.dayOldBlock.status).toBe('ok'));

    // Another section shown: no more reads, and the answers stay.
    fetchMock.mockClear();
    rerender({ active: false });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(result.current.info.status).toBe('ok');
  });

  describe("the settings and Hub's API key", () => {
    const KEY = 'test-key-1';
    const SETTINGS: Record<string, string> = {
      apiWhitelistEnabled: 'true',
      autoUpdateEnabled: 'false',
      listenPort: '12400',
      maxDataPeers: '64',
      relayModeEnabled: 'true',
      uPnPEnabled: 'false',
    };
    const READ = {
      apiWhitelistEnabled: true,
      autoUpdateEnabled: false,
      listenPort: 12400,
      maxDataPeers: 64,
      relayModeEnabled: true,
      uPnPEnabled: false,
      unread: [],
    };

    /** Core's answer to a call that needs its API key, without it. */
    const refused = (message: string) =>
      ({
        json: async () => ({ error: 4, message }),
        ok: false,
        status: 403,
        text: async () => JSON.stringify({ error: 4, message }),
      }) as Response;

    /**
     * A node whose Core gives its settings only with its own API key, as
     * Core #393 has it; with `nodeKey` null, to anyone, as Cores before it.
     * `redirected`: its answers come through a redirect, which fetch doesn't
     * follow with `redirect: 'error'` (it fails, as Chromium does).
     * `hanging`: its settings never come, until the read is called off.
     */
    const stubCore = ({
      hanging = false,
      nodeKey = KEY,
      redirected = false,
    }: {
      hanging?: boolean;
      nodeKey?: string | null;
      redirected?: boolean;
    } = {}) => {
      const fetchMock = vi.fn<
        (url: string, init?: RequestInit) => Promise<Response>
      >(async (url, init) => {
        if (redirected && init?.redirect === 'error')
          throw new TypeError('Failed to fetch');
        const address = new URL(url);
        const setting = /^\/admin\/settings\/(\w+)$/.exec(
          address.pathname
        )?.[1];
        if (setting === undefined) {
          if (address.pathname in answers)
            return answer(answers[address.pathname]);
          if (address.pathname.startsWith('/blocks/')) return answer([]);
          return answer({ error: 1, message: 'nope' });
        }
        if (hanging)
          return new Promise<Response>((_resolve, reject) =>
            init?.signal?.addEventListener('abort', () =>
              reject(new DOMException('Aborted', 'AbortError'))
            )
          );
        const given = address.searchParams.get('apiKey');
        if (nodeKey !== null && given === null)
          return refused("Missing 'X-API-KEY' header");
        if (nodeKey !== null && given !== nodeKey)
          return refused('API key invalid');
        return answer(SETTINGS[setting]);
      });
      vi.stubGlobal('fetch', fetchMock);
      return fetchMock;
    };

    const settingReads = (fetchMock: ReturnType<typeof stubCore>) =>
      fetchMock.mock.calls
        .map(([url, init]) => ({ init, url: new URL(url) }))
        .filter(({ url }) => url.pathname.startsWith('/admin/settings/'));

    it.each([
      ['on this PC', NODE],
      ['elsewhere', OTHER_NODE],
    ])(
      "reads them with Hub's key from a Core that asks for it, %s",
      async (_where, node) => {
        stored.value = { apikey: KEY, url: node };
        stubCore();
        const { result } = renderHook(() => useNodeOverviewData(node, false));
        await waitFor(() => expect(result.current.settings.status).toBe('ok'));
        expect(result.current.settings.value).toEqual(READ);
      }
    );

    it('sends the key with the settings only, to its node, never through a redirect', async () => {
      stored.value = { apikey: KEY, url: NODE };
      const fetchMock = stubCore();
      const { result } = renderHook(() => useNodeOverviewData(NODE, false));
      await waitFor(() => expect(result.current.settings.status).toBe('ok'));
      await waitFor(() => expect(result.current.info.status).toBe('ok'));

      const reads = settingReads(fetchMock);
      expect(reads).toHaveLength(6);
      for (const { init, url } of reads) {
        expect(url.origin).toBe(NODE);
        expect(url.searchParams.get('apiKey')).toBe(KEY);
        expect(init).toMatchObject({ credentials: 'omit', redirect: 'error' });
      }
      // The Overview's other reads go out without it, as before.
      const others = fetchMock.mock.calls
        .map(([url]) => new URL(url))
        .filter((url) => !url.pathname.startsWith('/admin/settings/'));
      expect(others.length).toBeGreaterThan(0);
      expect(others.some((url) => url.searchParams.has('apiKey'))).toBe(false);
    });

    it.each([
      ['no node', null],
      ['no key', { apikey: '', url: NODE }],
      ['a key for another node', { apikey: KEY, url: OTHER_NODE }],
    ])(
      'reads them without a key, as before, when Hub holds %s',
      async (_held, value) => {
        stored.value = value;
        // A Core that doesn't ask for the key.
        const fetchMock = stubCore({ nodeKey: null });
        const { result } = renderHook(() => useNodeOverviewData(NODE, false));
        await waitFor(() => expect(result.current.settings.status).toBe('ok'));
        expect(result.current.settings.value).toEqual(READ);
        expect(
          fetchMock.mock.calls.some(([url]) =>
            new URL(url).searchParams.has('apiKey')
          )
        ).toBe(false);
      }
    );

    it("leaves them unread when the node refuses Hub's key", async () => {
      stored.value = { apikey: 'old-key', url: NODE };
      const fetchMock = stubCore();
      const { result } = renderHook(() => useNodeOverviewData(NODE, false));
      await waitFor(() => expect(result.current.settings.status).toBe('error'));
      expect(result.current.settings.value).toBeNull();
      // Not asked again without the key: the node would refuse that too.
      const reads = settingReads(fetchMock);
      expect(reads).toHaveLength(6);
      expect(
        reads.every(({ url }) => url.searchParams.get('apiKey') === 'old-key')
      ).toBe(true);
    });

    it("reads them on Retry once Hub holds the node's key", async () => {
      stored.value = { apikey: 'old-key', url: NODE };
      stubCore();
      const { result } = renderHook(() => useNodeOverviewData(NODE, false));
      await waitFor(() => expect(result.current.settings.status).toBe('error'));

      stored.value = { apikey: KEY, url: NODE };
      act(() => result.current.settings.retry());
      await waitFor(() => expect(result.current.settings.status).toBe('ok'));
      expect(result.current.settings.value).toEqual(READ);
    });

    it('reads them without the key when the read with it fails, as through a redirect', async () => {
      stored.value = { apikey: KEY, url: NODE };
      const fetchMock = stubCore({ nodeKey: null, redirected: true });
      const { result } = renderHook(() => useNodeOverviewData(NODE, false));
      await waitFor(() => expect(result.current.settings.status).toBe('ok'));
      expect(result.current.settings.value).toEqual(READ);

      // Each asked with the key first, which never follows the redirect.
      const reads = settingReads(fetchMock);
      expect(reads).toHaveLength(12);
      const keyed = reads.filter(({ url }) => url.searchParams.has('apiKey'));
      expect(keyed).toHaveLength(6);
      expect(keyed.every(({ init }) => init?.redirect === 'error')).toBe(true);
    });

    it('calls the settings reads off when the window closes, and asks nothing more', async () => {
      stored.value = { apikey: KEY, url: NODE };
      const fetchMock = stubCore({ hanging: true });
      const { unmount } = renderHook(() => useNodeOverviewData(NODE, false));
      await waitFor(() => expect(settingReads(fetchMock)).toHaveLength(6));

      unmount();
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
      const reads = settingReads(fetchMock);
      expect(reads.every(({ init }) => init?.signal?.aborted)).toBe(true);
      // No read without the key once the window closed.
      expect(reads).toHaveLength(6);
    });
  });
});
