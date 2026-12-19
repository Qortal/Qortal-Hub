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

import {
  decryptQortalGroupData,
  encryptQortalGroupData,
  reEncryptQortalKeys,
} from '../get';
import {
  createEndpoint,
  getSaveWallet,
  sendChatGroup,
  sendChatNotification,
} from '../../background/background';
import {
  assertSignedInGroupAdmin,
  encryptAndPublishSymmetricKeyGroupChat,
} from '../../encryption/encryption';
import { validateSecretKey } from '../../components/Group/Group';
import { loadGroupKeyUnion } from '../../components/Group/groupKeyUnionLoader';
import {
  decryptSingleWithEntriesAsync,
  encryptSingle,
} from '../../qdn/encryption/group-encryption';
import { PUBLIC_NOTIFICATION_CODE_FIRST_SECRET_KEY } from '../../constants/constants';
import { simulatePermission } from './common';
import {
  clearQappGroupKeys,
  QAPP_GROUP_KEYS_REREAD_MS,
} from '../qappGroupKeys';
import { hasSessionPermission } from '../qortal-requests';
import { getDefaultStore } from 'jotai';
import { groupE2eKeyStatesAtom } from '../../atoms/groupE2eKeys';
import {
  dropGroupSendingKeys,
  getGroupSendingKey,
  setGroupSendingKey,
} from '../../lib/reticulum/e2eGroupKeys';
import {
  bytesToBase64,
  keyFingerprint,
} from '../../../electron/src/reticulum-e2e';
import {
  GROUP_KEY_MAX_PER_LIST,
  GroupE2eKeyLoader,
} from '../../components/Group/groupE2eKeyLoader';
import { publishGroupKeyUpdate } from '../../components/Group/groupKeyPublish';
import { GROUP_KEY_PUBLISHED_EVENT } from '../../components/Group/groupKeyEvents';
import { executeEvent } from '../../utils/events';

// ── Helpers ──────────────────────────────────────────────────────────────────

const K = (name: string) => `key-${name}`;
const entry = (
  keyNumber: number,
  name: string,
  { current = true, extra = {} }: { current?: boolean; extra?: object } = {}
) => ({
  keyNumber,
  fingerprint: `fp-${name}`,
  entry: { messageKey: K(name), ...extra },
  publisher: current ? 'Admin One' : 'Ex Admin',
  publishedAt: 100,
  current,
});
const union = (status: string, entries: unknown[] = [], extra = {}) => ({
  status,
  groupId: 0,
  scope: 'g',
  entries,
  collisions: [],
  ...extra,
});

/** Group data naming key `n` (its first 10 characters, then the rest). */
const dataNaming = (n: number) =>
  btoa(String(n).padStart(10, '0') + '002' + 'rest-of-the-data');

let nextGroupId = 7_000;

beforeEach(() => {
  clearQappGroupKeys();
  vi.mocked(createEndpoint).mockImplementation(
    async (path: string) => `http://localhost${path}`
  );
  vi.mocked(getSaveWallet).mockResolvedValue({ address0: 'Q-admin' });
  vi.mocked(encryptSingle).mockResolvedValue('SEALED');
  vi.mocked(validateSecretKey).mockReturnValue(true);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

// ── ENCRYPT_QORTAL_GROUP_DATA ────────────────────────────────────────────────

describe('ENCRYPT_QORTAL_GROUP_DATA on the merged key list', () => {
  it("seals with the highest key a current admin's file holds, never a former admin's", async () => {
    const groupId = nextGroupId++;
    vi.mocked(loadGroupKeyUnion).mockResolvedValue(
      union('ok', [
        entry(5, 'ex', { current: false }),
        entry(4, 'four', { extra: { recipients: ['Qa'] } }),
        entry(3, 'three'),
      ]) as any
    );
    await expect(
      encryptQortalGroupData({ groupId, data64: 'aGVsbG8=' }, undefined)
    ).resolves.toBe('SEALED');
    expect(loadGroupKeyUnion).toHaveBeenCalledWith(
      groupId,
      'g',
      expect.objectContaining({ account: 'Q-admin' })
    );
    expect(encryptSingle).toHaveBeenCalledWith({
      data64: 'aGVsbG8=',
      secretKeyObject: { 4: { messageKey: K('four') } },
    });
  });

  it('reads the admin key list for isAdmins', async () => {
    const groupId = nextGroupId++;
    vi.mocked(loadGroupKeyUnion).mockResolvedValue(
      union('ok', [entry(2, 'admin')]) as any
    );
    await encryptQortalGroupData(
      { groupId, isAdmins: true, data64: 'aGVsbG8=' },
      undefined
    );
    expect(loadGroupKeyUnion).toHaveBeenCalledWith(
      groupId,
      'a',
      expect.objectContaining({ account: 'Q-admin' })
    );
  });

  it("uses an entry with a fixed nonce only as before: from the newest admin file's own list", async () => {
    const groupId = nextGroupId++;
    const newest = { '2': { messageKey: K('two'), nonce: 'n' } };
    vi.mocked(loadGroupKeyUnion).mockResolvedValue(
      union('ok', [entry(2, 'two', { extra: { nonce: 'n' } })], {
        newestFileKeys: newest,
      }) as any
    );
    await encryptQortalGroupData({ groupId, data64: 'aGVsbG8=' }, undefined);
    expect(encryptSingle).toHaveBeenCalledWith({
      data64: 'aGVsbG8=',
      secretKeyObject: newest,
    });
  });

  it("refuses when an entry with a nonce comes with no newest file's list", async () => {
    const groupId = nextGroupId++;
    vi.mocked(loadGroupKeyUnion).mockResolvedValue(
      union('ok', [entry(2, 'two', { extra: { nonce: 'n' } })]) as any
    );
    await expect(
      encryptQortalGroupData({ groupId, data64: 'aGVsbG8=' }, undefined)
    ).rejects.toThrow('auth:message.error.invalid_secret_key');
    expect(encryptSingle).not.toHaveBeenCalled();
  });

  it("refuses with only a former admin's kept keys", async () => {
    const groupId = nextGroupId++;
    vi.mocked(loadGroupKeyUnion).mockResolvedValue(
      union('ok', [entry(5, 'ex', { current: false })]) as any
    );
    await expect(
      encryptQortalGroupData({ groupId, data64: 'aGVsbG8=' }, undefined)
    ).rejects.toThrow('question:message.error.no_group_key');
    expect(encryptSingle).not.toHaveBeenCalled();
  });

  it.each([
    ['no_file', 'question:message.error.no_group_key'],
    ['not_in_file', 'question:message.error.decrypt'],
    ['network', 'core:message.error.network_generic'],
  ])('answers %s with a reason, sealing nothing', async (status, message) => {
    const groupId = nextGroupId++;
    vi.mocked(loadGroupKeyUnion).mockResolvedValue(union(status) as any);
    await expect(
      encryptQortalGroupData({ groupId, data64: 'aGVsbG8=' }, undefined)
    ).rejects.toThrow(message);
    expect(encryptSingle).not.toHaveBeenCalled();
  });

  it('keeps the list 20 minutes per account, and reads it again when asked to', async () => {
    const groupId = nextGroupId++;
    vi.mocked(loadGroupKeyUnion).mockResolvedValue(
      union('ok', [entry(1, 'one')]) as any
    );
    await encryptQortalGroupData({ groupId, data64: 'aGVsbG8=' }, undefined);
    await encryptQortalGroupData({ groupId, data64: 'aGVsbG8=' }, undefined);
    expect(loadGroupKeyUnion).toHaveBeenCalledTimes(1);
    await encryptQortalGroupData(
      { groupId, data64: 'aGVsbG8=', refreshCache: true },
      undefined
    );
    expect(loadGroupKeyUnion).toHaveBeenCalledTimes(2);
    vi.mocked(getSaveWallet).mockResolvedValue({ address0: 'Q-other' });
    await encryptQortalGroupData({ groupId, data64: 'aGVsbG8=' }, undefined);
    expect(loadGroupKeyUnion).toHaveBeenCalledTimes(3);
  });
});

// ── DECRYPT_QORTAL_GROUP_DATA ────────────────────────────────────────────────

describe('DECRYPT_QORTAL_GROUP_DATA on the merged key list', () => {
  /** Opens only with `key` (and without a nonce if asked). */
  const opensWith = (key: string, { noNonce = false } = {}) =>
    vi
      .mocked(decryptSingleWithEntriesAsync)
      .mockImplementation(async ({ entries }) =>
        entries.some(
          (tried) => tried.messageKey === key && !(noNonce && tried.nonce)
        )
          ? 'OPENED'
          : null
      );
  /** The entries the data was tried with, in order, all in one pass. */
  const triedKeys = () => {
    expect(decryptSingleWithEntriesAsync).toHaveBeenCalledTimes(1);
    return vi.mocked(decryptSingleWithEntriesAsync).mock.calls[0][0].entries;
  };

  it('tries every key with the number the data names, then the rest', async () => {
    const groupId = nextGroupId++;
    vi.mocked(loadGroupKeyUnion).mockResolvedValue(
      union('ok', [
        entry(9, 'renumbered'),
        entry(3, 'three-new'),
        entry(3, 'three-old'),
        entry(1, 'one'),
      ]) as any
    );
    opensWith(K('renumbered'));
    await expect(
      decryptQortalGroupData({ groupId, data64: dataNaming(3) }, undefined)
    ).resolves.toBe('OPENED');
    expect(triedKeys()).toEqual([
      { messageKey: K('three-new') },
      { messageKey: K('three-old') },
      { messageKey: K('renumbered') },
      { messageKey: K('one') },
    ]);
    expect(
      vi.mocked(decryptSingleWithEntriesAsync).mock.calls[0][0].data64
    ).toBe(dataNaming(3));
  });

  it('opens with a former admin’s kept key too', async () => {
    const groupId = nextGroupId++;
    vi.mocked(loadGroupKeyUnion).mockResolvedValue(
      union('ok', [entry(5, 'ex', { current: false }), entry(4, 'four')]) as any
    );
    opensWith(K('ex'));
    await expect(
      decryptQortalGroupData({ groupId, data64: dataNaming(5) }, undefined)
    ).resolves.toBe('OPENED');
  });

  it('tries an entry with a nonce also without it', async () => {
    const groupId = nextGroupId++;
    vi.mocked(loadGroupKeyUnion).mockResolvedValue(
      union('ok', [entry(2, 'two', { extra: { nonce: 'n' } })]) as any
    );
    opensWith(K('two'), { noNonce: true });
    await expect(
      decryptQortalGroupData({ groupId, data64: dataNaming(2) }, undefined)
    ).resolves.toBe('OPENED');
    expect(triedKeys()).toEqual([
      { messageKey: K('two'), nonce: 'n' },
      { messageKey: K('two') },
    ]);
  });

  it('answers decryption failed when no key opens it', async () => {
    const groupId = nextGroupId++;
    vi.mocked(loadGroupKeyUnion).mockResolvedValue(
      union('ok', [entry(2, 'two')]) as any
    );
    opensWith(K('other'));
    await expect(
      decryptQortalGroupData({ groupId, data64: dataNaming(2) }, undefined)
    ).rejects.toThrow('question:message.error.decryption_failed');
  });

  it('reads the list again when the kept one lacks the number the data names', async () => {
    const groupId = nextGroupId++;
    vi.mocked(loadGroupKeyUnion).mockResolvedValue(
      union('ok', [entry(2, 'two')]) as any
    );
    opensWith(K('two'));
    await decryptQortalGroupData({ groupId, data64: dataNaming(2) }, undefined);
    await decryptQortalGroupData({ groupId, data64: dataNaming(2) }, undefined);
    expect(loadGroupKeyUnion).toHaveBeenCalledTimes(1);
    vi.mocked(loadGroupKeyUnion).mockResolvedValue(
      union('ok', [entry(3, 'three'), entry(2, 'two')]) as any
    );
    opensWith(K('three'));
    await expect(
      decryptQortalGroupData({ groupId, data64: dataNaming(3) }, undefined)
    ).resolves.toBe('OPENED');
    expect(loadGroupKeyUnion).toHaveBeenCalledTimes(2);
  });

  it('refuses data that names no key number, after loading the list as before', async () => {
    const groupId = nextGroupId++;
    vi.mocked(loadGroupKeyUnion).mockResolvedValue(
      union('ok', [entry(2, 'two')]) as any
    );
    await expect(
      decryptQortalGroupData({ groupId, data64: 'aGVsbG8=' }, undefined)
    ).rejects.toThrow('auth:message.error.find_secret_key');
    expect(decryptSingleWithEntriesAsync).not.toHaveBeenCalled();
  });

  it("doesn't read the list again for a number it lacked a moment ago", async () => {
    const groupId = nextGroupId++;
    vi.mocked(loadGroupKeyUnion).mockResolvedValue(
      union('ok', [entry(2, 'two')]) as any
    );
    opensWith(K('other'));
    for (let call = 0; call < 3; call++)
      await expect(
        decryptQortalGroupData({ groupId, data64: dataNaming(9) }, undefined)
      ).rejects.toThrow('question:message.error.decryption_failed');
    expect(loadGroupKeyUnion).toHaveBeenCalledTimes(1);
    // Asked to read again, it does.
    await expect(
      decryptQortalGroupData(
        { groupId, data64: dataNaming(9), refreshCache: true },
        undefined
      )
    ).rejects.toThrow('question:message.error.decryption_failed');
    expect(loadGroupKeyUnion).toHaveBeenCalledTimes(2);
  });

  it('reads a kept list again once when none of its keys opens the data: a key published since under a number it holds', async () => {
    const groupId = nextGroupId++;
    // A former admin's kept key 10 above the current keys.
    const mallorys = entry(10, 'mallory-10', { current: false });
    vi.mocked(loadGroupKeyUnion).mockResolvedValue(
      union('ok', [mallorys, entry(9, 'nine'), entry(8, 'eight')]) as any
    );
    opensWith(K('nine'));
    await decryptQortalGroupData({ groupId, data64: dataNaming(9) }, undefined);
    expect(loadGroupKeyUnion).toHaveBeenCalledTimes(1);
    // Bob, whose Hub never kept that file, made his key 10 since, and a
    // Q-App on his Hub sealed data with it.
    vi.mocked(loadGroupKeyUnion).mockResolvedValue(
      union('ok', [
        entry(10, 'bob-10'),
        mallorys,
        entry(9, 'nine'),
        entry(8, 'eight'),
      ]) as any
    );
    opensWith(K('bob-10'));
    const later = Date.now() + QAPP_GROUP_KEYS_REREAD_MS;
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(later);
    try {
      await expect(
        decryptQortalGroupData({ groupId, data64: dataNaming(10) }, undefined)
      ).resolves.toBe('OPENED');
      expect(loadGroupKeyUnion).toHaveBeenCalledTimes(2);
      // Data nothing opens doesn't read the list again within the minute.
      opensWith(K('other'));
      for (let call = 0; call < 3; call++)
        await expect(
          decryptQortalGroupData({ groupId, data64: dataNaming(10) }, undefined)
        ).rejects.toThrow('question:message.error.decryption_failed');
      expect(loadGroupKeyUnion).toHaveBeenCalledTimes(2);
    } finally {
      nowSpy.mockRestore();
    }
  });
});

// ── REENCRYPT_GROUP_KEYS ─────────────────────────────────────────────────────

describe('REENCRYPT_GROUP_KEYS for any admin, on the merged key list', () => {
  const stubGroup = (groupId: number) => {
    const fetch = vi.fn(async (url: string) => {
      if (url === `http://localhost/groups/${groupId}`) {
        return {
          ok: true,
          json: async () => ({ owner: 'Q-owner', groupName: 'Test group' }),
        };
      }
      throw new Error(`unexpected request ${url}`);
    });
    vi.stubGlobal('fetch', fetch);
    return fetch;
  };
  const published = (first = false) => ({
    data: { signature: 'TX' },
    numberOfMembers: 2,
    keyNumber: first ? 1 : 3,
    fingerprint: '0011223344556677',
    memberCount: 3,
    first,
  });

  beforeEach(() => {
    vi.mocked(assertSignedInGroupAdmin).mockResolvedValue({
      address: 'Q-admin',
      admins: ['Q-owner', 'Q-admin'],
    });
    vi.mocked(encryptAndPublishSymmetricKeyGroupChat).mockResolvedValue(
      published() as any
    );
  });

  it("lets an admin who isn't the owner add a key, carrying every key and sending the notices", async () => {
    const groupId = nextGroupId++;
    stubGroup(groupId);
    const newest = { '2': { messageKey: K('two') } };
    vi.mocked(loadGroupKeyUnion).mockResolvedValue(
      union('ok', [entry(5, 'ex', { current: false }), entry(2, 'two')], {
        newestFileKeys: newest,
      }) as any
    );
    simulatePermission(true);
    await expect(
      reEncryptQortalKeys({ groupId, addKey: false }, false, {})
    ).resolves.toBe(true);
    expect(assertSignedInGroupAdmin).toHaveBeenCalledWith(groupId);
    // A key is added whatever addKey says: the publish always adds one.
    expect(encryptAndPublishSymmetricKeyGroupChat).toHaveBeenCalledWith({
      groupId,
      account: 'Q-admin',
      previousData: {
        '5': { messageKey: K('ex') },
        '2': { messageKey: K('two') },
      },
    });
    expect(sendChatNotification).toHaveBeenCalledWith(
      { signature: 'TX' },
      groupId,
      newest,
      2
    );
    expect(sendChatGroup).not.toHaveBeenCalled();
  });

  it("refuses an account Core doesn't list as an admin, before asking", async () => {
    const groupId = nextGroupId++;
    stubGroup(groupId);
    vi.mocked(assertSignedInGroupAdmin).mockRejectedValue(
      new Error('group:message.error.not_group_admin')
    );
    const payloads = simulatePermission(true);
    await expect(reEncryptQortalKeys({ groupId }, false, {})).rejects.toThrow(
      'group:message.error.not_group_admin'
    );
    expect(payloads).toHaveLength(0);
    expect(loadGroupKeyUnion).not.toHaveBeenCalled();
    expect(encryptAndPublishSymmetricKeyGroupChat).not.toHaveBeenCalled();
  });

  it("makes a group's first key and sends the first-key code", async () => {
    const groupId = nextGroupId++;
    stubGroup(groupId);
    vi.mocked(loadGroupKeyUnion).mockResolvedValue(union('no_file') as any);
    vi.mocked(encryptAndPublishSymmetricKeyGroupChat).mockResolvedValue(
      published(true) as any
    );
    simulatePermission(true);
    await expect(reEncryptQortalKeys({ groupId }, false, {})).resolves.toBe(
      true
    );
    expect(encryptAndPublishSymmetricKeyGroupChat).toHaveBeenCalledWith({
      groupId,
      account: 'Q-admin',
      previousData: null,
    });
    expect(sendChatGroup).toHaveBeenCalledWith(
      expect.objectContaining({
        groupId,
        messageText: PUBLIC_NOTIFICATION_CODE_FIRST_SECRET_KEY,
      })
    );
    expect(sendChatNotification).not.toHaveBeenCalled();
  });

  it("publishes nothing when the key list can't be read", async () => {
    const groupId = nextGroupId++;
    stubGroup(groupId);
    vi.mocked(loadGroupKeyUnion).mockResolvedValue(union('network') as any);
    simulatePermission(true);
    await expect(reEncryptQortalKeys({ groupId }, false, {})).rejects.toThrow(
      'group:chat_keys.check_failed'
    );
    expect(encryptAndPublishSymmetricKeyGroupChat).not.toHaveBeenCalled();
  });

  it('keeps one cooldown per group however a Q-App writes its ID', async () => {
    const groupId = nextGroupId++;
    stubGroup(groupId);
    vi.mocked(loadGroupKeyUnion).mockResolvedValue(
      union('ok', [entry(2, 'two')]) as any
    );
    simulatePermission(true);
    await expect(
      reEncryptQortalKeys({ groupId: String(groupId) }, false, {})
    ).resolves.toBe(true);
    for (const written of [groupId, `0${groupId}`, `00${groupId}`])
      await expect(
        reEncryptQortalKeys({ groupId: written }, false, {})
      ).rejects.toThrow('question:message.error.reencrypt_cooldown');
    expect(encryptAndPublishSymmetricKeyGroupChat).toHaveBeenCalledTimes(1);
    expect(encryptAndPublishSymmetricKeyGroupChat).toHaveBeenCalledWith(
      expect.objectContaining({ groupId })
    );
  });

  it.each([['5.0'], ['0x5'], [' 5'], ['-5'], ['0'], [5.5], [{}]])(
    'refuses a group ID that is no plain group number (%j)',
    async (written) => {
      const fetch = stubGroup(5);
      await expect(
        reEncryptQortalKeys({ groupId: written }, false, {})
      ).rejects.toThrow('question:message.error.fetch_group');
      expect(fetch).not.toHaveBeenCalled();
      expect(loadGroupKeyUnion).not.toHaveBeenCalled();
    }
  );

  it('names the group in the permission dialog in the language of the window', async () => {
    const groupId = nextGroupId++;
    stubGroup(groupId);
    vi.mocked(loadGroupKeyUnion).mockResolvedValue(
      union('ok', [entry(2, 'two')]) as any
    );
    const payloads = simulatePermission(true);
    await reEncryptQortalKeys({ groupId }, false, {});
    expect(payloads[0]).toMatchObject({
      highlightedText: 'group:group.group_name',
    });
  });

  it('says how long to wait, in the language of the window, right after a key was added', async () => {
    const groupId = nextGroupId++;
    stubGroup(groupId);
    vi.mocked(loadGroupKeyUnion).mockResolvedValue(
      union('ok', [entry(2, 'two')]) as any
    );
    simulatePermission(true);
    await reEncryptQortalKeys({ groupId }, false, {});
    await expect(reEncryptQortalKeys({ groupId }, false, {})).rejects.toThrow(
      'question:message.error.reencrypt_cooldown'
    );
  });
});

// ── Deep review round 2 ──────────────────────────────────────────────────────

describe('a newer group key this Hub knows of', () => {
  const realKey = (fill: number) => new Uint8Array(32).fill(fill);
  const stubGroup = (groupId: number) =>
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url === `http://localhost/groups/${groupId}`)
          return {
            ok: true,
            json: async () => ({ owner: 'Q-owner', groupName: 'Test group' }),
          };
        throw new Error(`unexpected request ${url}`);
      })
    );

  afterEach(() => {
    dropGroupSendingKeys();
    getDefaultStore().set(groupE2eKeyStatesAtom, { account: '', states: {} });
  });

  it('seals with the key this Hub just published, not the list read before it', async () => {
    const groupId = nextGroupId++;
    stubGroup(groupId);
    vi.mocked(assertSignedInGroupAdmin).mockResolvedValue({
      address: 'Q-admin',
      admins: ['Q-admin'],
    } as any);
    vi.mocked(loadGroupKeyUnion).mockResolvedValue(
      union('ok', [entry(2, 'two')]) as any
    );
    await encryptQortalGroupData({ groupId, data64: 'aGVsbG8=' }, undefined);
    expect(encryptSingle).toHaveBeenLastCalledWith({
      data64: 'aGVsbG8=',
      secretKeyObject: { 2: { messageKey: K('two') } },
    });
    // REENCRYPT adds key 3; QDN serves the new file.
    vi.mocked(encryptAndPublishSymmetricKeyGroupChat).mockResolvedValue({
      data: { signature: 'TX' },
      numberOfMembers: 1,
      keyNumber: 3,
      fingerprint: '0011223344556677',
      memberCount: 2,
      first: false,
    } as any);
    simulatePermission(true);
    await expect(reEncryptQortalKeys({ groupId }, false, {})).resolves.toBe(
      true
    );
    vi.mocked(loadGroupKeyUnion).mockResolvedValue(
      union('ok', [entry(3, 'three'), entry(2, 'two')]) as any
    );
    await encryptQortalGroupData({ groupId, data64: 'aGVsbG8=' }, undefined);
    expect(encryptSingle).toHaveBeenLastCalledWith({
      data64: 'aGVsbG8=',
      secretKeyObject: { 3: { messageKey: K('three') } },
    });
  });

  it.each([
    ['g', false],
    ['a', true],
  ] as const)(
    "reads the list again when the key loader's sending key is above the list's (%s)",
    async (scope, isAdmins) => {
      const groupId = nextGroupId++;
      vi.mocked(loadGroupKeyUnion).mockResolvedValue(
        union('ok', [entry(7, 'seven')]) as any
      );
      await encryptQortalGroupData(
        { groupId, isAdmins, data64: 'aGVsbG8=' },
        undefined
      );
      // A validated notice made the loader load key 8.
      setGroupSendingKey({
        account: 'Q-admin',
        groupId,
        scope,
        key: {
          keyNumber: 8,
          fingerprint: keyFingerprint(realKey(8)),
          key: realKey(8),
        },
      });
      vi.mocked(loadGroupKeyUnion).mockResolvedValue(
        union('ok', [entry(8, 'eight'), entry(7, 'seven')]) as any
      );
      await encryptQortalGroupData(
        { groupId, isAdmins, data64: 'aGVsbG8=' },
        undefined
      );
      expect(loadGroupKeyUnion).toHaveBeenCalledTimes(2);
      expect(encryptSingle).toHaveBeenLastCalledWith({
        data64: 'aGVsbG8=',
        secretKeyObject: { 8: { messageKey: K('eight') } },
      });
    }
  );

  it("seals with a freshly read list's key when the loader's sending key stays above it (the loader's is the older read)", async () => {
    const groupId = nextGroupId++;
    vi.mocked(loadGroupKeyUnion).mockResolvedValue(
      union('ok', [entry(7, 'seven')]) as any
    );
    setGroupSendingKey({
      account: 'Q-admin',
      groupId,
      scope: 'g',
      key: {
        keyNumber: 8,
        fingerprint: keyFingerprint(realKey(8)),
        key: realKey(8),
      },
    });
    await expect(
      encryptQortalGroupData({ groupId, data64: 'aGVsbG8=' }, undefined)
    ).resolves.toBe('SEALED');
    await expect(
      encryptQortalGroupData({ groupId, data64: 'aGVsbG8=' }, undefined)
    ).resolves.toBe('SEALED');
    // Read once, and not again within the minute.
    expect(loadGroupKeyUnion).toHaveBeenCalledTimes(1);
    expect(encryptSingle).toHaveBeenLastCalledWith({
      data64: 'aGVsbG8=',
      secretKeyObject: { 7: { messageKey: K('seven') } },
    });
  });

  it('waits for a key a notice named: the list is read again, and nothing is sealed with the key it replaces', async () => {
    const groupId = nextGroupId++;
    vi.mocked(loadGroupKeyUnion).mockResolvedValue(
      union('ok', [entry(7, 'seven')]) as any
    );
    await encryptQortalGroupData({ groupId, data64: 'aGVsbG8=' }, undefined);
    getDefaultStore().set(groupE2eKeyStatesAtom, {
      account: 'Q-admin',
      states: {
        [String(groupId)]: {
          g: {
            state: 'covered',
            marked: true,
            currentKeyNumber: 7,
            awaitingKey: { keyNumber: 8, until: Date.now() + 60_000 },
          },
        },
      },
    });
    await expect(
      encryptQortalGroupData({ groupId, data64: 'aGVsbG8=' }, undefined)
    ).rejects.toThrow('group:chat_keys.getting_new_key');
    expect(loadGroupKeyUnion).toHaveBeenCalledTimes(2);
    expect(encryptSingle).toHaveBeenCalledTimes(1);
    // Once the list holds it, it seals with it.
    vi.mocked(loadGroupKeyUnion).mockResolvedValue(
      union('ok', [entry(8, 'eight'), entry(7, 'seven')]) as any
    );
    await encryptQortalGroupData(
      { groupId, data64: 'aGVsbG8=', refreshCache: true },
      undefined
    );
    expect(encryptSingle).toHaveBeenLastCalledWith({
      data64: 'aGVsbG8=',
      secretKeyObject: { 8: { messageKey: K('eight') } },
    });
  });

  it("seals as before once the wait for a notice's key has run out", async () => {
    const groupId = nextGroupId++;
    vi.mocked(loadGroupKeyUnion).mockResolvedValue(
      union('ok', [entry(7, 'seven')]) as any
    );
    getDefaultStore().set(groupE2eKeyStatesAtom, {
      account: 'Q-admin',
      states: {
        [String(groupId)]: {
          g: {
            state: 'covered',
            marked: true,
            awaitingKey: { keyNumber: 8, until: Date.now() - 1 },
          },
        },
      },
    });
    await expect(
      encryptQortalGroupData({ groupId, data64: 'aGVsbG8=' }, undefined)
    ).resolves.toBe('SEALED');
  });
});

describe("a newest key held only in a former admin's kept file", () => {
  afterEach(() => {
    dropGroupSendingKeys();
    getDefaultStore().set(groupE2eKeyStatesAtom, { account: '', states: {} });
  });

  it.each([
    ['g', false],
    ['a', true],
  ] as const)(
    "still seals with the highest key a current admin's file holds while chat's sending key is withheld (%s)",
    async (scope, isAdmins) => {
      const groupId = nextGroupId++;
      vi.mocked(loadGroupKeyUnion).mockResolvedValue(
        union('ok', [entry(5, 'ex', { current: false }), entry(4, 'four')], {
          scope,
        }) as any
      );
      // The key loader holds no sending key for the list and says why.
      getDefaultStore().set(groupE2eKeyStatesAtom, {
        account: 'Q-admin',
        states: {
          [String(groupId)]: {
            [scope]: {
              state: 'covered',
              marked: true,
              keyNumber: 5,
              currentKeyNumber: 4,
              sendingKeyWithheld: 'newest_key_not_current',
            },
          },
        },
      });
      await expect(
        encryptQortalGroupData(
          { groupId, isAdmins, data64: 'aGVsbG8=' },
          undefined
        )
      ).resolves.toBe('SEALED');
      expect(encryptSingle).toHaveBeenCalledWith({
        data64: 'aGVsbG8=',
        secretKeyObject: { 4: { messageKey: K('four') } },
      });
      // Read once: no newer key is named, nothing waits.
      expect(loadGroupKeyUnion).toHaveBeenCalledTimes(1);
    }
  );

  it("reads a kept list again for the key loader's current key while chat's sending key is withheld", async () => {
    const groupId = nextGroupId++;
    const realKey = (fill: number) => new Uint8Array(32).fill(fill);
    const loaderEntry = (keyNumber: number, current: boolean) => ({
      keyNumber,
      fingerprint: keyFingerprint(realKey(keyNumber)),
      entry: { messageKey: bytesToBase64(realKey(keyNumber)) },
      publisher: current ? 'Admin One' : 'Ex Admin',
      publishedAt: 100,
      current,
    });
    // A Q-App seals once: list [7] is kept 20 minutes.
    vi.mocked(loadGroupKeyUnion).mockResolvedValue(
      union('ok', [entry(7, 'seven')]) as any
    );
    await encryptQortalGroupData({ groupId, data64: 'aGVsbG8=' }, undefined);
    // The real group key loader: a current admin adds key 8, another admin
    // adds 9 and is then demoted (their file is kept here).
    let loaded: unknown = union('ok', [
      loaderEntry(8, true),
      loaderEntry(7, true),
    ]);
    let nowSpy: { mockRestore: () => void } | undefined;
    const loader = new GroupE2eKeyLoader({
      account: 'Q-admin',
      load: async () => loaded as any,
      sendKeys: async () => ({ ok: true }),
      getMarked: async () => ({ ok: true, groupIds: [groupId] }),
      mark: async () => true,
      onStates: (states) =>
        getDefaultStore().set(groupE2eKeyStatesAtom, {
          account: 'Q-admin',
          states,
        }),
    });
    try {
      loader.setGroups([{ groupId, isAdmin: false }]);
      await vi.waitFor(() =>
        expect(
          getDefaultStore().get(groupE2eKeyStatesAtom).states[String(groupId)]
            ?.g?.currentKeyNumber
        ).toBe(8)
      );
      loaded = union('ok', [
        loaderEntry(9, false),
        loaderEntry(8, true),
        loaderEntry(7, true),
      ]);
      loader.reload(groupId);
      await vi.waitFor(() =>
        expect(
          getDefaultStore().get(groupE2eKeyStatesAtom).states[String(groupId)]
            ?.g
        ).toMatchObject({
          keyNumber: 9,
          currentKeyNumber: 8,
          sendingKeyWithheld: 'newest_key_not_current',
        })
      );
      expect(
        getGroupSendingKey({ account: 'Q-admin', groupId, scope: 'g' })
      ).toBeNull();
      // Q-Apps' own fresh read of the list.
      vi.mocked(loadGroupKeyUnion).mockResolvedValue(
        union('ok', [
          entry(9, 'ex', { current: false }),
          entry(8, 'eight'),
          entry(7, 'seven'),
        ]) as any
      );
      await encryptQortalGroupData({ groupId, data64: 'aGVsbG8=' }, undefined);
      expect(loadGroupKeyUnion).toHaveBeenCalledTimes(2);
      expect(encryptSingle).toHaveBeenLastCalledWith({
        data64: 'aGVsbG8=',
        secretKeyObject: { 8: { messageKey: K('eight') } },
      });
      // Not read again, not even a minute later: the list holds that key,
      // and the kept 9 (which nothing seals with) is never a reason.
      await encryptQortalGroupData({ groupId, data64: 'aGVsbG8=' }, undefined);
      const later = Date.now() + QAPP_GROUP_KEYS_REREAD_MS + 1_000;
      nowSpy = vi.spyOn(Date, 'now').mockReturnValue(later);
      await encryptQortalGroupData({ groupId, data64: 'aGVsbG8=' }, undefined);
      expect(loadGroupKeyUnion).toHaveBeenCalledTimes(2);
      expect(encryptSingle).toHaveBeenLastCalledWith({
        data64: 'aGVsbG8=',
        secretKeyObject: { 8: { messageKey: K('eight') } },
      });
    } finally {
      nowSpy?.mockRestore();
      loader.dispose();
    }
  });
});

describe('requests at the same time share one load', () => {
  it('ten requests for one list while it loads make one load', async () => {
    const groupId = nextGroupId++;
    let finish: (value: unknown) => void = () => undefined;
    vi.mocked(loadGroupKeyUnion).mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }) as any
    );
    vi.mocked(decryptSingleWithEntriesAsync).mockResolvedValue('OPENED');
    const requests = Array.from({ length: 10 }, () =>
      decryptQortalGroupData({ groupId, data64: dataNaming(2) }, undefined)
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    finish(union('ok', [entry(2, 'two')]));
    await expect(Promise.all(requests)).resolves.toEqual(
      new Array(10).fill('OPENED')
    );
    expect(loadGroupKeyUnion).toHaveBeenCalledTimes(1);
  });

  it('gives the loader one cache of opened files for every load', async () => {
    const one = nextGroupId++;
    const two = nextGroupId++;
    vi.mocked(loadGroupKeyUnion).mockResolvedValue(
      union('ok', [entry(2, 'two')]) as any
    );
    await encryptQortalGroupData(
      { groupId: one, data64: 'aGVsbG8=' },
      undefined
    );
    await encryptQortalGroupData(
      { groupId: two, data64: 'aGVsbG8=' },
      undefined
    );
    const [[, , first], [, , second]] = vi.mocked(loadGroupKeyUnion).mock
      .calls as any;
    expect(first.cache).toBeInstanceOf(Map);
    expect(second.cache).toBe(first.cache);
  });

  it("keeps a list that didn't load as ok a minute, not 20", async () => {
    const groupId = nextGroupId++;
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.mocked(loadGroupKeyUnion).mockResolvedValue(union('network') as any);
      for (let i = 0; i < 3; i++)
        await expect(
          encryptQortalGroupData({ groupId, data64: 'aGVsbG8=' }, undefined)
        ).rejects.toThrow('core:message.error.network_generic');
      expect(loadGroupKeyUnion).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(61_000);
      await expect(
        encryptQortalGroupData({ groupId, data64: 'aGVsbG8=' }, undefined)
      ).rejects.toThrow('core:message.error.network_generic');
      expect(loadGroupKeyUnion).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('DECRYPT with the keys held, whatever the list says', () => {
  const opensWithKey = (key: string) =>
    vi
      .mocked(decryptSingleWithEntriesAsync)
      .mockImplementation(async ({ entries }) =>
        entries.some((tried) => tried.messageKey === key) ? 'OPENED' : null
      );

  it.each([
    ['not_in_file', 'question:message.error.decrypt'],
    ['network', 'core:message.error.network_generic'],
  ])(
    'opens data a kept key opens when the list answers %s, and says why when none does',
    async (status, message) => {
      const groupId = nextGroupId++;
      vi.mocked(loadGroupKeyUnion).mockResolvedValue(
        union(status, [entry(3, 'three', { current: false })]) as any
      );
      opensWithKey(K('three'));
      await expect(
        decryptQortalGroupData({ groupId, data64: dataNaming(3) }, undefined)
      ).resolves.toBe('OPENED');
      opensWithKey(K('other'));
      await expect(
        decryptQortalGroupData({ groupId, data64: dataNaming(3) }, undefined)
      ).rejects.toThrow(message);
      // ENCRYPT still seals nothing outside ok.
      await expect(
        encryptQortalGroupData({ groupId, data64: 'aGVsbG8=' }, undefined)
      ).rejects.toThrow(message);
      expect(encryptSingle).not.toHaveBeenCalled();
    }
  );

  it('opens with kept keys when no admin has a registered name', async () => {
    const groupId = nextGroupId++;
    vi.mocked(loadGroupKeyUnion).mockResolvedValue(
      union('no_admin_names', [entry(3, 'three', { current: false })]) as any
    );
    opensWithKey(K('three'));
    await expect(
      decryptQortalGroupData({ groupId, data64: dataNaming(3) }, undefined)
    ).resolves.toBe('OPENED');
  });

  it("says the list's reason when no key is held at all", async () => {
    const groupId = nextGroupId++;
    vi.mocked(loadGroupKeyUnion).mockResolvedValue(union('no_file') as any);
    await expect(
      decryptQortalGroupData({ groupId, data64: dataNaming(3) }, undefined)
    ).rejects.toThrow('question:message.error.no_group_key');
    expect(decryptSingleWithEntriesAsync).not.toHaveBeenCalled();
  });
});

describe('how many keys DECRYPT tries', () => {
  it("tries every key with the data's number, then at most the highest keys main keeps", async () => {
    const groupId = nextGroupId++;
    const many = Array.from({ length: GROUP_KEY_MAX_PER_LIST + 50 }, (_, i) =>
      entry(GROUP_KEY_MAX_PER_LIST + 100 - i, `k${i}`)
    );
    // The number the data names, low in the list.
    many.push(entry(3, 'named-a'), entry(3, 'named-b'));
    vi.mocked(loadGroupKeyUnion).mockResolvedValue(union('ok', many) as any);
    vi.mocked(decryptSingleWithEntriesAsync).mockResolvedValue(null);
    await expect(
      decryptQortalGroupData({ groupId, data64: dataNaming(3) }, undefined)
    ).rejects.toThrow('question:message.error.decryption_failed');
    const tried = vi.mocked(decryptSingleWithEntriesAsync).mock.calls[0][0]
      .entries;
    expect(tried.slice(0, 2)).toEqual([
      { messageKey: K('named-a') },
      { messageKey: K('named-b') },
    ]);
    expect(tried).toHaveLength(2 + GROUP_KEY_MAX_PER_LIST);
    expect(tried[2]).toEqual({ messageKey: K('k0') });
  });
});

describe("a Q-App's group ID", () => {
  it('keeps one list per group however its ID is written', async () => {
    const groupId = nextGroupId++;
    vi.mocked(loadGroupKeyUnion).mockResolvedValue(
      union('ok', [entry(2, 'two')]) as any
    );
    for (const written of [groupId, String(groupId), `0${groupId}`])
      await encryptQortalGroupData(
        { groupId: written, data64: 'aGVsbG8=' },
        undefined
      );
    expect(loadGroupKeyUnion).toHaveBeenCalledTimes(1);
    expect(vi.mocked(loadGroupKeyUnion).mock.calls[0][0]).toBe(groupId);
  });

  it.each([['abc'], [-5], [5.5], ['5.0'], [{}]])(
    'refuses a group ID that is no plain group number (%j), in words',
    async (written) => {
      await expect(
        encryptQortalGroupData(
          { groupId: written, data64: 'aGVsbG8=' },
          undefined
        )
      ).rejects.toThrow('question:message.error.fetch_group');
      await expect(
        decryptQortalGroupData(
          { groupId: written, data64: dataNaming(2) },
          undefined
        )
      ).rejects.toThrow('question:message.error.fetch_group');
      expect(loadGroupKeyUnion).not.toHaveBeenCalled();
    }
  );
});

describe('REENCRYPT requests at the same time', () => {
  it('two at once publish one key; the other waits out the cooldown', async () => {
    const groupId = nextGroupId++;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        json: async () => ({ owner: 'Q-owner', groupName: 'Test group' }),
      }))
    );
    vi.mocked(assertSignedInGroupAdmin).mockResolvedValue({
      address: 'Q-admin',
      admins: ['Q-admin'],
    } as any);
    vi.mocked(hasSessionPermission).mockReturnValue(true);
    vi.mocked(loadGroupKeyUnion).mockResolvedValue(
      union('ok', [entry(2, 'two')]) as any
    );
    vi.mocked(encryptAndPublishSymmetricKeyGroupChat).mockResolvedValue({
      data: { signature: 'TX' },
      numberOfMembers: 1,
      keyNumber: 3,
      fingerprint: '0011223344556677',
      memberCount: 2,
      first: false,
    } as any);
    const appInfo = { tabId: 't', name: 'App' };
    let results: PromiseSettledResult<unknown>[];
    try {
      results = await Promise.allSettled([
        reEncryptQortalKeys({ groupId }, false, appInfo),
        reEncryptQortalKeys({ groupId }, false, appInfo),
      ]);
    } finally {
      vi.mocked(hasSessionPermission).mockReset();
    }
    expect(results.map((r) => r.status).sort()).toEqual([
      'fulfilled',
      'rejected',
    ]);
    expect(
      (results.find((r) => r.status === 'rejected') as PromiseRejectedResult)
        .reason.message
    ).toBe('question:message.error.reencrypt_cooldown');
    expect(encryptAndPublishSymmetricKeyGroupChat).toHaveBeenCalledTimes(1);
  });

  it('gives the cooldown back when nothing was published', async () => {
    const groupId = nextGroupId++;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        json: async () => ({ owner: 'Q-owner', groupName: 'Test group' }),
      }))
    );
    vi.mocked(assertSignedInGroupAdmin).mockResolvedValue({
      address: 'Q-admin',
      admins: ['Q-admin'],
    } as any);
    vi.mocked(loadGroupKeyUnion).mockResolvedValue(union('network') as any);
    simulatePermission(true);
    await expect(reEncryptQortalKeys({ groupId }, false, {})).rejects.toThrow(
      'group:chat_keys.check_failed'
    );
    vi.mocked(loadGroupKeyUnion).mockResolvedValue(
      union('ok', [entry(2, 'two')]) as any
    );
    vi.mocked(encryptAndPublishSymmetricKeyGroupChat).mockResolvedValue({
      data: { signature: 'TX' },
      numberOfMembers: 1,
      keyNumber: 3,
      fingerprint: '0011223344556677',
      memberCount: 2,
      first: false,
    } as any);
    simulatePermission(true);
    await expect(reEncryptQortalKeys({ groupId }, false, {})).resolves.toBe(
      true
    );
  });
});

// A key file's new version reaches QDN's search (and so the merged list) only
// once its transaction is confirmed. A second key update in that time, from
// another entry point, would read the list without the first key, number its
// key like the first, and its file (same name and identifier) would replace
// the first on QDN.
describe('a key published here, then REENCRYPT_GROUP_KEYS before QDN serves it', () => {
  const realKey = (fill: number) => new Uint8Array(32).fill(fill);
  const loaderEntry = (keyNumber: number) => ({
    keyNumber,
    fingerprint: keyFingerprint(realKey(keyNumber)),
    entry: { messageKey: bytesToBase64(realKey(keyNumber)) },
    publisher: 'Admin One',
    publishedAt: 100,
    current: true,
  });

  afterEach(() => {
    dropGroupSendingKeys();
    getDefaultStore().set(groupE2eKeyStatesAtom, { account: '', states: {} });
  });

  it('numbers no second key on the list the first key went on', async () => {
    const groupId = nextGroupId++;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url === `http://localhost/groups/${groupId}`)
          return {
            ok: true,
            json: async () => ({ owner: 'Q-owner', groupName: 'Test group' }),
          };
        throw new Error(`unexpected request ${url}`);
      })
    );
    vi.mocked(assertSignedInGroupAdmin).mockResolvedValue({
      address: 'Q-admin',
      admins: ['Q-admin'],
    } as any);
    vi.mocked(encryptAndPublishSymmetricKeyGroupChat).mockResolvedValue({
      data: { signature: 'TX2' },
      numberOfMembers: 1,
      keyNumber: 3,
      fingerprint: '0011223344556677',
      memberCount: 2,
      first: false,
    } as any);
    // What QDN serves until the new version's transaction is confirmed: the
    // admin's file with keys 1 and 2.
    vi.mocked(loadGroupKeyUnion).mockResolvedValue(
      union('ok', [entry(2, 'two'), entry(1, 'one')], {
        newestFileKeys: {
          '2': { messageKey: K('two') },
          '1': { messageKey: K('one') },
        },
      }) as any
    );
    // The group key loader for this account, as it runs in the window.
    const loader = new GroupE2eKeyLoader({
      account: 'Q-admin',
      load: async () => union('ok', [loaderEntry(2), loaderEntry(1)]) as any,
      sendKeys: async () => ({ ok: true }),
      getMarked: async () => ({ ok: true, groupIds: [groupId] }),
      mark: async () => true,
      onStates: (states) =>
        getDefaultStore().set(groupE2eKeyStatesAtom, {
          account: 'Q-admin',
          states,
        }),
    });
    try {
      loader.setGroups([{ groupId, isAdmin: true }]);
      await vi.waitFor(() =>
        expect(
          getDefaultStore().get(groupE2eKeyStatesAtom).states[String(groupId)]
            ?.g?.currentKeyNumber
        ).toBe(2)
      );

      // 1. The admin panel or the key prompt publishes key 3.
      const panel = await publishGroupKeyUpdate(
        { groupId, scope: 'g' },
        {
          publish: async () => ({
            signature: 'TX1',
            groupKey: {
              keyNumber: 3,
              fingerprint: 'aabbccddeeff0011',
              memberCount: 2,
              first: false,
            },
          }),
          sendNotice: async () => ({ ok: true }),
        }
      );
      expect(panel).toMatchObject({ ok: true, keyNumber: 3 });
      expect(executeEvent).toHaveBeenCalledWith(
        GROUP_KEY_PUBLISHED_EVENT,
        expect.objectContaining({ groupId, keyNumber: 3 })
      );
      // What useGroupE2eKeyLoader does with that event.
      loader.ownPublish({ groupId, scope: 'g', keyNumber: 3 });

      // 2. A Q-App asks REENCRYPT_GROUP_KEYS; the admin accepts.
      simulatePermission(true);
      await expect(reEncryptQortalKeys({ groupId }, false, {})).rejects.toThrow(
        'group:message.error.key_publish_busy'
      );
      expect(encryptAndPublishSymmetricKeyGroupChat).not.toHaveBeenCalled();

      // 3. Once the list read holds key 3 (under any number), it goes.
      vi.mocked(loadGroupKeyUnion).mockResolvedValue(
        union('ok', [
          { ...entry(3, 'three'), fingerprint: 'aabbccddeeff0011' },
          entry(2, 'two'),
          entry(1, 'one'),
        ]) as any
      );
      simulatePermission(true);
      await expect(reEncryptQortalKeys({ groupId }, false, {})).resolves.toBe(
        true
      );
      expect(
        Object.keys(
          vi.mocked(encryptAndPublishSymmetricKeyGroupChat).mock.calls[0][0]
            .previousData ?? {}
        )
      ).toEqual(['1', '2', '3']);
    } finally {
      loader.dispose();
    }
  });
});
