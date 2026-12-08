// The renderer imports the Q-Chat encryption module from electron/src, as it
// does other shared modules. This runs the fixed vectors there, in the
// renderer's test environment, with no Node APIs.
import { describe, expect, it } from 'vitest';
import {
  bytesToHex,
  conversationKey,
  dmEventKey,
  fileChunkNonce,
  groupEventKey,
  groupKeyFromEntry,
  hkdfSha512,
  hmacSha512,
  keyFingerprint,
  keyedMentionHash,
  mentionKey,
  openFileChunk,
  openPayload,
  sealFileChunk,
  sealPayload,
  type DmEventInfo,
  type GroupEventInfo,
} from '../../../electron/src/reticulum-e2e';
import vectors from '../../../electron/src/reticulum-e2e.vectors.json';

function fromHex(hex: string): Uint8Array {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i += 1) {
    bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

describe('Q-Chat encryption vectors in the renderer', () => {
  it('derives HMAC, HKDF and every key as the vectors say', () => {
    for (const vector of vectors.hmacSha512) {
      expect(
        bytesToHex(hmacSha512(fromHex(vector.key), fromHex(vector.message))),
        vector.name
      ).toBe(vector.mac);
    }
    for (const vector of vectors.hkdfSha512) {
      expect(
        bytesToHex(
          hkdfSha512(
            fromHex(vector.ikm),
            fromHex(vector.salt),
            fromHex(vector.info),
            vector.length
          )
        ),
        vector.name
      ).toBe(vector.okm);
    }
    const convKey = conversationKey(
      fromHex(vectors.dm.sharedSecret),
      vectors.dm.conversationId
    );
    expect(bytesToHex(convKey)).toBe(vectors.dm.conversationKey);
    expect(bytesToHex(dmEventKey(convKey, vectors.dm.eventInfo))).toBe(
      vectors.dm.eventKey
    );

    const groupKey = groupKeyFromEntry({
      messageKey: vectors.group.groupKeyMessageKey,
    });
    const adminKey = groupKeyFromEntry({
      messageKey: vectors.group.adminKeyMessageKey,
    });
    expect(bytesToHex(groupKey)).toBe(vectors.group.groupKey);
    expect(keyFingerprint(groupKey)).toBe(vectors.group.groupKeyFingerprint);
    expect(keyFingerprint(adminKey)).toBe(vectors.group.adminKeyFingerprint);
    for (const vector of vectors.group.events) {
      const info = vector.info as GroupEventInfo & { scope: 'g' | 'a' };
      expect(
        bytesToHex(
          groupEventKey(vector.key === 'group' ? groupKey : adminKey, info)
        ),
        vector.name
      ).toBe(vector.eventKey);
    }
    const { mention } = vectors.group;
    const key = mentionKey(groupKey, mention);
    expect(bytesToHex(key)).toBe(mention.mentionKey);
    expect(keyedMentionHash(key, mention.address)).toBe(mention.hash);
  });

  it('opens the envelope vectors and seals new envelopes that open', () => {
    for (const vector of vectors.envelopes) {
      const key = fromHex(vector.key);
      const info = vector.info as DmEventInfo | GroupEventInfo;
      expect(openPayload(vector.envelope, key, info), vector.name).toEqual({
        ok: true,
        plaintext: vector.plaintext,
      });
      // Sealed twice with the vector's own fields: only the nonce (from the
      // renderer's random source) and so the ciphertext may differ.
      const seal = () =>
        sealPayload({
          plaintext: vector.plaintext,
          scope: vector.scope as 'd' | 'g' | 'a',
          key,
          keyNumber: 'keyNumber' in vector ? vector.keyNumber : undefined,
          info,
          expiryDurationMs:
            'expiryDurationMs' in vector ? vector.expiryDurationMs : undefined,
          expiresInMs: 'expiresInMs' in vector ? vector.expiresInMs : undefined,
        });
      const first = seal();
      const second = seal();
      const {
        n: vectorNonce,
        c: vectorBox,
        ...vectorRest
      } = JSON.parse(vector.envelope);
      const firstFields = JSON.parse(first);
      const secondFields = JSON.parse(second);
      for (const fields of [firstFields, secondFields]) {
        const { n, c, ...rest } = fields;
        expect(rest, vector.name).toEqual(vectorRest);
        expect(n, vector.name).not.toBe(vectorNonce);
        expect(c.length, vector.name).toBe(vectorBox.length);
      }
      expect(firstFields.n, vector.name).not.toBe(secondFields.n);
      for (const sealed of [first, second]) {
        expect(openPayload(sealed, key, info), vector.name).toEqual({
          ok: true,
          plaintext: vector.plaintext,
        });
      }
    }
  });

  it('builds the file chunk vectors', () => {
    const { fileChunks } = vectors;
    const fileKey = fromHex(fileChunks.fileKey);
    const noncePrefix = fromHex(fileChunks.noncePrefix);
    for (const vector of fileChunks.nonces) {
      expect(
        bytesToHex(fileChunkNonce(noncePrefix, vector.index, vector.last))
      ).toBe(vector.nonce);
    }
    for (const vector of fileChunks.chunks) {
      if (!('ciphertext' in vector)) continue;
      const options = {
        fileKey,
        noncePrefix,
        index: vector.index,
        last: vector.last,
      };
      const ciphertext = sealFileChunk({
        ...options,
        plaintext: fromHex(vector.plaintext),
      });
      expect(bytesToHex(ciphertext), vector.name).toBe(vector.ciphertext);
      expect(
        bytesToHex(openFileChunk({ ...options, ciphertext })),
        vector.name
      ).toBe(vector.plaintext);
    }
  });
});
