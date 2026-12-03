import { afterEach, describe, expect, it, vi } from 'vitest';

// The key file layer's own modules are real here: a key file is sealed for
// two accounts, and a third opens it. Only storage (which account is signed
// in), the node and publishing are stand-ins.
const { signedIn } = vi.hoisted(() => ({
  signedIn: { keyPair: null as null | { privateKey: string } },
}));
vi.mock('../../background/background.ts', () => ({
  getBaseApi: vi.fn(async () => 'http://127.0.0.1:12391'),
}));
vi.mock('../../background/background', () => ({
  getBaseApi: vi.fn(async () => 'http://127.0.0.1:12391'),
}));
vi.mock('../publish/publish.ts', () => ({ publishData: vi.fn() }));
vi.mock('../../utils/chromeStorage.ts', () => ({
  getData: vi.fn(async (key: string) => {
    if (key === 'keyPair') return signedIn.keyPair;
    throw new Error(`No ${key}`);
  }),
}));

import Base58Untyped from '../../encryption/Base58';
import naclUntyped from '../../encryption/nacl-fast';
import i18n from '../../i18n/i18n';
import { decryptGroupEncryption } from '../../encryption/encryption';
import { decryptResource } from '../../components/Group/groupDataPublishes';
import { decryptGroupData, encryptDataGroup } from './group-encryption';
import {
  NOT_IN_KEY_FILE,
  isNotInKeyFileError,
  notInKeyFileError,
} from './groupKeyFileErrors';

const Base58 = Base58Untyped as {
  encode: (bytes: Uint8Array) => string;
};
const nacl = naclUntyped as unknown as {
  sign: {
    keyPair: { fromSeed: (seed: Uint8Array) => { publicKey: Uint8Array } };
  };
};

// An account: a made-up seed and its public key, as Qortal keeps them.
const account = (fill: number) => {
  const seed = new Uint8Array(32).fill(fill);
  const { publicKey } = nacl.sign.keyPair.fromSeed(seed);
  return {
    privateKey: Base58.encode(seed),
    publicKey: Base58.encode(publicKey),
  };
};

const publisher = account(11);
const member = account(12);
const outsider = account(13);

const keyFile = () =>
  encryptDataGroup({
    data64: btoa(JSON.stringify({ '1': { messageKey: 'k' } })),
    publicKeys: [member.publicKey],
    privateKey: publisher.privateKey,
    userPublicKey: publisher.publicKey,
  }) as string;

afterEach(() => {
  signedIn.keyPair = null;
  vi.restoreAllMocks();
  delete (window as unknown as { sendMessage?: unknown }).sendMessage;
});

describe('a key file without this account', () => {
  it('opens for an account it was sealed for', () => {
    const opened = decryptGroupData(keyFile(), member.privateKey);
    expect(opened.count).toBe(2);
  });

  it('fails with the "not in the key file" code, whatever the language', async () => {
    await i18n.changeLanguage('de');
    try {
      let thrown: unknown;
      try {
        decryptGroupData(keyFile(), outsider.privateKey);
      } catch (error) {
        thrown = error;
      }
      expect(isNotInKeyFileError(thrown)).toBe(true);
      expect((thrown as { code?: string }).code).toBe(NOT_IN_KEY_FILE);
    } finally {
      await i18n.changeLanguage('en');
    }
  });

  it('keeps the code through the background helper that opens it', async () => {
    signedIn.keyPair = outsider;
    await expect(
      decryptGroupEncryption({ data: keyFile() })
    ).rejects.toMatchObject({ code: NOT_IN_KEY_FILE });
    signedIn.keyPair = member;
    await expect(
      decryptGroupEncryption({ data: keyFile() })
    ).resolves.toMatchObject({ count: 2 });
  });

  it('has no code for other failures', async () => {
    signedIn.keyPair = null;
    const error = await decryptGroupEncryption({ data: keyFile() }).catch(
      (failure) => failure
    );
    expect(isNotInKeyFileError(error)).toBe(false);
  });
});

describe('a damaged key file', () => {
  // The recipient count sits in the file's last 4 bytes; a file in another
  // format (or cut short) gives a count it can't hold.
  const withCount = (data: string, count: number) => {
    const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
    new DataView(bytes.buffer).setUint32(bytes.length - 4, count, true);
    return btoa(String.fromCharCode(...bytes));
  };

  it('a count the file cannot hold is refused at once, not as "not in the key file"', () => {
    const file = withCount(keyFile(), 0x00400000);
    const started = performance.now();
    let thrown: unknown;
    try {
      decryptGroupData(file, member.privateKey);
    } catch (error) {
      thrown = error;
    }
    expect(performance.now() - started).toBeLessThan(50);
    expect(thrown).toBeInstanceOf(Error);
    expect(isNotInKeyFileError(thrown)).toBe(false);
  });

  it('a file too short to be a key file is refused', () => {
    const short = btoa('qortalGroupEncryptedData' + '\0'.repeat(36));
    expect(() => decryptGroupData(short, member.privateKey)).toThrow();
  });

  it('the largest count a file holds still opens', () => {
    // The real file holds 2 copies (the member and the publisher).
    expect(
      decryptGroupData(withCount(keyFile(), 2), member.privateKey).count
    ).toBe(2);
  });
});

describe("the window's request to open a key file", () => {
  const answer = (response: unknown) => {
    (window as unknown as { sendMessage: unknown }).sendMessage = vi.fn(
      async () => response
    );
  };

  it('rejects with the code the background gave', async () => {
    answer({ error: 'Unable to decrypt', code: NOT_IN_KEY_FILE });
    const error = await decryptResource('data', null).catch((e) => e);
    expect(isNotInKeyFileError(error)).toBe(true);
    expect(error).toMatchObject({ message: 'Unable to decrypt' });
  });

  it("keeps the code for a Q-App's request too", async () => {
    answer({ error: 'Unable to decrypt', code: NOT_IN_KEY_FILE });
    const error = await decryptResource('data', true).catch((e) => e);
    expect(error).toEqual({
      error: 'Unable to decrypt',
      message: 'Unable to decrypt',
      code: NOT_IN_KEY_FILE,
    });
  });

  it('rejects with the text as before for other failures', async () => {
    answer({ error: 'Wallet not authenticated' });
    await expect(decryptResource('data', null)).rejects.toBe(
      'Wallet not authenticated'
    );
  });
});

describe('the code', () => {
  it('is recognised only on the code, not on the text', () => {
    expect(isNotInKeyFileError(notInKeyFileError('anything'))).toBe(true);
    expect(isNotInKeyFileError(new Error('Unable to decrypt'))).toBe(false);
    expect(isNotInKeyFileError('Unable to decrypt')).toBe(false);
    expect(isNotInKeyFileError(null)).toBe(false);
  });
});
