import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The loader with the real key list load, and the node mocked as in
// groupKeyUnionLoader.test.ts: the states it shows when kept key files and
// the files on QDN tell different things.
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

import { bytesToBase64 } from '../../../electron/src/reticulum-e2e';
import { loadGroupKeyUnion } from './groupKeyUnionLoader';
import { GroupE2eKeyLoader, type GroupKeyStates } from './groupE2eKeyLoader';

const GROUP = 5;
const ID_G = 'symmetric-qchat-group-5';
const messageKey = (fill: number) =>
  bytesToBase64(new Uint8Array(32).fill(fill));
const sealed = (recipients: string[], keys: Record<string, unknown>) =>
  btoa(JSON.stringify({ recipients, keys }));

let admins: { member: string; primaryName?: string }[] | 'fail';
let search: Record<string, unknown>[];
let files: Record<string, string>;
let loader: GroupE2eKeyLoader | null = null;
let states: GroupKeyStates;
let handed: number[];
// One load per run (one list): a run is done once its load is and what it
// does with the list (its states, the keys handed to main) has run.
let loadsDone: number;

const publish = (name: string, updated: number) => ({
  name,
  identifier: ID_G,
  updated,
});

const makeLoader = () => {
  loader = new GroupE2eKeyLoader({
    account: state.account,
    load: async (...args) => {
      try {
        return await loadGroupKeyUnion(...args);
      } finally {
        loadsDone++;
      }
    },
    sendKeys: async ({ group }) => {
      handed.push(group.length);
      return { ok: true };
    },
    // The group encrypts: this PC records it.
    getMarked: async () => ({ ok: true, groupIds: [GROUP] }),
    mark: async () => true,
    onStates: (next) => {
      states = next;
    },
    random: () => 0,
  });
  return loader;
};

const runs = async (count: number) => {
  await vi.waitFor(() => expect(loadsDone).toBe(count), { timeout: 60_000 });
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
};

beforeEach(() => {
  storage.clear();
  files = {};
  search = [];
  states = {};
  handed = [];
  loadsDone = 0;
  admins = [{ member: 'QadminOne', primaryName: 'Admin One' }];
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
      if (url.includes('/groups/members/')) {
        if (admins === 'fail') return new Response('', { status: 500 });
        return new Response(JSON.stringify({ members: admins }));
      }
      if (url.includes('/arbitrary/resources/searchsimple'))
        return new Response(JSON.stringify(search));
      const path = decodeURIComponent(
        new URL(url).pathname.replace('/arbitrary/DOCUMENT_PRIVATE/', '')
      );
      const data = files[path];
      return data === undefined
        ? new Response('', { status: 404 })
        : new Response(data);
    })
  );
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
  loader?.dispose();
  loader = null;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('the group key loader with kept key files', () => {
  it("keeps 'covered' after a failed reload when a former admin's kept file is the newest", async () => {
    // Admin+Two published the newest file (keys 1 and 2).
    admins = [
      { member: 'QadminOne', primaryName: 'Admin One' },
      { member: 'QadminTwo', primaryName: 'Admin+Two' },
    ];
    search = [publish('Admin+Two', 300), publish('Admin One', 200)];
    files['Admin+Two/' + ID_G] = sealed(['QaccountOne'], {
      '1': { messageKey: messageKey(1) },
      '2': { messageKey: messageKey(2) },
    });
    files['Admin One/' + ID_G] = sealed(['QaccountOne'], {
      '1': { messageKey: messageKey(1) },
    });
    makeLoader().setGroups([{ groupId: GROUP, isAdmin: false }]);
    await runs(1);
    expect(states['5'].g?.state).toBe('covered');

    // Admin+Two is no longer an admin; its file is kept here.
    admins = [{ member: 'QadminOne', primaryName: 'Admin One' }];
    search = [publish('Admin One', 200)];
    loader?.reload(GROUP);
    await runs(2);
    expect(states['5'].g).toMatchObject({ state: 'covered', keyNumber: 2 });

    // Core doesn't answer the admin list once; no key file was published
    // since the last load.
    admins = 'fail';
    loader?.reload(GROUP);
    await runs(3);
    expect(states['5'].g?.state).toBe('covered');
  });

  it("after an unlock, a list whose file doesn't download again isn't covered", async () => {
    // The account's kept files already fill its 1 MiB with other groups'
    // files, so this group's file isn't kept.
    const other = (groupId: number) => [
      {
        publisher: 'Admin One',
        identifier: `symmetric-qchat-group-${groupId}`,
        publishedAt: 50,
        data: 'B'.repeat(262_000),
      },
    ];
    storage.set('group-key-files-QaccountOne', {
      '11:g': other(11),
      '12:g': other(12),
      '13:g': other(13),
      '14:g': other(14),
    });
    search = [publish('Admin One', 100)];
    files['Admin One/' + ID_G] = sealed(['QaccountOne'], {
      '1': { messageKey: messageKey(1) },
    });
    makeLoader().setGroups([{ groupId: GROUP, isAdmin: false }]);
    await runs(1);
    expect(states['5'].g?.state).toBe('covered');
    expect(
      (storage.get('group-key-files-QaccountOne') as Record<string, unknown>)[
        '5:g'
      ]
    ).toBeUndefined();

    // Hub locks (every key is dropped) and unlocks; the first download after
    // the unlock fails.
    loader?.setLocked(true);
    expect(states['5'].g?.state).toBe('loading');
    delete files['Admin One/' + ID_G];
    const handedBeforeUnlock = handed.length;
    loader?.setLocked(false);
    await runs(2);

    expect(handed.length - handedBeforeUnlock).toBe(0);
    expect(states['5'].g).toMatchObject({
      state: 'error',
      errorReason: 'network',
    });
  });
});
