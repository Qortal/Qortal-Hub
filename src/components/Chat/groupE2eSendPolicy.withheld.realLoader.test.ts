import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// A former admin's kept key above (or beside) the current admins' keys, from
// the key files to the chat's send decision: the real merged-list loader
// (loadGroupKeyUnion) with its kept-file store and its record of keys seen,
// the real group key loader (GroupE2eKeyLoader) feeding the sending-key
// registry, the real publish (publishGroupKeyUpdate with the background's
// numbering), and the chat's send policy (decideGroupSend) and composer
// state (groupComposerE2eState), for the group key and the admin key. Only
// the node (fetch), the browser storage (chromeStorage) and opening a key
// file (decryptResource) are faked; a file opens only for an account it was
// sealed for, as a real one does.

const { storage, decrypt, opener } = vi.hoisted(() => ({
  storage: new Map<string, unknown>(),
  decrypt: vi.fn(),
  // The account whose window opens a file (each Hub opens with its own key).
  opener: { account: 'Qamy' },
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
vi.mock('../Group/groupDataPublishes', () => ({ decryptResource: decrypt }));
vi.mock('../../background/background.ts', () => ({
  getSaveWallet: vi.fn(async () => ({ address0: opener.account })),
}));

import {
  bytesToBase64,
  keyFingerprint,
} from '../../../electron/src/reticulum-e2e';
import { nextGroupKeyList } from '../../encryption/encryption';
import { dropGroupSendingKeys } from '../../lib/reticulum/e2eGroupKeys';
import { groupKeyFileIdentifier } from '../Group/groupApi';
import {
  GroupE2eKeyLoader,
  type GroupKeyStates,
} from '../Group/groupE2eKeyLoader';
import {
  clearPendingGroupKeyPublishes,
  publishGroupKeyUpdate,
} from '../Group/groupKeyPublish';
import { loadGroupKeyUnion } from '../Group/groupKeyUnionLoader';
import { groupComposerE2eState, previewGroupSend } from './groupE2eSend';
import { decideGroupSend, type GroupSendScope } from './groupE2eSendPolicy';

const GROUP = 5;
const MAX = 999_999_999;
/** This Hub's account: a current admin of the group, who never publishes. */
const AMY = 'Qamy';
const ADDRESS: Record<string, string> = {
  Amy: AMY,
  Oscar: 'Qoscar',
  'Ex Admin': 'QexAdmin',
  Bob: 'Qbob',
  Dave: 'Qdave',
};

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
const sealed = (recipients: string[], keys: Record<string, unknown>) =>
  btoa(JSON.stringify({ recipients, keys }));

let admins: { member: string; primaryName: string }[];
let search: Record<string, unknown>[];
let files: Record<string, string>;
let loadsDone = 0;
const loaders: GroupE2eKeyLoader[] = [];

beforeEach(() => {
  storage.clear();
  clearPendingGroupKeyPublishes();
  opener.account = AMY;
  loadsDone = 0;
  admins = [];
  search = [];
  files = {};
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
        return new Response(JSON.stringify({ members: admins }));
      if (url.includes('/groups/member/'))
        return new Response('busy', { status: 503 });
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
  for (const loader of loaders.splice(0)) loader.dispose();
  dropGroupSendingKeys();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const setAdmins = (...names: string[]) => {
  admins = names.map((name) => ({ member: ADDRESS[name], primaryName: name }));
};

/** `name` publishes its key file of the list at `updated`. */
const publishFile = (
  scope: GroupSendScope,
  name: string,
  updated: number,
  recipients: string[],
  keys: Record<string, unknown>
) => {
  const identifier = groupKeyFileIdentifier(GROUP, scope);
  files[`${name}/${identifier}`] = sealed(recipients, keys);
  search = [
    ...search.filter(
      (item) => item.name !== name || item.identifier !== identifier
    ),
    { name, identifier, updated },
  ].sort((x, y) => Number(y.updated) - Number(x.updated));
};

/**
 * A current admin's Hub publishes a key update through the real publish (its
 * own merged list, read now; the background's numbering), as `name` at
 * `updated`, sealed for `recipients`.
 */
const adminPublishes = async (
  scope: GroupSendScope,
  name: string,
  updated: number,
  recipients: string[]
) => {
  const account = ADDRESS[name];
  opener.account = account;
  try {
    const result = await publishGroupKeyUpdate(
      { groupId: GROUP, scope, account },
      {
        publish: async (request) => {
          const next = nextGroupKeyList(request.previousData, recipients);
          publishFile(scope, name, updated, recipients, next.keys);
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
    expect(result.ok).toBe(true);
    return result.ok
      ? { keyNumber: result.keyNumber, fingerprint: result.fingerprint }
      : { keyNumber: 0, fingerprint: '' };
  } finally {
    opener.account = AMY;
  }
};

/** An admin's own Hub reads the list (and keeps the files it opens). */
const adminLoads = async (scope: GroupSendScope, name: string) => {
  const account = ADDRESS[name];
  opener.account = account;
  try {
    return await loadGroupKeyUnion(GROUP, scope, { account });
  } finally {
    opener.account = AMY;
  }
};

/**
 * A Hub signed in as an admin of the group: the real key loader, the chat's
 * send decision and composer state on what it loaded.
 */
const adminHub = async (account: string) => {
  let states: GroupKeyStates = {};
  const loader = new GroupE2eKeyLoader({
    account,
    load: async (...args) => {
      opener.account = account;
      try {
        return await loadGroupKeyUnion(...args);
      } finally {
        opener.account = AMY;
        loadsDone++;
      }
    },
    sendKeys: async () => ({ ok: true }),
    // The group encrypts here (its sealed events were stored).
    getMarked: async () => ({
      ok: true,
      groupIds: [GROUP],
      envelopeStoredGroupIds: [GROUP],
    }),
    mark: async () => true,
    sendSwitchOn: true,
    onStates: (next) => {
      states = next;
    },
  });
  loaders.push(loader);
  loader.setGroups([{ groupId: GROUP, isAdmin: true }]);
  await vi.waitFor(() => {
    for (const scope of ['g', 'a'] as const) {
      expect(states['5']?.[scope]?.state).toBeDefined();
      expect(states['5']?.[scope]?.state).not.toBe('loading');
    }
  });
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
  const decide = (wantScope: GroupSendScope) =>
    decideGroupSend({
      sendSwitchOn: true,
      isPrivate: true,
      keyState: states['5'] ?? null,
      wantScope,
      account,
      groupId: GROUP,
      locked: false,
      now: Date.now(),
    });
  return {
    states: () => states['5'],
    decide,
    /** What the composer shows for a message sent with the list. */
    composer: (wantScope: GroupSendScope) =>
      groupComposerE2eState({
        sendSwitchOn: true,
        reticulumChatEnabled: true,
        isAdmin: true,
        isPrivate: true,
        encrypts: true,
        groupKeyState: states['5']?.g?.state,
        adminKeyCreatable: false,
        channelAdminsOnly: false,
        composer: previewGroupSend(decide(wantScope)),
        admin: previewGroupSend(decide('a')),
        group: previewGroupSend(decide('g')),
      }),
    /** Loads the list again and lets the loader act on it. */
    loadedAgain: async (scope: GroupSendScope) => {
      const before = loadsDone;
      loader.reload(GROUP, scope);
      await vi.waitFor(() => expect(loadsDone).toBeGreaterThan(before));
      for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
    },
  };
};

const expectSeals = (
  hub: Awaited<ReturnType<typeof adminHub>>,
  scope: GroupSendScope,
  key: { keyNumber: number; fingerprint: string }
) => {
  const decision = hub.decide(scope);
  expect(decision).toMatchObject({ mode: 'seal', scope });
  if (decision.mode !== 'seal') return;
  expect(decision.key.keyNumber).toBe(key.keyNumber);
  expect(decision.key.fingerprint).toBe(key.fingerprint);
  decision.key.key.fill(0);
};

const expectWithheld = (
  hub: Awaited<ReturnType<typeof adminHub>>,
  scope: GroupSendScope
) => {
  expect(hub.states()?.[scope]?.sendingKeyWithheld).toBe(
    'newest_key_not_current'
  );
  expect(hub.decide(scope)).toEqual({
    mode: 'wait',
    reason: 'newest_key_not_current',
  });
  const composer = hub.composer(scope);
  expect(composer.waitReason).toBe('newest_key_not_current');
  expect(composer.sendBlocked).toBe(true);
};

describe.each(['g', 'a'] as const)(
  "a former admin's kept key, chat on the real loaders (list %s)",
  (scope) => {
    it("waits while the kept key 10 is above the current admins' keys, then seals with a current admin's newer key 5, and the wait notice goes", async () => {
      setAdmins('Oscar', 'Ex Admin', 'Bob', 'Amy');
      publishFile(
        scope,
        'Oscar',
        100,
        [AMY, 'Qoscar', 'QexAdmin', 'Qbob'],
        keysUpTo(4)
      );
      publishFile(scope, 'Ex Admin', 200, [AMY, 'QexAdmin'], {
        ...keysUpTo(4),
        '10': { messageKey: messageKey(100) },
      });
      const hub = await adminHub(AMY);
      // While the former admin was an admin, its key 10 sealed.
      expectSeals(hub, scope, { keyNumber: 10, fingerprint: fp(100) });

      setAdmins('Oscar', 'Bob', 'Amy');
      await hub.loadedAgain(scope);
      expect(hub.states()?.[scope]).toMatchObject({
        keyNumber: 10,
        currentKeyNumber: 4,
      });
      expectWithheld(hub, scope);

      // Bob's Hub never kept the former admin's file: its new key is 5,
      // below the kept 10, and new to this Hub.
      const bobs = await adminPublishes(scope, 'Bob', 300, [
        AMY,
        'Qoscar',
        'Qbob',
      ]);
      expect(bobs.keyNumber).toBe(5);
      await hub.loadedAgain(scope);
      expect(hub.states()?.[scope]).not.toHaveProperty('sendingKeyWithheld');
      expectSeals(hub, scope, bobs);
      const composer = hub.composer(scope);
      expect(composer.waitReason).toBeNull();
      expect(composer.sendBlocked).toBe(false);
    });

    it("waits where the kept key has the current admins' top number and came later, until a key new to this Hub comes", async () => {
      setAdmins('Oscar', 'Bob', 'Amy');
      publishFile(scope, 'Oscar', 100, [AMY, 'Qoscar', 'Qbob'], keysUpTo(2));
      const hub = await adminHub(AMY);
      expectSeals(hub, scope, { keyNumber: 2, fingerprint: fp(2) });

      // The former admin, an admin for a while, made keys 1 and 2 of its own
      // (it couldn't open Oscar's file); this Hub saw its key 2 after
      // Oscar's key 2.
      setAdmins('Ex Admin', 'Bob', 'Amy');
      await hub.loadedAgain(scope);
      expect(
        (await adminPublishes(scope, 'Ex Admin', 150, [AMY, 'QexAdmin']))
          .keyNumber
      ).toBe(1);
      const exTwo = await adminPublishes(scope, 'Ex Admin', 200, [
        AMY,
        'QexAdmin',
      ]);
      expect(exTwo.keyNumber).toBe(2);
      await hub.loadedAgain(scope);
      expectSeals(hub, scope, exTwo);

      // Oscar is an admin again and Ex Admin isn't: Oscar's key 2 has the
      // same number as the kept key 2, which this Hub saw after it.
      setAdmins('Oscar', 'Bob', 'Amy');
      await hub.loadedAgain(scope);
      expect(hub.states()?.[scope]).toMatchObject({
        currentKeyNumber: 2,
        currentFingerprint: fp(2),
      });
      expectWithheld(hub, scope);

      const bobs = await adminPublishes(scope, 'Bob', 300, [
        AMY,
        'Qoscar',
        'Qbob',
      ]);
      expect(bobs.keyNumber).toBe(3);
      await hub.loadedAgain(scope);
      expectSeals(hub, scope, bobs);
      expect(hub.composer(scope).waitReason).toBeNull();
    });

    it("after a new key at the highest number allowed, seals with it on a Hub that kept the former admin's file and on one that never had it", async () => {
      setAdmins('Oscar', 'Ex Admin', 'Bob', 'Amy', 'Dave');
      publishFile(
        scope,
        'Oscar',
        100,
        [AMY, 'Qoscar', 'QexAdmin', 'Qbob', 'Qdave'],
        keysUpTo(4)
      );
      publishFile(scope, 'Ex Admin', 200, [AMY, 'QexAdmin', 'Qbob'], {
        ...keysUpTo(4),
        [MAX]: { messageKey: messageKey(99) },
      });
      const hub = await adminHub(AMY);
      expectSeals(hub, scope, { keyNumber: MAX, fingerprint: fp(99) });
      // Bob's Hub keeps the former admin's file too, so its next key would
      // be above the highest number allowed.
      await adminLoads(scope, 'Bob');
      setAdmins('Oscar', 'Bob', 'Amy', 'Dave');
      await hub.loadedAgain(scope);
      expectWithheld(hub, scope);

      const bobs = await adminPublishes(scope, 'Bob', 300, [
        AMY,
        'Qoscar',
        'Qbob',
        'Qdave',
      ]);
      expect(bobs.keyNumber).toBe(5);

      // This Hub kept the former admin's file: the new key ends the wait.
      await hub.loadedAgain(scope);
      expect(hub.states()?.[scope]).toMatchObject({
        keyNumber: MAX,
        currentKeyNumber: 5,
      });
      expectSeals(hub, scope, bobs);
      expect(hub.composer(scope).waitReason).toBeNull();

      // Dave's Hub never had the former admin's file: the same key seals.
      const daves = await adminHub('Qdave');
      expect(daves.states()?.[scope]).toMatchObject({
        state: 'covered',
        keyNumber: 5,
        currentKeyNumber: 5,
      });
      expectSeals(daves, scope, bobs);
      expect(daves.composer(scope).waitReason).toBeNull();
    });
  }
);
