import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { storage, decrypt, state } = vi.hoisted(() => ({
  storage: new Map<string, unknown>(),
  decrypt: vi.fn(),
  state: { account: 'QaccountOne' },
}));

vi.mock('../../App', () => ({
  getBaseApiReact: () => 'http://node',
  getArbitrarySearchSimpleEndpointReact: () =>
    '/arbitrary/resources/searchsimple',
}));
vi.mock('../../utils/chromeStorage', () => ({
  getData: vi.fn(async (key: string) =>
    storage.has(key) ? JSON.parse(JSON.stringify(storage.get(key))) : null
  ),
  storeData: vi.fn(async (key: string, value: unknown) => {
    storage.set(key, JSON.parse(JSON.stringify(value)));
    return 'ok';
  }),
}));
vi.mock('./groupDataPublishes', () => ({ decryptResource: decrypt }));

import {
  bytesToBase64,
  keyFingerprint,
} from '../../../electron/src/reticulum-e2e';
import {
  KEY_FILE_FETCH_CONCURRENCY,
  KEY_FILE_MAX_CHARS,
  loadGroupKeyUnion,
} from './groupKeyUnionLoader';
import { KEPT_KEY_FILE_MAX_CHARS } from './groupKeyFileStore';

const GROUP = 5;
const ID_G = 'symmetric-qchat-group-5';
const ID_A = 'admins-symmetric-qchat-group-5';
const keyBytes = (fill: number) => new Uint8Array(32).fill(fill);
const messageKey = (fill: number) => bytesToBase64(keyBytes(fill));

// A key file as the test node serves it: who it was sealed for and its keys.
// Opening it works only for an account it was sealed for, as for a real file.
const sealed = (recipients: string[], keys: Record<string, unknown>) =>
  btoa(JSON.stringify({ recipients, keys }));

let admins: { member: string; primaryName?: string }[] | 'fail';
let search: Record<string, unknown>[] | 'fail';
let files: Record<string, string | 'fail'>;
let fetched: string[];

const publish = (name: string, updated: number, identifier = ID_G) => ({
  name,
  identifier,
  updated,
});

beforeEach(() => {
  storage.clear();
  state.account = 'QaccountOne';
  admins = [
    { member: 'QadminOne', primaryName: 'Admin One' },
    { member: 'QadminTwo', primaryName: 'Admin+Two' },
  ];
  search = [];
  files = {};
  fetched = [];
  decrypt.mockReset().mockImplementation(async (data: string) => {
    const file = JSON.parse(atob(data));
    if (!file.recipients.includes(state.account)) {
      throw {
        error: 'Unable to decrypt',
        message: 'Unable to decrypt',
        code: 'not_in_key_file',
      };
    }
    return {
      data: btoa(JSON.stringify(file.keys)),
      count: file.recipients.length,
    };
  });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      fetched.push(url);
      if (url.includes('/groups/members/')) {
        if (admins === 'fail') return new Response('', { status: 500 });
        return new Response(JSON.stringify({ members: admins }));
      }
      if (url.includes('/arbitrary/resources/searchsimple')) {
        if (search === 'fail') return new Response('', { status: 500 });
        return new Response(JSON.stringify(search));
      }
      const path = decodeURIComponent(
        new URL(url).pathname.replace('/arbitrary/DOCUMENT_PRIVATE/', '')
      );
      const data = files[path];
      if (data === undefined || data === 'fail')
        return new Response('', { status: 404 });
      return new Response(data);
    })
  );
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const load = (scope: 'g' | 'a' = 'g', options = {}) =>
  loadGroupKeyUnion(GROUP, scope, { account: state.account, ...options });
const numbers = (result: Awaited<ReturnType<typeof load>>) =>
  result.entries.map((entry) => entry.keyNumber);

describe('loading a group key list', () => {
  it("merges every current admin's key file", async () => {
    search = [publish('Admin One', 200), publish('Admin+Two', 100)];
    files['Admin One/' + ID_G] = sealed(['QaccountOne', 'Qother'], {
      '1': { messageKey: messageKey(1) },
      '2': { messageKey: messageKey(2) },
    });
    files['Admin+Two/' + ID_G] = sealed(['QaccountOne'], {
      '1': { messageKey: messageKey(1) },
      '3': { messageKey: messageKey(3) },
    });
    const result = await load();
    expect(result.status).toBe('ok');
    expect(numbers(result)).toEqual([3, 2, 1]);
    // The newest file describes the list.
    expect(result).toMatchObject({
      publisher: 'Admin One',
      newestPublishedAt: 200,
      memberCount: 2,
    });
  });

  it('searches with the admin names and reads each file under its encoded name', async () => {
    search = [publish('Admin+Two', 100)];
    files['Admin+Two/' + ID_G] = sealed(['QaccountOne'], {
      '1': { messageKey: messageKey(1) },
    });
    await load();
    const searchUrl = new URL(
      fetched.find((url) => url.includes('searchsimple')) as string
    );
    expect(searchUrl.searchParams.getAll('name')).toEqual([
      'Admin One',
      'Admin+Two',
    ]);
    expect(searchUrl.searchParams.get('identifier')).toBe(ID_G);
    expect(searchUrl.searchParams.has('prefix')).toBe(false);
    expect(fetched).toContain(
      `http://node/arbitrary/DOCUMENT_PRIVATE/Admin%2BTwo/${ID_G}?encoding=base64&rebuild=true`
    );
  });

  it("leaves out a file published under a name that isn't an admin's", async () => {
    search = [publish('Admin One2', 300), publish('Admin One', 100)];
    files['Admin One2/' + ID_G] = sealed(['QaccountOne'], {
      '9': { messageKey: messageKey(9) },
    });
    files['Admin One/' + ID_G] = sealed(['QaccountOne'], {
      '1': { messageKey: messageKey(1) },
    });
    const result = await load();
    expect(numbers(result)).toEqual([1]);
    expect(fetched.some((url) => url.includes('Admin%20One2'))).toBe(false);
  });

  it('keeps a key whose only publisher stopped being an admin', async () => {
    search = [publish('Admin One', 200), publish('Admin+Two', 100)];
    files['Admin One/' + ID_G] = sealed(['QaccountOne'], {
      '1': { messageKey: messageKey(1) },
    });
    files['Admin+Two/' + ID_G] = sealed(['QaccountOne'], {
      '1': { messageKey: messageKey(1) },
      '2': { messageKey: messageKey(2) },
    });
    expect(numbers(await load())).toEqual([2, 1]);

    // Admin+Two is no longer an admin: the search doesn't find the file.
    admins = [{ member: 'QadminOne', primaryName: 'Admin One' }];
    search = [publish('Admin One', 200)];
    const later = await load();
    expect(later.status).toBe('ok');
    expect(numbers(later)).toEqual([2, 1]);
  });

  it('keeps the kept files whose keys a file too large to keep holds', async () => {
    const keptFiles = () =>
      (
        (storage.get('group-key-files-QaccountOne') ?? {}) as Record<
          string,
          unknown[]
        >
      )['5:g'] ?? [];
    search = [publish('Admin+Two', 100)];
    files['Admin+Two/' + ID_G] = sealed(['QaccountOne'], {
      '1': { messageKey: messageKey(1) },
      '2': { messageKey: messageKey(2) },
    });
    await load();
    expect(keptFiles()).toHaveLength(1);

    // A group of about 4,200 members (48 bytes each): Admin One's new file,
    // keys 1 to 3, is larger than a kept file may be.
    search = [publish('Admin One', 300), publish('Admin+Two', 100)];
    files['Admin One/' + ID_G] = btoa(
      JSON.stringify({
        recipients: ['QaccountOne'],
        keys: {
          '1': { messageKey: messageKey(1) },
          '2': { messageKey: messageKey(2) },
          '3': { messageKey: messageKey(3) },
        },
        sealedCopies: 'A'.repeat(4_200 * 48),
      })
    );
    expect(files['Admin One/' + ID_G].length).toBeGreaterThan(
      KEPT_KEY_FILE_MAX_CHARS
    );
    expect(numbers(await load())).toEqual([3, 2, 1]);
    expect(keptFiles()).toHaveLength(1);

    // Neither is an admin any more, and no admin has published yet: the
    // keys kept before the large file came are still there.
    admins = [{ member: 'QadminThree', primaryName: 'Admin Three' }];
    search = [];
    expect(numbers(await load())).toEqual([2, 1]);
  });

  it('keeps a kept file that failed to open this time', async () => {
    search = [publish('Admin+Two', 100)];
    files['Admin+Two/' + ID_G] = sealed(['QaccountOne'], {
      '2': { messageKey: messageKey(2) },
    });
    await load();
    // Admin+Two left. Admin One's new file opens; the kept file fails for a
    // passing reason (not because it isn't sealed for this account).
    admins = [{ member: 'QadminOne', primaryName: 'Admin One' }];
    search = [publish('Admin One', 200)];
    files['Admin One/' + ID_G] = sealed(['QaccountOne'], {
      '1': { messageKey: messageKey(1) },
    });
    const open = decrypt.getMockImplementation() as (
      data: string
    ) => Promise<unknown>;
    decrypt.mockImplementationOnce(open).mockImplementationOnce(async () => {
      throw 'Request timed out';
    });
    expect(numbers(await load())).toEqual([1]);
    // The next load has key 2 again.
    expect(numbers(await load())).toEqual([2, 1]);
  });

  it('opens a kept copy of the newest file instead of downloading it again', async () => {
    search = [publish('Admin One', 100)];
    files['Admin One/' + ID_G] = sealed(['QaccountOne'], {
      '1': { messageKey: messageKey(1) },
    });
    await load();
    // QDN doesn't serve it now; the copy kept here still says it's covered.
    files['Admin One/' + ID_G] = 'fail';
    const result = await load();
    expect(result.status).toBe('ok');
    expect(
      fetched.filter((url) => url.includes('/arbitrary/DOCUMENT_PRIVATE/'))
    ).toHaveLength(1);
  });

  it('keeps the kept files per account', async () => {
    search = [publish('Admin+Two', 100)];
    files['Admin+Two/' + ID_G] = sealed(['QaccountOne', 'QaccountTwo'], {
      '2': { messageKey: messageKey(2) },
    });
    await load();
    // The file is kept sealed, as it was downloaded.
    const kept = storage.get('group-key-files-QaccountOne') as Record<
      string,
      { data: string }[]
    >;
    expect(kept['5:g'][0].data).toBe(files['Admin+Two/' + ID_G]);

    // Another account on this PC doesn't get the first account's files.
    state.account = 'QaccountTwo';
    search = [];
    const other = await load();
    expect(other.status).toBe('no_file');
    expect(other.entries).toEqual([]);
  });

  it('keeps entries whole: a 2024 entry keeps its nonce', async () => {
    search = [publish('Admin One', 100)];
    files['Admin One/' + ID_G] = sealed(['QaccountOne'], {
      '1': { messageKey: messageKey(1), nonce: 'old-nonce' },
    });
    const result = await load();
    expect(result.entries[0].entry).toEqual({
      messageKey: messageKey(1),
      nonce: 'old-nonce',
    });
    expect(result.entries[0].fingerprint).toBe(keyFingerprint(keyBytes(1)));
  });

  it('leaves out invalid entries', async () => {
    search = [publish('Admin One', 100)];
    files['Admin One/' + ID_G] = sealed(['QaccountOne'], {
      '0': { messageKey: messageKey(1) },
      '2': { messageKey: 'short' },
      '3': { messageKey: messageKey(3) },
    });
    expect(numbers(await load())).toEqual([3]);
  });

  it('gives the newest entry its recipients', async () => {
    search = [publish('Admin One', 100)];
    files['Admin One/' + ID_G] = sealed(['QaccountOne'], {
      '1': { messageKey: messageKey(1) },
      '2': { messageKey: messageKey(2), recipients: ['QaccountOne'] },
    });
    expect((await load()).recipients).toEqual(['QaccountOne']);
  });

  it('reads the admin key list from its own file', async () => {
    search = [publish('Admin One', 100, ID_A)];
    files['Admin One/' + ID_A] = sealed(['QaccountOne'], {
      '1': { messageKey: messageKey(7) },
    });
    const result = await load('a');
    expect(result.scope).toBe('a');
    expect(numbers(result)).toEqual([1]);
    const searchUrl = new URL(
      fetched.find((url) => url.includes('searchsimple')) as string
    );
    expect(searchUrl.searchParams.get('identifier')).toBe(ID_A);
  });
});

describe('what a load reports', () => {
  it('no admin with a name: no search, and never "no file"', async () => {
    admins = [{ member: 'QadminOne' }];
    const result = await load();
    expect(result.status).toBe('no_admin_names');
    expect(fetched.some((url) => url.includes('searchsimple'))).toBe(false);
  });

  it("Core not answering for the admins: couldn't check", async () => {
    admins = 'fail';
    expect((await load()).status).toBe('network');
  });

  it('a failed search: couldn\'t check, not "no file"', async () => {
    search = 'fail';
    expect((await load()).status).toBe('network');
  });

  it('no file: only when every search succeeded and found none', async () => {
    search = [];
    const result = await load();
    expect(result.status).toBe('no_file');
    expect(result.entries).toEqual([]);
  });

  it('not in the newest file: says so, and still gives the keys this account has', async () => {
    search = [publish('Admin One', 300), publish('Admin+Two', 100)];
    files['Admin One/' + ID_G] = sealed(['Qother'], {
      '1': { messageKey: messageKey(1) },
      '2': { messageKey: messageKey(2) },
    });
    files['Admin+Two/' + ID_G] = sealed(['QaccountOne'], {
      '1': { messageKey: messageKey(1) },
    });
    const result = await load();
    expect(result.status).toBe('not_in_file');
    expect(numbers(result)).toEqual([1]);
  });

  it("another current admin's file not downloading: the newest decides, and the list says it isn't whole", async () => {
    search = [publish('Admin One', 300), publish('Admin+Two', 100)];
    files['Admin One/' + ID_G] = sealed(['QaccountOne'], {
      '1': { messageKey: messageKey(1) },
    });
    files['Admin+Two/' + ID_G] = 'fail';
    const result = await load();
    expect(result.status).toBe('ok');
    expect(result.partial).toBe(true);
    expect(numbers(result)).toEqual([1]);
  });

  it("another current admin's file not sealed for this account is no failed read", async () => {
    search = [publish('Admin One', 300), publish('Admin+Two', 100)];
    files['Admin One/' + ID_G] = sealed(['QaccountOne'], {
      '1': { messageKey: messageKey(1) },
    });
    files['Admin+Two/' + ID_G] = sealed(['Qother'], {
      '2': { messageKey: messageKey(2) },
    });
    const result = await load();
    expect(result.status).toBe('ok');
    expect(result.partial).toBeUndefined();
  });

  it("the newest file not downloading: couldn't check", async () => {
    search = [publish('Admin One', 300), publish('Admin+Two', 100)];
    files['Admin One/' + ID_G] = 'fail';
    files['Admin+Two/' + ID_G] = sealed(['QaccountOne'], {
      '1': { messageKey: messageKey(1) },
    });
    const result = await load();
    expect(result.status).toBe('network');
    expect(numbers(result)).toEqual([1]);
  });

  it('a load whose account changed meanwhile is given up, and keeps nothing', async () => {
    search = [publish('Admin One', 100)];
    files['Admin One/' + ID_G] = sealed(['QaccountOne'], {
      '1': { messageKey: messageKey(1) },
    });
    let current = true;
    decrypt.mockImplementationOnce(async (data: string) => {
      current = false;
      const file = JSON.parse(atob(data));
      return { data: btoa(JSON.stringify(file.keys)), count: 1 };
    });
    const cache = new Map();
    const result = await load('g', { isCurrent: () => current, cache });
    expect(result).toMatchObject({ status: 'network', aborted: true });
    expect(result.entries).toEqual([]);
    expect(storage.size).toBe(0);
    // What it opened for the other account isn't kept for later either.
    expect(cache.size).toBe(0);
  });

  it('is given up when the account changes while a kept file opens', async () => {
    search = [publish('Admin+Two', 100)];
    files['Admin+Two/' + ID_G] = sealed(['QaccountOne'], {
      '2': { messageKey: messageKey(2) },
    });
    await load();
    const keptBefore = JSON.stringify(
      storage.get('group-key-files-QaccountOne')
    );
    // Admin+Two left, and Admin One's new file holds every key. The next
    // load opens it, then the kept file, and the account changes meanwhile.
    search = [publish('Admin One', 200)];
    files['Admin One/' + ID_G] = sealed(['QaccountOne'], {
      '1': { messageKey: messageKey(1) },
      '2': { messageKey: messageKey(2) },
    });
    let current = true;
    const open = decrypt.getMockImplementation() as (
      data: string
    ) => Promise<unknown>;
    decrypt
      .mockImplementationOnce(open)
      .mockImplementationOnce(async (data: string) => {
        current = false;
        return open(data);
      });
    const result = await load('g', { isCurrent: () => current });
    expect(result).toMatchObject({ aborted: true, entries: [] });
    expect(JSON.stringify(storage.get('group-key-files-QaccountOne'))).toBe(
      keptBefore
    );
  });

  it('downloads a file version once while it is cached', async () => {
    search = [publish('Admin One', 100)];
    files['Admin One/' + ID_G] = sealed(['QaccountOne'], {
      '1': { messageKey: messageKey(1) },
    });
    const { storeData } = await import('../../utils/chromeStorage');
    vi.mocked(storeData).mockClear();
    const cache = new Map();
    await load('g', { cache });
    await load('g', { cache });
    const reads = fetched.filter((url) =>
      url.includes('/arbitrary/DOCUMENT_PRIVATE/')
    );
    expect(reads).toHaveLength(1);
    // The kept files didn't change, so they aren't written again.
    expect(
      vi
        .mocked(storeData)
        .mock.calls.filter(([key]) => key === 'group-key-files-QaccountOne')
    ).toHaveLength(1);
    // A new version of the file is downloaded.
    search = [publish('Admin One', 200)];
    await load('g', { cache });
    expect(
      fetched.filter((url) => url.includes('/arbitrary/DOCUMENT_PRIVATE/'))
    ).toHaveLength(2);
  });

  it("doesn't download again a file that has no copy for this account", async () => {
    search = [publish('Admin One', 100)];
    files['Admin One/' + ID_G] = sealed(['Qother'], {
      '1': { messageKey: messageKey(1) },
    });
    const cache = new Map();
    expect((await load('g', { cache })).status).toBe('not_in_file');
    expect((await load('g', { cache })).status).toBe('not_in_file');
    expect(
      fetched.filter((url) => url.includes('/arbitrary/DOCUMENT_PRIVATE/'))
    ).toHaveLength(1);
  });
});

describe('requests that never end or are too large', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("a search the node never answers ends as couldn't check", async () => {
    vi.useFakeTimers();
    const realFetch = fetch;
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string, init?: RequestInit) =>
        url.includes('/arbitrary/resources/searchsimple')
          ? new Promise((_, reject) =>
              init?.signal?.addEventListener('abort', () =>
                reject(new Error('aborted'))
              )
            )
          : realFetch(url)
      )
    );
    const pending = load();
    await vi.advanceTimersByTimeAsync(20_000);
    const result = await pending;
    expect(result.status).toBe('network');
  });

  it("a download whose body never ends ends as couldn't check", async () => {
    vi.useFakeTimers();
    search = [publish('Admin One', 200)];
    const realFetch = fetch;
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string) =>
        url.includes('/arbitrary/DOCUMENT_PRIVATE/')
          ? Promise.resolve(new Response(new ReadableStream<Uint8Array>()))
          : realFetch(url)
      )
    );
    const pending = load();
    await vi.advanceTimersByTimeAsync(60_000);
    const result = await pending;
    expect(result.status).toBe('network');
  });

  it('a file far larger than any key file is not read', async () => {
    search = [publish('Admin One', 200)];
    files['Admin One/' + ID_G] = 'A'.repeat(KEY_FILE_MAX_CHARS + 4);
    const result = await load();
    expect(result.status).toBe('network');
    expect(decrypt).not.toHaveBeenCalled();
  });

  // A key file sent the way Core sends `?encoding=base64`: in pieces, as they
  // are read, with no length (or, compressed, the compressed length).
  const PIECE = 1024 * 1024;
  const serveKeyFileOf = (
    size: number,
    headers: Record<string, string>,
    character = 'A'
  ) => {
    const sent = { bytes: 0, cancelled: false };
    const encoder = new TextEncoder();
    const piece = encoder.encode(
      character.repeat(Math.floor(PIECE / encoder.encode(character).length))
    );
    const realFetch = fetch;
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string) => {
        if (!url.includes('/arbitrary/DOCUMENT_PRIVATE/'))
          return realFetch(url);
        fetched.push(url);
        let bytes = 0;
        const body = new ReadableStream<Uint8Array>(
          {
            pull(controller) {
              if (bytes >= size) {
                controller.close();
                return;
              }
              const next = piece.subarray(
                0,
                Math.min(piece.length, size - bytes)
              );
              bytes += next.length;
              sent.bytes += next.length;
              controller.enqueue(next);
            },
            cancel() {
              sent.cancelled = true;
            },
          },
          { highWaterMark: 0 }
        );
        return Promise.resolve(new Response(body, { headers }));
      })
    );
    return sent;
  };

  it.each<{ how: string; headers: Record<string, string> }>([
    { how: 'with no length', headers: {} },
    {
      how: 'compressed, with a smaller length',
      headers: { 'content-length': String(PIECE) },
    },
  ])(
    'a file larger than the limit sent $how is not downloaded past the limit',
    async ({ headers }) => {
      search = [publish('Admin One', 200)];
      const sent = serveKeyFileOf(40 * PIECE, headers);
      const result = await load();
      expect(result.status).toBe('network');
      expect(decrypt).not.toHaveBeenCalled();
      expect(sent.bytes).toBeLessThanOrEqual(KEY_FILE_MAX_CHARS + PIECE);
      expect(sent.cancelled).toBe(true);
    },
    60_000
  );

  it('a file whose characters take several bytes each is not downloaded past the limit', async () => {
    search = [publish('Admin One', 200)];
    // Three bytes a character: the limit's worth of characters would be three
    // times its bytes.
    const sent = serveKeyFileOf(40 * PIECE, {}, '\u20ac');
    const result = await load();
    expect(result.status).toBe('network');
    expect(decrypt).not.toHaveBeenCalled();
    expect(sent.bytes).toBeLessThanOrEqual(KEY_FILE_MAX_CHARS + PIECE);
    expect(sent.cancelled).toBe(true);
  }, 60_000);

  it('a file version larger than the limit is not downloaded again', async () => {
    search = [publish('Admin One', 200)];
    serveKeyFileOf(KEY_FILE_MAX_CHARS + PIECE, {});
    const downloads = () =>
      fetched.filter((url) => url.includes('/arbitrary/DOCUMENT_PRIVATE/'));
    const cache = new Map();
    expect((await load('g', { cache })).status).toBe('network');
    // Still "couldn't check", without a second download.
    expect((await load('g', { cache })).status).toBe('network');
    expect(downloads()).toHaveLength(1);
    // A new version of the file is downloaded.
    search = [publish('Admin One', 300)];
    expect((await load('g', { cache })).status).toBe('network');
    expect(downloads()).toHaveLength(2);
  }, 60_000);

  it('a file of exactly the limit, sent in pieces, is read whole', async () => {
    search = [publish('Admin One', 200)];
    const sent = serveKeyFileOf(KEY_FILE_MAX_CHARS, {});
    decrypt.mockImplementationOnce(async () => ({
      data: btoa(JSON.stringify({ '1': { messageKey: messageKey(1) } })),
      count: 1,
    }));
    const result = await load();
    expect(result.status).toBe('ok');
    expect(numbers(result)).toEqual([1]);
    expect(decrypt.mock.calls[0][0]).toHaveLength(KEY_FILE_MAX_CHARS);
    expect(sent.cancelled).toBe(false);
  }, 60_000);
});

describe('which keys a current admin holds', () => {
  it("never makes a former admin's kept key the sending key, though it opens and is kept", async () => {
    // Ex Admin published key 5 while an admin; this account kept the file.
    admins = [
      { member: 'QadminOne', primaryName: 'Admin One' },
      { member: 'QexAdmin', primaryName: 'Ex Admin' },
    ];
    search = [publish('Ex Admin', 300), publish('Admin One', 200)];
    files['Ex Admin/' + ID_G] = sealed(['QaccountOne'], {
      '5': { messageKey: messageKey(5) },
    });
    files['Admin One/' + ID_G] = sealed(['QaccountOne'], {
      '4': { messageKey: messageKey(4), recipients: ['QaccountOne'] },
    });
    await load();
    // Ex Admin is demoted: only Admin One's file is a current admin's now.
    admins = [{ member: 'QadminOne', primaryName: 'Admin One' }];
    search = [publish('Admin One', 200)];
    const result = await load();
    expect(numbers(result)).toEqual([5, 4]);
    expect(result.entries.map((item) => item.current)).toEqual([false, true]);
    // The newest entry the prompt compares is the current one.
    expect(result.recipients).toEqual(['QaccountOne']);
  });

  it('counts a key as current when a current file holds it, even if a kept copy opened first', async () => {
    search = [publish('Admin One', 100)];
    files['Admin One/' + ID_G] = sealed(['QaccountOne'], {
      '1': { messageKey: messageKey(1) },
    });
    const cache = new Map();
    await load('g', { cache });
    const result = await load('g', { cache });
    expect(result.entries.map((item) => item.current)).toEqual([true]);
  });

  it("gives the newest current admin's file's own list, unmerged", async () => {
    search = [publish('Admin One', 200), publish('Admin+Two', 100)];
    files['Admin One/' + ID_G] = sealed(['QaccountOne'], {
      '1': { messageKey: messageKey(1) },
    });
    files['Admin+Two/' + ID_G] = sealed(['QaccountOne'], {
      '1': { messageKey: messageKey(1), nonce: 'old-nonce' },
      '2': { messageKey: messageKey(2) },
    });
    const result = await load();
    // The merged entry got the older copy's nonce; the newest file's own
    // list (what older Hubs hold) didn't.
    expect(result.entries.find((item) => item.keyNumber === 1).entry).toEqual({
      messageKey: messageKey(1),
      nonce: 'old-nonce',
    });
    expect(result.newestFileKeys).toEqual({
      '1': { messageKey: messageKey(1) },
    });
  });

  it("gives no newest file's list when the newest file didn't open", async () => {
    search = [publish('Admin One', 200), publish('Admin+Two', 100)];
    files['Admin One/' + ID_G] = sealed(['Qother'], {
      '2': { messageKey: messageKey(2) },
    });
    files['Admin+Two/' + ID_G] = sealed(['QaccountOne'], {
      '1': { messageKey: messageKey(1) },
    });
    const result = await load();
    expect(result.status).toBe('not_in_file');
    expect(result.newestFileKeys).toBeUndefined();
  });
});

describe("downloading many admins' files", () => {
  it('downloads a few at a time, and opens them newest first', async () => {
    const names = Array.from({ length: 7 }, (_, i) => `Admin ${i + 1}`);
    admins = names.map((name, i) => ({ member: `Qa${i}`, primaryName: name }));
    search = names.map((name, i) => publish(name, 100 + i)).reverse();
    for (const [i, name] of names.entries())
      files[`${name}/${ID_G}`] = sealed(['QaccountOne'], {
        [String(i + 1)]: { messageKey: messageKey(i + 1) },
      });
    const plain = fetch;
    let running = 0;
    let most = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (!url.includes('/arbitrary/DOCUMENT_PRIVATE/')) return plain(url);
        running++;
        most = Math.max(most, running);
        await new Promise((resolve) => setTimeout(resolve, 5));
        running--;
        return plain(url);
      })
    );
    const opened: number[] = [];
    const open = decrypt.getMockImplementation() as (
      data: string
    ) => Promise<{ data: string }>;
    decrypt.mockImplementation(async (data: string) => {
      const answer = await open(data);
      opened.push(Number(Object.keys(JSON.parse(atob(answer.data)))[0]));
      return answer;
    });
    const result = await load();
    expect(result.status).toBe('ok');
    expect(numbers(result)).toEqual([7, 6, 5, 4, 3, 2, 1]);
    expect(most).toBe(KEY_FILE_FETCH_CONCURRENCY);
    expect(opened).toEqual([7, 6, 5, 4, 3, 2, 1]);
  });

  it("names the admins whose files didn't read, and keeps a kept file's failure apart", async () => {
    search = [publish('Admin One', 300), publish('Admin+Two', 100)];
    files['Admin One/' + ID_G] = sealed(['QaccountOne'], {
      '1': { messageKey: messageKey(1) },
    });
    files['Admin+Two/' + ID_G] = 'fail';
    const result = await load();
    expect(result).toMatchObject({
      status: 'ok',
      partial: true,
      unreadPublishers: ['Admin+Two'],
    });
    expect(result.keptUnread).toBeUndefined();
  });
});

describe('when this Hub first saw each key', () => {
  const seenOf = (result: Awaited<ReturnType<typeof load>>) =>
    Object.fromEntries(
      result.entries.map((entry) => [entry.keyNumber, entry.firstSeen])
    );

  it('gives every key of the first load one number, current and kept alike, and a key a later load brings the next', async () => {
    search = [publish('Admin One', 200), publish('Admin+Two', 100)];
    files['Admin One/' + ID_G] = sealed(['QaccountOne'], {
      '1': { messageKey: messageKey(1) },
    });
    files['Admin+Two/' + ID_G] = sealed(['QaccountOne'], {
      '1': { messageKey: messageKey(1) },
      '2': { messageKey: messageKey(2) },
    });
    expect(seenOf(await load())).toEqual({ 1: 1, 2: 1 });
    // Admin+Two stops being an admin: key 2 now comes from its kept file,
    // and Admin One's new file brings key 3, first seen now.
    admins = [{ member: 'QadminOne', primaryName: 'Admin One' }];
    search = [publish('Admin One', 300)];
    files['Admin One/' + ID_G] = sealed(['QaccountOne'], {
      '1': { messageKey: messageKey(1) },
      '3': { messageKey: messageKey(3) },
    });
    const later = await load();
    expect(later.entries.find((entry) => entry.keyNumber === 2)?.current).toBe(
      false
    );
    expect(seenOf(later)).toEqual({ 3: 2, 2: 1, 1: 1 });
    // The same keys again: the same numbers.
    expect(seenOf(await load())).toEqual({ 3: 2, 2: 1, 1: 1 });
  });

  it('remembers per account and list, by fingerprint: a key sent again under another number is still old', async () => {
    search = [publish('Admin One', 100)];
    files['Admin One/' + ID_G] = sealed(['QaccountOne'], {
      '1': { messageKey: messageKey(1) },
    });
    await load();
    search = [publish('Admin One', 200)];
    files['Admin One/' + ID_G] = sealed(['QaccountOne'], {
      '1': { messageKey: messageKey(1) },
      '2': { messageKey: messageKey(2) },
      '3': { messageKey: messageKey(1) },
    });
    expect(seenOf(await load())).toEqual({ 3: 1, 2: 2, 1: 1 });
    // Another account on this PC, and this account's admin key list, start
    // their own records.
    state.account = 'QaccountTwo';
    files['Admin One/' + ID_G] = sealed(['QaccountTwo'], {
      '2': { messageKey: messageKey(2) },
    });
    expect(seenOf(await load())).toEqual({ 2: 1 });
    expect(storage.get('group-key-seen-QaccountOne')).toEqual({
      '5:g': {
        next: 3,
        seen: expect.any(Object),
        published: expect.any(Object),
        at: expect.any(Number),
      },
    });
  });

  it('keeps for each key the earliest file of the load that first brought it, and never changes it', async () => {
    const firstFilesOf = (result: Awaited<ReturnType<typeof load>>) =>
      Object.fromEntries(
        result.entries.map((entry) => [entry.keyNumber, entry.firstPublishedAt])
      );
    // Key 1 in both files (times 100 and 200), key 2 only in the newer one.
    search = [publish('Admin One', 200), publish('Admin+Two', 100)];
    files['Admin One/' + ID_G] = sealed(['QaccountOne'], {
      '1': { messageKey: messageKey(1) },
      '2': { messageKey: messageKey(2) },
    });
    files['Admin+Two/' + ID_G] = sealed(['QaccountOne'], {
      '1': { messageKey: messageKey(1) },
    });
    expect(firstFilesOf(await load())).toEqual({ 2: 200, 1: 100 });
    // Admin One's newer file sends key 2 again and brings key 3: key 2 keeps
    // the file that first brought it.
    search = [publish('Admin One', 300), publish('Admin+Two', 100)];
    files['Admin One/' + ID_G] = sealed(['QaccountOne'], {
      '1': { messageKey: messageKey(1) },
      '2': { messageKey: messageKey(2) },
      '3': { messageKey: messageKey(3) },
    });
    expect(firstFilesOf(await load())).toEqual({ 3: 300, 2: 200, 1: 100 });
    // The same keys again: the same times.
    expect(firstFilesOf(await load())).toEqual({ 3: 300, 2: 200, 1: 100 });
    // Never a key, only fingerprints and times.
    const stored = storage.get('group-key-seen-QaccountOne') as Record<
      string,
      { published: Record<string, number> }
    >;
    expect(Object.values(stored['5:g'].published).sort()).toEqual([
      100, 200, 300,
    ]);
    expect(JSON.stringify(stored)).not.toContain(messageKey(1));
  });

  it("gives a key no first file's time when a file of the load that brought it has none, and none later", async () => {
    const firstFilesOf = (result: Awaited<ReturnType<typeof load>>) =>
      Object.fromEntries(
        result.entries.map((entry) => [entry.keyNumber, entry.firstPublishedAt])
      );
    // Admin+Two's file has no publish time in the search.
    search = [
      publish('Admin One', 200),
      { name: 'Admin+Two', identifier: ID_G },
    ];
    files['Admin One/' + ID_G] = sealed(['QaccountOne'], {
      '1': { messageKey: messageKey(1) },
    });
    files['Admin+Two/' + ID_G] = sealed(['QaccountOne'], {
      '1': { messageKey: messageKey(1) },
      '2': { messageKey: messageKey(2) },
    });
    expect(firstFilesOf(await load())).toEqual({
      2: undefined,
      1: undefined,
    });
    // A later load with known times brings key 3; keys 1 and 2 stay without.
    search = [publish('Admin One', 300), publish('Admin+Two', 250)];
    files['Admin One/' + ID_G] = sealed(['QaccountOne'], {
      '1': { messageKey: messageKey(1) },
      '3': { messageKey: messageKey(3) },
    });
    const later = await load();
    expect(firstFilesOf(later)).toEqual({ 3: 300, 2: undefined, 1: undefined });
    expect(later.entries.map((entry) => entry.firstSeen)).toEqual([2, 1, 1]);
  });

  it('records nothing for a load given up because the account changed', async () => {
    search = [publish('Admin One', 100)];
    files['Admin One/' + ID_G] = sealed(['QaccountOne'], {
      '1': { messageKey: messageKey(1) },
    });
    let current = true;
    const open = decrypt.getMockImplementation() as (
      data: string
    ) => Promise<unknown>;
    decrypt.mockImplementationOnce(async (data: string) => {
      current = false;
      return open(data);
    });
    await load('g', { isCurrent: () => current });
    expect(storage.has('group-key-seen-QaccountOne')).toBe(false);
  });
});
