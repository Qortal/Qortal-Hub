import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Group keys are encrypted to the public keys the node lists for the group's
// members (or admins). These tests check that a key which does not derive its
// member's address stops the publish before anything is encrypted.

const NODE = 'http://127.0.0.1:12391';

// src/test/setup.ts stubs asmcrypto out; address checks need the real SHA-256.
vi.mock('asmcrypto.js/asmcrypto.all.js', async (importOriginal) =>
  importOriginal()
);
vi.mock('../background/background.ts', () => ({
  getBaseApi: vi.fn(async () => 'http://127.0.0.1:12391'),
}));
vi.mock('../background/background', () => ({
  getBaseApi: vi.fn(async () => 'http://127.0.0.1:12391'),
}));
vi.mock('../qdn/publish/publish.ts', () => ({
  publishData: vi.fn(async () => ({ signature: 'PUBLISHED' })),
}));
// A 32-byte key; the `nonce` must never reach a new key entry.
const NEW_KEY = btoa(String.fromCharCode(...new Array(32).fill(7)));
vi.mock('../qdn/encryption/group-encryption.ts', () => ({
  createSymmetricKeyAndNonce: vi.fn(() => ({
    messageKey: btoa(String.fromCharCode(...new Array(32).fill(7))),
    nonce: 'N',
  })),
  decryptGroupData: vi.fn(),
  encryptDataGroup: vi.fn(() => 'ENCRYPTED'),
  objectToBase64: vi.fn(async () => 'BASE64'),
}));
// The signed-in account; tests set a real address where its key is checked.
const wallet = vi.hoisted(() => ({ address0: 'QselfAddress' }));
vi.mock('../utils/chromeStorage.ts', () => ({
  getData: vi.fn(async (key: string) => {
    if (key === 'keyPair') return { privateKey: 'PRIV', publicKey: 'PUB' };
    if (key === 'walletInfo') return { address0: wallet.address0 };
    throw new Error(`No ${key}`);
  }),
}));

import Base58Untyped from './Base58';
import publicKeyToAddressUntyped from '../utils/generateWallet/publicKeyToAddress';
import {
  encryptAndPublishSymmetricKeyGroupChat,
  encryptAndPublishSymmetricKeyGroupChatForAdmins,
  getPublicKeysByAddress,
} from './encryption';
import { PublicKeyMismatchError } from './addressKeyCheck';
import {
  encryptDataGroup,
  objectToBase64,
} from '../qdn/encryption/group-encryption.ts';
import { publishData } from '../qdn/publish/publish.ts';

const Base58 = Base58Untyped as any;
const publicKeyToAddress = publicKeyToAddressUntyped as any;

function account(fill: number) {
  const bytes = new Uint8Array(32).fill(fill);
  return {
    publicKey: Base58.encode(bytes) as string,
    address: String(publicKeyToAddress(bytes)),
  };
}

// Member-A and Member-B are in group 7; Account-C is not.
const memberA = account(11);
const memberB = account(12);
const accountC = account(13);

type Accounts = Record<string, { publicKey?: string }>;

/**
 * A node with group 7 = [Member-A, Member-B], its admins `admins` (the
 * signed-in account by default), and the given account records.
 */
function stubNode(
  accounts: Accounts,
  {
    admins = ['self'],
    membersOk = true,
    adminsOk = true,
    named = true,
  }: {
    admins?: string[];
    membersOk?: boolean;
    adminsOk?: boolean;
    named?: boolean;
  } = {}
) {
  const fetchMock = vi.fn(async (url: string) => {
    const path = url.slice(NODE.length);
    let body: unknown;
    if (path.startsWith('/groups/members/7') && path.includes('onlyAdmins')) {
      // A failed answer is refused whatever its body says.
      if (!adminsOk)
        return {
          ok: false,
          json: async () => ({ members: [{ member: wallet.address0 }] }),
        };
      body = {
        members: admins.map((member) =>
          member === 'self' ? { member: wallet.address0 } : { member }
        ),
      };
    } else if (path.startsWith('/groups/members/7')) {
      if (!membersOk)
        return {
          ok: false,
          json: async () => ({ members: [{ member: memberA.address }] }),
        };
      body = {
        members: [{ member: memberA.address }, { member: memberB.address }],
      };
    } else if (path.startsWith('/names/primary/')) {
      // Core's answer for an account without a name lists no name.
      body = named
        ? { name: 'Publisher' }
        : { owner: path.slice('/names/primary/'.length) };
    } else if (path.startsWith('/addresses/')) {
      const address = path.slice('/addresses/'.length);
      body = { address, ...(accounts[address] || {}) };
    } else {
      throw new Error(`unexpected request ${url}`);
    }
    return {
      ok: true,
      json: async () => body,
      text: async () => JSON.stringify(body),
    };
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

beforeEach(() => {
  wallet.address0 = 'QselfAddress';
  vi.mocked(encryptDataGroup).mockClear();
  vi.mocked(publishData).mockClear();
  vi.mocked(objectToBase64).mockClear();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('group key recipients', () => {
  it('returns the member keys when each derives its address', async () => {
    stubNode({
      [memberA.address]: { publicKey: memberA.publicKey },
      [memberB.address]: { publicKey: memberB.publicKey },
    });
    await expect(
      getPublicKeysByAddress([memberA.address, memberB.address])
    ).resolves.toEqual([memberA.publicKey, memberB.publicKey]);
  });

  it("refuses a member record that holds another account's key", async () => {
    stubNode({
      [memberA.address]: { publicKey: memberA.publicKey },
      [memberB.address]: { publicKey: accountC.publicKey },
    });
    await expect(
      getPublicKeysByAddress([memberA.address, memberB.address])
    ).rejects.toThrow(PublicKeyMismatchError);
  });

  it('refuses a member record without a key', async () => {
    stubNode({ [memberA.address]: {} });
    await expect(getPublicKeysByAddress([memberA.address])).rejects.toThrow(
      PublicKeyMismatchError
    );
  });

  it('refuses an entry that is not an address without asking the node', async () => {
    const fetchMock = stubNode({});
    await expect(getPublicKeysByAddress(['not-an-address'])).rejects.toThrow(
      PublicKeyMismatchError
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('publishes a new group key to the checked member keys', async () => {
    stubNode({
      [memberA.address]: { publicKey: memberA.publicKey },
      [memberB.address]: { publicKey: memberB.publicKey },
    });
    await encryptAndPublishSymmetricKeyGroupChat({
      groupId: 7,
      previousData: null,
    });
    expect(vi.mocked(encryptDataGroup).mock.calls[0][0].publicKeys).toEqual([
      memberA.publicKey,
      memberB.publicKey,
    ]);
    expect(publishData).toHaveBeenCalledTimes(1);
  });

  it("encrypts and publishes nothing when a member record holds another account's key", async () => {
    stubNode({
      [memberA.address]: { publicKey: memberA.publicKey },
      [memberB.address]: { publicKey: accountC.publicKey },
    });
    await expect(
      encryptAndPublishSymmetricKeyGroupChat({ groupId: 7, previousData: null })
    ).rejects.toThrow();
    expect(encryptDataGroup).not.toHaveBeenCalled();
    expect(publishData).not.toHaveBeenCalled();
  });

  it("encrypts and publishes nothing for admins when an admin record holds another account's key", async () => {
    stubNode(
      { [memberA.address]: { publicKey: accountC.publicKey } },
      { admins: ['self', memberA.address] }
    );
    await expect(
      encryptAndPublishSymmetricKeyGroupChatForAdmins({
        groupId: 7,
        previousData: null,
      })
    ).rejects.toThrow();
    expect(encryptDataGroup).not.toHaveBeenCalled();
    expect(publishData).not.toHaveBeenCalled();
  });
});

const selfAccount = account(14);
const unnamedAdmin = account(15);
const oldKey = btoa(String.fromCharCode(...new Array(32).fill(3)));

/** The key list a publish sealed (objectToBase64's input). */
const sealedList = () =>
  vi.mocked(objectToBase64).mock.calls[0][0] as Record<
    string,
    Record<string, unknown>
  >;

describe('publishing a key: any admin, every time a new key', () => {
  const members = {
    [memberA.address]: { publicKey: memberA.publicKey },
    [memberB.address]: { publicKey: memberB.publicKey },
  };

  it("refuses an account Core doesn't list as an admin, whatever the window says", async () => {
    stubNode(members, { admins: [memberA.address] });
    await expect(
      encryptAndPublishSymmetricKeyGroupChat({ groupId: 7, previousData: null })
    ).rejects.toThrow('Only an admin of this group can do this.');
    await expect(
      encryptAndPublishSymmetricKeyGroupChatForAdmins({
        groupId: 7,
        previousData: null,
      })
    ).rejects.toThrow('Only an admin of this group can do this.');
    expect(encryptDataGroup).not.toHaveBeenCalled();
    expect(publishData).not.toHaveBeenCalled();
  });

  it('refuses an admin without a registered name before reading the member list or any public key', async () => {
    const node = stubNode(members, { named: false });
    for (const publish of [
      encryptAndPublishSymmetricKeyGroupChat,
      encryptAndPublishSymmetricKeyGroupChatForAdmins,
    ])
      await expect(publish({ groupId: 7, previousData: null })).rejects.toThrow(
        'You need a Qortal name to publish'
      );
    const paths = node.mock.calls.map(([url]) => url.slice(NODE.length));
    expect(paths.some((path) => path.startsWith('/addresses/'))).toBe(false);
    expect(
      paths.some(
        (path) =>
          path.startsWith('/groups/members/7') && !path.includes('onlyAdmins')
      )
    ).toBe(false);
    expect(encryptDataGroup).not.toHaveBeenCalled();
    expect(publishData).not.toHaveBeenCalled();
  });

  it("refuses when Core's admin list can't be read", async () => {
    stubNode(members, { adminsOk: false });
    await expect(
      encryptAndPublishSymmetricKeyGroupChat({ groupId: 7, previousData: null })
    ).rejects.toThrow();
    expect(publishData).not.toHaveBeenCalled();
  });

  it("never seals a key for the publisher alone when the member list can't be read", async () => {
    stubNode(members, { membersOk: false });
    await expect(
      encryptAndPublishSymmetricKeyGroupChat({ groupId: 7, previousData: null })
    ).rejects.toThrow();
    expect(encryptDataGroup).not.toHaveBeenCalled();
    expect(publishData).not.toHaveBeenCalled();
  });

  it('adds a key above the highest, listing who it is sealed for, with no nonce, and keeps every earlier key without its recipients', async () => {
    stubNode(members);
    const result = await encryptAndPublishSymmetricKeyGroupChat({
      groupId: 7,
      previousData: {
        '3': { messageKey: oldKey, nonce: 'old-nonce', extra: 1 },
        '9': { messageKey: oldKey, recipients: [memberA.address] },
      },
    });
    const list = sealedList();
    expect(Object.keys(list).sort()).toEqual(['10', '3', '9']);
    expect(list['3']).toEqual({
      messageKey: oldKey,
      nonce: 'old-nonce',
      extra: 1,
    });
    // Only the newest key lists who it was sealed for: earlier lists would
    // grow the file by a member list on every update.
    expect(list['9']).toEqual({ messageKey: oldKey });
    expect(list['10']).toEqual({
      messageKey: NEW_KEY,
      recipients: [memberA.address, memberB.address, 'QselfAddress'],
    });
    expect('nonce' in list['10']).toBe(false);
    expect(result).toMatchObject({
      keyNumber: 10,
      memberCount: 3,
      numberOfMembers: 2,
      first: false,
      data: { signature: 'PUBLISHED' },
    });
    expect(result.fingerprint).toMatch(/^[0-9a-f]{16}$/);
    expect(vi.mocked(publishData).mock.calls[0][0]).toMatchObject({
      identifier: 'symmetric-qchat-group-7',
    });
  });

  it('carries a key into the next file without its recipients, its nonce kept', async () => {
    stubNode(members);
    await encryptAndPublishSymmetricKeyGroupChat({
      groupId: 7,
      previousData: { '1': { messageKey: oldKey, nonce: 'old-nonce' } },
    });
    const first = sealedList();
    expect(first['2'].recipients).toHaveLength(3);
    vi.mocked(objectToBase64).mockClear();
    await encryptAndPublishSymmetricKeyGroupChat({
      groupId: 7,
      previousData: first,
    });
    const second = sealedList();
    expect(second['1']).toEqual({ messageKey: oldKey, nonce: 'old-nonce' });
    expect(second['2']).toEqual({ messageKey: first['2'].messageKey });
    expect(second['3'].recipients).toEqual([
      memberA.address,
      memberB.address,
      'QselfAddress',
    ]);
  });

  it("numbers a group's first key 1", async () => {
    stubNode(members);
    const result = await encryptAndPublishSymmetricKeyGroupChat({
      groupId: 7,
      previousData: null,
    });
    expect(Object.keys(sealedList())).toEqual(['1']);
    expect(result).toMatchObject({ keyNumber: 1, first: true });
  });

  it.each([[{}], [{ version: 2 }], [{ '1': { messageKey: 'short' } }]])(
    'refuses an earlier list with no valid key (%j) rather than starting over',
    async (previousData) => {
      stubNode(members);
      await expect(
        encryptAndPublishSymmetricKeyGroupChat({ groupId: 7, previousData })
      ).rejects.toThrow();
      expect(publishData).not.toHaveBeenCalled();
    }
  );

  it('seals the admin key for every admin Core lists, with or without a name', async () => {
    wallet.address0 = selfAccount.address;
    stubNode(
      {
        [selfAccount.address]: { publicKey: selfAccount.publicKey },
        [unnamedAdmin.address]: { publicKey: unnamedAdmin.publicKey },
      },
      { admins: ['self', unnamedAdmin.address] }
    );
    const result = await encryptAndPublishSymmetricKeyGroupChatForAdmins({
      groupId: 7,
      previousData: { '1': { messageKey: oldKey } },
    });
    expect(vi.mocked(encryptDataGroup).mock.calls[0][0].publicKeys).toEqual([
      selfAccount.publicKey,
      unnamedAdmin.publicKey,
    ]);
    expect(sealedList()['2']).toEqual({
      messageKey: NEW_KEY,
      recipients: [selfAccount.address, unnamedAdmin.address],
    });
    expect(result).toMatchObject({
      keyNumber: 2,
      memberCount: 2,
      recipients: [selfAccount.address, unnamedAdmin.address],
    });
    expect(vi.mocked(publishData).mock.calls[0][0]).toMatchObject({
      identifier: 'admins-symmetric-qchat-group-7',
    });
  });
});

describe('publishing a key for the account that asked', () => {
  const members = {
    [memberA.address]: { publicKey: memberA.publicKey },
    [memberB.address]: { publicKey: memberB.publicKey },
  };
  const ACCOUNT_CHANGED =
    "The account or node changed before this was signed, so it wasn't sent.";

  it('refuses when another account is signed in than the one that asked', async () => {
    stubNode(members);
    for (const publish of [
      encryptAndPublishSymmetricKeyGroupChat,
      encryptAndPublishSymmetricKeyGroupChatForAdmins,
    ])
      await expect(
        publish({ groupId: 7, previousData: null, account: 'QotherAccount' })
      ).rejects.toThrow(ACCOUNT_CHANGED);
    expect(encryptDataGroup).not.toHaveBeenCalled();
    expect(publishData).not.toHaveBeenCalled();
  });

  it('seals and publishes nothing when another account signs in while the keys are read', async () => {
    const node = stubNode(members);
    const answer = node.getMockImplementation()!;
    node.mockImplementation(async (url: string) => {
      if (url.startsWith(`${NODE}/addresses/`))
        wallet.address0 = 'QotherAccount';
      return answer(url);
    });
    await expect(
      encryptAndPublishSymmetricKeyGroupChat({
        groupId: 7,
        previousData: null,
        account: 'QselfAddress',
      })
    ).rejects.toThrow(ACCOUNT_CHANGED);
    expect(encryptDataGroup).not.toHaveBeenCalled();
    expect(publishData).not.toHaveBeenCalled();
  });

  it('is signed only with the key pair that sealed it', async () => {
    stubNode(members);
    await encryptAndPublishSymmetricKeyGroupChat({
      groupId: 7,
      previousData: null,
      account: 'QselfAddress',
    });
    const { beforeSigning } = vi.mocked(publishData).mock.calls[0][0];
    expect(() => beforeSigning('PUB')).not.toThrow();
    expect(() => beforeSigning('OTHER')).toThrow(ACCOUNT_CHANGED);
  });
});
