import { createCipheriv, randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./logger', () => ({ log: vi.fn(), error: vi.fn() }));
vi.mock('./local-https-cert', () => ({
  isLocalPrivateHost: (host: string) => host === '127.0.0.1',
}));

import {
  registerMedia,
  registerVideoServerIpc,
  unregisterMedia,
} from './video-server';

const KEY = randomBytes(32);
const IV = randomBytes(16);
const FILM = randomBytes(70_000);
const PAGE = 'http://127.0.0.1:12391';

/** A node with one encrypted file; `ranges` is what was asked of it. */
let node: http.Server;
let nodeUrl: string;
let ranges: (string | undefined)[];

beforeEach(async () => {
  const cipher = createCipheriv('aes-256-ctr', KEY, IV);
  const encrypted = Buffer.concat([cipher.update(FILM), cipher.final()]);
  ranges = [];
  node = http.createServer((req, res) => {
    ranges.push(req.headers.range);
    const [, from, to] = /bytes=(\d+)-(\d+)/.exec(req.headers.range ?? '')!;
    res.writeHead(206);
    res.end(encrypted.subarray(Number(from), Number(to) + 1));
  });
  await new Promise<void>((resolve) => node.listen(0, '127.0.0.1', resolve));
  nodeUrl = `http://127.0.0.1:${(node.address() as AddressInfo).port}`;
});
afterEach(async () => {
  vi.restoreAllMocks();
  unregisterMedia('tab-1');
  unregisterMedia('tab-2');
  await new Promise((resolve) => node.close(resolve));
});

const film = (more = {}) => ({
  tabId: 'tab-1',
  mediaId: 'film',
  key: new Uint8Array(KEY),
  iv: new Uint8Array(IV),
  resourceUrl: `${nodeUrl}/arbitrary/VIDEO/Publisher/film`,
  totalSize: FILM.length,
  mimeType: 'video/webm',
  ...more,
});

/** One request on a connection of its own. */
const ask = (
  url: string,
  {
    method = 'GET',
    headers = {},
  }: { method?: string; headers?: http.OutgoingHttpHeaders } = {}
) =>
  new Promise<{
    status: number;
    headers: http.IncomingHttpHeaders;
    body: Buffer;
  }>((resolve, reject) => {
    const req = http.request(url, { agent: false, method, headers }, (res) => {
      const parts: Buffer[] = [];
      res.on('data', (part) => parts.push(part));
      res.on('end', () =>
        resolve({
          status: res.statusCode!,
          headers: res.headers,
          body: Buffer.concat(parts),
        })
      );
    });
    req.on('error', reject);
    req.end();
  });

/** Waits until nothing answers on the port any more. */
const stopped = (port: number) =>
  vi.waitFor(
    () =>
      expect(ask(`http://127.0.0.1:${port}/`)).rejects.toThrow('ECONNREFUSED'),
    { timeout: 4_000 }
  );

/** The next server that wants to listen gets this error instead. */
const failToListen = (error: Error) =>
  vi.spyOn(http.Server.prototype, 'listen').mockImplementationOnce(function (
    this: http.Server
  ) {
    process.nextTick(() => this.emit('error', error));
    return this;
  });

describe('the stream of a registered video', () => {
  it('plays from the start and from the middle', async () => {
    const { streamUrl } = await registerMedia(film());

    const whole = await ask(streamUrl);
    expect(whole.status).toBe(200);
    expect(whole.headers['content-type']).toBe('video/webm');
    expect(whole.body.equals(FILM)).toBe(true);

    const later = await ask(streamUrl, {
      headers: { Range: 'bytes=32768-' },
    });
    expect(later.status).toBe(206);
    expect(later.headers['content-range']).toBe(
      `bytes 32768-${FILM.length - 1}/${FILM.length}`
    );
    expect(later.body.equals(FILM.subarray(32768))).toBe(true);
    expect(ranges).toEqual([
      `bytes=0-${FILM.length - 1}`,
      `bytes=32768-${FILM.length - 1}`,
    ]);
  });

  it('plays every file of a tab, whatever ids the app gives them', async () => {
    const ids = ['Two Words', 'a/b', 'a?b#c', 'żółw', '100%'];
    const addresses: string[] = [];
    for (const mediaId of ids) {
      const { streamUrl } = await registerMedia(film({ mediaId }));
      expect((await ask(streamUrl)).status).toBe(200);
      addresses.push(streamUrl);
    }
    expect(new Set(addresses).size).toBe(ids.length);
    expect((await ask(addresses[0])).status).toBe(200);
  });

  it('plays with a query or a file ending after its address', async () => {
    const { streamUrl } = await registerMedia(film());
    for (const ending of ['?t=1', '.webm', '/film.webm']) {
      const answer = await ask(streamUrl + ending);
      expect(answer.body.equals(FILM)).toBe(true);
    }
  });

  it('can be read by the page that asks for it', async () => {
    const { streamUrl } = await registerMedia(film());
    const asked = await ask(streamUrl, {
      method: 'OPTIONS',
      headers: { Origin: PAGE, 'Access-Control-Request-Headers': 'range' },
    });
    expect(asked.status).toBe(204);
    expect(asked.headers['access-control-allow-headers']).toBe(
      'Content-Type, Range'
    );
    const answer = await ask(streamUrl, { headers: { Origin: PAGE } });
    for (const { headers } of [asked, answer]) {
      expect(headers['access-control-allow-origin']).toBe(PAGE);
    }
    // A player sends no origin and needs no such header.
    const player = await ask(streamUrl);
    expect(player.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('can be played by a page with an embedder policy', async () => {
    const { streamUrl } = await registerMedia(film());
    for (const headers of [{}, { Range: 'bytes=32768-' }]) {
      const answer = await ask(streamUrl, { headers });
      expect(answer.headers['cross-origin-resource-policy']).toBe(
        'cross-origin'
      );
    }
  });

  it.each([
    ['whole', 200, {}],
    ['from the middle', 206, { headers: { Range: 'bytes=32768-' } }],
    ['asked about', 204, { method: 'OPTIONS' }],
    ['not to be had this way', 405, { method: 'POST' }],
  ])('is not kept in the cache, %s', async (_, status, request) => {
    const answer = await ask((await registerMedia(film())).streamUrl, request);
    expect(answer.status).toBe(status);
    expect(answer.headers['cache-control']).toBe('no-store');
  });

  it('answers with an error when the node does not have the file', async () => {
    node.removeAllListeners('request').on('request', (_, res) => {
      res.writeHead(404);
      res.end('No such file');
    });
    const { streamUrl } = await registerMedia(film());
    const answer = await ask(streamUrl, { headers: { Origin: PAGE } });
    expect(answer.status).toBe(500);
    expect(answer.headers['access-control-allow-origin']).toBe(PAGE);
    expect(answer.headers['cache-control']).toBe('no-store');
  });

  it('has an address of its own in every tab, and keeps it for the same file', async () => {
    const first = await registerMedia(film());
    const again = await registerMedia(film({ mimeType: 'video/mp4' }));
    const other = await registerMedia(film({ tabId: 'tab-2' }));

    expect(again).toEqual(first);
    expect((await ask(first.streamUrl)).headers['content-type']).toBe(
      'video/mp4'
    );
    expect(other.port).toBe(first.port);
    expect(other.streamUrl).not.toBe(first.streamUrl);

    unregisterMedia('tab-1');
    expect((await ask(first.streamUrl)).status).toBe(404);
    expect((await ask(other.streamUrl)).status).toBe(200);
  });
});

describe('the video server', () => {
  it('answers only at the address of a stream', async () => {
    const { port, streamUrl } = await registerMedia(film());
    const unknown = '0'.repeat(64);
    for (const address of [
      `${new URL(streamUrl).pathname}s`,
      '/',
      '/film',
      '/film/stream',
      `/api/video/${unknown}`,
      `/api/video/${unknown}/stream`,
    ]) {
      for (const method of ['GET', 'POST', 'DELETE']) {
        const answer = await ask(`http://127.0.0.1:${port}${address}`, {
          method,
        });
        expect(answer.status).toBe(404);
        expect(answer.headers['cache-control']).toBe('no-store');
        expect(answer.body.toString()).toBe('');
      }
    }
    expect(ranges).toEqual([]);
  });

  it('answers a stream address with the video only', async () => {
    const { streamUrl } = await registerMedia(film());
    for (const method of ['POST', 'DELETE', 'PUT']) {
      expect((await ask(streamUrl, { method })).status).toBe(405);
    }
    expect((await ask(streamUrl)).status).toBe(200);
  });

  it('lets a page read that there is no video', async () => {
    const { port, streamUrl } = await registerMedia(film());
    const headers = { Origin: PAGE };
    const unknown = await ask(`http://127.0.0.1:${port}/film`, { headers });
    const posted = await ask(streamUrl, { method: 'POST', headers });
    expect([unknown.status, posted.status]).toEqual([404, 405]);
    for (const answer of [unknown, posted]) {
      expect(answer.headers['access-control-allow-origin']).toBe(PAGE);
    }
  });

  it('stops with the last video, and starts again for the next', async () => {
    const first = await registerMedia(film());
    const second = await registerMedia(film({ tabId: 'tab-2' }));

    unregisterMedia('tab-1');
    expect((await ask(second.streamUrl)).status).toBe(200);
    unregisterMedia('tab-2');
    await stopped(first.port);

    const next = await registerMedia(film());
    expect((await ask(next.streamUrl)).status).toBe(200);
  });

  it('plays the next video while it is still stopping', async () => {
    await registerMedia(film());
    unregisterMedia('tab-1');
    const { streamUrl } = await registerMedia(film());
    expect((await ask(streamUrl)).status).toBe(200);
  });

  it('stops again when the tab closes while it starts, and gives no address', async () => {
    const listen = vi.spyOn(http.Server.prototype, 'listen');
    const starting = registerMedia(film());
    unregisterMedia('tab-1');
    await expect(starting).rejects.toThrow('The tab is closed');
    const servers = listen.mock.contexts as http.Server[];
    expect(servers.length).toBeGreaterThan(0);
    await vi.waitFor(() =>
      expect(servers.some((server) => server.listening)).toBe(false)
    );
  });

  it('goes on for another tab when one closes while it starts', async () => {
    const closing = registerMedia(film());
    const staying = registerMedia(film({ tabId: 'tab-2' }));
    unregisterMedia('tab-1');
    await expect(closing).rejects.toThrow('The tab is closed');
    const { port, streamUrl } = await staying;
    expect((await ask(streamUrl)).status).toBe(200);
    // It is still the one that the next video uses, and that stops at the end.
    expect((await registerMedia(film())).port).toBe(port);
    unregisterMedia('tab-1');
    unregisterMedia('tab-2');
    await stopped(port);
  });

  it('ends what is still playing when it stops', async () => {
    const asked = vi.fn();
    const slowNode = http.createServer(asked);
    await new Promise<void>((resolve) =>
      slowNode.listen(0, '127.0.0.1', resolve)
    );
    try {
      const { port } = slowNode.address() as AddressInfo;
      const { streamUrl } = await registerMedia(
        film({ resourceUrl: `http://127.0.0.1:${port}/arbitrary/VIDEO/a/b` })
      );
      const playing = ask(streamUrl).then(
        () => 'answered',
        () => 'ended'
      );
      await vi.waitFor(() => expect(asked).toHaveBeenCalled());
      unregisterMedia('tab-1');
      expect(await playing).toBe('ended');
    } finally {
      slowNode.closeAllConnections();
      await new Promise((resolve) => slowNode.close(resolve));
    }
  }, 5000);

  it('takes the next port when its own is taken', async () => {
    const listen = failToListen(
      Object.assign(new Error('Taken'), { code: 'EADDRINUSE' })
    );
    const { streamUrl } = await registerMedia(film());
    const [[first], [second]] = listen.mock.calls;
    expect(second).toBe(Number(first) + 1);
    for (const [, host] of listen.mock.calls) expect(host).toBe('127.0.0.1');
    expect((await ask(streamUrl)).status).toBe(200);
  });

  it('starts for the next video when it could not start before', async () => {
    failToListen(new Error('No port'));
    await expect(registerMedia(film({ tabId: 'tab-2' }))).rejects.toThrow(
      'No port'
    );
    const { port, streamUrl } = await registerMedia(film());
    expect((await ask(streamUrl)).status).toBe(200);
    // Nothing is kept of the first one: the server stops with the second.
    unregisterMedia('tab-1');
    await stopped(port);
  });
});

describe("what Hub's page registers", () => {
  const setUp = () => {
    const handlers = new Map<string, (...args: any[]) => any>();
    const checkSender = vi.fn();
    registerVideoServerIpc({
      ipcMain: { handle: (name, handler) => handlers.set(name, handler) },
      checkSender,
      allowEndpoint: (endpoint) => endpoint.startsWith(`${nodeUrl}/`),
      isTabOpen: (tabId) => tabId.startsWith('tab-'),
    } as Parameters<typeof registerVideoServerIpc>[0]);
    return {
      channels: [...handlers.keys()],
      checkSender,
      register: (more = {}) =>
        handlers.get('videoServer:register')!('event', film(more)),
    };
  };

  it('plays at the address that comes back', async () => {
    const { checkSender, register } = setUp();
    const answer = await register();
    expect(answer).toEqual({
      success: true,
      port: expect.any(Number),
      streamUrl: expect.stringMatching(
        /^http:\/\/127\.0\.0\.1:\d+\/api\/video\/[0-9a-f]{64}\/stream$/
      ),
    });
    expect((await ask(answer.streamUrl)).body.equals(FILM)).toBe(true);
    expect(checkSender).toHaveBeenCalledExactlyOnceWith('event');
  });

  it('may have its size as text', async () => {
    const { streamUrl } = await setUp().register({
      totalSize: String(FILM.length),
    });
    expect((await ask(streamUrl)).body.equals(FILM)).toBe(true);
  });

  it("comes from Hub's page only", async () => {
    const { checkSender, register } = setUp();
    checkSender.mockImplementation(() => {
      throw new Error('not the Hub page');
    });
    await expect(register()).rejects.toThrow('not the Hub page');
  });

  it.each([
    ['a closed tab', { tabId: 'closed' }],
    ['no media id', { mediaId: '' }],
    ['a short key', { key: new Uint8Array(16) }],
    ['a short IV', { iv: new Uint8Array(12) }],
    ['no size', { totalSize: 0 }],
    ['a type with a line break', { mimeType: 'video/mp4\n' }],
    ['another server', { resourceUrl: 'http://example.org/arbitrary/A/B' }],
  ])('is refused for %s', async (_, wrong) => {
    const listen = vi.spyOn(http.Server.prototype, 'listen');
    await expect(setUp().register(wrong)).resolves.toEqual({
      success: false,
      error: expect.any(String),
    });
    expect(listen).not.toHaveBeenCalled();
  });

  it('is refused when its tab closes while the server starts', async () => {
    const answer = setUp().register();
    unregisterMedia('tab-1');
    await expect(answer).resolves.toEqual({
      success: false,
      error: 'The tab is closed',
    });
  });

  it('comes over the channel that the preload calls', () => {
    const preload = fs.readFileSync(path.join(__dirname, 'preload.ts'), 'utf8');
    const called = preload.matchAll(/invoke\('(videoServer:\w+)'/g);
    expect([...called].map(([, channel]) => channel)).toEqual(setUp().channels);
  });

  it('is checked and taken away where setup.ts wires it', () => {
    const setup = fs.readFileSync(path.join(__dirname, 'setup.ts'), 'utf8');
    const part = (start: string, end: string) => {
      const from = setup.indexOf(start);
      return setup.slice(from, setup.indexOf(end, from));
    };
    const registration = part('registerVideoServerIpc({', '\n});');
    expect(registration).toContain('checkSender: requireMainShellEvent,');
    expect(registration).toContain('allowEndpoint: allowNodeEndpoint,');
    expect(registration).toContain('attached.prepared?.owner.tabId === tabId');
    const allowed = part('const allowNodeEndpoint =', '\n  );');
    expect(allowed).toContain('isAllowedNodeEndpoint(');
    expect(allowed).toContain('domainHolder.allowedDomains,');
    expect(part('function cleanupQAppOwner(', '\n}')).toContain(
      'unregisterMedia(owner.tabId);'
    );
  });
});
