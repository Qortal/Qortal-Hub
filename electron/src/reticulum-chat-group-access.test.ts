/**
 * "Notify the admins": the signed note a user sends to a group's owner and
 * admins (`gaccess`), from the sender's Hub to an admin's Hub.
 *
 * The sender's signer runs the real wallet signing policy first, so a builder
 * that drifts from `RCHAT_GROUP_ACCESS_PING_V1` fails here rather than only in
 * production, where the wallet would refuse to sign and nothing would be sent.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import nacl from 'tweetnacl';
import { assertAllowedReticulumSigningPayload } from '../../src/background/reticulum-signing-policy';
import {
  buildReticulumChatGroupAccessPingSignedFields,
  RETICULUM_CHAT_GROUP_ACCESS_PING_COOLDOWN_MS,
  RETICULUM_CHAT_GROUP_ACCESS_SHOW_INTERVAL_MS,
  ReticulumChatManager,
  verifyReticulumChatGroupAccessPingWire,
  type ReticulumChatManagerOptions,
  type ReticulumChatWire,
} from './reticulum-chat';
import {
  base58Encode,
  canonicalizeForSigning,
  deriveAddressFromPublicKey,
} from './presence';

type AccessWire = Extract<ReticulumChatWire, { k: 'gaccess' }>;

const GROUP_ID = 4242;
const SENDER_HASH = 'a1'.padEnd(32, '0');
const ADMIN_HASH = 'b2'.padEnd(32, '0');
const RELAY_HASH = 'c3'.padEnd(32, '0');
const OTHER_HASH = 'd4'.padEnd(32, '0');

const managers: ReticulumChatManager[] = [];

afterEach(() => {
  while (managers.length) {
    try {
      managers.pop()?.close();
    } catch {
      // Closing is not what these tests are about.
    }
  }
});

function tempDbPath(): string {
  return path.join(
    fs.mkdtempSync(path.join(os.tmpdir(), 'rchat-group-access-')),
    'reticulum-chat.db'
  );
}

function createIdentity() {
  const kp = nacl.sign.keyPair();
  const publicKey = base58Encode(kp.publicKey);
  return {
    address: deriveAddressFromPublicKey(publicKey),
    publicKey,
    secretKey: kp.secretKey,
  };
}

type Identity = ReturnType<typeof createIdentity>;

/** Signs as the wallet does: the policy first, then the author fields. */
function walletSigner(
  identity: Identity
): NonNullable<ReticulumChatManagerOptions['signLocalFields']> {
  return async (fields) => {
    assertAllowedReticulumSigningPayload(fields);
    const full = {
      ...fields,
      authorAddress: identity.address,
      authorPublicKey: identity.publicKey,
    };
    const signature = nacl.sign.detached(
      new Uint8Array(canonicalizeForSigning(full)),
      identity.secretKey
    );
    return {
      authorAddress: identity.address,
      authorPublicKey: identity.publicKey,
      signature: base58Encode(signature),
    };
  };
}

function signNote(
  identity: Identity,
  reason: 'j' | 'r',
  signedAt: number,
  groupId = GROUP_ID
): AccessWire {
  const full = {
    ...buildReticulumChatGroupAccessPingSignedFields({
      groupId,
      reason,
      timestamp: signedAt,
    }),
    authorAddress: identity.address,
    authorPublicKey: identity.publicKey,
  };
  const signature = nacl.sign.detached(
    new Uint8Array(canonicalizeForSigning(full)),
    identity.secretKey
  );
  return {
    t: 'RCHAT',
    k: 'gaccess',
    g: groupId,
    w: {
      y: reason,
      n: signedAt,
      p: identity.publicKey,
      z: base58Encode(signature),
    },
  };
}

/** What an admin's Hub sends back for a note it read. */
function confirmFor(note: AccessWire): ReticulumChatWire {
  return {
    t: 'RCHAT',
    k: 'gaccess_ok',
    g: note.g,
    w: { n: note.w.n, s: note.w.z.slice(0, 24) },
  };
}

function makeSender(
  identity: Identity,
  options: {
    leases?: Array<{ address: string; destinationHash: string }>;
    /** Peers that confirm every note sent to them (admins' Hubs). */
    confirmFrom?: string[];
    /** Called for every direct send, after it is recorded. */
    onSend?: (target: string, wire: ReticulumChatWire) => void;
    /** How long the sender waits for confirmations. */
    confirmWaitMs?: number;
    now?: () => number;
    sent?: Array<{ target: string; wire: ReticulumChatWire }>;
    fanned?: ReticulumChatWire[];
  } = {}
) {
  const sent = options.sent ?? [];
  const fanned = options.fanned ?? [];
  const manager = new ReticulumChatManager({
    dbPath: tempDbPath(),
    now: options.now,
    signLocalFields: walletSigner(identity),
    hasGoodOverlayHealth: () => false,
    getVerifiedReticulumPeers: () =>
      (options.leases ?? []).map((lease) => ({
        destinationHash: lease.destinationHash,
        address: lease.address,
        lastSeen: Date.now(),
      })),
    bridge: {
      on: () => undefined,
      off: () => undefined,
      getLocalDestinationHash: () => SENDER_HASH,
      sendReticulumChatDetailed: async (
        target: string,
        wire: ReticulumChatWire
      ) => {
        sent.push({ target, wire });
        options.onSend?.(target, wire);
        if (
          wire.k === 'gaccess' &&
          (options.confirmFrom ?? []).includes(target)
        ) {
          setTimeout(() => {
            manager.handleWire(confirmFor(wire as AccessWire) as any, target);
          }, 0);
        }
        return { ok: true as const };
      },
      fanoutReticulumChatDetailed: async (wires: ReticulumChatWire[]) => {
        fanned.push(...wires);
        return { ok: true as const };
      },
    } as any,
  });
  managers.push(manager);
  (manager as any).groupAccessConfirmWaitMs = options.confirmWaitMs ?? 50;
  return { manager, sent, fanned };
}

function makeAdmin(
  admin: Identity,
  options: {
    isAdmin?: boolean;
    member?: boolean;
    now?: () => number;
    validateGroupMember?: ReticulumChatManagerOptions['validateGroupMember'];
    validateGroupJoinRequest?: ReticulumChatManagerOptions['validateGroupJoinRequest'];
    localHash?: string;
    sent?: Array<{ target: string; wire: ReticulumChatWire }>;
    onSend?: (target: string, wire: ReticulumChatWire) => void;
  } = {}
) {
  const sent = options.sent ?? [];
  const manager = new ReticulumChatManager({
    dbPath: tempDbPath(),
    now: options.now,
    hasGoodOverlayHealth: () => false,
    validateGroupMember: options.validateGroupMember ?? (async () => true),
    validateGroupAdmin: async () => true,
    validateGroupJoinRequest: options.validateGroupJoinRequest,
    bridge: {
      on: () => undefined,
      off: () => undefined,
      getLocalDestinationHash: () => options.localHash ?? ADMIN_HASH,
      sendReticulumChatDetailed: async (
        target: string,
        wire: ReticulumChatWire
      ) => {
        sent.push({ target, wire });
        options.onSend?.(target, wire);
        return { ok: true as const };
      },
    } as any,
  });
  managers.push(manager);
  if (options.member !== false) {
    manager.setLocalGroupMemberships([
      {
        groupId: GROUP_ID,
        isPrivate: true,
        isAdmin: options.isAdmin !== false,
        adminStatusAuthoritative: true,
        localAddress: admin.address,
      },
    ]);
  }
  const requests: Array<Record<string, unknown>> = [];
  manager.on('groupAccessRequest', (payload) => requests.push(payload));
  return { manager, requests, sent };
}

/** Lets the off-main verification, admission and Core checks settle. */
async function settle(): Promise<void> {
  for (let i = 0; i < 100; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe('Reticulum chat "Notify the admins" note', () => {
  it('signs exactly the fields the wallet policy allows', () => {
    const fields = buildReticulumChatGroupAccessPingSignedFields({
      groupId: GROUP_ID,
      reason: 'j',
      timestamp: Date.now(),
    });
    expect(Object.keys(fields).sort()).toEqual([
      'groupId',
      'reason',
      'timestamp',
      'type',
    ]);
    expect(() => assertAllowedReticulumSigningPayload(fields)).not.toThrow();
    expect(() =>
      assertAllowedReticulumSigningPayload({
        ...fields,
        authorAddress: 'Qinjected',
      })
    ).toThrow();
  });

  it('reaches the admin, who is told once that someone asks to join', async () => {
    const joiner = createIdentity();
    const admin = createIdentity();
    const validateGroupJoinRequest = vi.fn(async () => true);
    // The two Hubs are linked: the note reaches the admin's Hub, and its
    // confirmation comes back.
    let receiver: ReturnType<typeof makeAdmin> | null = null;
    const sender = makeSender(joiner, {
      leases: [{ address: admin.address, destinationHash: ADMIN_HASH }],
      confirmWaitMs: 5_000,
      onSend: (target, wire) => {
        if (target === ADMIN_HASH) {
          setTimeout(
            () => receiver?.manager.handleWire(wire as any, SENDER_HASH),
            0
          );
        }
      },
    });
    receiver = makeAdmin(admin, {
      validateGroupJoinRequest,
      onSend: (target, wire) => {
        if (target === SENDER_HASH) {
          setTimeout(
            () => sender.manager.handleWire(wire as any, ADMIN_HASH),
            0
          );
        }
      },
    });

    const result = await sender.manager.sendGroupAccessPing(GROUP_ID, 'j', [
      admin.address,
    ]);
    expect(result).toEqual({ ok: true, reachedAdmins: 1, routed: false });
    expect(sender.sent).toHaveLength(1);
    expect(sender.sent[0].target).toBe(ADMIN_HASH);
    const wire = sender.sent[0].wire as AccessWire;
    expect(wire.k).toBe('gaccess');
    expect(verifyReticulumChatGroupAccessPingWire(GROUP_ID, wire.w)).toEqual({
      requesterAddress: joiner.address,
      reason: 'j',
      signedAt: wire.w.n,
    });
    expect(receiver.sent).toEqual([
      { target: SENDER_HASH, wire: confirmFor(wire) },
    ]);

    await settle();
    expect(validateGroupJoinRequest).toHaveBeenCalledWith(
      GROUP_ID,
      joiner.address
    );
    expect(receiver.requests).toHaveLength(1);
    expect(receiver.requests[0]).toMatchObject({
      groupId: GROUP_ID,
      adminAddress: admin.address,
      requesterAddress: joiner.address,
      reason: 'join',
      coalesced: 0,
    });
  });

  it('ignores a join note from someone without an open join request', async () => {
    const joiner = createIdentity();
    const admin = createIdentity();
    const receiver = makeAdmin(admin, {
      validateGroupJoinRequest: async () => false,
    });
    receiver.manager.handleWire(
      signNote(joiner, 'j', Date.now()) as any,
      SENDER_HASH
    );
    await settle();
    expect(receiver.requests).toHaveLength(0);
    // Nor does it confirm it: the sender isn't told an admin has it.
    expect(receiver.sent).toHaveLength(0);
  });

  it('ignores a join note when no join-request check is configured', async () => {
    const joiner = createIdentity();
    const admin = createIdentity();
    // No validator: membership-style fallbacks don't apply to join requests.
    const receiver = makeAdmin(admin);
    receiver.manager.handleWire(
      signNote(joiner, 'j', Date.now()) as any,
      SENDER_HASH
    );
    await settle();
    expect(receiver.requests).toHaveLength(0);
  });

  it('acts on a key note only from a member', async () => {
    const member = createIdentity();
    const stranger = createIdentity();
    const admin = createIdentity();
    const receiver = makeAdmin(admin, {
      validateGroupMember: async (_groupId, address) =>
        address === member.address,
    });
    receiver.manager.handleWire(
      signNote(stranger, 'r', Date.now()) as any,
      SENDER_HASH
    );
    await settle();
    expect(receiver.requests).toHaveLength(0);

    receiver.manager.handleWire(
      signNote(member, 'r', Date.now()) as any,
      SENDER_HASH
    );
    await settle();
    expect(receiver.requests).toHaveLength(1);
    expect(receiver.requests[0]).toMatchObject({
      requesterAddress: member.address,
      reason: 'key',
    });
  });

  it('does nothing on a Hub whose account does not administer the group', async () => {
    const joiner = createIdentity();
    const member = createIdentity();
    const validateGroupJoinRequest = vi.fn(async () => true);
    const receiver = makeAdmin(member, {
      isAdmin: false,
      validateGroupJoinRequest,
    });
    receiver.manager.handleWire(
      signNote(joiner, 'j', Date.now()) as any,
      SENDER_HASH
    );
    await settle();
    expect(receiver.requests).toHaveLength(0);
    // With no route to pass it on, the note isn't even checked with Core.
    expect(validateGroupJoinRequest).not.toHaveBeenCalled();
  });

  it('handles the same note once, whichever relay delivers it', async () => {
    const joiner = createIdentity();
    const admin = createIdentity();
    let now = Date.now();
    const validateGroupJoinRequest = vi.fn(async () => true);
    const receiver = makeAdmin(admin, {
      now: () => now,
      validateGroupJoinRequest,
    });
    const wire = signNote(joiner, 'j', now);
    receiver.manager.handleWire(wire as any, SENDER_HASH);
    receiver.manager.handleWire(
      { ...wire, r: 'e5'.padEnd(32, '0') } as any,
      RELAY_HASH
    );
    await settle();
    receiver.manager.handleWire(wire as any, OTHER_HASH);
    await settle();
    expect(receiver.requests).toHaveLength(1);
    // The copies were dropped before the shown-limit: none of them counts as
    // a further note from that person.
    now += RETICULUM_CHAT_GROUP_ACCESS_SHOW_INTERVAL_MS;
    receiver.manager.handleWire(signNote(joiner, 'j', now) as any, SENDER_HASH);
    await settle();
    expect(receiver.requests).toHaveLength(2);
    expect(receiver.requests[1]).toMatchObject({ coalesced: 0 });
  });

  it('shows one note per requester and reason every few hours, counting the rest', async () => {
    const joiner = createIdentity();
    const admin = createIdentity();
    let now = Date.now();
    const receiver = makeAdmin(admin, {
      now: () => now,
      validateGroupJoinRequest: async () => true,
    });
    receiver.manager.handleWire(signNote(joiner, 'j', now) as any, SENDER_HASH);
    await settle();
    now += 60_000;
    receiver.manager.handleWire(signNote(joiner, 'j', now) as any, SENDER_HASH);
    await settle();
    now += 60_000;
    receiver.manager.handleWire(signNote(joiner, 'j', now) as any, SENDER_HASH);
    await settle();
    expect(receiver.requests).toHaveLength(1);

    now += RETICULUM_CHAT_GROUP_ACCESS_SHOW_INTERVAL_MS;
    receiver.manager.handleWire(signNote(joiner, 'j', now) as any, SENDER_HASH);
    await settle();
    expect(receiver.requests).toHaveLength(2);
    expect(receiver.requests[1]).toMatchObject({ coalesced: 2 });
  });

  it('refuses an old, a future-dated or an altered note', async () => {
    const joiner = createIdentity();
    const admin = createIdentity();
    const now = Date.now();
    const receiver = makeAdmin(admin, {
      now: () => now,
      validateGroupJoinRequest: async () => true,
    });
    receiver.manager.handleWire(
      signNote(joiner, 'j', now - 3 * 60_000) as any,
      SENDER_HASH
    );
    receiver.manager.handleWire(
      signNote(joiner, 'j', now + 5 * 60_000) as any,
      SENDER_HASH
    );
    const altered = signNote(joiner, 'r', now);
    receiver.manager.handleWire(
      { ...altered, w: { ...altered.w, y: 'j' } } as any,
      SENDER_HASH
    );
    const otherGroup = signNote(joiner, 'j', now, GROUP_ID + 1);
    receiver.manager.handleWire(
      { ...otherGroup, g: GROUP_ID } as any,
      SENDER_HASH
    );
    await settle();
    expect(receiver.requests).toHaveLength(0);
  });

  it('tries a later copy again when Core could not be asked', async () => {
    const joiner = createIdentity();
    const admin = createIdentity();
    let answer: boolean | null = null;
    const receiver = makeAdmin(admin, {
      validateGroupJoinRequest: async () => answer,
    });
    const wire = signNote(joiner, 'j', Date.now());
    receiver.manager.handleWire(wire as any, SENDER_HASH);
    await settle();
    expect(receiver.requests).toHaveLength(0);
    answer = true;
    receiver.manager.handleWire(wire as any, RELAY_HASH);
    await settle();
    expect(receiver.requests).toHaveLength(1);
  });

  it('passes a vouched-for note on along the group routes, and only that', async () => {
    const joiner = createIdentity();
    const stranger = createIdentity();
    const relayAccount = createIdentity();
    const relay = makeAdmin(relayAccount, {
      isAdmin: false,
      localHash: RELAY_HASH,
      validateGroupJoinRequest: async (_groupId, address) =>
        address === joiner.address,
    });
    // An admin's Hub behind the relay advertised the group.
    (relay.manager as any).noteGroupInterestRoute(
      GROUP_ID,
      ADMIN_HASH,
      ADMIN_HASH,
      1
    );
    relay.manager.handleWire(
      signNote(stranger, 'j', Date.now()) as any,
      SENDER_HASH
    );
    await settle();
    expect(relay.sent.filter((item) => item.wire.k === 'gaccess')).toHaveLength(
      0
    );

    const wire = signNote(joiner, 'j', Date.now());
    relay.manager.handleWire(wire as any, SENDER_HASH);
    await settle();
    const forwarded = relay.sent.filter((item) => item.wire.k === 'gaccess');
    expect(forwarded).toHaveLength(1);
    expect(forwarded[0].target).toBe(ADMIN_HASH);
    expect(forwarded[0].wire).toEqual(wire);
    // The relay's own account isn't an admin, so it shows nothing.
    expect(relay.requests).toHaveLength(0);
  });

  it('sends along the group routes when no admin Hub is known', async () => {
    const joiner = createIdentity();
    const admin = createIdentity();
    const sender = makeSender(joiner);
    const result = await sender.manager.sendGroupAccessPing(GROUP_ID, 'j', [
      admin.address,
    ]);
    expect(result).toEqual({ ok: true, reachedAdmins: 0, routed: true });
    expect(sender.sent).toHaveLength(0);
    expect(sender.fanned.map((wire) => wire.k)).toEqual(['gaccess']);
  });

  it('keeps one note per group and reason for a while', async () => {
    // The wallet policy reads the real clock, so the clock itself moves here.
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      await cooldownSequence();
    } finally {
      vi.useRealTimers();
    }
  });

  async function cooldownSequence() {
    const member = createIdentity();
    const admin = createIdentity();
    const sender = makeSender(member, {
      leases: [{ address: admin.address, destinationHash: ADMIN_HASH }],
      confirmFrom: [ADMIN_HASH],
    });
    await expect(
      sender.manager.sendGroupAccessPing(GROUP_ID, 'r', [admin.address])
    ).resolves.toMatchObject({ ok: true, reachedAdmins: 1 });
    vi.setSystemTime(Date.now() + 60_000);
    const again = await sender.manager.sendGroupAccessPing(GROUP_ID, 'r', [
      admin.address,
    ]);
    expect(again).toMatchObject({ ok: false, reason: 'cooldown' });
    expect(sender.sent).toHaveLength(1);
    // Another reason isn't held back.
    await expect(
      sender.manager.sendGroupAccessPing(GROUP_ID, 'j', [admin.address])
    ).resolves.toMatchObject({ ok: true });
    vi.setSystemTime(Date.now() + RETICULUM_CHAT_GROUP_ACCESS_PING_COOLDOWN_MS);
    await expect(
      sender.manager.sendGroupAccessPing(GROUP_ID, 'r', [admin.address])
    ).resolves.toMatchObject({ ok: true });
    expect(sender.sent).toHaveLength(3);
  }

  it('counts each admin once and never sends to its own account', async () => {
    const member = createIdentity();
    const owner = createIdentity();
    const admin = createIdentity();
    const sender = makeSender(member, {
      leases: [
        { address: owner.address, destinationHash: ADMIN_HASH },
        { address: owner.address, destinationHash: OTHER_HASH },
        { address: admin.address, destinationHash: RELAY_HASH },
        { address: member.address, destinationHash: 'f6'.padEnd(32, '0') },
      ],
      confirmFrom: [ADMIN_HASH, OTHER_HASH, RELAY_HASH, 'f6'.padEnd(32, '0')],
    });
    const result = await sender.manager.sendGroupAccessPing(GROUP_ID, 'r', [
      owner.address,
      admin.address,
      owner.address,
      member.address,
      'not-an-address',
    ]);
    expect(result).toEqual({ ok: true, reachedAdmins: 2, routed: false });
    expect(sender.sent.map((item) => item.target).sort()).toEqual(
      [ADMIN_HASH, OTHER_HASH, RELAY_HASH].sort()
    );
  });

  it("counts an admin as reached only when the admin's Hub confirms the note", async () => {
    const member = createIdentity();
    const owner = createIdentity();
    const admin = createIdentity();
    const sender = makeSender(member, {
      leases: [
        // A Hub without this change: it takes the note and drops it unread.
        { address: owner.address, destinationHash: ADMIN_HASH },
        { address: admin.address, destinationHash: RELAY_HASH },
      ],
      // Only the admin's Hub confirms.
      confirmFrom: [RELAY_HASH],
    });
    await expect(
      sender.manager.sendGroupAccessPing(GROUP_ID, 'r', [
        owner.address,
        admin.address,
      ])
    ).resolves.toEqual({ ok: true, reachedAdmins: 1, routed: false });

    const older = makeSender(member, {
      leases: [{ address: owner.address, destinationHash: ADMIN_HASH }],
    });
    await expect(
      older.manager.sendGroupAccessPing(GROUP_ID, 'r', [owner.address])
    ).resolves.toEqual({ ok: true, reachedAdmins: 0, routed: true });
    expect(older.sent.map((item) => item.target)).toEqual([ADMIN_HASH]);
    expect(older.fanned.map((wire) => wire.k)).toEqual(['gaccess']);
  });

  it('waits for every admin it sent the note to, even after an early confirmation', async () => {
    const member = createIdentity();
    const owner = createIdentity();
    const admin = createIdentity();
    let sender: ReturnType<typeof makeSender> | null = null;
    sender = makeSender(member, {
      leases: [
        { address: owner.address, destinationHash: ADMIN_HASH },
        { address: admin.address, destinationHash: RELAY_HASH },
      ],
      confirmWaitMs: 2_000,
      // The owner's Hub confirms before the send to it has even returned,
      // while the note still has to go to the admin's Hub.
      onSend: (target, wire) => {
        if (target === ADMIN_HASH && wire.k === 'gaccess') {
          sender?.manager.handleWire(
            confirmFor(wire as AccessWire) as any,
            ADMIN_HASH
          );
        }
      },
      confirmFrom: [RELAY_HASH],
    });
    await expect(
      sender.manager.sendGroupAccessPing(GROUP_ID, 'r', [
        owner.address,
        admin.address,
      ])
    ).resolves.toEqual({ ok: true, reachedAdmins: 2, routed: false });
  });

  it('counts a confirmation only from a Hub the note was sent to', async () => {
    const member = createIdentity();
    const owner = createIdentity();
    let sender: ReturnType<typeof makeSender> | null = null;
    sender = makeSender(member, {
      leases: [{ address: owner.address, destinationHash: ADMIN_HASH }],
      onSend: (_target, wire) => {
        if (wire.k !== 'gaccess') return;
        setTimeout(
          () =>
            sender?.manager.handleWire(
              confirmFor(wire as AccessWire) as any,
              OTHER_HASH
            ),
          0
        );
      },
    });
    await expect(
      sender.manager.sendGroupAccessPing(GROUP_ID, 'r', [owner.address])
    ).resolves.toMatchObject({ ok: true, reachedAdmins: 0 });
  });

  it('sends one note at a time per group and reason', async () => {
    const member = createIdentity();
    const owner = createIdentity();
    const sender = makeSender(member, {
      leases: [{ address: owner.address, destinationHash: ADMIN_HASH }],
      confirmWaitMs: 200,
    });
    const [first, second] = await Promise.all([
      sender.manager.sendGroupAccessPing(GROUP_ID, 'r', [owner.address]),
      sender.manager.sendGroupAccessPing(GROUP_ID, 'r', [owner.address]),
    ]);
    expect([first.ok, second.ok].sort()).toEqual([false, true]);
    expect([first, second]).toContainEqual({ ok: false, reason: 'cooldown' });
    expect(
      sender.sent.filter((item) => item.wire.k === 'gaccess')
    ).toHaveLength(1);
  });

  it('refuses a request it cannot sign or address', async () => {
    const member = createIdentity();
    const sender = makeSender(member);
    await expect(
      sender.manager.sendGroupAccessPing(0, 'r', [member.address])
    ).resolves.toEqual({ ok: false, reason: 'invalid' });
    await expect(
      sender.manager.sendGroupAccessPing(GROUP_ID, 'x' as any, [member.address])
    ).resolves.toEqual({ ok: false, reason: 'invalid' });
    await expect(
      sender.manager.sendGroupAccessPing(GROUP_ID, 'r', [])
    ).resolves.toEqual({ ok: false, reason: 'invalid' });
    expect(sender.sent).toHaveLength(0);
    expect(sender.fanned).toHaveLength(0);
  });
});
