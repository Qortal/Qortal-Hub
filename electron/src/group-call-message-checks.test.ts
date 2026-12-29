import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { GroupCallManager } from './group-call';

type Wire = Record<string, unknown>;

type RecordedMember = {
  address: string;
  publicKey: string;
  destination: string;
  join: Wire[];
  leave: Wire[];
};

/** Messages as released versions of Hub write them, from made-up accounts. */
const recorded = JSON.parse(
  fs.readFileSync(
    path.join(__dirname, '__fixtures__', 'released-call-messages.json'),
    'utf8'
  )
) as {
  recordedAt: number;
  roomId: string;
  groupId: number;
  members: RecordedMember[];
  topology: Wire[];
  clusterHeartbeat: Wire[];
  key: Wire[];
  keyRequest: Wire[];
};
const [root, second, third] = recorded.members;
const ROOM = recorded.roomId;
const OTHER_ROOM = `gcall-qortal-${recorded.groupId + 1}`;
const ME = 'own-address';

const presence = {
  getRouteForAddress: () => null,
  getRoutesForAddress: () => [],
};
const bridge = {
  getState: () => 'ready',
  fanoutGroupCallDetailed: async () => ({ ok: true }),
  sendGroupCallDetailed: async () => ({ ok: true }),
  registerPeerIdentityFromGroupJoin: async () => true,
  configureGroupAudioForwarding: async () => ({ ok: true }),
  clearGroupAudioDiagnostics: async () => ({ ok: true }),
};

const managers: GroupCallManager[] = [];

/** A Hub that is in the group call, with the recorded people in the group. */
function inCall(me = ME) {
  const manager = new GroupCallManager(presence as never, bridge as never);
  managers.push(manager);
  const inner = manager as any;
  const join = (room = ROOM) => {
    manager.setQortalGroupReticulumTargets(room, [
      me,
      ...recorded.members.map((member) => member.address),
    ]);
    manager.joinRoom(
      room,
      room.replace('gcall-qortal-', 'group:'),
      me,
      'own-signature',
      'own-key',
      Date.now(),
      'e'.repeat(32)
    );
  };
  manager.setLocalAddresses([me]);
  join();
  return {
    inner,
    join,
    manager,
    verify: vi.spyOn(inner.verifyPool, 'verify'),
    addresses: () => manager.getRoomParticipants(ROOM).map((p) => p.address),
    receive: async (wire: Wire, from: RecordedMember) => {
      inner.handleReticulumGroupCallWire(
        { ...wire },
        from.destination,
        from.destination
      );
      await vi.advanceTimersByTimeAsync(0);
    },
    receiveOnLink: async (wire: Wire, from: RecordedMember) => {
      inner.handleReticulumGroupAudioPacket({
        linkId: 'f'.repeat(32),
        roomId: ROOM,
        data: Buffer.from(`QGCCTL1\0${JSON.stringify(wire)}`),
        peerPresenceHash: from.destination,
        peerDestinationHash: from.destination,
        incoming: true,
      });
      await vi.advanceTimersByTimeAsync(0);
    },
  };
}

/**
 * Without the id and the hop count that a message has in the overlay. With
 * them, the filter that goes by the id stops a second message before the check.
 */
const plain = ({ X: _id, L: _hops, ...wire }: Wire): Wire => wire;

/** A message that was sent in parts, as Hub sends it when it fits into one. */
function whole([start, ...parts]: Wire[]): Wire {
  const body = Buffer.concat(
    parts.map((part) => Buffer.from(String(part.p), 'base64'))
  );
  return {
    ...start,
    ...JSON.parse(body.toString('utf8')),
    t: String(start.t).slice(0, 2),
  };
}

beforeEach(() => {
  vi.useFakeTimers({ now: recorded.recordedAt + 5_000 });
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
  for (const manager of managers.splice(0)) manager.stop();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('group call messages of released versions', () => {
  it('lets people join and leave', async () => {
    const { addresses, manager, receive } = inCall();
    for (const member of recorded.members) {
      for (const wire of member.join) await receive(wire, member);
    }
    expect(manager.getRoomParticipants(ROOM).slice(1)).toEqual(
      recorded.members.map((member) => ({
        address: member.address,
        publicKey: member.publicKey,
        reticulumDestinationHash: member.destination,
        reticulumIdentityPublicKeyBase64: member.join[1].rk,
      }))
    );

    for (const member of recorded.members) {
      for (const wire of member.leave) await receive(wire, member);
    }
    expect(addresses()).toEqual([ME]);
  });

  it('takes over the topology of the root', async () => {
    const { manager, receive } = inCall();
    const topologies: unknown[] = [];
    manager.on('gcall:topology', (event) => topologies.push(event));
    await receive(root.join[0], root);
    for (const wire of recorded.topology) await receive(wire, root);
    expect(topologies).toEqual([
      expect.objectContaining({
        topologyEpoch: 7,
        rootForwarder: root.address,
        standbyForwarder: second.address,
      }),
    ]);
  });
});

describe('signature check of group call messages', () => {
  const leaveParts: [part: string, field: string, value: unknown][] = [
    ['address', 'a', third.address],
    ['public key', 'k', third.publicKey],
    ['time', 'm', recorded.recordedAt + 1_000],
  ];
  const joinParts: typeof leaveParts = [
    ...leaveParts,
    ['chat', 'H', 'group:1'],
    ['destination', 'd', third.destination],
    ['generation', 'j', 1],
    ['signature', 'g', third.join[0].g],
  ];

  it.each(joinParts)(
    'checks a join again when its %s differs',
    async (_part, field, value) => {
      const { manager, receive, verify } = inCall();
      const join = plain(root.join[0]);
      await receive(join, root);
      expect(verify).toHaveBeenCalledTimes(1);
      const before = manager.getRoomParticipants(ROOM);

      await receive({ ...join, [field]: value }, root);
      expect(verify).toHaveBeenCalledTimes(2);
      expect(manager.getRoomParticipants(ROOM)).toEqual(before);
    }
  );

  it.each(leaveParts)(
    'checks a leave again when its %s differs',
    async (_part, field, value) => {
      const { addresses, receive, verify } = inCall();
      for (const member of recorded.members) {
        await receive(member.join[0], member);
      }
      const leave = plain(second.leave[0]);
      await receive(leave, second);
      expect(verify).toHaveBeenCalledTimes(4);
      expect(addresses()).toEqual([ME, root.address, third.address]);

      await receive({ ...leave, [field]: value }, second);
      expect(verify).toHaveBeenCalledTimes(5);
      expect(addresses()).toEqual([ME, root.address, third.address]);
    }
  );

  /** What the root sends while in the call, one message of each kind. */
  const sent = {
    join: plain(root.join[0]),
    identity: plain(root.join[1]),
    topology: whole(recorded.topology),
    heartbeat: recorded.clusterHeartbeat[0],
    key: whole(recorded.key),
    keyRequest: whole(recorded.keyRequest),
  };
  const { rk, g } = sent.identity;
  const otherParts: [kind: string, part: string, wire: Wire, change: Wire][] = [
    ['join on a link', 'generation', sent.join, { j: 1 }],
    ['join identity', 'identity key', sent.identity, { rk: second.join[1].rk }],
    ['join identity', 'type', sent.join, { rk, g }],
    ['topology', 'root', sent.topology, { o: second.address }],
    ['cluster heartbeat', 'number', sent.heartbeat, { s: 4 }],
    ['key', 'session', sent.key, { S: 'another-session' }],
    ['key request', 'session', sent.keyRequest, { S: 'another-session' }],
    ['key request', 'room', sent.keyRequest, { R: OTHER_ROOM }],
  ];

  it.each(otherParts)(
    'checks a %s again when its %s differs',
    async (_kind, _part, wire, change) => {
      const call = inCall(second.address);
      const { join, manager, verify } = call;
      // Hub sends all of them over a link, except for the join identity.
      const receive = (message: Wire) =>
        message.t === 'GI'
          ? call.receive(message, root)
          : call.receiveOnLink(message, root);
      join(OTHER_ROOM);
      const messages = Object.values(sent);
      for (const message of [...messages, ...messages]) await receive(message);
      expect(verify).toHaveBeenCalledTimes(messages.length);
      const state = () =>
        [ROOM, OTHER_ROOM].map((room) => manager.getRoomBootstrapState(room));
      const before = state();
      const emit = vi.spyOn(manager, 'emit');

      await receive({ ...wire, ...change });
      expect(verify).toHaveBeenCalledTimes(messages.length + 1);
      expect(state()).toEqual(before);
      expect(emit).not.toHaveBeenCalled();
    }
  );

  it('checks a message again when it failed the check before', async () => {
    const { addresses, receive, verify } = inCall();
    const changed = { ...plain(root.join[0]), d: third.destination };
    await receive(changed, root);
    await receive(changed, root);
    expect(verify).toHaveBeenCalledTimes(2);
    expect(addresses()).toEqual([ME]);
  });

  it('takes a copy of a checked message without another check', async () => {
    const { addresses, join, manager, receive, verify } = inCall();
    await receive(plain(root.join[0]), root);
    expect(addresses()).toEqual([ME, root.address]);

    manager.leaveRoom(ROOM, ME, '', '', Date.now());
    join();
    expect(addresses()).toEqual([ME]);
    await receive(plain(root.join[0]), root);
    expect(addresses()).toEqual([ME, root.address]);
    expect(verify).toHaveBeenCalledTimes(1);
  });

  it('checks a message once when a copy comes during the check', async () => {
    const { addresses, receive, verify } = inCall();
    let finish!: (ok: boolean) => void;
    verify.mockImplementationOnce(
      () => new Promise<boolean>((resolve) => (finish = resolve))
    );
    await receive(plain(root.join[0]), root);
    await receive(plain(root.join[0]), root);
    expect(verify).toHaveBeenCalledTimes(1);

    finish(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(addresses()).toEqual([ME, root.address]);
  });

  it('checks a message while a different one is still being checked', async () => {
    const { addresses, inner, receive, verify } = inCall();
    const join = plain(root.join[0]);
    let finish!: (ok: boolean) => void;
    verify.mockImplementationOnce(
      () => new Promise<boolean>((resolve) => (finish = resolve))
    );
    await receive({ ...join, d: third.destination }, root);
    await receive(join, root);
    expect(addresses()).toEqual([ME, root.address]);

    finish(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(addresses()).toEqual([ME, root.address]);
    expect(inner.inFlightGcMessageVerify.size).toBe(0);
  });
});
