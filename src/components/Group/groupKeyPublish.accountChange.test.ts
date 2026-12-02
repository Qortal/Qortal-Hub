import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// A key update is read and published for the account that asked: the
// publish itself is the background's, which reads the wallet and key pair from
// storage when it runs, so another account signed in meanwhile must not
// publish it. The real background publish is used here
// (`encryptAndPublishSymmetricKeyGroupChat`, as REENCRYPT_GROUP_KEYS calls
// it); only storage, the node, the upload and the sealing are faked.

const NODE = 'http://127.0.0.1:12391';

vi.mock('asmcrypto.js/asmcrypto.all.js', async (importOriginal) =>
  importOriginal()
);

const session = vi.hoisted(() => ({
  account: '' as string,
  keyPair: { privateKey: '', publicKey: '' },
}));

vi.mock('../../background/background.ts', () => ({
  getBaseApi: vi.fn(async () => 'http://127.0.0.1:12391'),
  getSaveWallet: vi.fn(async () => ({ address0: session.account })),
}));
vi.mock('../../background/background', () => ({
  getBaseApi: vi.fn(async () => 'http://127.0.0.1:12391'),
  getSaveWallet: vi.fn(async () => ({ address0: session.account })),
}));
vi.mock('../../utils/chromeStorage.ts', () => ({
  getData: vi.fn(async (key: string) => {
    if (key === 'keyPair') return { ...session.keyPair };
    if (key === 'walletInfo') return { address0: session.account };
    throw new Error(`No ${key}`);
  }),
}));
vi.mock('../../qdn/publish/publish.ts', () => ({
  publishData: vi.fn(async () => ({ signature: 'PUBLISHED' })),
}));
vi.mock('../../qdn/encryption/group-encryption.ts', () => ({
  createSymmetricKeyAndNonce: vi.fn(() => ({
    messageKey: btoa(String.fromCharCode(...new Array(32).fill(7))),
    nonce: 'N',
  })),
  decryptGroupData: vi.fn(),
  encryptDataGroup: vi.fn(() => 'ENCRYPTED'),
  objectToBase64: vi.fn(async () => 'BASE64'),
}));
vi.mock('./groupKeyUnionLoader', () => ({ loadGroupKeyUnion: vi.fn() }));
vi.mock('../../lib/reticulum/e2eKeysBridge', () => ({
  sendGroupKeyNotice: vi.fn(async () => ({ ok: true })),
}));

import Base58Untyped from '../../encryption/Base58';
import publicKeyToAddressUntyped from '../../utils/generateWallet/publicKeyToAddress';
import { encryptAndPublishSymmetricKeyGroupChat } from '../../encryption/encryption';
import { encryptDataGroup } from '../../qdn/encryption/group-encryption.ts';
import { publishData } from '../../qdn/publish/publish.ts';
import { keyFingerprint } from '../../../electron/src/reticulum-e2e';
import {
  clearPendingGroupKeyPublishes,
  publishGroupKeyUpdate,
  type GroupKeyPublishRequest,
} from './groupKeyPublish';

const Base58 = Base58Untyped as any;
const publicKeyToAddress = publicKeyToAddressUntyped as any;

const account = (fill: number, name: string) => {
  const bytes = new Uint8Array(32).fill(fill);
  return {
    name,
    publicKey: Base58.encode(bytes) as string,
    address: String(publicKeyToAddress(bytes)),
  };
};

// Account-A and Account-B are both admins of group 7 (two accounts on one
// PC); Member-M is a member.
const accountA = account(21, 'Name-A');
const accountB = account(22, 'Name-B');
const memberM = account(23, 'Name-M');
const everyone = [accountA, accountB, memberM];

const signIn = (who: typeof accountA) => {
  session.account = who.address;
  session.keyPair = {
    privateKey: `PRIV-${who.name}`,
    publicKey: who.publicKey,
  };
};

beforeEach(() => {
  signIn(accountA);
  clearPendingGroupKeyPublishes();
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      const path = url.slice(NODE.length);
      let body: unknown;
      if (path.startsWith('/groups/members/7') && path.includes('onlyAdmins'))
        body = {
          members: [accountA, accountB].map((a) => ({ member: a.address })),
        };
      else if (path.startsWith('/groups/members/7'))
        body = { members: everyone.map((a) => ({ member: a.address })) };
      else if (path.startsWith('/names/primary/')) {
        const who = everyone.find(
          (a) => a.address === path.slice('/names/primary/'.length)
        );
        body = who ? { name: who.name } : {};
      } else if (path.startsWith('/addresses/')) {
        const address = path.slice('/addresses/'.length).split('/')[0];
        const who = everyone.find((a) => a.address === address);
        body = { address, publicKey: who?.publicKey };
      } else throw new Error(`unexpected request ${url}`);
      return {
        ok: true,
        json: async () => body,
        text: async () => JSON.stringify(body),
      };
    })
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

const keyOf = (fill: number) =>
  btoa(String.fromCharCode(...new Array(32).fill(fill)));

/** Account-A's merged list, read while `during` runs. */
const listRead = (during: () => void) => async () => {
  during();
  return {
    status: 'ok',
    groupId: 7,
    scope: 'g',
    entries: [
      {
        keyNumber: 2,
        fingerprint: keyFingerprint(new Uint8Array(32).fill(2)),
        entry: { messageKey: keyOf(2) },
        publisher: 'Name-A',
        publishedAt: 100,
        current: true,
      },
    ],
    collisions: [],
  } as any;
};

/** The background's publish, as REENCRYPT_GROUP_KEYS calls it. */
const backgroundPublish = async (request: GroupKeyPublishRequest) => {
  const published = await encryptAndPublishSymmetricKeyGroupChat({
    groupId: request.groupId,
    previousData: request.previousData,
    account: request.account,
  });
  return {
    ...published.data,
    groupKey: {
      keyNumber: published.keyNumber,
      fingerprint: published.fingerprint,
      memberCount: published.memberCount,
      first: published.first,
    },
  };
};

const outgoing = () => ({
  publishedAs: vi
    .mocked(publishData)
    .mock.calls.map(([args]) => (args as any).registeredName),
  sealedBy: vi
    .mocked(encryptDataGroup)
    .mock.calls.map(([args]) => (args as any).userPublicKey),
});

describe('the account changes while a key update reads the list', () => {
  it("doesn't publish for the account signed in after the one that asked", async () => {
    // Account-A confirmed the fee and asked; its merged list is read
    // (several key file downloads). Meanwhile Account-B signs in.
    const result = await publishGroupKeyUpdate(
      { groupId: 7, scope: 'g' },
      { load: listRead(() => signIn(accountB)), publish: backgroundPublish }
    );
    // Nothing goes out once the account that asked is no longer signed in.
    expect({ ...outgoing(), result }).toEqual({
      publishedAs: [],
      sealedBy: [],
      result: expect.objectContaining({ ok: false }),
    });
  });

  it('publishes for the account that asked while it stays signed in', async () => {
    const result = await publishGroupKeyUpdate(
      { groupId: 7, scope: 'g' },
      { load: listRead(() => undefined), publish: backgroundPublish }
    );
    expect({ ...outgoing(), result }).toEqual({
      publishedAs: ['Name-A'],
      sealedBy: [accountA.publicKey],
      result: expect.objectContaining({ ok: true, account: accountA.address }),
    });
  });
});
