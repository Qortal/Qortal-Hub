import { afterEach, describe, expect, it, vi } from 'vitest';

// A Q-App's DECRYPT_QORTAL_GROUP_DATA tries the merged key list on one piece
// of group data. decryptSingleWithEntries reads each entry exactly as
// decryptSingle reads `{ [keyNumber]: entry }`, but decodes the data once.
import naclUntyped from '../../encryption/nacl-fast';
import {
  decryptSingle,
  decryptSingleWithEntries,
  decryptSingleWithEntriesAsync,
  encryptSingle,
  uint8ArrayToBase64,
} from './group-encryption';

const nacl = naclUntyped as unknown as {
  secretbox: (
    message: Uint8Array,
    nonce: Uint8Array,
    key: Uint8Array
  ) => Uint8Array;
};

const bytes = (fill: number, length = 32) => new Uint8Array(length).fill(fill);
const keyOf = (fill: number) => uint8ArrayToBase64(bytes(fill));
const MESSAGE = btoa('a message for the group');

/** The older shapes decryptSingle still reads, built as their writers did. */
const olderShape = (
  shape: '001' | 'untyped',
  keyNumber: number,
  keyFill: number
) => {
  const nonce = bytes(9, 24);
  const box = nacl.secretbox(
    Uint8Array.from(atob(MESSAGE), (c) => c.charCodeAt(0)),
    nonce,
    bytes(keyFill)
  );
  const number = String(keyNumber).padStart(10, '0');
  return btoa(
    number +
      (shape === '001' ? '001' : '') +
      uint8ArrayToBase64(nonce) +
      uint8ArrayToBase64(box)
  );
};

const decryptSingleWith = async (data64: string, entry: object) => {
  const keyNumber = Number(atob(data64).slice(0, 10));
  try {
    return await decryptSingle({
      data64,
      secretKeyObject: { [keyNumber]: entry },
      skipDecodeBase64: true,
    });
  } catch {
    return null;
  }
};

afterEach(() => vi.restoreAllMocks());

describe('opening group data with several key entries', () => {
  it('opens what encryptSingle sealed (random nonce), as decryptSingle does', async () => {
    const data64 = await encryptSingle({
      data64: MESSAGE,
      secretKeyObject: { '4': { messageKey: keyOf(4) } },
    });
    const entries = [{ messageKey: keyOf(3) }, { messageKey: keyOf(4) }];
    expect(decryptSingleWithEntries({ data64, entries })).toBe(MESSAGE);
    expect(await decryptSingleWith(data64, entries[1])).toBe(MESSAGE);
  });

  it("opens data sealed with an entry's fixed nonce (2024 keys), only with that nonce", async () => {
    const nonce = uint8ArrayToBase64(bytes(5, 24));
    const data64 = await encryptSingle({
      data64: MESSAGE,
      secretKeyObject: { '2': { messageKey: keyOf(2), nonce } },
    });
    expect(
      decryptSingleWithEntries({
        data64,
        entries: [{ messageKey: keyOf(2) }, { messageKey: keyOf(2), nonce }],
      })
    ).toBe(MESSAGE);
    expect(
      decryptSingleWithEntries({ data64, entries: [{ messageKey: keyOf(2) }] })
    ).toBeNull();
    expect(
      await decryptSingleWith(data64, { messageKey: keyOf(2), nonce })
    ).toBe(MESSAGE);
  });

  it.each([['001'], ['untyped']] as const)(
    'opens the older %s shape as decryptSingle does',
    async (shape) => {
      const data64 = olderShape(shape, 6, 6);
      expect(
        decryptSingleWithEntries({
          data64,
          entries: [{ messageKey: keyOf(1) }, { messageKey: keyOf(6) }],
        })
      ).toBe(MESSAGE);
      expect(await decryptSingleWith(data64, { messageKey: keyOf(6) })).toBe(
        MESSAGE
      );
    }
  );

  it('answers null when no entry opens it, and for data that is no base64', () => {
    expect(
      decryptSingleWithEntries({
        data64: olderShape('001', 6, 6),
        entries: [{ messageKey: keyOf(1) }, { messageKey: 'not a key' }],
      })
    ).toBeNull();
    expect(
      decryptSingleWithEntries({
        data64: '%%%',
        entries: [{ messageKey: keyOf(6) }],
      })
    ).toBeNull();
  });

  it('skips an entry whose nonce has the wrong size', async () => {
    const data64 = await encryptSingle({
      data64: MESSAGE,
      secretKeyObject: { '4': { messageKey: keyOf(4) } },
    });
    expect(
      decryptSingleWithEntries({
        data64,
        entries: [
          { messageKey: keyOf(4), nonce: btoa('short') },
          { messageKey: keyOf(4) },
        ],
      })
    ).toBe(MESSAGE);
  });

  it('decodes the data once however many keys it tries', async () => {
    const data64 = await encryptSingle({
      data64: btoa('x'.repeat(50_000)),
      secretKeyObject: { '4': { messageKey: keyOf(4) } },
    });
    const atob = vi.spyOn(globalThis, 'atob');
    const entries = [
      ...Array.from({ length: 50 }, (_, index) => ({
        messageKey: keyOf(100 + index),
      })),
      { messageKey: keyOf(4) },
    ];
    expect(decryptSingleWithEntries({ data64, entries })).not.toBeNull();
    const wholeData = atob.mock.calls.filter(
      ([input]) => input.length >= data64.length - 4
    );
    expect(wholeData.length).toBeLessThanOrEqual(2);
  });
});

describe('many keys on large data give the window time', () => {
  it('pauses between tries every few MB of data, and still opens with the right key', async () => {
    // About 100 KB of data, a pause every 300 KB tried: every 3rd try.
    const data64 = await encryptSingle({
      data64: btoa('x'.repeat(100_000)),
      secretKeyObject: { '4': { messageKey: keyOf(4) } },
    });
    const entries = [
      ...Array.from({ length: 12 }, (_, index) => ({
        messageKey: keyOf(100 + index),
      })),
      { messageKey: keyOf(4) },
    ];
    const pause = vi.fn(async () => undefined);
    await expect(
      decryptSingleWithEntriesAsync({
        data64,
        entries,
        yieldEveryBytes: 300_000,
        pause,
      })
    ).resolves.toBe(btoa('x'.repeat(100_000)));
    expect(pause).toHaveBeenCalledTimes(4);
  });

  it('answers null when no key opens it, after every try', async () => {
    const data64 = await encryptSingle({
      data64: MESSAGE,
      secretKeyObject: { '4': { messageKey: keyOf(4) } },
    });
    await expect(
      decryptSingleWithEntriesAsync({
        data64,
        entries: [{ messageKey: keyOf(5) }, { messageKey: keyOf(6) }],
      })
    ).resolves.toBeNull();
    await expect(
      decryptSingleWithEntriesAsync({ data64: '%%%', entries: [] })
    ).resolves.toBeNull();
  });

  it('opens the older shapes as the one-pass version does', async () => {
    for (const shape of ['001', 'untyped'] as const) {
      const data64 = olderShape(shape, 3, 4);
      const entries = [{ messageKey: keyOf(1) }, { messageKey: keyOf(4) }];
      await expect(
        decryptSingleWithEntriesAsync({ data64, entries })
      ).resolves.toBe(decryptSingleWithEntries({ data64, entries }));
    }
  });
});
