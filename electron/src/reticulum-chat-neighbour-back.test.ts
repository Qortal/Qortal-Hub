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
  hashReticulumChatPayload,
  type ReticulumChatEvent,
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
  let sequence = 0;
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
    joined: async (...groupIds: number[]) => {
      manager.setLocalGroupMemberships(
        groupIds.map((groupId) => ({
          groupId,
          localAddress: me.address,
          isAdmin: false,
          adminStatusAuthoritative: true,
        })) as any
      );
      for (const groupId of groupIds) manager.subscribeGroup(groupId);
      await vi.advanceTimersByTimeAsync(1_000);
      sent.length = 0;
    },
    /** `peer` says which groups it is in, as it does every five minutes. */
    heardOf: async (peer: string, ...groups: number[]) => {
      manager.handleWire(
        { t: 'RCHAT', k: 'group_sub', groups, mode: 'summary' },
        peer
      );
      await vi.advanceTimersByTimeAsync(1_000);
      sent.length = 0;
    },
    /** Somebody wrote in a group. */
    groupMessage: (
      groupId: number,
      eventId: string,
      timestamp = Date.now()
    ) => {
      const event = {
        eventId,
        groupId,
        channelId: 'general',
        authorAddress: me.address,
        authorPublicKey: me.publicKey,
        authorStreamId: 'c'.repeat(32),
        authorSeq: (sequence += 1),
        timestamp,
        eventType: 'message',
        encryptedPayload: eventId,
        payloadHash: hashReticulumChatPayload(eventId),
        signature: `signature-${eventId}`,
      } as ReticulumChatEvent;
      expect((manager as any).db.insertEvent(event, true)).toBe(true);
      (manager as any).invalidateGroupDigestSnapshot(groupId);
    },
    shownGroups: () =>
      sent.flatMap(({ peer, wire }) =>
        wire.k === 'group_state_digest_v3' ? [[peer, wire.g]] : []
      ),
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

  it('is told once it says whose it is, if that was lost in the break', async () => {
    const [me, friend] = [identity(), identity()];
    const accounts: Record<string, string> = {};
    const mine = hub(me, accounts);
    mine.wrote(friend, 'unread-message');
    mine.back(THERE);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(mine.said('dm_probe')).toHaveLength(1);
    expect(mine.said('dm_notify')).toEqual([]);

    accounts[THERE] = friend.address;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(mine.said('dm_notify')).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(mine.said('dm_notify')).toHaveLength(1);
    expect(mine.said('dm_probe')).toHaveLength(1);
  });

  it('is waited for in vain for less than a minute, and not once it is gone', async () => {
    const [me, friend] = [identity(), identity()];
    const accounts: Record<string, string> = {};
    const mine = hub(me, accounts);
    mine.wrote(friend, 'unread-message');
    mine.back(THERE);
    await vi.advanceTimersByTimeAsync(60_000);
    accounts[THERE] = friend.address;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(mine.said('dm_notify')).toEqual([]);

    delete accounts[THERE];
    mine.gone(THERE);
    mine.back(THERE);
    await vi.advanceTimersByTimeAsync(8_000);
    mine.gone(THERE);
    accounts[THERE] = friend.address;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(mine.said('dm_notify')).toEqual([]);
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

  it('is shown the groups it is in, the last one written in first', async () => {
    const mine = hub(identity());
    await mine.joined(1, 2, 3, 4);
    mine.groupMessage(1, 'message-in-1', START - 60_000);
    mine.groupMessage(2, 'message-in-2', START - 30_000);
    mine.groupMessage(3, 'message-in-3', START - 10_000);
    // Nobody ever wrote in 4, it isn't in 3, and this Hub isn't in 5.
    await mine.heardOf(THERE, 1, 2, 4, 5);

    mine.back(THERE);
    await vi.advanceTimersByTimeAsync(6_000);

    expect(mine.shownGroups()).toEqual([
      [THERE, 2],
      [THERE, 1],
    ]);
  });

  it('is shown no group as long as nobody knows which ones it is in', async () => {
    const mine = hub(identity());
    await mine.joined(1);
    mine.groupMessage(1, 'message-in-1');
    mine.back(THERE);
    await vi.advanceTimersByTimeAsync(6_000);
    expect(mine.said('dm_probe')).toHaveLength(1);
    expect(mine.shownGroups()).toEqual([]);
  });

  it('is shown a group again after five minutes, or once somebody wrote', async () => {
    const mine = hub(identity());
    await mine.joined(1);
    mine.groupMessage(1, 'first-group-message');
    await mine.heardOf(THERE, 1);
    let shown = 0;
    const comesBack = async () => {
      mine.sent.length = 0;
      mine.gone(THERE);
      mine.back(THERE);
      await vi.advanceTimersByTimeAsync(3_500);
      return (shown += mine.shownGroups().length);
    };

    expect(await comesBack()).toBe(1);
    expect(await comesBack()).toBe(1);
    mine.groupMessage(1, 'second-group-message');
    expect(await comesBack()).toBe(2);
    expect(await comesBack()).toBe(2);
    // A minute more: until then everybody is shown it once by itself.
    await vi.advanceTimersByTimeAsync(FIVE_MINUTES + 60_000);
    expect(await comesBack()).toBe(3);
  });

  it('is shown eight groups at most, not at once, and none that was quiet for a day', async () => {
    const mine = hub(identity());
    const groups = Array.from({ length: 12 }, (_, i) => i + 1);
    await mine.joined(...groups);
    mine.groupMessage(12, 'old-message', START - 25 * 60 * 60_000);
    await mine.heardOf(THERE, ...groups);
    mine.back(THERE);
    await vi.advanceTimersByTimeAsync(6_000);
    expect(mine.shownGroups()).toEqual([]);

    for (const groupId of groups.slice(0, 11))
      mine.groupMessage(groupId, `message-in-${groupId}`, START + groupId);
    mine.sent.length = 0;
    mine.gone(THERE);
    mine.back(THERE);
    await vi.advanceTimersByTimeAsync(6_000);
    expect(mine.shownGroups().map(([, groupId]) => groupId)).toEqual([
      11, 10, 9, 8, 7, 6, 5, 4,
    ]);
    const times = mine.said('group_state_digest_v3').map(({ at }) => at);
    expect(new Set(times).size).toBeGreaterThan(4);
    expect(times.at(-1)! - times[0]).toBeLessThan(8 * 350);
  });

  it('is shown no further group once it is gone again', async () => {
    const mine = hub(identity());
    await mine.joined(1, 2, 3, 4);
    for (const groupId of [1, 2, 3, 4])
      mine.groupMessage(groupId, `message-in-${groupId}`);
    await mine.heardOf(THERE, 1, 2, 3, 4);
    mine.back(THERE);
    while (mine.shownGroups().length < 2) await vi.advanceTimersByTimeAsync(1);
    mine.gone(THERE);
    await vi.advanceTimersByTimeAsync(6_000);
    expect(mine.shownGroups()).toHaveLength(2);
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
