/**
 * A newest key held only in a former admin's kept file, across the group
 * key loader, the chat's send policy and Q-Apps: the real
 * `GroupE2eKeyLoader` reads a list whose highest key comes from a file no
 * current admin publishes, above every current admin's key. Chat then has
 * no sending key for that list and waits (`newest_key_not_current`, for the
 * group key and the admin key, whatever the send switch), never with the
 * kept key and never with the lower current one; Q-Apps'
 * `ENCRYPT_QORTAL_GROUP_DATA` keeps sealing with the highest key a current
 * admin's file holds, as on develop. A current admin's new key ends the
 * wait. Only the key list reads (the merged-list loader), main's IPC and the
 * Q-App plumbing are stand-ins.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// ── Module mocks (hoisted before any import) ────────────────────────────────
// Factories live in ./common.ts; async dynamic import is used because vi.mock()
// is hoisted before regular imports.

vi.mock('../qortal-requests', async () =>
  (await import('./common')).qortalRequestsFactory()
);
vi.mock('../../background/background', async () =>
  (await import('./common')).backgroundFactory()
);
vi.mock('../../encryption/encryption', async () =>
  (await import('./common')).encryptionFactory()
);
vi.mock('../../components/Chat/AdminSpaceInner', async () =>
  (await import('./common')).adminSpaceFactory()
);
vi.mock('../../components/Chat/MessageDisplay', async () =>
  (await import('./common')).messageDisplayFactory()
);
vi.mock('../../components/Group/Group', async () =>
  (await import('./common')).groupFactory()
);
vi.mock('../../qdn/encryption/group-encryption', async () =>
  (await import('./common')).groupEncryptionFactory()
);
vi.mock('../../qdn/publish/publish', async () =>
  (await import('./common')).publishFactory()
);
vi.mock('../../transactions/TradeBotCreateRequest', async () =>
  (await import('./common')).tradeBotCreateFactory()
);
vi.mock('../../transactions/TradeBotDeleteRequest', async () =>
  (await import('./common')).tradeBotDeleteFactory()
);
vi.mock('../../transactions/signTradeBotTransaction', async () =>
  (await import('./common')).signTradeBotFactory()
);
vi.mock('../../transactions/transactions', async () =>
  (await import('./common')).transactionsFactory()
);
vi.mock('../../utils/events', async () =>
  (await import('./common')).eventsFactory()
);
vi.mock('../../utils/fileReading/index', async () =>
  (await import('./common')).fileReadingFactory()
);
vi.mock('../../utils/memeTypes', async () =>
  (await import('./common')).mimeTypesFactory()
);
vi.mock('../../utils/queue/queue', async () =>
  (await import('./common')).queueFactory()
);
vi.mock('../../utils/utils', async () =>
  (await import('./common')).utilsFactory()
);
vi.mock('short-unique-id', async () =>
  (await import('./common')).shortUidFactory()
);
vi.mock('../../utils/decode', async () =>
  (await import('./common')).decodeFactory()
);
vi.mock('i18next', async () => (await import('./common')).i18nFactory());
vi.mock('../../i18n/i18n', async () =>
  (await import('./common')).i18nFactory()
);
vi.mock('aes-js', async () => (await import('./common')).aesFactory());
vi.mock('../../encryption/Base58', async () =>
  (await import('./common')).base58Factory()
);
vi.mock('../../encryption/ed2curve', async () =>
  (await import('./common')).ed2curveFactory()
);
vi.mock('../../encryption/nacl-fast', async () =>
  (await import('./common')).naclFactory()
);
vi.mock('asmcrypto.js', async () =>
  (await import('./common')).asmcryptoFactory()
);
vi.mock('../../hooks/useQortalMessageListener', async () =>
  (await import('./common')).messageListenerFactory()
);
vi.mock('../qapp-save-file', async () =>
  (await import('./common')).messageListenerFactory()
);
vi.mock('../../components/Group/groupKeyUnionLoader', () => ({
  loadGroupKeyUnion: vi.fn(),
}));

// ── Imports (after mocks) ────────────────────────────────────────────────────

import { getDefaultStore } from 'jotai';
import { encryptQortalGroupData } from '../get';
import { createEndpoint, getSaveWallet } from '../../background/background';
import { validateSecretKey } from '../../components/Group/Group';
import { loadGroupKeyUnion } from '../../components/Group/groupKeyUnionLoader';
import { encryptSingle } from '../../qdn/encryption/group-encryption';
import { clearQappGroupKeys } from '../qappGroupKeys';
import { groupE2eKeyStatesAtom } from '../../atoms/groupE2eKeys';
import {
  dropGroupSendingKeys,
  getGroupSendingKey,
} from '../../lib/reticulum/e2eGroupKeys';
import {
  bytesToBase64,
  keyFingerprint,
} from '../../../electron/src/reticulum-e2e';
import { GroupE2eKeyLoader } from '../../components/Group/groupE2eKeyLoader';
import { decideGroupSend } from '../../components/Chat/groupE2eSendPolicy';

// ── Helpers ──────────────────────────────────────────────────────────────────

const ACCOUNT = 'Q-admin';
const GROUP = 7_400;

const keyOf = (keyNumber: number) => new Uint8Array(32).fill(keyNumber);
/** An entry of the merged list, as the merged-list loader gives it. */
const listEntry = (keyNumber: number, current: boolean) => ({
  keyNumber,
  fingerprint: keyFingerprint(keyOf(keyNumber)),
  entry: { messageKey: bytesToBase64(keyOf(keyNumber)) },
  publisher: current ? 'Admin One' : 'Ex Admin',
  publishedAt: 100,
  current,
});

/** What the node and this account's kept files give for each list now. */
let lists: Record<'g' | 'a', ReturnType<typeof listEntry>[]>;
const unionFor = (groupId: number, scope: 'g' | 'a') => ({
  status: 'ok',
  groupId,
  scope,
  entries: lists[scope],
  collisions: [],
});

const keyStatesOfGroup = () =>
  getDefaultStore().get(groupE2eKeyStatesAtom).states[String(GROUP)] ?? null;

const decide = (wantScope: 'g' | 'a', sendSwitchOn = true) =>
  decideGroupSend({
    sendSwitchOn,
    isPrivate: true,
    keyState: keyStatesOfGroup(),
    wantScope,
    account: ACCOUNT,
    groupId: GROUP,
    locked: false,
    now: Date.now(),
  });

const expectSealedWith = (wantScope: 'g' | 'a', keyNumber: number) => {
  const decision = decide(wantScope);
  expect(decision).toMatchObject({ mode: 'seal', scope: wantScope });
  if (decision.mode !== 'seal') return;
  expect(decision.key.keyNumber).toBe(keyNumber);
  expect(decision.key.fingerprint).toBe(keyFingerprint(keyOf(keyNumber)));
  decision.key.key.fill(0);
};

let loader: GroupE2eKeyLoader | null = null;

beforeEach(() => {
  clearQappGroupKeys();
  vi.mocked(createEndpoint).mockImplementation(
    async (path: string) => `http://localhost${path}`
  );
  vi.mocked(getSaveWallet).mockResolvedValue({ address0: ACCOUNT });
  vi.mocked(encryptSingle).mockResolvedValue('SEALED');
  vi.mocked(validateSecretKey).mockReturnValue(true);
  // Q-Apps read the same lists as the key loader.
  vi.mocked(loadGroupKeyUnion).mockImplementation(
    async (groupId: number, scope: 'g' | 'a') =>
      unionFor(Number(groupId), scope) as any
  );
});

afterEach(() => {
  loader?.dispose();
  loader = null;
  dropGroupSendingKeys();
  getDefaultStore().set(groupE2eKeyStatesAtom, { account: '', states: {} });
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

const startLoader = () => {
  loader = new GroupE2eKeyLoader({
    account: ACCOUNT,
    load: async (groupId, scope) => unionFor(groupId, scope) as any,
    sendKeys: async () => ({ ok: true }),
    // Sealed events of the group were stored here: it encrypts with the
    // send switch off too.
    getMarked: async () => ({
      ok: true,
      groupIds: [GROUP],
      envelopeStoredGroupIds: [GROUP],
    }),
    mark: async () => true,
    onStates: (states) =>
      getDefaultStore().set(groupE2eKeyStatesAtom, {
        account: ACCOUNT,
        states,
      }),
  });
  loader.setGroups([{ groupId: GROUP, isAdmin: true }]);
};

// ── Tests ────────────────────────────────────────────────────────────────────

describe("a newest key held only in a former admin's kept file: chat and Q-Apps", () => {
  it("chat waits for a current admin's new key, for the group key and the admin key, while Q-Apps' ENCRYPT keeps its key", async () => {
    // Admin One's files: group keys 3 and 4, admin key 4.
    lists = {
      g: [listEntry(4, true), listEntry(3, true)],
      a: [listEntry(4, true)],
    };
    startLoader();
    await vi.waitFor(() => {
      const states = keyStatesOfGroup();
      expect(states?.g).toMatchObject({
        state: 'covered',
        currentKeyNumber: 4,
      });
      expect(states?.a).toMatchObject({
        state: 'covered',
        currentKeyNumber: 4,
      });
    });
    expectSealedWith('g', 4);
    expectSealedWith('a', 4);

    // Ex Admin added key 5 to both lists and was then removed as an admin:
    // its files are kept here, above every key a current admin's file holds.
    lists = {
      g: [listEntry(5, false), listEntry(4, true), listEntry(3, true)],
      a: [listEntry(5, false), listEntry(4, true)],
    };
    loader!.reload(GROUP);
    await vi.waitFor(() => {
      const states = keyStatesOfGroup();
      for (const scope of ['g', 'a'] as const)
        expect(states?.[scope]).toMatchObject({
          state: 'covered',
          keyNumber: 5,
          currentKeyNumber: 4,
          sendingKeyWithheld: 'newest_key_not_current',
        });
    });
    // No sending key: the copy of key 4 is gone too.
    for (const scope of ['g', 'a'] as const) {
      expect(
        getGroupSendingKey({ account: ACCOUNT, groupId: GROUP, scope })
      ).toBeNull();
      // Neither the kept key 5 nor the lower current key 4 seals, whatever
      // the switch (the group encrypts: its sealed events were stored here).
      for (const sendSwitchOn of [true, false])
        expect(decide(scope, sendSwitchOn)).toEqual({
          mode: 'wait',
          reason: 'newest_key_not_current',
        });
    }

    // Q-Apps: ENCRYPT_QORTAL_GROUP_DATA keeps the key it picks today, the
    // highest a current admin's file holds, for either list.
    await expect(
      encryptQortalGroupData({ groupId: GROUP, data64: 'aGVsbG8=' }, undefined)
    ).resolves.toBe('SEALED');
    expect(encryptSingle).toHaveBeenLastCalledWith({
      data64: 'aGVsbG8=',
      secretKeyObject: { 4: { messageKey: bytesToBase64(keyOf(4)) } },
    });
    await expect(
      encryptQortalGroupData(
        { groupId: GROUP, isAdmins: true, data64: 'aGVsbG8=' },
        undefined
      )
    ).resolves.toBe('SEALED');
    expect(encryptSingle).toHaveBeenLastCalledWith({
      data64: 'aGVsbG8=',
      secretKeyObject: { 4: { messageKey: bytesToBase64(keyOf(4)) } },
    });
    // Each list read once: nothing waits for a newer key there.
    expect(loadGroupKeyUnion).toHaveBeenCalledTimes(2);

    // A current admin makes a new group key on top: chat seals with it.
    lists = {
      ...lists,
      g: [
        listEntry(6, true),
        listEntry(5, false),
        listEntry(4, true),
        listEntry(3, true),
      ],
    };
    loader!.reload(GROUP, 'g');
    await vi.waitFor(() =>
      expect(keyStatesOfGroup()?.g).toMatchObject({
        state: 'covered',
        keyNumber: 6,
        currentKeyNumber: 6,
      })
    );
    expect(keyStatesOfGroup()?.g?.sendingKeyWithheld).toBeUndefined();
    expectSealedWith('g', 6);
    // The admin key still waits for its own new key.
    expect(decide('a')).toEqual({
      mode: 'wait',
      reason: 'newest_key_not_current',
    });
  });
});
