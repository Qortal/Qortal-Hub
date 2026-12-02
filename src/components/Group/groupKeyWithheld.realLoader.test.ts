import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// How a current admin's new key ends a former admin's kept key's wait, on the
// real code: the merged-list loader (loadGroupKeyUnion) with
// its kept-file store, the group key loader (GroupE2eKeyLoader) and its
// sending-key registry, the publish (publishGroupKeyUpdate with the
// background's numbering), and the keys handed to main (main opening each
// event with the key its envelope names, two keys under one number
// included, is in electron/src/reticulum-chat-e2e-keys.test.ts). Only the
// node (fetch), the browser storage (chromeStorage) and opening a key file
// (decryptResource) are faked. A file opens only for an account it was
// sealed for, as a real one does.

const { storage, decrypt, opener } = vi.hoisted(() => ({
  storage: new Map<string, unknown>(),
  decrypt: vi.fn(),
  // The account whose window opens a file (each Hub opens with its own key).
  opener: { account: 'Qmember' },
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
  getSaveWallet: vi.fn(async () => ({ address0: opener.account })),
}));

import {
  bytesToBase64,
  keyFingerprint,
} from '../../../electron/src/reticulum-e2e';
import { nextGroupKeyList } from '../../encryption/encryption';
import {
  dropGroupSendingKeys,
  getGroupSendingKey,
} from '../../lib/reticulum/e2eGroupKeys';
import type { E2eGroupKeyForMain } from '../../lib/reticulum/e2eKeysBridge';
import { GroupE2eKeyLoader, type GroupKeyStates } from './groupE2eKeyLoader';
import {
  clearPendingGroupKeyPublishes,
  publishGroupKeyUpdate,
} from './groupKeyPublish';
import { chatSendingKey, sendingEntry } from './groupKeyUnion';
import { SEEN_GROUP_KEYS_MAX_CHARS } from './groupKeySeenStore';
import { loadGroupKeyUnion } from './groupKeyUnionLoader';

const GROUP = 5;
const ID = 'symmetric-qchat-group-5';
const MEMBER = 'Qmember';
const ADDRESS: Record<string, string> = {
  Oscar: 'Qoscar',
  'Ex Admin': 'QexAdmin',
  Bob: 'Qbob',
  Dave: 'Qdave',
  Zed: 'Qzed',
  Carol: 'Qcarol',
};
/** Every member and admin of the group. */
const ALL = [MEMBER, ...Object.values(ADDRESS)];

const keyBytes = (fill: number) => new Uint8Array(32).fill(fill);
const messageKey = (fill: number) => bytesToBase64(keyBytes(fill));
const fp = (fill: number) => keyFingerprint(keyBytes(fill));
/** Keys 1..highest, each its own number's fill. */
const keysUpTo = (highest: number) =>
  Object.fromEntries(
    Array.from({ length: highest }, (_, i) => [
      String(i + 1),
      { messageKey: messageKey(i + 1) },
    ])
  );
/** Keys under the numbers given, each with its own fill. */
const keysOf = (pairs: Record<number, number>) =>
  Object.fromEntries(
    Object.entries(pairs).map(([number, fill]) => [
      number,
      { messageKey: messageKey(fill) },
    ])
  );
const sealed = (recipients: string[], keys: Record<string, unknown>) =>
  btoa(JSON.stringify({ recipients, keys }));

let admins: { member: string; primaryName: string }[];
let search: Record<string, unknown>[];
let files: Record<string, string>;
/** The member's keys last handed to main. */
let handedOver: E2eGroupKeyForMain[];
let states: GroupKeyStates;
let loadsDone = 0;
/** How many times the member's Hub handed its list to main. */
let handOvers = 0;
/** A Core read that fails: the admin list or the key file search. */
let failing: 'admins' | 'search' | null = null;
/** The groups Core lists the member in (null: Core doesn't answer). */
let memberGroups: number[] | null = null;
const loaders: GroupE2eKeyLoader[] = [];

beforeEach(() => {
  storage.clear();
  clearPendingGroupKeyPublishes();
  openAs(MEMBER);
  loadsDone = 0;
  handOvers = 0;
  failing = null;
  memberGroups = null;
  admins = [];
  search = [];
  files = {};
  states = {};
  handedOver = [];
  decrypt.mockReset().mockImplementation(async (data: string) => {
    const file = JSON.parse(atob(data));
    if (!file.recipients.includes(opener.account))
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
        return failing === 'admins'
          ? new Response('busy', { status: 503 })
          : new Response(JSON.stringify({ members: admins }));
      if (url.includes('/groups/member/'))
        return memberGroups === null
          ? new Response('busy', { status: 503 })
          : new Response(
              JSON.stringify(memberGroups.map((groupId) => ({ groupId })))
            );
      if (url.includes('/arbitrary/resources/searchsimple'))
        return failing === 'search'
          ? new Response('busy', { status: 500 })
          : new Response(JSON.stringify(search));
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
  for (const loader of loaders.splice(0)) loader.dispose();
  dropGroupSendingKeys();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const openAs = (account: string) => {
  opener.account = account;
};

const setAdmins = (...names: string[]) => {
  admins = names.map((name) => ({ member: ADDRESS[name], primaryName: name }));
};
const publishFile = (
  name: string,
  updated: number,
  recipients: string[],
  keys: Record<string, unknown>
) => {
  files[`${name}/${ID}`] = sealed(recipients, keys);
  search = [
    ...search.filter((item) => item.name !== name),
    { name, identifier: ID, updated },
  ].sort((x, y) => Number(y.updated) - Number(x.updated));
};

/**
 * A current admin's Hub publishes a key update through the real publish (its
 * own merged list, read now; the background's numbering), as `name` at
 * `updated`, sealed for `recipients`.
 */
const adminPublishes = async (
  name: string,
  updated: number,
  recipients: string[]
) => {
  const account = ADDRESS[name];
  openAs(account);
  try {
    return await publishGroupKeyUpdate(
      { groupId: GROUP, scope: 'g', account },
      {
        publish: async (request) => {
          const next = nextGroupKeyList(request.previousData, recipients);
          publishFile(name, updated, recipients, next.keys);
          return {
            signature: 'TX',
            groupKey: {
              keyNumber: next.keyNumber,
              fingerprint: next.fingerprint,
              memberCount: recipients.length,
              first: next.first,
            },
          };
        },
        sendNotice: async () => ({ ok: true }),
      }
    );
  } finally {
    openAs(MEMBER);
  }
};

/** The member's Hub: the real key loader, its hand-overs to main recorded. */
const memberHub = async () => {
  openAs(MEMBER);
  const loader = new GroupE2eKeyLoader({
    account: MEMBER,
    load: async (...args) => {
      try {
        return await loadGroupKeyUnion(...args);
      } finally {
        loadsDone++;
      }
    },
    sendKeys: async ({ group }) => {
      handedOver = group;
      handOvers++;
      return { ok: true };
    },
    getMarked: async () => ({ ok: true, groupIds: [GROUP] }),
    mark: async () => true,
    onStates: (next) => {
      states = next;
    },
  });
  loaders.push(loader);
  loader.setGroups([{ groupId: GROUP, isAdmin: false }]);
  await vi.waitFor(() => expect(states['5']?.g?.state).toBe('covered'));
  return loader;
};
/** Loads the member's list again and lets the loader act on it. */
const loadedAgain = async (loader: GroupE2eKeyLoader) => {
  const before = loadsDone;
  loader.reload(GROUP, 'g');
  await vi.waitFor(() => expect(loadsDone).toBeGreaterThan(before));
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
};
const sendingKey = () =>
  getGroupSendingKey({ account: MEMBER, groupId: GROUP, scope: 'g' });

/** The key main got with this number and fingerprint, as handed over. */
const handed = (keyNumber: number, fingerprint: string) =>
  handedOver.find(
    (item) => item.keyNumber === keyNumber && item.fingerprint === fingerprint
  );

/**
 * Oscar's file (time 100) holds keys 1..`below`; the former admin's (time
 * 200, sealed for this member and itself only) holds them and its own key
 * 10. The member's Hub loads while both are admins, keeps the former
 * admin's file, and the former admin is then demoted.
 */
const formerAdminsKeyAboveOscars = async (below: number, exKeys = {}) => {
  setAdmins('Oscar', 'Ex Admin', 'Bob', 'Dave');
  publishFile(
    'Oscar',
    100,
    [MEMBER, 'Qoscar', 'QexAdmin', 'Qbob', 'Qdave'],
    keysUpTo(below)
  );
  publishFile('Ex Admin', 200, [MEMBER, 'QexAdmin'], {
    ...keysUpTo(below),
    '10': { messageKey: messageKey(100) },
    ...exKeys,
  });
  const loader = await memberHub();
  // While the former admin was an admin, its key 10 sealed.
  expect(sendingKey()).toMatchObject({ keyNumber: 10, fingerprint: fp(100) });
  setAdmins('Oscar', 'Bob', 'Dave');
  await loadedAgain(loader);
  expect(states['5'].g).toMatchObject({
    state: 'covered',
    keyNumber: 10,
    currentKeyNumber: below,
    sendingKeyWithheld: 'newest_key_not_current',
  });
  expect(sendingKey()).toBeNull();
  return loader;
};

describe("an admin whose Hub never kept the former admin's file makes a new key", () => {
  it('numbered below the kept key: the wait ends, the new key seals, and main gets it with the kept key', async () => {
    const loader = await formerAdminsKeyAboveOscars(4);
    // Bob's Hub never kept the former admin's file: it numbers above 4.
    const published = await adminPublishes('Bob', 300, [
      MEMBER,
      'Qoscar',
      'Qbob',
    ]);
    expect(published).toMatchObject({ ok: true, keyNumber: 5 });
    await loadedAgain(loader);
    expect(states['5'].g).not.toHaveProperty('sendingKeyWithheld');
    expect(states['5'].g).toMatchObject({ keyNumber: 10, currentKeyNumber: 5 });
    const key = sendingKey();
    expect(key).toMatchObject({
      keyNumber: 5,
      fingerprint: published.ok ? published.fingerprint : '',
    });
    // Main gets the key that seals (the same key), and still the former
    // admin's key 10 for what that key sealed.
    expect(handed(5, key!.fingerprint)?.key).toBe(bytesToBase64(key!.key));
    expect(handed(10, fp(100))?.key).toBe(messageKey(100));
    key!.key.fill(0);
  });

  it('numbered like the kept key (a different key): both stay held, the new one seals, and main gets both', async () => {
    const loader = await formerAdminsKeyAboveOscars(9);
    const published = await adminPublishes('Bob', 300, [
      MEMBER,
      'Qoscar',
      'Qbob',
    ]);
    // Bob's Hub knows 1..9: its new key is number 10 too.
    expect(published).toMatchObject({ ok: true, keyNumber: 10 });
    const bobsFingerprint = published.ok ? published.fingerprint : '';
    expect(bobsFingerprint).not.toBe(fp(100));
    const bobsKey: string = JSON.parse(atob(files[`Bob/${ID}`])).keys['10']
      .messageKey;
    // Before this Hub loads Bob's file, main holds only the former admin's
    // key 10.
    expect(handed(10, bobsFingerprint)).toBeUndefined();
    expect(handed(10, fp(100))).toBeDefined();

    await loadedAgain(loader);
    expect(states['5'].g).not.toHaveProperty('sendingKeyWithheld');
    const key = sendingKey();
    expect(key).toMatchObject({ keyNumber: 10, fingerprint: bobsFingerprint });
    // Main gets both keys numbered 10 in one hand-over, and opens each event
    // with the key its envelope names (reticulum-chat-e2e-keys.test.ts).
    expect(handed(10, bobsFingerprint)?.key).toBe(bobsKey);
    expect(bytesToBase64(key!.key)).toBe(bobsKey);
    expect(handed(10, fp(100))?.key).toBe(messageKey(100));
    key!.key.fill(0);
  });
});

describe('what never ends the wait', () => {
  it("a current admin sending one of the former admin's keys again, in a newer file", async () => {
    // The former admin's file also holds its key 7.
    const loader = await formerAdminsKeyAboveOscars(4, {
      '7': { messageKey: messageKey(70) },
    });
    publishFile('Dave', 300, [MEMBER, 'Qdave'], {
      ...keysUpTo(4),
      '7': { messageKey: messageKey(70) },
    });
    await loadedAgain(loader);
    expect(states['5'].g).toMatchObject({
      currentKeyNumber: 7,
      sendingKeyWithheld: 'newest_key_not_current',
    });
    expect(sendingKey()).toBeNull();
  });

  it("a new key in a current admin's file older than the former admin's", async () => {
    const loader = await formerAdminsKeyAboveOscars(4);
    publishFile('Bob', 150, [MEMBER, 'Qbob'], {
      ...keysUpTo(4),
      '5': { messageKey: messageKey(55) },
    });
    await loadedAgain(loader);
    expect(states['5'].g).toMatchObject({
      currentKeyNumber: 5,
      sendingKeyWithheld: 'newest_key_not_current',
    });
    expect(sendingKey()).toBeNull();
  });

  it('a new key in a file of the same time', async () => {
    const loader = await formerAdminsKeyAboveOscars(4);
    publishFile('Bob', 200, [MEMBER, 'Qbob'], {
      ...keysUpTo(4),
      '5': { messageKey: messageKey(55) },
    });
    await loadedAgain(loader);
    expect(states['5'].g?.sendingKeyWithheld).toBe('newest_key_not_current');
    expect(sendingKey()).toBeNull();
  });
});

describe('a newer kept file after the new key', () => {
  it('brings the wait back: no key seals, neither the kept one nor the lower one', async () => {
    const loader = await formerAdminsKeyAboveOscars(4);
    await adminPublishes('Bob', 300, [MEMBER, 'Qoscar', 'Qbob', 'QexAdmin']);
    await loadedAgain(loader);
    expect(sendingKey()?.keyNumber).toBe(5);
    // The former admin is an admin again and publishes a newer file (its
    // key 11, every earlier key carried); this Hub keeps that version.
    setAdmins('Oscar', 'Ex Admin', 'Bob', 'Dave');
    publishFile('Ex Admin', 400, [MEMBER, 'QexAdmin'], {
      ...keysUpTo(4),
      '5': JSON.parse(atob(files[`Bob/${ID}`])).keys['5'],
      '10': { messageKey: messageKey(100) },
      '11': { messageKey: messageKey(110) },
    });
    await loadedAgain(loader);
    expect(sendingKey()).toMatchObject({ keyNumber: 11, fingerprint: fp(110) });
    // Demoted again: the kept file is now the one of time 400, newer than
    // Bob's key, and it holds that key too.
    setAdmins('Oscar', 'Bob', 'Dave');
    await loadedAgain(loader);
    expect(states['5'].g).toMatchObject({
      keyNumber: 11,
      currentKeyNumber: 5,
      sendingKeyWithheld: 'newest_key_not_current',
    });
    expect(sendingKey()).toBeNull();
  });
});

describe('withholding kept files', () => {
  it("a later former admin's file with a lower top key keeps the wait: the key its new key replaced never seals", async () => {
    setAdmins('Oscar', 'Ex Admin', 'Zed', 'Bob');
    publishFile('Oscar', 100, ALL, keysUpTo(4));
    publishFile('Ex Admin', 200, [MEMBER, 'QexAdmin'], {
      ...keysUpTo(4),
      '10': { messageKey: messageKey(100) },
    });
    const loader = await memberHub();
    expect(sendingKey()?.keyNumber).toBe(10);
    setAdmins('Oscar', 'Zed', 'Bob');
    await loadedAgain(loader);
    expect(sendingKey()).toBeNull();
    // Bob (no kept file) makes key 5; Zed, who opens Bob's file, makes 6.
    const bob = await adminPublishes('Bob', 300, [
      MEMBER,
      'Qoscar',
      'Qbob',
      'Qzed',
    ]);
    expect(bob).toMatchObject({ ok: true, keyNumber: 5 });
    await loadedAgain(loader);
    expect(sendingKey()?.keyNumber).toBe(5);
    const zed = await adminPublishes('Zed', 400, [MEMBER, 'Qzed']);
    expect(zed).toMatchObject({ ok: true, keyNumber: 6 });
    await loadedAgain(loader);
    expect(sendingKey()?.keyNumber).toBe(6);
    // Zed is demoted too: its key 6 (time 400) replaced Bob's 5 (300), and
    // its file holds 5.
    setAdmins('Oscar', 'Bob');
    await loadedAgain(loader);
    expect(states['5'].g).toMatchObject({
      keyNumber: 10,
      currentKeyNumber: 5,
      sendingKeyWithheld: 'newest_key_not_current',
    });
    expect(sendingKey()).toBeNull();
  });

  it('a key sent again from an older withholding file, not the latest, ends nothing', async () => {
    setAdmins('Oscar', 'Ex Admin', 'Zed', 'Dave');
    publishFile('Oscar', 100, ALL, keysUpTo(4));
    publishFile('Ex Admin', 200, [MEMBER, 'QexAdmin'], {
      ...keysUpTo(4),
      ...keysOf({ 7: 70, 10: 100 }),
    });
    publishFile('Zed', 400, [MEMBER, 'Qzed'], {
      ...keysUpTo(4),
      ...keysOf({ 9: 90 }),
    });
    const loader = await memberHub();
    setAdmins('Oscar', 'Dave');
    // Dave sends the former admin's key 7 again, in a file newer than both.
    publishFile('Dave', 500, [MEMBER, 'Qdave'], {
      ...keysUpTo(4),
      ...keysOf({ 7: 70 }),
    });
    await loadedAgain(loader);
    expect(states['5'].g).toMatchObject({
      currentKeyNumber: 7,
      sendingKeyWithheld: 'newest_key_not_current',
    });
    expect(sendingKey()).toBeNull();
  });

  it("a current key that a newer kept file also holds (not above) counts by the current admin's file time", async () => {
    setAdmins('Oscar', 'Ex Admin', 'Zed');
    publishFile('Oscar', 100, ALL, keysUpTo(5));
    publishFile('Ex Admin', 200, [MEMBER, 'QexAdmin'], {
      ...keysUpTo(4),
      ...keysOf({ 10: 100 }),
    });
    publishFile('Zed', 300, [MEMBER, 'Qzed'], keysUpTo(5));
    const loader = await memberHub();
    expect(sendingKey()?.keyNumber).toBe(10);
    setAdmins('Oscar');
    await loadedAgain(loader);
    // Oscar's key 5 (time 100) is older than the kept key 10 (200); Zed's
    // later copy of it is kept, not a current admin's.
    expect(states['5'].g).toMatchObject({
      keyNumber: 10,
      currentKeyNumber: 5,
      sendingKeyWithheld: 'newest_key_not_current',
    });
    expect(sendingKey()).toBeNull();
  });

  it("two new keys under one number end it: the newest file's seals, the key the state names", async () => {
    setAdmins('Oscar', 'Ex Admin', 'Bob', 'Carol');
    publishFile('Oscar', 100, ALL, keysUpTo(4));
    publishFile('Ex Admin', 200, [MEMBER, 'QexAdmin'], {
      ...keysUpTo(4),
      ...keysOf({ 10: 100 }),
    });
    const loader = await memberHub();
    setAdmins('Oscar', 'Bob', 'Carol');
    publishFile('Bob', 300, [MEMBER, 'Qbob'], {
      ...keysUpTo(4),
      ...keysOf({ 5: 51 }),
    });
    publishFile('Carol', 310, [MEMBER, 'Qcarol'], {
      ...keysUpTo(4),
      ...keysOf({ 5: 52 }),
    });
    await loadedAgain(loader);
    expect(states['5'].g).not.toHaveProperty('sendingKeyWithheld');
    expect(states['5'].g?.currentFingerprint).toBe(fp(52));
    expect(sendingKey()).toMatchObject({ keyNumber: 5, fingerprint: fp(52) });
  });
});

describe("a current admin's file holding the kept file's top key", () => {
  it('makes that key current: it seals, as before', async () => {
    const loader = await formerAdminsKeyAboveOscars(4);
    // Dave's file holds the former admin's keys (no new key), as a 3.0.x
    // admin's re-encrypt of the then newest file does.
    publishFile('Dave', 300, [MEMBER, 'Qdave'], {
      ...keysUpTo(4),
      '10': { messageKey: messageKey(100) },
    });
    await loadedAgain(loader);
    expect(states['5'].g).not.toHaveProperty('sendingKeyWithheld');
    expect(sendingKey()).toMatchObject({ keyNumber: 10, fingerprint: fp(100) });
  });
});

describe('only a key this Hub first saw after the kept key ends the wait', () => {
  it("a key the former admin's file lacks, known here before that file, sent again in a newer file, ends nothing; a new key does", async () => {
    setAdmins('Oscar', 'Ex Admin', 'Bob', 'Dave');
    // Qrex holds Oscar's keys; the former admin's key 10 left him out.
    publishFile(
      'Oscar',
      100,
      [MEMBER, 'Qoscar', 'QexAdmin', 'Qbob', 'Qdave', 'Qrex'],
      keysUpTo(5)
    );
    publishFile(
      'Ex Admin',
      200,
      [MEMBER, 'QexAdmin', 'Qbob', 'Qoscar', 'Qdave'],
      keysOf({ 10: 100 })
    );
    const loader = await memberHub();
    expect(sendingKey()).toMatchObject({ keyNumber: 10, fingerprint: fp(100) });
    setAdmins('Oscar', 'Bob', 'Dave');
    await loadedAgain(loader);
    expect(states['5'].g?.sendingKeyWithheld).toBe('newest_key_not_current');
    // A 3.0.x admin's re-encrypt of Oscar's file: keys 1-5 again, newer.
    publishFile(
      'Bob',
      300,
      [MEMBER, 'Qoscar', 'Qbob', 'Qdave', 'QexAdmin'],
      keysUpTo(5)
    );
    await loadedAgain(loader);
    expect(states['5'].g).toMatchObject({
      currentKeyNumber: 5,
      sendingKeyWithheld: 'newest_key_not_current',
    });
    expect(sendingKey()).toBeNull();
    // A current admin's new key ends it.
    const dave = await adminPublishes('Dave', 400, [
      MEMBER,
      'Qoscar',
      'Qbob',
      'Qdave',
    ]);
    expect(dave).toMatchObject({ ok: true, keyNumber: 6 });
    await loadedAgain(loader);
    expect(states['5'].g).not.toHaveProperty('sendingKeyWithheld');
    expect(sendingKey()).toMatchObject({
      keyNumber: 6,
      fingerprint: dave.ok ? dave.fingerprint : '',
    });
  });

  it("admin churn: an older file sent again after a former admin's own keys ends nothing", async () => {
    setAdmins('Oscar', 'Bob');
    publishFile('Oscar', 100, [MEMBER, 'Qoscar', 'Qbob', 'Qrex'], keysUpTo(2));
    const loader = await memberHub();
    expect(sendingKey()).toMatchObject({ keyNumber: 2, fingerprint: fp(2) });
    // Oscar demoted; Ex Admin, who never had Oscar's file, makes a first key
    // and two more (the second leaves Qrex out).
    setAdmins('Ex Admin', 'Bob');
    await loadedAgain(loader);
    expect(
      await adminPublishes('Ex Admin', 150, [
        MEMBER,
        'QexAdmin',
        'Qbob',
        'Qrex',
      ])
    ).toMatchObject({ ok: true, keyNumber: 1 });
    await loadedAgain(loader);
    expect(
      await adminPublishes('Ex Admin', 200, [MEMBER, 'QexAdmin', 'Qbob'])
    ).toMatchObject({ ok: true, keyNumber: 2 });
    const third = await adminPublishes('Ex Admin', 250, [
      MEMBER,
      'QexAdmin',
      'Qbob',
    ]);
    expect(third).toMatchObject({ ok: true, keyNumber: 3 });
    await loadedAgain(loader);
    expect(sendingKey()?.fingerprint).toBe(third.ok ? third.fingerprint : '');
    // Oscar is back, Ex Admin demoted; a 3.0.x re-encrypt of Oscar's file.
    setAdmins('Oscar', 'Bob');
    await loadedAgain(loader);
    expect(states['5'].g?.sendingKeyWithheld).toBe('newest_key_not_current');
    publishFile('Bob', 300, [MEMBER, 'Qoscar', 'Qbob', 'Qnew'], keysUpTo(2));
    await loadedAgain(loader);
    expect(states['5'].g?.sendingKeyWithheld).toBe('newest_key_not_current');
    expect(sendingKey()).toBeNull();
  });

  it('two lines of keys from one numbering race: the older line sent again ends nothing', async () => {
    setAdmins('Oscar', 'Ex Admin', 'Bob', 'Dave');
    publishFile(
      'Oscar',
      100,
      [MEMBER, 'Qoscar', 'QexAdmin', 'Qbob', 'Qdave', 'Qrex'],
      keysUpTo(5)
    );
    // The former admin's line: keys 1-4 as Oscar's, then its own 5-10.
    publishFile('Ex Admin', 200, [MEMBER, 'QexAdmin', 'Qbob', 'Qoscar'], {
      ...keysUpTo(4),
      ...keysOf({ 5: 55, 6: 56, 7: 57, 8: 58, 9: 59, 10: 60 }),
    });
    const loader = await memberHub();
    expect(sendingKey()).toMatchObject({ keyNumber: 10, fingerprint: fp(60) });
    setAdmins('Oscar', 'Bob', 'Dave');
    await loadedAgain(loader);
    publishFile('Bob', 300, [MEMBER, 'Qoscar', 'Qbob', 'Qdave'], keysUpTo(5));
    await loadedAgain(loader);
    expect(states['5'].g?.sendingKeyWithheld).toBe('newest_key_not_current');
    expect(sendingKey()).toBeNull();
  });

  it('a current admin publishing his own older keys again under the same name ends nothing', async () => {
    setAdmins('Oscar', 'Ex Admin', 'Bob');
    publishFile(
      'Oscar',
      100,
      [MEMBER, 'Qoscar', 'QexAdmin', 'Qbob', 'Qrex'],
      keysUpTo(5)
    );
    publishFile(
      'Ex Admin',
      200,
      [MEMBER, 'QexAdmin', 'Qoscar', 'Qbob'],
      keysOf({ 10: 100 })
    );
    const loader = await memberHub();
    setAdmins('Oscar', 'Bob');
    await loadedAgain(loader);
    expect(sendingKey()).toBeNull();
    // The new version replaces the old one: no earlier copy is found.
    publishFile(
      'Oscar',
      300,
      [MEMBER, 'Qoscar', 'Qbob', 'QexAdmin'],
      keysUpTo(5)
    );
    await loadedAgain(loader);
    expect(states['5'].g?.sendingKeyWithheld).toBe('newest_key_not_current');
    expect(sendingKey()).toBeNull();
  });

  it("the same top number after admin churn: the former admin's key 2, first seen after Oscar's, withholds until a new key", async () => {
    setAdmins('Oscar', 'Bob');
    publishFile('Oscar', 100, [MEMBER, 'Qoscar', 'Qbob', 'Qrex'], keysUpTo(2));
    const loader = await memberHub();
    setAdmins('Ex Admin', 'Bob');
    await loadedAgain(loader);
    expect(
      await adminPublishes('Ex Admin', 150, [
        MEMBER,
        'QexAdmin',
        'Qbob',
        'Qrex',
      ])
    ).toMatchObject({ ok: true, keyNumber: 1 });
    const two = await adminPublishes('Ex Admin', 200, [
      MEMBER,
      'QexAdmin',
      'Qbob',
    ]);
    expect(two).toMatchObject({ ok: true, keyNumber: 2 });
    await loadedAgain(loader);
    // Ex Admin's key 2 seals (seen after Oscar's key 2).
    expect(sendingKey()?.fingerprint).toBe(two.ok ? two.fingerprint : '');
    setAdmins('Oscar', 'Bob');
    await loadedAgain(loader);
    // Oscar's key 2 (which Qrex holds) doesn't seal: the kept key 2 under
    // the same number came after it.
    expect(states['5'].g).toMatchObject({
      currentKeyNumber: 2,
      currentFingerprint: fp(2),
      sendingKeyWithheld: 'newest_key_not_current',
    });
    expect(sendingKey()).toBeNull();
    const bob = await adminPublishes('Bob', 300, [MEMBER, 'Qoscar', 'Qbob']);
    expect(bob).toMatchObject({ ok: true, keyNumber: 3 });
    await loadedAgain(loader);
    expect(states['5'].g).not.toHaveProperty('sendingKeyWithheld');
    expect(sendingKey()).toMatchObject({
      keyNumber: 3,
      fingerprint: bob.ok ? bob.fingerprint : '',
    });
  });

  it('on a Hub whose kept file came before this record, what it held then counts as seen at once: only a later key ends the wait', async () => {
    setAdmins('Oscar', 'Ex Admin', 'Bob', 'Dave');
    publishFile('Oscar', 100, [MEMBER, 'Qoscar', 'Qbob', 'Qdave'], keysUpTo(4));
    publishFile('Ex Admin', 200, [MEMBER, 'QexAdmin'], {
      ...keysUpTo(4),
      ...keysOf({ 10: 100 }),
    });
    const loader = await memberHub();
    // Bob's new key 5 (after the former admin's file) and the demotion
    // reach this Hub in the load where its record starts (an update).
    setAdmins('Oscar', 'Bob', 'Dave');
    publishFile('Bob', 300, [MEMBER, 'Qbob', 'Qdave'], {
      ...keysUpTo(4),
      ...keysOf({ 5: 55 }),
    });
    storage.delete(`group-key-seen-${MEMBER}`);
    await loadedAgain(loader);
    expect(states['5'].g).toMatchObject({
      currentKeyNumber: 5,
      sendingKeyWithheld: 'newest_key_not_current',
    });
    expect(sendingKey()).toBeNull();
    const dave = await adminPublishes('Dave', 400, [MEMBER, 'Qbob', 'Qdave']);
    expect(dave).toMatchObject({ ok: true, keyNumber: 6 });
    await loadedAgain(loader);
    expect(sendingKey()).toMatchObject({
      keyNumber: 6,
      fingerprint: dave.ok ? dave.fingerprint : '',
    });
  });
});

describe('only a key that first came here in a file after the kept one ends the wait', () => {
  /** The member's record of keys seen, for the group key list. */
  const memberRecord = () =>
    (
      storage.get(`group-key-seen-${MEMBER}`) as Record<
        string,
        { seen: Record<string, number>; published?: Record<string, number> }
      >
    )['5:g'];

  it("an admin who is an admin again brings her file made before the former admin's: sent again later, its key ends nothing; a new key does", async () => {
    setAdmins('Oscar', 'Ex Admin');
    publishFile(
      'Oscar',
      100,
      [MEMBER, 'Qoscar', 'QexAdmin', 'Qrex'],
      keysUpTo(5)
    );
    // Carol's file (time 150, her key 6, sealed for Qrex too), made while
    // she was an admin; she was demoted before this Hub's first load.
    files[`Carol/${ID}`] = sealed([MEMBER, 'Qcarol', 'Qrex'], {
      ...keysUpTo(5),
      ...keysOf({ 6: 66 }),
    });
    // The former admin's key 10 left Qrex out.
    publishFile('Ex Admin', 200, [MEMBER, 'QexAdmin', 'Qoscar'], {
      ...keysUpTo(5),
      ...keysOf({ 10: 100 }),
    });
    const loader = await memberHub();
    expect(sendingKey()).toMatchObject({ keyNumber: 10, fingerprint: fp(100) });
    // The former admin demoted, Carol an admin again: her file is found now,
    // so this Hub first sees key 6 after key 10, in a file older than it.
    setAdmins('Oscar', 'Carol', 'Bob');
    search = [...search, { name: 'Carol', identifier: ID, updated: 150 }].sort(
      (x, y) => Number(y.updated) - Number(x.updated)
    );
    await loadedAgain(loader);
    expect(states['5'].g).toMatchObject({
      currentKeyNumber: 6,
      sendingKeyWithheld: 'newest_key_not_current',
    });
    expect(memberRecord().published?.[fp(66)]).toBe(150);
    // A 3.0.x admin's re-encrypt of Carol's file, newer than the kept one:
    // key 6, which Qrex holds, still doesn't seal.
    publishFile('Bob', 300, [MEMBER, 'Qcarol', 'Qbob', 'Qoscar'], {
      ...keysUpTo(5),
      ...keysOf({ 6: 66 }),
    });
    await loadedAgain(loader);
    expect(states['5'].g).toMatchObject({
      currentKeyNumber: 6,
      sendingKeyWithheld: 'newest_key_not_current',
    });
    expect(sendingKey()).toBeNull();
    expect(memberRecord().published?.[fp(66)]).toBe(150);
    // A current admin's new key ends it.
    const bob = await adminPublishes('Bob', 400, [
      MEMBER,
      'Qoscar',
      'Qbob',
      'Qcarol',
    ]);
    expect(bob).toMatchObject({ ok: true, keyNumber: 7 });
    await loadedAgain(loader);
    expect(states['5'].g).not.toHaveProperty('sendingKeyWithheld');
    expect(sendingKey()).toMatchObject({
      keyNumber: 7,
      fingerprint: bob.ok ? bob.fingerprint : '',
    });
  });

  it('on a Hub whose record came before these times were kept, a key it already held ends no wait; a key new to it does', async () => {
    const loader = await formerAdminsKeyAboveOscars(4);
    // Bob's new key 5 (after the former admin's file) ends the wait.
    const five = await adminPublishes('Bob', 300, [
      MEMBER,
      'Qoscar',
      'Qbob',
      'Qdave',
    ]);
    expect(five).toMatchObject({ ok: true, keyNumber: 5 });
    await loadedAgain(loader);
    expect(sendingKey()).toMatchObject({ keyNumber: 5 });
    // The record as a Hub without these times left it: numbers only.
    const record = storage.get(`group-key-seen-${MEMBER}`) as Record<
      string,
      { published?: Record<string, number> }
    >;
    expect(record['5:g'].published?.[five.ok ? five.fingerprint : '']).toBe(
      300
    );
    delete record['5:g'].published;
    storage.set(`group-key-seen-${MEMBER}`, record);
    await loadedAgain(loader);
    // Key 5's first file isn't known: it ends nothing (the wait is back).
    expect(states['5'].g).toMatchObject({
      currentKeyNumber: 5,
      sendingKeyWithheld: 'newest_key_not_current',
    });
    expect(sendingKey()).toBeNull();
    // A key new to this Hub ends it; key 5 is never given a time.
    const six = await adminPublishes('Dave', 400, [
      MEMBER,
      'Qoscar',
      'Qbob',
      'Qdave',
    ]);
    expect(six).toMatchObject({ ok: true, keyNumber: 6 });
    await loadedAgain(loader);
    expect(sendingKey()).toMatchObject({
      keyNumber: 6,
      fingerprint: six.ok ? six.fingerprint : '',
    });
    expect(memberRecord().published).toEqual({
      [six.ok ? six.fingerprint : '']: 400,
    });
  });
});

describe("a former admin's kept key at the highest number allowed", () => {
  const MAX = 999_999_999;
  /** An admin's own Hub loads the list (and keeps the files it opens). */
  const adminLoads = async (name: string) => {
    const account = ADDRESS[name];
    openAs(account);
    try {
      return await loadGroupKeyUnion(GROUP, 'g', { account });
    } finally {
      openAs(MEMBER);
    }
  };
  /** The keys in a published file, by number: their fingerprints. */
  const fileKeys = (name: string) =>
    Object.fromEntries(
      Object.entries(
        JSON.parse(atob(files[`${name}/${ID}`])).keys as Record<
          string,
          { messageKey: string }
        >
      ).map(([number, value]) => [
        number,
        keyFingerprint(
          Uint8Array.from(atob(value.messageKey), (c) => c.charCodeAt(0))
        ),
      ])
    );
  /** Another member's Hub, which never had the former admin's file. */
  const otherHub = async (account: string) => {
    let otherStates: GroupKeyStates = {};
    let otherHanded: E2eGroupKeyForMain[] = [];
    const loader = new GroupE2eKeyLoader({
      account,
      load: async (...args) => {
        openAs(account);
        try {
          return await loadGroupKeyUnion(...args);
        } finally {
          openAs(MEMBER);
        }
      },
      sendKeys: async ({ group }) => {
        otherHanded = group;
        return { ok: true };
      },
      getMarked: async () => ({ ok: true, groupIds: [GROUP] }),
      mark: async () => true,
      onStates: (next) => {
        otherStates = next;
      },
    });
    loaders.push(loader);
    loader.setGroups([{ groupId: GROUP, isAdmin: false }]);
    await vi.waitFor(() => expect(otherStates['5']?.g?.state).toBe('covered'));
    return { states: () => otherStates, handed: () => otherHanded };
  };

  it('an admin whose Hub kept it numbers the new key below it and leaves it out; the new key seals on every Hub, and old data still opens where the kept key is held', async () => {
    setAdmins('Oscar', 'Ex Admin', 'Bob');
    publishFile(
      'Oscar',
      100,
      [MEMBER, 'Qoscar', 'QexAdmin', 'Qbob', 'Qnew'],
      keysUpTo(4)
    );
    publishFile('Ex Admin', 200, [MEMBER, 'QexAdmin', 'Qbob'], {
      ...keysUpTo(4),
      [MAX]: { messageKey: messageKey(99) },
    });
    const loader = await memberHub();
    expect(sendingKey()).toMatchObject({ keyNumber: MAX, fingerprint: fp(99) });
    // Bob's Hub keeps the former admin's file too.
    await adminLoads('Bob');
    setAdmins('Oscar', 'Bob');
    await loadedAgain(loader);
    expect(states['5'].g?.sendingKeyWithheld).toBe('newest_key_not_current');

    const published = await adminPublishes('Bob', 300, [
      MEMBER,
      'Qoscar',
      'Qbob',
      'Qnew',
    ]);
    expect(published).toMatchObject({ ok: true, keyNumber: 5 });
    const bobsFingerprint = published.ok ? published.fingerprint : '';
    // The new file: keys 1-4 and the new key 5; the kept key is left out.
    expect(fileKeys('Bob')).toEqual({
      '1': fp(1),
      '2': fp(2),
      '3': fp(3),
      '4': fp(4),
      '5': bobsFingerprint,
    });

    // A member Hub that kept the former admin's file: the new key seals,
    // and main still gets the kept key for what it sealed.
    await loadedAgain(loader);
    expect(states['5'].g).not.toHaveProperty('sendingKeyWithheld');
    expect(states['5'].g).toMatchObject({
      keyNumber: MAX,
      currentKeyNumber: 5,
    });
    expect(sendingKey()).toMatchObject({
      keyNumber: 5,
      fingerprint: bobsFingerprint,
    });
    expect(handed(MAX, fp(99))?.key).toBe(messageKey(99));
    expect(handed(5, bobsFingerprint)).toBeDefined();
    // Q-Apps seal with it too.
    const memberList = await loadGroupKeyUnion(GROUP, 'g', {
      account: MEMBER,
    });
    expect(sendingEntry(memberList.entries)?.fingerprint).toBe(bobsFingerprint);

    // A Hub that never had the former admin's file: the same key seals, and
    // the kept key is nowhere in its list.
    const other = await otherHub('Qnew');
    expect(other.states()['5'].g).toMatchObject({
      state: 'covered',
      keyNumber: 5,
      currentKeyNumber: 5,
    });
    expect(
      getGroupSendingKey({ account: 'Qnew', groupId: GROUP, scope: 'g' })
    ).toMatchObject({ keyNumber: 5, fingerprint: bobsFingerprint });
    expect(other.handed().some((item) => item.keyNumber === MAX)).toBe(false);

    // Bob's own Hub seals with it, and a later key goes on as usual.
    openAs('Qbob');
    const bobsList = await loadGroupKeyUnion(GROUP, 'g', { account: 'Qbob' });
    openAs(MEMBER);
    expect(chatSendingKey(bobsList.entries).entry?.fingerprint).toBe(
      bobsFingerprint
    );
    expect(
      await adminPublishes('Bob', 400, [MEMBER, 'Qoscar', 'Qbob', 'Qnew'])
    ).toMatchObject({ ok: true, keyNumber: 6 });
  });

  it('numbers a moved key, then the new key, at the next numbers no known key uses, leaving out the kept keys above it', async () => {
    setAdmins('Oscar', 'Ex Admin', 'Bob');
    // Oscar's key 5 and the former admin's key 5 are different keys.
    publishFile('Oscar', 100, [MEMBER, 'Qoscar', 'QexAdmin', 'Qbob'], {
      ...keysUpTo(5),
    });
    publishFile('Ex Admin', 200, [MEMBER, 'QexAdmin', 'Qbob'], {
      ...keysUpTo(4),
      ...keysOf({ 5: 50, 6: 6, 7: 7, 9: 9 }),
      [MAX]: { messageKey: messageKey(99) },
    });
    const loader = await memberHub();
    await adminLoads('Bob');
    setAdmins('Oscar', 'Bob');
    await loadedAgain(loader);
    expect(states['5'].g?.sendingKeyWithheld).toBe('newest_key_not_current');

    const published = await adminPublishes('Bob', 300, [
      MEMBER,
      'Qoscar',
      'Qbob',
    ]);
    expect(published).toMatchObject({ ok: true, keyNumber: 10 });
    const bobsFingerprint = published.ok ? published.fingerprint : '';
    expect(fileKeys('Bob')).toEqual({
      '1': fp(1),
      '2': fp(2),
      '3': fp(3),
      '4': fp(4),
      '5': fp(5),
      '6': fp(6),
      '7': fp(7),
      '8': fp(50),
      '9': fp(9),
      '10': bobsFingerprint,
    });
    await loadedAgain(loader);
    expect(states['5'].g).not.toHaveProperty('sendingKeyWithheld');
    expect(sendingKey()).toMatchObject({
      keyNumber: 10,
      fingerprint: bobsFingerprint,
    });
  });

  it("still refuses where a current admin's own file holds the highest number", async () => {
    setAdmins('Oscar', 'Bob');
    publishFile('Oscar', 100, [MEMBER, 'Qoscar', 'Qbob'], {
      ...keysUpTo(4),
      [MAX]: { messageKey: messageKey(99) },
    });
    expect(
      await adminPublishes('Bob', 300, [MEMBER, 'Qoscar', 'Qbob'])
    ).toEqual({ ok: false, code: 'key_number_limit' });
    expect(files[`Bob/${ID}`]).toBeUndefined();
  });
});

describe("the key that seals reaches main, however many of a former admin's kept keys are above it", () => {
  /** A distinct key per number (fills give only 256). */
  const numberedKey = (keyNumber: number) => {
    const bytes = new Uint8Array(32).fill(0x5a);
    new DataView(bytes.buffer).setUint32(0, keyNumber);
    return bytesToBase64(bytes);
  };
  const keysFrom = (from: number, count: number) =>
    Object.fromEntries(
      Array.from({ length: count }, (_, i) => [
        String(from + i),
        { messageKey: numberedKey(from + i) },
      ])
    );

  it.each([1_023, 1_024, 1_100])(
    'with %i kept keys above it, main gets it first and told a current admin holds it, and it seals',
    async (keptAbove) => {
      setAdmins('Oscar', 'Ex Admin', 'Bob', 'Dave');
      publishFile(
        'Oscar',
        100,
        [MEMBER, 'Qoscar', 'QexAdmin', 'Qbob', 'Qdave'],
        keysUpTo(4)
      );
      publishFile('Ex Admin', 200, [MEMBER, 'QexAdmin'], {
        ...keysUpTo(4),
        ...keysFrom(1_000, keptAbove),
      });
      const loader = await memberHub();
      setAdmins('Oscar', 'Bob', 'Dave');
      await loadedAgain(loader);
      expect(states['5'].g).toMatchObject({
        sendingKeyWithheld: 'newest_key_not_current',
      });
      // Bob's Hub never kept the former admin's file: its new key is 5.
      const published = await adminPublishes('Bob', 300, [
        MEMBER,
        'Qoscar',
        'Qbob',
      ]);
      expect(published).toMatchObject({ ok: true, keyNumber: 5 });
      await loadedAgain(loader);
      const key = sendingKey();
      expect(key).toMatchObject({
        keyNumber: 5,
        fingerprint: published.ok ? published.fingerprint : '',
      });
      expect(handedOver).toHaveLength(1_024);
      expect(handedOver[0]).toEqual({
        groupId: GROUP,
        scope: 'g',
        keyNumber: 5,
        fingerprint: key!.fingerprint,
        key: bytesToBase64(key!.key),
        heldByCurrentAdmin: true,
      });
      expect(
        handedOver
          .slice(1, 5)
          .map((item) => [item.keyNumber, item.heldByCurrentAdmin])
      ).toEqual([
        [4, true],
        [3, true],
        [2, true],
        [1, true],
      ]);
      // Then the highest kept keys, not marked as a current admin's.
      expect(handedOver[5].keyNumber).toBe(999 + keptAbove);
      expect(
        handedOver.slice(5).some((item) => 'heldByCurrentAdmin' in item)
      ).toBe(false);
      // The mark is for main only: not in what seals, the keys the loader
      // holds, what it keeps on this PC, or the key file Bob published.
      expect(Object.keys(key!).sort()).toEqual([
        'fingerprint',
        'key',
        'keyNumber',
      ]);
      const held = JSON.stringify(
        (loader as any).slots.get(`${GROUP}:g`).entries
      );
      expect(held).not.toContain('heldByCurrentAdmin');
      expect(JSON.stringify([...storage.values()])).not.toContain(
        'heldByCurrentAdmin'
      );
      expect(atob(files[`Bob/${ID}`])).not.toContain('heldByCurrentAdmin');
      key!.key.fill(0);
    },
    60_000
  );
});

describe("a key the former admin's kept file holds", () => {
  it('ends nothing when sent again, also when this Hub first saw it after the kept key (the former admin was an admin again in between)', async () => {
    // Key 10 first seen in the member's first load, then the wait.
    const loader = await formerAdminsKeyAboveOscars(4);
    // Dave's Hub never kept the former admin's file: its new key 5 ends it.
    const five = await adminPublishes('Dave', 300, [
      MEMBER,
      'Qoscar',
      'Qbob',
      'Qdave',
    ]);
    expect(five).toMatchObject({ ok: true, keyNumber: 5 });
    await loadedAgain(loader);
    expect(sendingKey()).toMatchObject({ keyNumber: 5 });
    // The former admin is an admin again: Dave's file is sealed for it too,
    // and it publishes its file again with Dave's key 5 and its key 10.
    setAdmins('Oscar', 'Ex Admin', 'Bob', 'Dave');
    const daveKeys = JSON.parse(atob(files[`Dave/${ID}`])).keys;
    publishFile(
      'Dave',
      350,
      [MEMBER, 'Qoscar', 'Qbob', 'Qdave', 'QexAdmin'],
      daveKeys
    );
    publishFile('Ex Admin', 400, [MEMBER, 'QexAdmin'], {
      ...daveKeys,
      '10': { messageKey: messageKey(100) },
    });
    await loadedAgain(loader);
    expect(sendingKey()).toMatchObject({ keyNumber: 10, fingerprint: fp(100) });
    // Demoted again: its newer file is the kept one now, and holds key 5.
    setAdmins('Oscar', 'Bob', 'Dave');
    await loadedAgain(loader);
    expect(states['5'].g?.sendingKeyWithheld).toBe('newest_key_not_current');
    // Dave sends key 5 again, in a file published after the kept one. This
    // Hub first saw key 5 after key 10, but the kept file holds it.
    publishFile('Dave', 500, [MEMBER, 'Qoscar', 'Qbob', 'Qdave'], daveKeys);
    await loadedAgain(loader);
    expect(states['5'].g?.sendingKeyWithheld).toBe('newest_key_not_current');
    expect(sendingKey()).toBeNull();
  });

  it('ends nothing though the key first came here in a file newer than the kept one (the kept file was found later)', async () => {
    // Key 10 first seen in the member's first load, then the wait.
    const loader = await formerAdminsKeyAboveOscars(4);
    // Dave makes key 5 (time 240, sealed for the former admin too); this Hub
    // doesn't load until Dave has published it again at time 300.
    const five = await adminPublishes('Dave', 240, [
      MEMBER,
      'Qoscar',
      'Qbob',
      'Qdave',
      'QexAdmin',
    ]);
    expect(five).toMatchObject({ ok: true, keyNumber: 5 });
    const daveKeys = JSON.parse(atob(files[`Dave/${ID}`])).keys;
    // The former admin, not an admin, publishes a file with key 5 and its
    // key 10 (time 250), which no search finds yet.
    publishFile('Ex Admin', 250, [MEMBER, 'QexAdmin'], {
      ...daveKeys,
      '10': { messageKey: messageKey(100) },
    });
    publishFile(
      'Dave',
      300,
      [MEMBER, 'Qoscar', 'Qbob', 'Qdave', 'QexAdmin'],
      daveKeys
    );
    // Key 5 first comes here in Dave's file of time 300: it ends the wait.
    await loadedAgain(loader);
    expect(sendingKey()).toMatchObject({ keyNumber: 5 });
    // The former admin an admin again: its file of time 250 is found.
    setAdmins('Oscar', 'Ex Admin', 'Bob', 'Dave');
    await loadedAgain(loader);
    expect(sendingKey()).toMatchObject({ keyNumber: 10, fingerprint: fp(100) });
    // Demoted again: the kept file (time 250) holds key 5, so key 5 ends
    // nothing, though its first file here (300) is newer than the kept one.
    setAdmins('Oscar', 'Bob', 'Dave');
    await loadedAgain(loader);
    expect(states['5'].g).toMatchObject({
      currentKeyNumber: 5,
      sendingKeyWithheld: 'newest_key_not_current',
    });
    expect(sendingKey()).toBeNull();
  });
});

describe('the record of keys seen here, with thousands of keys in a list', () => {
  const MAX = 999_999_999;
  /** A distinct key per number (fills give only 256). */
  const numberedBytes = (keyNumber: number) => {
    const bytes = new Uint8Array(32).fill(0x5a);
    new DataView(bytes.buffer).setUint32(0, keyNumber);
    return bytes;
  };
  const numberedFp = (keyNumber: number) =>
    keyFingerprint(numberedBytes(keyNumber));
  const keysFrom = (from: number, count: number) =>
    Object.fromEntries(
      Array.from({ length: count }, (_, i) => [
        String(from + i),
        { messageKey: bytesToBase64(numberedBytes(from + i)) },
      ])
    );
  const memberKeySeen = (fingerprint: string) =>
    (
      storage.get(`group-key-seen-${MEMBER}`) as
        | Record<string, { seen: Record<string, number> }>
        | undefined
    )?.['5:g']?.seen?.[fingerprint];
  const keptFilesOf = (account: string) =>
    ((storage.get(`group-key-files-${account}`) as
      | Record<string, { publisher: string }[]>
      | undefined) ?? {})['5:g'] ?? [];

  it("two kept versions of a former admin's file, 2,100 keys each, the highest number allowed on top: a current admin's new key still ends the wait", async () => {
    setAdmins('Oscar', 'Ex Admin', 'Bob');
    publishFile(
      'Oscar',
      100,
      [MEMBER, 'Qoscar', 'QexAdmin', 'Qbob'],
      keysUpTo(4)
    );
    // While an admin, the former admin publishes its file twice, with other
    // keys each time; the member's Hub loads both versions and keeps them.
    publishFile(
      'Ex Admin',
      200,
      [MEMBER, 'QexAdmin', 'Qoscar'],
      keysFrom(MAX - 4_400, 2_100)
    );
    const loader = await memberHub();
    publishFile(
      'Ex Admin',
      250,
      [MEMBER, 'QexAdmin', 'Qoscar'],
      keysFrom(MAX - 2_099, 2_100)
    );
    await loadedAgain(loader);
    expect(
      keptFilesOf(MEMBER).filter((file) => file.publisher === 'Ex Admin')
    ).toHaveLength(2);
    setAdmins('Oscar', 'Bob');
    await loadedAgain(loader);
    expect(states['5'].g?.sendingKeyWithheld).toBe('newest_key_not_current');
    // Bob's Hub never kept those files: its new key is 5, after them.
    const five = await adminPublishes('Bob', 300, [MEMBER, 'Qoscar', 'Qbob']);
    expect(five).toMatchObject({ ok: true, keyNumber: 5 });
    const fingerprint = five.ok ? five.fingerprint : '';
    await loadedAgain(loader);
    // Every kept key and the new one have a first sighting, the new one
    // after them all.
    expect(memberKeySeen(numberedFp(MAX - 4_400))).toBe(1);
    expect(memberKeySeen(numberedFp(MAX))).toBe(2);
    expect(memberKeySeen(fingerprint)).toBeGreaterThan(2);
    expect(states['5'].g).not.toHaveProperty('sendingKeyWithheld');
    expect(sendingKey()).toMatchObject({ keyNumber: 5, fingerprint });
  }, 60_000);

  it.each([4_200, 16_400])(
    "a current admin's file of %i keys doesn't make it forget the keys it knew: one of them sent again ends nothing",
    async (zedKeys) => {
      setAdmins('Oscar', 'Ex Admin', 'Zed');
      publishFile(
        'Oscar',
        100,
        [MEMBER, 'Qoscar', 'QexAdmin', 'Qzed', 'Qcarol'],
        keysUpTo(4)
      );
      const loader = await memberHub();
      expect(memberKeySeen(fp(4))).toBe(1);
      // Zed, an admin then, publishes thousands of keys above Oscar's (too
      // many to keep: Zed's file is never a kept file).
      publishFile(
        'Zed',
        150,
        [MEMBER, 'Qzed', 'Qoscar', 'QexAdmin', 'Qcarol'],
        { ...keysUpTo(4), ...keysFrom(1_000, zedKeys) }
      );
      await loadedAgain(loader);
      // The former admin's file lacks keys 1-4 (Carol, removed earlier,
      // holds them) and is above Zed's keys.
      publishFile('Ex Admin', 200, [MEMBER, 'QexAdmin'], {
        '6000': { messageKey: messageKey(100) },
      });
      await loadedAgain(loader);
      setAdmins('Oscar');
      await loadedAgain(loader);
      expect(states['5'].g?.sendingKeyWithheld).toBe('newest_key_not_current');
      // Keys 1-4 keep the number they were first given.
      expect(memberKeySeen(fp(4))).toBe(1);
      expect(memberKeySeen(fp(100))).toBeGreaterThan(1);
      // Oscar's file is sent again as it was (a 3.0.x admin's re-encrypt).
      publishFile('Oscar', 300, [MEMBER, 'Qoscar', 'Qcarol'], keysUpTo(4));
      await loadedAgain(loader);
      expect(states['5'].g?.sendingKeyWithheld).toBe('newest_key_not_current');
      expect(sendingKey()).toBeNull();
    },
    60_000
  );

  /**
   * Fills the member's record with lists of these groups, leaving less room
   * than one more list takes.
   */
  const fillRecord = (groupIds: number[]) => {
    const record: Record<
      string,
      { next: number; seen: Record<string, number>; at: number }
    > = {};
    for (const groupId of groupIds)
      record[`${groupId}:g`] = { next: 2, seen: {}, at: 1 };
    let size = JSON.stringify(record).length;
    let count = 0;
    fill: for (const groupId of groupIds) {
      const { seen } = record[`${groupId}:g`];
      for (let n = 0; n < 4_096; n++) {
        // 20 characters a key, a comma before all but a list's first.
        const add = n === 0 ? 20 : 21;
        if (size + add > SEEN_GROUP_KEYS_MAX_CHARS) break fill;
        seen[`f${(count++).toString(16).padStart(15, '0')}`] = 1;
        size += add;
      }
    }
    storage.set(`group-key-seen-${MEMBER}`, record);
    expect(JSON.stringify(record).length).toBe(size);
    expect(SEEN_GROUP_KEYS_MAX_CHARS - size).toBeLessThan(21);
  };
  const otherGroups = Array.from({ length: 14 }, (_, i) => 9_001 + i);

  it("a record full of other groups' lists (a Q-App reading them) makes room: a current admin's new key still ends the wait", async () => {
    // Core lists the member in this group only.
    memberGroups = [GROUP];
    fillRecord(otherGroups);
    setAdmins('Oscar', 'Ex Admin', 'Bob');
    publishFile(
      'Oscar',
      100,
      [MEMBER, 'Qoscar', 'QexAdmin', 'Qbob'],
      keysUpTo(4)
    );
    publishFile('Ex Admin', 200, [MEMBER, 'QexAdmin'], {
      ...keysUpTo(4),
      [MAX]: { messageKey: messageKey(99) },
    });
    const loader = await memberHub();
    setAdmins('Oscar', 'Bob');
    await loadedAgain(loader);
    expect(states['5'].g?.sendingKeyWithheld).toBe('newest_key_not_current');
    const five = await adminPublishes('Bob', 300, [MEMBER, 'Qoscar', 'Qbob']);
    expect(five).toMatchObject({ ok: true, keyNumber: 5 });
    await loadedAgain(loader);
    expect(states['5'].g).not.toHaveProperty('sendingKeyWithheld');
    expect(sendingKey()).toMatchObject({
      keyNumber: 5,
      fingerprint: five.ok ? five.fingerprint : '',
    });
    // Other groups' lists went, oldest first; this group's is kept.
    const record = storage.get(`group-key-seen-${MEMBER}`) as Record<
      string,
      unknown
    >;
    expect(record).toHaveProperty('5:g');
    expect(Object.keys(record).length).toBeLessThan(otherGroups.length + 1);
    expect(JSON.stringify(record).length).toBeLessThanOrEqual(
      SEEN_GROUP_KEYS_MAX_CHARS
    );
  }, 60_000);

  it.each([
    ['Core lists every group as the account’s', true],
    ['Core doesn’t answer', false],
  ])(
    "with no room to make (%s), a key that can't be recorded counts as unknown: a former admin's key under the top number withholds",
    async (_, listed) => {
      memberGroups = listed ? [GROUP, ...otherGroups] : null;
      fillRecord(otherGroups);
      // Oscar's keys 1-2 (Qrex holds them), read first.
      setAdmins('Oscar', 'Bob');
      publishFile(
        'Oscar',
        100,
        [MEMBER, 'Qoscar', 'Qbob', 'Qrex'],
        keysUpTo(2)
      );
      const loader = await memberHub();
      // An admin who never had Oscar's file makes its own keys 1 and 2;
      // the second leaves Qrex out.
      setAdmins('Ex Admin', 'Bob');
      await loadedAgain(loader);
      expect(
        await adminPublishes('Ex Admin', 150, [
          MEMBER,
          'QexAdmin',
          'Qbob',
          'Qrex',
        ])
      ).toMatchObject({ ok: true, keyNumber: 1 });
      expect(
        await adminPublishes('Ex Admin', 200, [MEMBER, 'QexAdmin', 'Qbob'])
      ).toMatchObject({ ok: true, keyNumber: 2 });
      await loadedAgain(loader);
      // Oscar is the admin again, the other one demoted: its key 2 can't be
      // told to be older than Oscar's, so Oscar's key 2 (Qrex holds it)
      // never seals.
      setAdmins('Oscar', 'Bob');
      await loadedAgain(loader);
      expect(states['5'].g?.sendingKeyWithheld).toBe('newest_key_not_current');
      expect(sendingKey()).toBeNull();
      expect(storage.get(`group-key-seen-${MEMBER}`)).not.toHaveProperty('5:g');
    },
    60_000
  );
});

describe('a load whose Core read fails', () => {
  const numberedKey = (keyNumber: number) => {
    const bytes = new Uint8Array(32).fill(0x5a);
    new DataView(bytes.buffer).setUint32(0, keyNumber);
    return bytesToBase64(bytes);
  };
  const keysFrom = (from: number, count: number) =>
    Object.fromEntries(
      Array.from({ length: count }, (_, i) => [
        String(from + i),
        { messageKey: numberedKey(from + i) },
      ])
    );

  it.each([
    ['the admin list', 'admins'],
    ['the key file search', 'search'],
  ] as const)(
    'keeps what main was handed when %s fails: the key that seals stays first and marked, under 1,100 kept keys',
    async (_, which) => {
      setAdmins('Oscar', 'Ex Admin', 'Bob', 'Dave');
      publishFile(
        'Oscar',
        100,
        [MEMBER, 'Qoscar', 'QexAdmin', 'Qbob', 'Qdave'],
        keysUpTo(4)
      );
      publishFile('Ex Admin', 200, [MEMBER, 'QexAdmin'], {
        ...keysUpTo(4),
        ...keysFrom(1_000, 1_100),
      });
      const loader = await memberHub();
      setAdmins('Oscar', 'Bob', 'Dave');
      await loadedAgain(loader);
      const five = await adminPublishes('Bob', 300, [MEMBER, 'Qoscar', 'Qbob']);
      expect(five).toMatchObject({ ok: true, keyNumber: 5 });
      await loadedAgain(loader);
      const sealing = {
        keyNumber: 5,
        fingerprint: five.ok ? five.fingerprint : '',
        heldByCurrentAdmin: true,
      };
      expect(handedOver[0]).toMatchObject(sealing);
      const before = handOvers;
      // Core fails once: only the kept files open, none a current admin's.
      failing = which;
      await loadedAgain(loader);
      failing = null;
      expect(states['5'].g?.state).toBe('covered');
      expect(sendingKey()).toMatchObject({ keyNumber: 5 });
      expect(handOvers).toBe(before);
      expect(handedOver[0]).toMatchObject(sealing);
      expect(handedOver.filter((item) => item.heldByCurrentAdmin)).toHaveLength(
        5
      );
      // The next good load hands the list over as before.
      await loadedAgain(loader);
      expect(handOvers).toBe(before + 1);
      expect(handedOver[0]).toMatchObject(sealing);
    },
    60_000
  );
});
