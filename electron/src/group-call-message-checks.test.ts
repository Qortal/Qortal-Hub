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
};
const [root, second, third] = recorded.members;
const ROOM = recorded.roomId;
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
function inCall() {
  const manager = new GroupCallManager(presence as never, bridge as never);
  managers.push(manager);
  const inner = manager as any;
  const join = () => {
    manager.setQortalGroupReticulumTargets(ROOM, [
      ME,
      ...recorded.members.map((member) => member.address),
    ]);
    manager.joinRoom(
      ROOM,
      `group:${recorded.groupId}`,
      ME,
      'own-signature',
      'own-key',
      Date.now(),
      'e'.repeat(32)
    );
  };
  manager.setLocalAddresses([ME]);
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
  };
}

/** Without the id and the hop count that a message has in the overlay. */
const plain = ({ X: _id, L: _hops, ...wire }: Wire): Wire => wire;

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
    expect(inner.inFlightGcVerify.size).toBe(0);
  });
});
