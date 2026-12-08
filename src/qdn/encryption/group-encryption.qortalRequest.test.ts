import { describe, expect, it } from 'vitest';

// A Q-App's DECRYPT_DATA opens group data sealed for this account with
// decryptGroupDataQortalRequest. Its recipient count gets the same bound as
// the key file reader's, before any copy is tried.
import Base58Untyped from '../../encryption/Base58';
import naclUntyped from '../../encryption/nacl-fast';
import {
  decryptGroupDataQortalRequest,
  encryptDataGroup,
} from './group-encryption';

const Base58 = Base58Untyped as { encode: (bytes: Uint8Array) => string };
const nacl = naclUntyped as unknown as {
  sign: {
    keyPair: { fromSeed: (seed: Uint8Array) => { publicKey: Uint8Array } };
  };
};

const account = (fill: number) => {
  const seed = new Uint8Array(32).fill(fill);
  const { publicKey } = nacl.sign.keyPair.fromSeed(seed);
  return {
    privateKey: Base58.encode(seed),
    publicKey: Base58.encode(publicKey),
  };
};

const publisher = account(21);
const member = account(22);

const sealedData = () =>
  encryptDataGroup({
    data64: btoa('hello group'),
    publicKeys: [member.publicKey],
    privateKey: publisher.privateKey,
    userPublicKey: publisher.publicKey,
  }) as string;

const withCount = (data: string, count: number) => {
  const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
  new DataView(bytes.buffer).setUint32(bytes.length - 4, count, true);
  return btoa(String.fromCharCode(...bytes));
};

describe("a Q-App's group data with a damaged recipient count", () => {
  it('opens data sealed for this account', () => {
    const opened = decryptGroupDataQortalRequest(
      sealedData(),
      member.privateKey
    );
    expect(new TextDecoder().decode(opened)).toBe('hello group');
  });

  it('refuses a count the data cannot hold at once, before any copy is tried', () => {
    // Without the bound, 4 million tries take seconds (2^32 take most of an
    // hour).
    const data = withCount(sealedData(), 0x00400000);
    const started = performance.now();
    expect(() =>
      decryptGroupDataQortalRequest(data, member.privateKey)
    ).toThrow();
    expect(performance.now() - started).toBeLessThan(50);
  });

  it('refuses data too short to hold one copy', () => {
    const short = btoa('qortalGroupEncryptedData' + '\0'.repeat(36));
    expect(() =>
      decryptGroupDataQortalRequest(short, member.privateKey)
    ).toThrow();
  });

  it('still opens with the largest count the data holds', () => {
    const opened = decryptGroupDataQortalRequest(
      withCount(sealedData(), 2),
      member.privateKey
    );
    expect(new TextDecoder().decode(opened)).toBe('hello group');
  });
});
