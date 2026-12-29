import fs from 'fs';
import os from 'os';
import path from 'path';
import nacl from 'tweetnacl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  base58Encode,
  canonicalizeForSigning,
  deriveAddressFromPublicKey,
} from './presence';
import {
  ReticulumChatManager,
  buildReticulumDmNotifySignedFields,
  buildReticulumDmProbeSignedFields,
  type ReticulumChatWire,
  type ReticulumDmEvent,
  verifyReticulumDmNotify,
  verifyReticulumDmProbe,
} from './reticulum-chat';
import { reticulumDmConversationId } from './reticulum-chat-db';

const HERE = 'a'.repeat(32);
const THERE = 'b'.repeat(32);
const START = Date.UTC(2026, 0, 5, 12);
const FIVE_MINUTES = 5 * 60_000;

function identity() {
  const keys = nacl.sign.keyPair();
  const publicKey = base58Encode(keys.publicKey);
  return {
    address: deriveAddressFromPublicKey(publicKey),
    publicKey,
    secretKey: keys.secretKey,
  };
}

type Identity = ReturnType<typeof identity>;

const roots: string[] = [];
const managers: ReticulumChatManager[] = [];

/** A Hub signed in as `me`; `neighbours` are those whose link stands. */
function hub(me: Identity, accounts: Record<string, string> = {}, at = HERE) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rchat-neighbour-back-'));
  roots.push(root);
  const neighbours = new Set<string>();
  const sent: Array<{ at: number; peer: string; wire: ReticulumChatWire }> = [];
  const passedOn: ReticulumChatWire[] = [];
  const listeners = new Map<string, (payload: unknown) => void>();
  const link = { works: true };
  const sign = vi.fn(async (fields: Record<string, any>) => {
    const all = {
      ...fields,
      authorAddress: me.address,
      authorPublicKey: me.publicKey,
    } as any;
    const signed =
      all.type === 'RCHAT_DM_PROBE'
        ? buildReticulumDmProbeSignedFields(all)
        : all.type === 'RCHAT_DM_NOTIFY'
          ? buildReticulumDmNotifySignedFields({
              ...all,
              latestCursor: all.latestCursor || undefined,
              probeRequestId: all.probeRequestId || undefined,
            })
          : all;
    return {
      authorAddress: me.address,
      authorPublicKey: me.publicKey,
      signature: base58Encode(
        nacl.sign.detached(
          new Uint8Array(canonicalizeForSigning(signed)),
          me.secretKey
        )
      ),
    };
  });
  const manager = new ReticulumChatManager({
    dbPath: path.join(root, 'reticulum-chat.db'),
    signLocalFields: sign as any,
    hasGoodOverlayHealth: () => false,
    getVerifiedReticulumPeers: () =>
      Object.entries(accounts).map(([destinationHash, address]) => ({
        destinationHash,
        address,
        lastSeen: Date.now(),
      })),
    bridge: {
      on: (name: string, listener: (payload: unknown) => void) =>
        listeners.set(name, listener),
      off: () => undefined,
      getLocalDestinationHash: () => at,
      getOverlayLinkSnapshots: () =>
        [...neighbours].map((peerPresenceHash) => ({ peerPresenceHash })),
      sendReticulumChatDetailed: async (
        peer: string,
        wire: ReticulumChatWire
      ) => {
        if (!link.works) return { ok: false, reason: 'no-route' };
        sent.push({ at: Date.now(), peer, wire });
        return { ok: true };
      },
      fanoutReticulumChatDetailed: async (wires: ReticulumChatWire[]) => {
        passedOn.push(...wires);
        return { ok: true };
      },
    } as any,
  });
  managers.push(manager);
  // Worker threads run outside the test's clock. Without them the manager
  // checks signatures itself.
  (manager as any).controlSignatureWorkerPool = {
    run: async () => null,
    stats: () => ({ workers: 0 }),
    stop: () => undefined,
  };
  manager.setLocalDmAddresses([me.address]);
  sent.length = 0;
  passedOn.length = 0;
  sign.mockClear();
  return {
    manager,
    sent,
    passedOn,
    sign,
    link,
    said: (kind: string) => sent.filter(({ wire }) => wire.k === kind),
    gone: (peer: string) => neighbours.delete(peer),
    back: (peer: string) => {
      neighbours.add(peer);
      listeners.get('overlay-link-admitted')?.({ peerHash: peer });
    },
    /** An own message that nobody has fetched. */
    wrote: (to: Identity, eventId: string, timestamp = Date.now()) => {
      const event: ReticulumDmEvent = {
        eventId,
        conversationId: reticulumDmConversationId(me.address, to.address),
        senderAddress: me.address,
        recipientAddress: to.address,
        senderPublicKey: me.publicKey,
        senderSeq: timestamp,
        timestamp,
        eventType: 'message',
        payload: eventId,
        payloadHash: `hash-${eventId}`,
        signature: `signature-${eventId}`,
      };
      expect((manager as any).db.insertDirectEvent(event, true)).toBe(true);
      return event;
    },
    fetched: (eventId: string) =>
      (manager as any).db.markDirectDeliveryStatus(eventId, 'sent'),
  };
}

beforeEach(() => {
  vi.useFakeTimers({ now: START });
});

afterEach(() => {
  while (managers.length) managers.pop()!.close();
  while (roots.length)
    fs.rmSync(roots.pop()!, { recursive: true, force: true });
  vi.useRealTimers();
});

describe('a neighbour whose link is back', () => {
  it('is asked for missed messages and told about the one nobody fetched', async () => {
    const [me, friend] = [identity(), identity()];
    const mine = hub(me, { [THERE]: friend.address });
    mine.wrote(friend, 'older-message', START - 2_000);
    mine.wrote(friend, 'newest-message', START - 1_000);

    mine.back(THERE);
    await vi.advanceTimersByTimeAsync(3_000);

    const [ask, ...moreAsks] = mine.said('dm_probe');
    const [tell, ...moreTells] = mine.said('dm_notify');
    expect([ask.peer, tell.peer]).toEqual([THERE, THERE]);
    expect([moreAsks, moreTells]).toEqual([[], []]);
    const { q } = ask.wire as Extract<ReticulumChatWire, { k: 'dm_probe' }>;
    const { d } = tell.wire as Extract<ReticulumChatWire, { k: 'dm_notify' }>;
    expect(verifyReticulumDmProbe(q)).toBe(true);
    expect(verifyReticulumDmNotify(d)).toBe(true);
    expect(d.lc).toBe(
      (mine.manager as any).dmNotifyLatestCursor({
        eventId: 'newest-message',
        timestamp: START - 1_000,
      })
    );
    expect(mine.passedOn).toEqual([]);

    // Meant for this neighbour alone, which passes neither of them on.
    const passedOnBy = async (...wires: ReticulumChatWire[]) => {
      const theirs = hub(friend, {}, THERE);
      for (const wire of wires) theirs.manager.handleWire(wire, HERE);
      await vi.advanceTimersByTimeAsync(1_000);
      expect([...(theirs.manager as any).recentDmDiscoveryKeys.keys()]).toEqual(
        expect.arrayContaining([`probe:${q.q}`, `notify:${d.q}`])
      );
      return theirs.passedOn
        .map(({ k }) => k)
        .filter((k) => k === 'dm_probe' || k === 'dm_notify')
        .sort();
    };
    expect(await passedOnBy(ask.wire, tell.wire)).toEqual([]);
    expect(
      await passedOnBy(
        { t: 'RCHAT', k: 'dm_probe', q: { ...q, h: 0 } },
        { t: 'RCHAT', k: 'dm_notify', d: { ...d, h: 0 } }
      )
    ).toEqual(['dm_notify', 'dm_probe']);
  });

  it('hears the same again after five minutes at the earliest, a new message at once', async () => {
    const [me, friend] = [identity(), identity()];
    const mine = hub(me, { [THERE]: friend.address });
    mine.wrote(friend, 'first-message');
    const comesBack = async () => {
      mine.gone(THERE);
      mine.back(THERE);
      await vi.advanceTimersByTimeAsync(3_000);
      return [mine.said('dm_probe').length, mine.said('dm_notify').length];
    };

    expect(await comesBack()).toEqual([1, 1]);
    expect(await comesBack()).toEqual([1, 1]);
    mine.wrote(friend, 'second-message');
    expect(await comesBack()).toEqual([1, 2]);
    expect(await comesBack()).toEqual([1, 2]);
    await vi.advanceTimersByTimeAsync(FIVE_MINUTES);
    expect(await comesBack()).toEqual([2, 3]);
  });

  it('hears it again although the clock was set back meanwhile', async () => {
    const mine = hub(identity());
    mine.back(THERE);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(mine.said('dm_probe')).toHaveLength(1);

    vi.setSystemTime(Date.now() - 60 * 60_000);
    mine.gone(THERE);
    mine.back(THERE);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(mine.said('dm_probe')).toHaveLength(2);
  });

  it('is not told about fetched messages, nor about those for others', async () => {
    const [me, friend, other] = [identity(), identity(), identity()];
    const mine = hub(me, { [THERE]: friend.address });
    mine.wrote(friend, 'fetched-message');
    mine.fetched('fetched-message');
    mine.wrote(other, 'message-for-another');

    mine.back(THERE);
    await vi.advanceTimersByTimeAsync(3_000);

    expect(mine.said('dm_probe')).toHaveLength(1);
    expect(mine.said('dm_notify')).toEqual([]);
  });

  it('is asked at its next return if this one came to nothing', async () => {
    const mine = hub(identity());
    mine.back(THERE);
    mine.gone(THERE);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(mine.sent).toEqual([]);

    mine.link.works = false;
    mine.back(THERE);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(mine.sent).toEqual([]);

    mine.link.works = true;
    mine.back(THERE);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(mine.said('dm_probe')).toHaveLength(1);
  });

  it('shares three seconds and one signature with all that come back at once', async () => {
    const mine = hub(identity());
    const many = Array.from({ length: 60 }, (_, i) =>
      (i + 1).toString(16).padStart(32, '0')
    );
    for (const peer of many) mine.back(peer);
    await vi.advanceTimersByTimeAsync(3_000);

    const asked = mine.said('dm_probe');
    expect(asked.map(({ peer }) => peer).sort()).toEqual(many);
    expect(mine.sign).toHaveBeenCalledTimes(1);
    const inFirstHalf = asked.filter(({ at }) => at < START + 1_500).length;
    expect(inFirstHalf).toBeGreaterThan(5);
    expect(inFirstHalf).toBeLessThan(55);
  });

  it('is left alone after signing out, and asked anew after signing in', async () => {
    const me = identity();
    const mine = hub(me);
    const comesBack = async () => {
      mine.gone(THERE);
      mine.back(THERE);
      await vi.advanceTimersByTimeAsync(3_000);
      return mine.said('dm_probe').length;
    };
    expect(await comesBack()).toBe(1);

    await mine.manager.clearLocalAccountState();
    mine.manager.setLocalDmAddresses([]);
    expect(await comesBack()).toBe(1);

    mine.manager.setLocalDmAddresses([me.address]);
    expect(await comesBack()).toBe(2);
  });

  it('is not told about own notes when it is another device of this account', async () => {
    const me = identity();
    const mine = hub(me, { [THERE]: me.address });
    mine.wrote(me, 'own-note');
    mine.back(THERE);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(mine.said('dm_probe')).toHaveLength(1);
    expect(mine.said('dm_notify')).toEqual([]);
  });
});
