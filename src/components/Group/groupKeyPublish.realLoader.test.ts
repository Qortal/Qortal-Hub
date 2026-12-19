import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The publish on the real merged-list loader: only the node (fetch), the kept
// file store (chromeStorage) and opening a file (decryptResource) are faked.
// A file opens only for an account it was sealed for, as a real one does.

const { storage, decrypt, state } = vi.hoisted(() => ({
  storage: new Map<string, unknown>(),
  decrypt: vi.fn(),
  state: { account: 'QaccountOne', failOpen: new Set<string>() },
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
vi.mock('../../background/background.ts', () => ({
  getSaveWallet: vi.fn(async () => ({ address0: state.account })),
}));

import { bytesToBase64 } from '../../../electron/src/reticulum-e2e';
import { nextGroupKeyList } from '../../encryption/encryption';
import {
  clearPendingGroupKeyPublishes,
  publishGroupKeyUpdate,
  type GroupKeyPublishRequest,
} from './groupKeyPublish';
import { loadGroupKeyUnion } from './groupKeyUnionLoader';

const GROUP = 5;
const ID = {
  g: 'symmetric-qchat-group-5',
  a: 'admins-symmetric-qchat-group-5',
};
const messageKey = (fill: number) =>
  bytesToBase64(new Uint8Array(32).fill(fill));
const keysUpTo = (highest: number, offset = 0) =>
  Object.fromEntries(
    Array.from({ length: highest }, (_, i) => [
      String(i + 1),
      { messageKey: messageKey(i + 1 + offset) },
    ])
  );
const sealed = (recipients: string[], keys: Record<string, unknown>) =>
  btoa(JSON.stringify({ recipients, keys }));

let admins: { member: string; primaryName?: string }[];
let search: Record<string, unknown>[];
let files: Record<string, string>;

beforeEach(() => {
  storage.clear();
  clearPendingGroupKeyPublishes();
  state.account = 'QaccountOne';
  state.failOpen = new Set();
  admins = [];
  search = [];
  files = {};
  decrypt.mockReset().mockImplementation(async (data: string) => {
    // A passing failure of the window's hop to the background: a plain
    // string, no typed code.
    if (state.failOpen.has(data)) throw 'Request timed out';
    const file = JSON.parse(atob(data));
    if (!file.recipients.includes(state.account))
      throw { error: 'x', message: 'x', code: 'not_in_key_file' };
    return {
      data: btoa(JSON.stringify(file.keys)),
      count: file.recipients.length,
    };
  });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      if (url.includes('/groups/members/'))
        return new Response(JSON.stringify({ members: admins }));
      if (url.includes('/arbitrary/resources/searchsimple'))
        return new Response(JSON.stringify(search));
      const path = decodeURIComponent(
        new URL(url).pathname.replace('/arbitrary/DOCUMENT_PRIVATE/', '')
      );
      const data = files[path];
      if (data === undefined) return new Response('', { status: 404 });
      return new Response(data);
    })
  );
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const setAdmins = (...names: string[]) => {
  admins = names.map((name) => ({
    member: `Q${name.replace(/\s/g, '')}`,
    primaryName: name,
  }));
};
const publishFile = (
  name: string,
  scope: 'g' | 'a',
  updated: number,
  recipients: string[],
  keys: Record<string, unknown>
) => {
  files[`${name}/${ID[scope]}`] = sealed(recipients, keys);
  search = [
    ...search.filter((item) => item.name !== name),
    { name, identifier: ID[scope], updated },
  ].sort((x, y) => Number(y.updated) - Number(x.updated));
};
const load = (scope: 'g' | 'a') =>
  loadGroupKeyUnion(GROUP, scope, { account: state.account });

const runPublish = async (scope: 'g' | 'a') => {
  const requests: GroupKeyPublishRequest[] = [];
  const notices: { kind: string; keyNumber: number }[] = [];
  const result = await publishGroupKeyUpdate(
    { groupId: GROUP, scope, account: state.account },
    {
      // No `load`: the real loader.
      publish: async (request) => {
        requests.push(request);
        // The background's own numbering.
        const next = nextGroupKeyList(request.previousData, [state.account]);
        return {
          signature: 'TX',
          groupKey: {
            keyNumber: next.keyNumber,
            fingerprint: next.fingerprint,
            memberCount: 1,
            first: next.first,
          },
        };
      },
      sendNotice: async (notice) => {
        notices.push(notice);
        return { ok: true };
      },
    }
  );
  return { result, requests, notices };
};

describe('a kept file that fails to open', () => {
  for (const scope of ['g', 'a'] as const) {
    it(`never makes a first key over the kept keys (scope ${scope})`, async () => {
      // A former admin's file with keys 1 and 2, kept by this account.
      setAdmins('Admin One', 'Ex Admin');
      publishFile('Ex Admin', scope, 100, ['QaccountOne'], keysUpTo(2));
      expect((await load(scope)).entries).toHaveLength(2);
      // Ex Admin is gone; no current admin has a file.
      setAdmins('Admin One');
      search = [];
      // The kept file fails to open this time.
      state.failOpen.add(files[`Ex Admin/${ID[scope]}`]);
      const union = await load(scope);
      expect(union).toMatchObject({ status: 'network', keptUnread: true });
      const { result, requests, notices } = await runPublish(scope);
      expect(result).toEqual({ ok: false, code: 'check_failed' });
      expect(requests).toHaveLength(0);
      expect(notices).toHaveLength(0);
      // Once it opens again, the new key goes on top of the kept keys.
      state.failOpen.clear();
      const later = await runPublish(scope);
      expect(later.result).toMatchObject({ ok: true, keyNumber: 3 });
      expect(Object.keys(later.requests[0].previousData ?? {})).toEqual([
        '1',
        '2',
      ]);
    });
  }

  it("doesn't number a new key over a kept key it couldn't read (a current file present)", async () => {
    setAdmins('Admin One', 'Ex Admin');
    publishFile('Ex Admin', 'g', 200, ['QaccountOne'], keysUpTo(2));
    publishFile('Admin One', 'g', 100, ['QaccountOne'], keysUpTo(1));
    expect((await load('g')).entries.map((e) => e.keyNumber)).toEqual([2, 1]);
    setAdmins('Admin One');
    search = search.filter((item) => item.name === 'Admin One');
    state.failOpen.add(files[`Ex Admin/${ID.g}`]);
    const { result, requests } = await runPublish('g');
    expect(result).toEqual({ ok: false, code: 'check_failed' });
    expect(requests).toHaveLength(0);
  });
});

describe("a current admin's older file that can't be read", () => {
  // Fourteen current admins, each having updated the key in turn: every file
  // holds every earlier key (as on a large group).
  const fourteen = () => {
    const names = Array.from({ length: 14 }, (_, i) => `Admin ${i + 1}`);
    setAdmins(...names);
    names.forEach((name, i) =>
      publishFile(name, 'g', 100 + i, ['QaccountOne'], keysUpTo(i + 1))
    );
    return names;
  };

  it('adds the key on what opened, above the highest known, and says whose file it lacks', async () => {
    fourteen();
    // The oldest file isn't served now.
    delete files[`Admin 1/${ID.g}`];
    const union = await load('g');
    expect(union).toMatchObject({
      status: 'ok',
      partial: true,
      unreadPublishers: ['Admin 1'],
    });
    const { result, requests, notices } = await runPublish('g');
    expect(result).toMatchObject({
      ok: true,
      keyNumber: 15,
      unreadPublishers: ['Admin 1'],
    });
    // Every key the newest file holds is carried as it is.
    expect(Object.keys(requests[0].previousData ?? {})).toHaveLength(14);
    expect(requests[0].legacyNoticeKeys).toEqual(keysUpTo(14));
    expect(notices).toEqual([expect.objectContaining({ kind: 'n' })]);
  });

  it('reads it again first, and carries its keys when it comes', async () => {
    fourteen();
    // A fork only the oldest file holds, at a number of its own.
    files[`Admin 1/${ID.g}`] = sealed(['QaccountOne'], {
      ...keysUpTo(1),
      '40': { messageKey: messageKey(99) },
    });
    let served = 0;
    const realFetch = fetch;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        // Not served on the first try only.
        if (url.includes(encodeURIComponent('Admin 1') + '/') && served++ === 0)
          return new Response('', { status: 404 });
        return realFetch(url);
      })
    );
    const { result, requests } = await runPublish('g');
    expect(result).toMatchObject({ ok: true, keyNumber: 41 });
    expect(result).not.toHaveProperty('unreadPublishers');
    expect(requests[0].previousData?.['40']).toEqual({
      messageKey: messageKey(99),
    });
  });

  it("still publishes nothing when the newest current admin's file can't be read", async () => {
    fourteen();
    delete files[`Admin 14/${ID.g}`];
    const { result, requests } = await runPublish('g');
    expect(result).toEqual({ ok: false, code: 'check_failed' });
    expect(requests).toHaveLength(0);
  });
});

describe("the newest current admin's file doesn't hold this admin, a newer kept file does", () => {
  for (const scope of ['g', 'a'] as const) {
    it(`adds a key carrying every key this admin holds (scope ${scope})`, async () => {
      state.account = 'QadminC';
      // B's file (older) wasn't sealed for C; A's newer one was, with keys 1-9.
      setAdmins('Admin A', 'Admin B', 'Admin C');
      publishFile('Admin B', scope, 100, ['QadminB'], keysUpTo(3));
      publishFile('Admin A', scope, 200, ['QadminA', 'QadminC'], keysUpTo(9));
      expect((await load(scope)).status).toBe('ok');
      // A is demoted: the search finds B's file only.
      setAdmins('Admin B', 'Admin C');
      search = search.filter((item) => item.name === 'Admin B');
      const union = await load(scope);
      expect(union).toMatchObject({
        status: 'not_in_file',
        newerKeptFile: true,
      });
      const { result, requests, notices } = await runPublish(scope);
      expect(result).toMatchObject({ ok: true, keyNumber: 10, first: false });
      expect(Object.keys(requests[0].previousData ?? {}).sort()).toEqual(
        Object.keys(keysUpTo(9)).sort()
      );
      expect(requests[0].legacyNoticeKeys).toBeNull();
      expect(notices).toEqual([expect.objectContaining({ kind: 'n' })]);
    });
  }

  it('asks another admin when no newer kept file holds the keys', async () => {
    state.account = 'QadminC';
    setAdmins('Admin B', 'Admin C');
    publishFile('Admin B', 'g', 100, ['QadminB'], keysUpTo(3));
    expect(await load('g')).toMatchObject({ status: 'not_in_file' });
    expect((await load('g')).newerKeptFile).toBeUndefined();
    const { result, requests } = await runPublish('g');
    expect(result).toEqual({ ok: false, code: 'not_covered' });
    expect(requests).toHaveLength(0);
  });

  it("asks another admin when the file that doesn't hold it is the newer one", async () => {
    state.account = 'QadminC';
    setAdmins('Admin A', 'Admin B', 'Admin C');
    publishFile('Admin A', 'g', 100, ['QadminA', 'QadminC'], keysUpTo(9));
    expect((await load('g')).status).toBe('ok');
    // B published later, from an older Hub, without C; A is demoted.
    publishFile('Admin B', 'g', 300, ['QadminB'], keysUpTo(3));
    setAdmins('Admin B', 'Admin C');
    search = search.filter((item) => item.name === 'Admin B');
    expect(await load('g')).toMatchObject({ status: 'not_in_file' });
    expect((await load('g')).newerKeptFile).toBeUndefined();
    const { result } = await runPublish('g');
    expect(result).toEqual({ ok: false, code: 'not_covered' });
  });
});

describe('a group this PC records as encrypting, with no key file', () => {
  const recorded = () => {
    const getE2eGroups = vi.fn(async () => ({
      success: true,
      groupIds: [GROUP],
    }));
    (window as unknown as { reticulumChat?: unknown }).reticulumChat = {
      getE2eGroups,
      isEnabled: async () => true,
    };
    return getE2eGroups;
  };
  afterEach(() => {
    delete (window as unknown as { reticulumChat?: unknown }).reticulumChat;
  });

  it("makes the group's first key when every search found nothing", async () => {
    recorded();
    setAdmins('Admin One');
    expect(await load('g')).toMatchObject({ status: 'no_file', entries: [] });
    const { result, requests, notices } = await runPublish('g');
    expect(result).toMatchObject({ ok: true, first: true, keyNumber: 1 });
    expect(requests[0].previousData).toBeNull();
    expect(notices).toEqual([expect.objectContaining({ kind: 'f' })]);
  });

  it.each([
    ['the admin list', '/groups/members/'],
    ['the search', '/arbitrary/resources/searchsimple'],
  ])("makes none when %s doesn't answer", async (_name, failing) => {
    recorded();
    setAdmins('Admin One');
    const realFetch = fetch;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        url.includes(failing)
          ? new Response('', { status: 500 })
          : realFetch(url)
      )
    );
    const { result, requests, notices } = await runPublish('g');
    expect(result).toEqual({ ok: false, code: 'check_failed' });
    expect(requests).toHaveLength(0);
    expect(notices).toHaveLength(0);
  });
});
