import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  isE2eEnvelope,
  keyFingerprint,
  openPayload,
  parseE2eEnvelope,
} from '../../../electron/src/reticulum-e2e';
import {
  dropGroupSendingKeys,
  setGroupSendingKey,
  type GroupSendingKey,
} from '../../lib/reticulum/e2eGroupKeys';
import type { GroupSendDecision } from '../Chat/groupE2eSendPolicy';
import {
  publishQortalLandEvent,
  QORTAL_LAND_CHANNEL_EXPIRY_MS,
  QortalLandSendError,
  waitForGroupKeyDecision,
  type QortalLandPublishDeps,
} from './qortalLandChatPublish';

const GROUP = 1225;
const ME = 'QmeAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const STREAM = 'a'.repeat(32);
const EVENT_ID = '7d3f3c1e-0b6a-4d3b-9b8e-2a1c5f9e0d11';

function sendingKey(keyNumber = 4, fill = 6): GroupSendingKey {
  const key = new Uint8Array(32).fill(fill);
  key[0] = 1;
  return { keyNumber, fingerprint: keyFingerprint(key), key };
}

function seal(key = sendingKey()): GroupSendDecision {
  return { mode: 'seal', scope: 'g', key };
}

function fakeDeps(over: Partial<QortalLandPublishDeps> = {}) {
  const published: Array<Record<string, unknown>> = [];
  const released: number[] = [];
  const signed: Array<Record<string, unknown>> = [];
  const reserved: number[] = [];
  const deps: QortalLandPublishDeps = {
    reserveAuthorSequence: async () => {
      reserved.push(1);
      return { authorStreamId: STREAM, authorSeq: 9 };
    },
    releaseAuthorSequence: async (_g, _a, _s, seq) => {
      released.push(seq);
      return true;
    },
    sign: async (fields) => {
      signed.push(fields);
      return { authorAddress: ME, authorPublicKey: 'pub', signature: 'sig' };
    },
    publishEvent: async (event) => {
      published.push(event);
      return { success: true };
    },
    sha256Hex: async (value) => `hash:${value.length}:${value.slice(0, 12)}`,
    createEventId: () => EVENT_ID,
    now: () => 1_700_000_000_000,
    ...over,
  };
  return { deps, published, released, signed, reserved };
}

const PAYLOAD = { qortalLandType: 'chat', messageText: 'hi plaza' };

function plaintextOf(payload = PAYLOAD) {
  return JSON.stringify({
    ...payload,
    qortalLand: true,
    sessionId: 'session-1',
    version: 1,
  });
}

afterEach(() => {
  dropGroupSendingKeys();
  vi.useRealTimers();
});

describe('Q-Land chat publisher', () => {
  it('sends the payload plain in a group that does not encrypt', async () => {
    const { deps, published, released } = fakeDeps();
    const result = await publishQortalLandEvent({
      deps,
      groupId: GROUP,
      myAddress: ME,
      sessionId: 'session-1',
      payload: PAYLOAD,
      decide: () => ({ mode: 'plain' }),
    });
    expect(result).toMatchObject({ eventId: EVENT_ID, sealed: false });
    expect(published).toHaveLength(1);
    expect(published[0]).toMatchObject({
      channelId: 'qortal-land',
      eventType: 'message',
      encryptedPayload: plaintextOf(),
      authorAddress: ME,
      signature: 'sig',
    });
    expect(released).toEqual([]);
  });

  it('seals it with the group key in a group that encrypts, opening only for this event', async () => {
    const key = sendingKey();
    const keyBytes = new Uint8Array(key.key);
    const { deps, published, signed } = fakeDeps();
    const result = await publishQortalLandEvent({
      deps,
      groupId: GROUP,
      myAddress: ME,
      sessionId: 'session-1',
      payload: PAYLOAD,
      decide: () => seal({ ...key, key: new Uint8Array(key.key) }),
    });
    expect(result.sealed).toBe(true);
    const payload = String(published[0].encryptedPayload);
    expect(isE2eEnvelope(payload)).toBe(true);
    expect(payload).not.toContain('hi plaza');
    expect(parseE2eEnvelope(payload)).toMatchObject({
      s: 'g',
      kn: 4,
      kf: key.fingerprint,
      expiresInMs: QORTAL_LAND_CHANNEL_EXPIRY_MS,
    });
    expect(parseE2eEnvelope(payload)?.expiryDurationMs).toBeUndefined();
    // Hashed and signed over the envelope, not the text.
    expect(signed[0].encryptedPayload).toBe(payload);
    expect(signed[0].payloadHash).toBe(
      `hash:${payload.length}:${payload.slice(0, 12)}`
    );
    const info = {
      groupId: GROUP,
      channelId: 'qortal-land',
      eventId: EVENT_ID,
      authorAddress: ME,
      eventType: 'message',
    };
    expect(openPayload(payload, keyBytes, info)).toEqual({
      ok: true,
      plaintext: plaintextOf(),
    });
    // Bound to its channel and author.
    expect(
      openPayload(payload, keyBytes, { ...info, channelId: 'general' }).ok
    ).toBe(false);
    expect(
      openPayload(payload, keyBytes, { ...info, authorAddress: 'Qother' }).ok
    ).toBe(false);
  });

  it('zeroes the key copies it was handed', async () => {
    const copies: GroupSendingKey[] = [];
    const { deps } = fakeDeps();
    await publishQortalLandEvent({
      deps,
      groupId: GROUP,
      myAddress: ME,
      sessionId: 'session-1',
      payload: PAYLOAD,
      decide: () => {
        const copy = sendingKey();
        copies.push(copy);
        return seal(copy);
      },
    });
    expect(copies.length).toBeGreaterThan(0);
    for (const copy of copies)
      expect(copy.key.every((b) => b === 0)).toBe(true);
  });

  it('reserves, signs and sends nothing while the group key is awaited', async () => {
    const { deps, published, signed, reserved } = fakeDeps();
    const error = await publishQortalLandEvent({
      deps,
      groupId: GROUP,
      myAddress: ME,
      sessionId: 'session-1',
      payload: PAYLOAD,
      decide: () => ({ mode: 'wait', reason: 'not_covered' }),
    }).catch((caught) => caught);
    expect(error).toBeInstanceOf(QortalLandSendError);
    expect(error).toMatchObject({ code: 'wait', reason: 'not_covered' });
    expect(reserved).toEqual([]);
    expect(signed).toEqual([]);
    expect(published).toEqual([]);
  });

  it('never sends plain once it decided to seal', async () => {
    const decisions: GroupSendDecision[] = [seal(), { mode: 'plain' }];
    const { deps, published, released } = fakeDeps();
    const error = await publishQortalLandEvent({
      deps,
      groupId: GROUP,
      myAddress: ME,
      sessionId: 'session-1',
      payload: PAYLOAD,
      decide: () => decisions.shift() ?? { mode: 'plain' },
    }).catch((caught) => caught);
    expect(error).toMatchObject({ code: 'encrypt_failed' });
    expect(published).toEqual([]);
    expect(released).toEqual([9]);
  });

  it('refuses the admin key: Q-Land is never admins only', async () => {
    const keys: GroupSendingKey[] = [];
    const { deps, published } = fakeDeps();
    const error = await publishQortalLandEvent({
      deps,
      groupId: GROUP,
      myAddress: ME,
      sessionId: 'session-1',
      payload: PAYLOAD,
      decide: () => {
        const key = sendingKey();
        keys.push(key);
        return { mode: 'seal', scope: 'a', key };
      },
    }).catch((caught) => caught);
    expect(error).toMatchObject({ code: 'encrypt_failed' });
    expect(published).toEqual([]);
    for (const key of keys) expect(key.key.every((b) => b === 0)).toBe(true);
  });

  it('sends nothing when the group starts to wait for its key meanwhile', async () => {
    const decisions: GroupSendDecision[] = [
      { mode: 'plain' },
      { mode: 'wait', reason: 'locked' },
    ];
    const { deps, published, released } = fakeDeps();
    const error = await publishQortalLandEvent({
      deps,
      groupId: GROUP,
      myAddress: ME,
      sessionId: 'session-1',
      payload: PAYLOAD,
      decide: () => decisions.shift() ?? { mode: 'wait', reason: 'locked' },
    }).catch((caught) => caught);
    expect(error).toMatchObject({ code: 'wait', reason: 'locked' });
    expect(published).toEqual([]);
    expect(released).toEqual([9]);
  });

  it('sends nothing when the signer is not the author it sealed for', async () => {
    const { deps, published, released } = fakeDeps({
      sign: async () => ({
        authorAddress: 'QsomeoneElse',
        authorPublicKey: 'pub',
        signature: 'sig',
      }),
    });
    const error = await publishQortalLandEvent({
      deps,
      groupId: GROUP,
      myAddress: ME,
      sessionId: 'session-1',
      payload: PAYLOAD,
      decide: () => seal(),
    }).catch((caught) => caught);
    expect(error).toMatchObject({ code: 'author_mismatch' });
    expect(published).toEqual([]);
    expect(released).toEqual([9]);
  });

  it('releases the sequence when main refuses the event', async () => {
    const { deps, released } = fakeDeps({
      publishEvent: async () => ({ success: false, error: 'nope' }),
    });
    const error = await publishQortalLandEvent({
      deps,
      groupId: GROUP,
      myAddress: ME,
      sessionId: 'session-1',
      payload: PAYLOAD,
      decide: () => ({ mode: 'plain' }),
    }).catch((caught) => caught);
    expect(error).toMatchObject({ code: 'send_failed' });
    expect(released).toEqual([9]);
  });
});

describe('waiting for a newer group key', () => {
  const waitDecision: GroupSendDecision = {
    mode: 'wait',
    reason: 'awaiting_key',
    until: Date.now() + 120_000,
  };

  it('goes on as soon as the newer key is held', async () => {
    let held = false;
    const promise = waitForGroupKeyDecision({
      decide: () => (held ? seal() : waitDecision),
      until: Date.now() + 120_000,
      isCancelled: () => false,
      pollMs: 60_000,
    });
    held = true;
    const key = sendingKey(5, 3);
    setGroupSendingKey({ account: ME, groupId: GROUP, scope: 'g', key });
    const decision = await promise;
    expect(decision?.mode).toBe('seal');
  });

  it('goes on with the newest key held once the wait ends', async () => {
    vi.useFakeTimers();
    const start = Date.now();
    const promise = waitForGroupKeyDecision({
      decide: () => (Date.now() >= start + 1_000 ? seal() : waitDecision),
      until: start + 1_000,
      isCancelled: () => false,
      pollMs: 60_000,
    });
    await vi.advanceTimersByTimeAsync(1_100);
    expect((await promise)?.mode).toBe('seal');
  });

  it('gives up when Q-Land closes', async () => {
    vi.useFakeTimers();
    let cancelled = false;
    const promise = waitForGroupKeyDecision({
      decide: () => waitDecision,
      until: Date.now() + 120_000,
      isCancelled: () => cancelled,
      pollMs: 1_000,
    });
    cancelled = true;
    await vi.advanceTimersByTimeAsync(1_100);
    expect(await promise).toBeNull();
  });
});
