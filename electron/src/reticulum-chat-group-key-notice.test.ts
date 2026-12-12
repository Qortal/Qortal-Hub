/**
 * The key notice (`gkey`): an admin who published a group's key file tells
 * members' Hubs to fetch it, from the sender's Hub to members' Hubs and
 * through relays.
 *
 * The sender's signer runs the real wallet signing policy first, so a builder
 * that drifts from `RCHAT_GROUP_KEY_NOTICE_V1` fails here rather than only in
 * production, where the wallet would refuse to sign and nothing would go out.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import nacl from 'tweetnacl';
import { assertAllowedReticulumSigningPayload } from '../../src/background/reticulum-signing-policy';
import {
  ReticulumChatManager,
  type ReticulumChatManagerOptions,
  type ReticulumChatWire,
} from './reticulum-chat';
import {
  buildReticulumChatGroupKeyNoticeSignedFields,
  RETICULUM_CHAT_GROUP_KEY_NOTICE_DIRECT_MAX_ACCOUNTS,
  RETICULUM_CHAT_GROUP_KEY_NOTICE_DIRECT_MAX_PEERS,
  RETICULUM_CHAT_GROUP_KEY_NOTICE_DIRECT_MAX_SINGLE_CHECKS,
  RETICULUM_CHAT_GROUP_KEY_NOTICE_EMIT_INTERVAL_MS,
  RETICULUM_CHAT_GROUP_KEY_NOTICE_RESEND_MS,
  reticulumChatGroupKeyNoticeWireBody,
  verifyReticulumChatGroupKeyNoticeWire,
  type ReticulumChatGroupKeyNoticeInput,
} from './reticulum-chat-group-key-notice';
import {
  base58Encode,
  canonicalizeForSigning,
  deriveAddressFromPublicKey,
} from './presence';
import { wireFitsReticulumChat } from './reticulum-wire-size';

type NoticeWire = Extract<ReticulumChatWire, { k: 'gkey' }>;

const GROUP_ID = 4242;
const SENDER_HASH = 'a1'.padEnd(32, '0');
const MEMBER_HASH = 'b2'.padEnd(32, '0');
const RELAY_HASH = 'c3'.padEnd(32, '0');
const OTHER_HASH = 'd4'.padEnd(32, '0');
const STRANGER_HASH = 'e5'.padEnd(32, '0');
const OWN_OTHER_HASH = 'f6'.padEnd(32, '0');

const NOTICE: ReticulumChatGroupKeyNoticeInput = {
  groupId: GROUP_ID,
  scope: 'g',
  keyNumber: 4,
  fingerprint: '0123456789abcdef',
  memberCount: 12,
  kind: 'n',
};

const managers: ReticulumChatManager[] = [];
/** Every signature check started, so a test can wait for all of them. */
const signatureChecks: Array<Promise<unknown>> = [];

/** Records the manager's off-main signature checks in `signatureChecks`. */
function trackSignatureChecks(manager: ReticulumChatManager): void {
  const target = manager as any;
  const original = target.verifyControlSignatureOffMain.bind(manager);
  target.verifyControlSignatureOffMain = (material: unknown) => {
    const check = original(material);
    signatureChecks.push(check);
    return check;
  };
}

afterEach(() => {
  vi.useRealTimers();
  signatureChecks.length = 0;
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
    fs.mkdtempSync(path.join(os.tmpdir(), 'rchat-group-key-notice-')),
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
  identity: Identity,
  calls: Array<Record<string, unknown>> = []
): NonNullable<ReticulumChatManagerOptions['signLocalFields']> {
  return async (fields) => {
    calls.push(fields);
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

function signNotice(
  identity: Identity,
  signedAt: number,
  input: Partial<ReticulumChatGroupKeyNoticeInput> = {}
): NoticeWire {
  const notice = { ...NOTICE, ...input };
  const full = {
    ...buildReticulumChatGroupKeyNoticeSignedFields({
      ...notice,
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
    k: 'gkey',
    g: notice.groupId,
    w: reticulumChatGroupKeyNoticeWireBody(
      notice,
      signedAt,
      identity.publicKey,
      base58Encode(signature)
    ),
  };
}

type Sent = Array<{ target: string; wire: ReticulumChatWire }>;

/** An admin's Hub that publishes a key and sends the notice. */
function makeSender(
  admin: Identity,
  options: {
    isAdmin?: (address: string) => boolean | Promise<boolean>;
    members?: string[];
    leases?: Array<{
      address: string;
      destinationHash: string;
      lastSeen?: number;
      verification?: 'direct-bound' | 'direct-legacy' | 'relayed-bound';
    }>;
    signerCalls?: Array<Record<string, unknown>>;
    noBridge?: boolean;
    validateMembers?: boolean;
    /**
     * Core asked about many accounts at once (as Hub's own setup does); the
     * answer waits for `hold` when given.
     */
    batchMembers?: { hold?: Promise<unknown> };
    /** Sends to these Hubs fail as a timed-out bridge send would. */
    failSendsTo?: string[];
    /** Sending to every neighbour fails. */
    failFanout?: boolean;
    /** The bridge sends one wire to many Hubs in one call. */
    targetsBatch?: boolean;
  } = {}
) {
  const sent: Sent = [];
  const tried: string[] = [];
  const fanned: ReticulumChatWire[] = [];
  const memberChecks: string[] = [];
  const memberBatches: string[][] = [];
  const targetBatches: string[][] = [];
  const manager = new ReticulumChatManager({
    dbPath: tempDbPath(),
    signLocalFields: walletSigner(admin, options.signerCalls),
    hasGoodOverlayHealth: () => false,
    validateGroupAdmin: async (_groupId, address) =>
      (options.isAdmin ?? ((value) => value === admin.address))(address),
    ...(options.validateMembers === false
      ? {}
      : {
          validateGroupMember: async (_groupId: number, address: string) => {
            memberChecks.push(address);
            return (options.members ?? []).includes(address);
          },
        }),
    ...(options.batchMembers
      ? {
          validateGroupMembers: async (
            _groupId: number,
            addresses: string[]
          ) => {
            memberBatches.push([...addresses]);
            await options.batchMembers?.hold;
            return new Map(
              addresses.map((address) => [
                address,
                (options.members ?? []).includes(address),
              ])
            );
          },
        }
      : {}),
    getAccountEndpointLeases: () =>
      (options.leases ?? []).map((lease) => ({
        ...lease,
        sessionId: 'session',
        lastSeen: lease.lastSeen ?? Date.now(),
        expiresAt: Date.now() + 60_000,
        verification: lease.verification ?? ('direct-bound' as const),
      })),
    ...(options.noBridge
      ? {}
      : {
          bridge: {
            on: () => undefined,
            off: () => undefined,
            getLocalDestinationHash: () => SENDER_HASH,
            sendReticulumChatDetailed: async (
              target: string,
              wire: ReticulumChatWire
            ) => {
              tried.push(target);
              if ((options.failSendsTo ?? []).includes(target)) {
                return { ok: false as const, reason: 'bridge-timeout' };
              }
              sent.push({ target, wire });
              return { ok: true as const };
            },
            ...(options.targetsBatch
              ? {
                  sendReticulumChatTargetsDetailed: async (
                    targets: string[],
                    wire: ReticulumChatWire
                  ) => {
                    targetBatches.push([...targets]);
                    for (const target of targets) sent.push({ target, wire });
                    return {
                      ok: true as const,
                      deliveredPeerHashes: [...targets],
                      failures: [],
                    };
                  },
                }
              : {}),
            fanoutReticulumChatDetailed: async (wires: ReticulumChatWire[]) => {
              if (options.failFanout) {
                return { ok: false as const, reason: 'bridge-not-ready' };
              }
              fanned.push(...wires);
              return { ok: true as const };
            },
          } as any,
        }),
  });
  managers.push(manager);
  trackSignatureChecks(manager);
  manager.setLocalDmAddresses([admin.address]);
  manager.setLocalGroupMemberships([
    {
      groupId: GROUP_ID,
      isPrivate: true,
      isAdmin: true,
      adminStatusAuthoritative: true,
      localAddress: admin.address,
    },
  ]);
  return {
    manager,
    sent,
    tried,
    fanned,
    memberChecks,
    memberBatches,
    targetBatches,
  };
}

/** A Hub that receives notices: a member's, an admin's or a relay's. */
function makeReceiver(
  account: Identity,
  options: {
    member?: boolean;
    isAdmin?: boolean;
    signerIsAdmin?: (address: string) => boolean | Promise<boolean>;
    localHash?: string;
    now?: () => number;
  } = {}
) {
  const sent: Sent = [];
  const adminChecks: string[] = [];
  const manager = new ReticulumChatManager({
    dbPath: tempDbPath(),
    now: options.now,
    hasGoodOverlayHealth: () => false,
    validateGroupMember: async () => true,
    validateGroupAdmin: async (_groupId, address) => {
      adminChecks.push(address);
      return options.signerIsAdmin ? options.signerIsAdmin(address) : true;
    },
    bridge: {
      on: () => undefined,
      off: () => undefined,
      getLocalDestinationHash: () => options.localHash ?? MEMBER_HASH,
      sendReticulumChatDetailed: async (
        target: string,
        wire: ReticulumChatWire
      ) => {
        sent.push({ target, wire });
        return { ok: true as const };
      },
    } as any,
  });
  managers.push(manager);
  trackSignatureChecks(manager);
  manager.setLocalDmAddresses([account.address]);
  if (options.member !== false) {
    manager.setLocalGroupMemberships([
      {
        groupId: GROUP_ID,
        isPrivate: true,
        isAdmin: options.isAdmin === true,
        adminStatusAuthoritative: true,
        localAddress: account.address,
      },
    ]);
  }
  const notices: Array<Record<string, unknown>> = [];
  manager.on('groupKeyNotice', (payload) => notices.push(payload));
  return { manager, sent, notices, adminChecks };
}

/** Lets the off-main verification, admission and Core checks settle. */
async function settle(): Promise<void> {
  // The signature checks first (the first one starts the workers), then what
  // follows them: admission, the Core check, forwarding, the event.
  let settled = -1;
  while (settled !== signatureChecks.length) {
    settled = signatureChecks.length;
    await Promise.allSettled([...signatureChecks]);
  }
  for (let i = 0; i < 10; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/**
 * Checks signatures on the test's own thread: a burst of notices must not
 * be dropped by the worker pool's pressure answer before admission is seen.
 * Returns the signers checked, in order.
 */
function verifyInline(manager: ReticulumChatManager): string[] {
  const checked: string[] = [];
  (manager as any).verifyControlSignatureOffMain = (material: {
    authorAddress: string;
    signedBytes: Uint8Array;
    signature: Uint8Array;
    publicKey: Uint8Array;
  }) => {
    checked.push(material.authorAddress);
    const check = Promise.resolve(
      nacl.sign.detached.verify(
        new Uint8Array(material.signedBytes),
        new Uint8Array(material.signature),
        new Uint8Array(material.publicKey)
      )
    );
    signatureChecks.push(check);
    return check;
  };
  return checked;
}

/** A well-formed notice whose signature isn't its signer's. */
function badlySignedNotice(signedAt: number): NoticeWire {
  const notice = signNotice(createIdentity(), signedAt);
  return {
    ...notice,
    w: { ...notice.w, z: signNotice(createIdentity(), signedAt).w.z },
  };
}

/** The `index`th of many neighbours' Hubs. */
const neighbourHash = (index: number) =>
  index.toString(16).padStart(4, '0').padEnd(32, '7');

function addRoute(manager: ReticulumChatManager, nextHop: string): void {
  (manager as any).noteGroupInterestRoute(GROUP_ID, nextHop, nextHop, 1);
}

const noticesSent = (sent: Sent) =>
  sent.filter((item) => item.wire.k === 'gkey');

describe('Reticulum chat key notice', () => {
  it('signs exactly the fields the wallet policy allows', () => {
    const fields = buildReticulumChatGroupKeyNoticeSignedFields({
      ...NOTICE,
      timestamp: Date.now(),
    });
    expect(Object.keys(fields).sort()).toEqual([
      'fingerprint',
      'groupId',
      'keyNumber',
      'kind',
      'memberCount',
      'scope',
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

  it('fits the wire budget at its largest', () => {
    const wire: NoticeWire = {
      t: 'RCHAT',
      k: 'gkey',
      g: Number.MAX_SAFE_INTEGER,
      w: reticulumChatGroupKeyNoticeWireBody(
        {
          ...NOTICE,
          groupId: Number.MAX_SAFE_INTEGER,
          scope: 'a',
          keyNumber: 999_999_999,
          memberCount: 10_000_000,
        },
        9_999_999_999_999,
        '1'.repeat(44),
        '1'.repeat(88)
      ),
    };
    expect(wireFitsReticulumChat(wire)).toBe(true);
  });

  it("reaches a member's Hub, which is told once to fetch the new key", async () => {
    const admin = createIdentity();
    const member = createIdentity();
    const sender = makeSender(admin, {
      members: [member.address],
      leases: [{ address: member.address, destinationHash: MEMBER_HASH }],
    });
    const result = await sender.manager.sendGroupKeyNotice(NOTICE);
    // The routed copy went out; the direct one follows the answer.
    expect(result).toEqual({ ok: true, routed: true, direct: 0 });
    await vi.waitFor(() => expect(noticesSent(sender.sent)).toHaveLength(1));
    const direct = noticesSent(sender.sent);
    expect(direct.map((item) => item.target)).toEqual([MEMBER_HASH]);
    const wire = direct[0].wire as NoticeWire;
    expect(wire).toEqual({
      t: 'RCHAT',
      k: 'gkey',
      g: GROUP_ID,
      w: expect.objectContaining({
        s: 'g',
        kn: 4,
        kf: '0123456789abcdef',
        mc: 12,
        y: 'n',
        p: admin.publicKey,
      }),
    });
    expect(verifyReticulumChatGroupKeyNoticeWire(GROUP_ID, wire.w)).toEqual({
      ...NOTICE,
      signer: admin.address,
      signedAt: wire.w.n,
    });
    // With no route known, the routed copy went to the neighbours.
    expect(sender.fanned.map((item) => item.k)).toEqual(['gkey']);

    const receiver = makeReceiver(member);
    receiver.manager.handleWire(wire as any, SENDER_HASH);
    receiver.manager.handleWire(wire as any, RELAY_HASH);
    await settle();
    expect(receiver.notices).toEqual([
      {
        ...NOTICE,
        signer: admin.address,
        receivedAt: expect.any(Number),
      },
    ]);
    expect(receiver.adminChecks).toEqual([admin.address]);
  });

  it('ignores a notice signed by someone Core does not list as an admin, and never passes it on', async () => {
    const stranger = createIdentity();
    const member = createIdentity();
    const relay = makeReceiver(member, {
      localHash: RELAY_HASH,
      signerIsAdmin: () => false,
    });
    addRoute(relay.manager, OTHER_HASH);
    relay.manager.handleWire(
      signNotice(stranger, Date.now()) as any,
      SENDER_HASH
    );
    await settle();
    expect(relay.notices).toHaveLength(0);
    expect(noticesSent(relay.sent)).toHaveLength(0);
  });

  it('passes a checked notice on along the group routes once, rebuilt from its checked fields', async () => {
    const admin = createIdentity();
    const relayAccount = createIdentity();
    const relay = makeReceiver(relayAccount, {
      member: false,
      localHash: RELAY_HASH,
    });
    addRoute(relay.manager, OTHER_HASH);
    const wire = signNotice(admin, Date.now());
    relay.manager.handleWire(
      { ...wire, r: SENDER_HASH, extra: 'dropped' } as any,
      SENDER_HASH
    );
    relay.manager.handleWire(wire as any, STRANGER_HASH);
    await settle();
    const forwarded = noticesSent(relay.sent);
    expect(forwarded).toHaveLength(1);
    expect(forwarded[0].target).toBe(OTHER_HASH);
    expect(forwarded[0].wire).toEqual(wire);
    // Not a member: nothing for its window.
    expect(relay.notices).toHaveLength(0);
  });

  it('refuses an old, a future-dated or an altered notice', async () => {
    const admin = createIdentity();
    const member = createIdentity();
    const now = Date.now();
    const receiver = makeReceiver(member, { now: () => now });
    receiver.manager.handleWire(
      signNotice(admin, now - 3 * 60_000) as any,
      SENDER_HASH
    );
    receiver.manager.handleWire(
      signNotice(admin, now + 5 * 60_000) as any,
      SENDER_HASH
    );
    const altered = signNotice(admin, now);
    receiver.manager.handleWire(
      { ...altered, w: { ...altered.w, kn: 5 } } as any,
      SENDER_HASH
    );
    const otherGroup = signNotice(admin, now, { groupId: GROUP_ID + 1 });
    receiver.manager.handleWire(
      { ...otherGroup, g: GROUP_ID } as any,
      SENDER_HASH
    );
    await settle();
    expect(receiver.notices).toHaveLength(0);
    expect(receiver.adminChecks).toHaveLength(0);
  });

  it('acts on an admin-key notice only on an admin of the group', async () => {
    const admin = createIdentity();
    const member = createIdentity();
    const otherAdmin = createIdentity();
    const wire = signNotice(admin, Date.now(), { scope: 'a' });
    const plainMember = makeReceiver(member);
    plainMember.manager.handleWire(wire as any, SENDER_HASH);
    const adminHub = makeReceiver(otherAdmin, { isAdmin: true });
    adminHub.manager.handleWire(wire as any, SENDER_HASH);
    await settle();
    expect(plainMember.notices).toHaveLength(0);
    // Its signer is checked there: the member may just have been made an
    // admin, so it is kept until the window says so (below).
    expect(plainMember.adminChecks).toEqual([admin.address]);
    expect(adminHub.notices).toEqual([
      expect.objectContaining({ scope: 'a', signer: admin.address }),
    ]);
  });

  it('does nothing for a group the Hub has neither in its list nor on a route', async () => {
    const admin = createIdentity();
    const outsider = createIdentity();
    const receiver = makeReceiver(outsider, { member: false });
    receiver.manager.handleWire(
      signNotice(admin, Date.now()) as any,
      SENDER_HASH
    );
    await settle();
    expect(receiver.adminChecks).toHaveLength(0);
    expect(receiver.notices).toHaveLength(0);
  });

  it("keeps Core's admin answers bounded, however many signers come", async () => {
    let clock = Date.now();
    const receiver = makeReceiver(createIdentity(), { now: () => clock });
    const manager = receiver.manager as any;
    const cache = manager.groupAdminValidationCache as Map<string, unknown>;
    // Answers for many fresh signers, as notices from new keypairs bring.
    for (let i = 0; i < 4_096; i += 1) {
      manager.rememberGroupAdminValidation(`${GROUP_ID}:Qsigner${i}`, {
        isAdmin: false,
        expiresAt: clock + 30_000,
      });
    }
    expect(cache.size).toBe(4_096);
    await expect(
      manager.getCoreGroupAdminStatus(GROUP_ID, 'Qanother')
    ).resolves.toBe('admin');
    expect(cache.size).toBe(4_096);
    expect(cache.has(`${GROUP_ID}:Qanother`)).toBe(true);
    expect(cache.has(`${GROUP_ID}:Qsigner0`)).toBe(false);
    // Once they have expired, the next answer clears them out.
    clock += 31_000;
    await manager.getCoreGroupAdminStatus(GROUP_ID, 'Qlater');
    expect([...cache.keys()]).toEqual([`${GROUP_ID}:Qlater`]);
  });

  it('tries a later copy again when Core could not be asked', async () => {
    const admin = createIdentity();
    const member = createIdentity();
    let available = false;
    const receiver = makeReceiver(member, {
      signerIsAdmin: () => {
        if (!available) throw new Error('Core unavailable');
        return true;
      },
    });
    const wire = signNotice(admin, Date.now());
    receiver.manager.handleWire(wire as any, SENDER_HASH);
    await settle();
    expect(receiver.notices).toHaveLength(0);
    available = true;
    // The unavailable answer is kept for a few seconds.
    (receiver.manager as any).groupAdminValidationUnavailableUntil.clear();
    receiver.manager.handleWire(wire as any, RELAY_HASH);
    await settle();
    expect(receiver.notices).toHaveLength(1);
  });

  it("still hears an admin's notice while a neighbour sends junk for the group", async () => {
    const admin = createIdentity();
    const member = createIdentity();
    const now = Date.now();
    const receiver = makeReceiver(member, {
      now: () => now,
      signerIsAdmin: (address) => address === admin.address,
    });
    verifyInline(receiver.manager);
    // A member's Hub that also relays the group's notices.
    addRoute(receiver.manager, OTHER_HASH);
    const junk = badlySignedNotice(now);
    for (let i = 0; i < 45; i += 1) {
      receiver.manager.handleWire(junk as any, STRANGER_HASH);
    }
    const wire = signNotice(admin, now);
    receiver.manager.handleWire(wire as any, RELAY_HASH);
    await settle();
    expect(receiver.notices).toEqual([
      expect.objectContaining({ signer: admin.address, keyNumber: 4 }),
    ]);
    expect(noticesSent(receiver.sent)).toEqual([{ target: OTHER_HASH, wire }]);
    expect(receiver.adminChecks).toEqual([admin.address]);
  });

  it("still hears an admin's notice after many validly signed ones from non-admins", async () => {
    const admin = createIdentity();
    const member = createIdentity();
    const now = Date.now();
    const receiver = makeReceiver(member, {
      now: () => now,
      signerIsAdmin: (address) => address === admin.address,
    });
    verifyInline(receiver.manager);
    // Any keypair signs validly: each from its own neighbour, as many
    // neighbours could send them.
    for (let i = 0; i < 45; i += 1) {
      receiver.manager.handleWire(
        signNotice(createIdentity(), now, { keyNumber: 100 + i }) as any,
        neighbourHash(i)
      );
    }
    await settle();
    expect(receiver.adminChecks).toHaveLength(45);
    expect(receiver.notices).toEqual([]);
    receiver.manager.handleWire(signNotice(admin, now) as any, RELAY_HASH);
    await settle();
    expect(receiver.notices).toEqual([
      expect.objectContaining({ signer: admin.address, keyNumber: 4 }),
    ]);
  });

  it('keeps a group allowance for notices from admins, and a refused copy may come again', async () => {
    const admin = createIdentity();
    const member = createIdentity();
    let clock = Date.now();
    const receiver = makeReceiver(member, { now: () => clock });
    verifyInline(receiver.manager);
    const admission = (receiver.manager as any).inboundAdmission;
    while (
      admission.admit({
        trafficClass: 'sync',
        scope: `group:${GROUP_ID}:keys`,
      }).allowed
    ) {
      // Used up, as many admins' notices at once would.
    }
    const wire = signNotice(admin, clock);
    receiver.manager.handleWire(wire as any, SENDER_HASH);
    await settle();
    expect(receiver.adminChecks).toEqual([admin.address]);
    expect(receiver.notices).toEqual([]);
    clock += 1_000;
    receiver.manager.handleWire(wire as any, RELAY_HASH);
    await settle();
    expect(receiver.notices).toEqual([
      expect.objectContaining({ signer: admin.address }),
    ]);
  });

  it('stops checking key notices from a neighbour that sends badly signed ones, and nothing else', async () => {
    const admin = createIdentity();
    const member = createIdentity();
    const now = Date.now();
    const receiver = makeReceiver(member, { now: () => now });
    const checked = verifyInline(receiver.manager);
    for (let i = 0; i < 3; i += 1) {
      receiver.manager.handleWire(badlySignedNotice(now) as any, STRANGER_HASH);
      await settle();
    }
    expect(checked).toHaveLength(3);
    const manager = receiver.manager as any;
    expect(manager.isPeerProtocolCooledDown(STRANGER_HASH, 'gkey')).toBe(true);
    for (const kind of ['event_batch', 'event_page_offer', 'event_notice_v3']) {
      expect(manager.isPeerProtocolCooledDown(STRANGER_HASH, kind)).toBe(false);
    }
    const wire = signNotice(admin, now);
    receiver.manager.handleWire(wire as any, STRANGER_HASH);
    await settle();
    expect(checked).toHaveLength(3);
    expect(receiver.notices).toEqual([]);
    // Another Hub's copy is heard.
    receiver.manager.handleWire(wire as any, RELAY_HASH);
    await settle();
    expect(receiver.notices).toHaveLength(1);
  });

  it('tells its window once per key every few minutes, and nothing while locked', async () => {
    const admin = createIdentity();
    const member = createIdentity();
    let now = Date.now();
    const receiver = makeReceiver(member, { now: () => now });
    receiver.manager.handleWire(signNotice(admin, now) as any, SENDER_HASH);
    await settle();
    now += 1_000;
    // The same key announced again (a new signature): coalesced.
    receiver.manager.handleWire(signNotice(admin, now) as any, SENDER_HASH);
    await settle();
    expect(receiver.notices).toHaveLength(1);
    // Another key isn't.
    receiver.manager.handleWire(
      signNotice(admin, now, {
        keyNumber: 5,
        fingerprint: 'f'.repeat(16),
      }) as any,
      SENDER_HASH
    );
    await settle();
    expect(receiver.notices).toHaveLength(2);
    receiver.manager.setLocked(true);
    now += RETICULUM_CHAT_GROUP_KEY_NOTICE_EMIT_INTERVAL_MS;
    receiver.manager.handleWire(signNotice(admin, now) as any, SENDER_HASH);
    await settle();
    expect(receiver.notices).toHaveLength(2);
  });

  it('is sent only by an admin Core lists, and never signed otherwise', async () => {
    const admin = createIdentity();
    const signerCalls: Array<Record<string, unknown>> = [];
    const sender = makeSender(admin, {
      isAdmin: () => false,
      signerCalls,
    });
    await expect(sender.manager.sendGroupKeyNotice(NOTICE)).resolves.toEqual({
      ok: false,
      error: 'not_admin',
    });
    const unknown = makeSender(admin, {
      isAdmin: () => {
        throw new Error('Core unavailable');
      },
      signerCalls,
    });
    await expect(unknown.manager.sendGroupKeyNotice(NOTICE)).resolves.toEqual({
      ok: false,
      error: 'not_admin',
    });
    expect(signerCalls).toHaveLength(0);
    expect(sender.sent).toHaveLength(0);
    expect(sender.fanned).toHaveLength(0);
  });

  it("asks Core even when Hub's window says the account admins the group", async () => {
    const admin = createIdentity();
    const isAdmin = vi.fn(() => false);
    const sender = makeSender(admin, { isAdmin });
    await expect(sender.manager.sendGroupKeyNotice(NOTICE)).resolves.toEqual({
      ok: false,
      error: 'not_admin',
    });
    expect(isAdmin).toHaveBeenCalledWith(admin.address);
  });

  it('sends one notice per group, list and key number for a while', async () => {
    // The wallet policy reads the real clock, so the clock itself moves here.
    vi.useFakeTimers({ toFake: ['Date'] });
    const admin = createIdentity();
    const otherAdmin = createIdentity();
    // The admin key's notice goes straight to another admin's Hub.
    const sender = makeSender(admin, {
      isAdmin: (address) =>
        address === admin.address || address === otherAdmin.address,
      leases: [{ address: otherAdmin.address, destinationHash: OTHER_HASH }],
    });
    await expect(
      sender.manager.sendGroupKeyNotice(NOTICE)
    ).resolves.toMatchObject({ ok: true });
    await expect(sender.manager.sendGroupKeyNotice(NOTICE)).resolves.toEqual({
      ok: false,
      error: 'rate_limited',
    });
    await expect(
      sender.manager.sendGroupKeyNotice({ ...NOTICE, scope: 'a' })
    ).resolves.toMatchObject({ ok: true });
    await expect(
      sender.manager.sendGroupKeyNotice({ ...NOTICE, keyNumber: 5 })
    ).resolves.toMatchObject({ ok: true });
    vi.setSystemTime(Date.now() + RETICULUM_CHAT_GROUP_KEY_NOTICE_RESEND_MS);
    await expect(
      sender.manager.sendGroupKeyNotice(NOTICE)
    ).resolves.toMatchObject({ ok: true });
    // Three group-key notices along the routes; the admin key's went only
    // straight to the other admin's Hub.
    expect(sender.fanned.filter((wire) => wire.k === 'gkey')).toHaveLength(3);
  });

  it('sends one at a time when asked twice at once', async () => {
    const admin = createIdentity();
    const sender = makeSender(admin);
    const results = await Promise.all([
      sender.manager.sendGroupKeyNotice(NOTICE),
      sender.manager.sendGroupKeyNotice(NOTICE),
    ]);
    expect(results.map((result) => result.ok).sort()).toEqual([false, true]);
    expect(results).toContainEqual({ ok: false, error: 'rate_limited' });
  });

  it("goes straight to members' Hubs and this account's other Hubs only", async () => {
    const admin = createIdentity();
    const member = createIdentity();
    const stranger = createIdentity();
    const sender = makeSender(admin, {
      members: [member.address],
      leases: [
        { address: member.address, destinationHash: MEMBER_HASH },
        { address: member.address, destinationHash: OTHER_HASH },
        { address: stranger.address, destinationHash: STRANGER_HASH },
        { address: admin.address, destinationHash: OWN_OTHER_HASH },
        // This Hub itself.
        { address: admin.address, destinationHash: SENDER_HASH },
      ],
    });
    const result = await sender.manager.sendGroupKeyNotice(NOTICE);
    expect(result).toEqual({ ok: true, routed: true, direct: 0 });
    await vi.waitFor(() => expect(noticesSent(sender.sent)).toHaveLength(3));
    expect(
      noticesSent(sender.sent)
        .map((item) => item.target)
        .sort()
    ).toEqual([MEMBER_HASH, OTHER_HASH, OWN_OTHER_HASH].sort());
    expect(sender.memberChecks.sort()).toEqual(
      [member.address, stranger.address].sort()
    );
  });

  it("keeps this account's other Hubs when more accounts are leased than it checks", async () => {
    const admin = createIdentity();
    const now = Date.now();
    // More strangers than one-by-one checks, all seen after this account's
    // other Hub.
    const strangers = Array.from({ length: 70 }, (_, i) => ({
      address: createIdentity().address,
      destinationHash: (i + 1).toString(16).padStart(32, '0'),
      lastSeen: now - i,
    }));
    const sender = makeSender(admin, {
      members: [],
      leases: [
        ...strangers,
        {
          address: admin.address,
          destinationHash: OWN_OTHER_HASH,
          lastSeen: now - 10_000,
        },
      ],
    });
    await expect(
      sender.manager.sendGroupKeyNotice(NOTICE)
    ).resolves.toMatchObject({ ok: true, routed: true });
    await vi.waitFor(() =>
      expect(noticesSent(sender.sent).map((item) => item.target)).toEqual([
        OWN_OTHER_HASH,
      ])
    );
    // The bound still holds: one place went to this account.
    expect(sender.memberChecks).toHaveLength(
      RETICULUM_CHAT_GROUP_KEY_NOTICE_DIRECT_MAX_SINGLE_CHECKS - 1
    );
  });

  // Over a thousand leased accounts take about 3 s on a fast PC, and more
  // than vitest's default 5 s on a busy CI runner.
  it("keeps this account's other Hubs for an admin-key notice when more accounts are leased than it checks", async () => {
    const admin = createIdentity();
    const now = Date.now();
    // More strangers than the admin checks' bound, all seen after this
    // account's other Hub. Core is asked about them in batches.
    const strangers = Array.from(
      { length: RETICULUM_CHAT_GROUP_KEY_NOTICE_DIRECT_MAX_ACCOUNTS + 6 },
      (_, i) => ({
        address: createIdentity().address,
        destinationHash: (i + 1).toString(16).padStart(32, '0'),
        lastSeen: now - i,
      })
    );
    const strangerAddresses = new Set(strangers.map((item) => item.address));
    const strangerChecks: string[] = [];
    const sender = makeSender(admin, {
      isAdmin: (address) => {
        if (strangerAddresses.has(address)) strangerChecks.push(address);
        return address === admin.address;
      },
      leases: [
        ...strangers,
        {
          address: admin.address,
          destinationHash: OWN_OTHER_HASH,
          lastSeen: now - 10_000,
        },
      ],
    });
    // Straight only, as every admin-key notice: the one Hub found is this
    // account's other Hub.
    await expect(
      sender.manager.sendGroupKeyNotice({ ...NOTICE, scope: 'a' })
    ).resolves.toEqual({ ok: true, routed: false, direct: 1 });
    await vi.waitFor(() =>
      expect(noticesSent(sender.sent).map((item) => item.target)).toEqual([
        OWN_OTHER_HASH,
      ])
    );
    // The bound still holds: one place went to this account.
    expect(new Set(strangerChecks).size).toBe(
      RETICULUM_CHAT_GROUP_KEY_NOTICE_DIRECT_MAX_ACCOUNTS - 1
    );
  }, 60_000);

  it('sends an admin-key notice straight to admins only', async () => {
    const admin = createIdentity();
    const otherAdmin = createIdentity();
    const member = createIdentity();
    const sender = makeSender(admin, {
      isAdmin: (address) =>
        address === admin.address || address === otherAdmin.address,
      members: [member.address, otherAdmin.address],
      leases: [
        { address: member.address, destinationHash: MEMBER_HASH },
        { address: otherAdmin.address, destinationHash: OTHER_HASH },
      ],
    });
    addRoute(sender.manager, RELAY_HASH);
    // Never along the group's routes (every member's Hub and relay would see
    // it), only straight to admins' Hubs.
    await expect(
      sender.manager.sendGroupKeyNotice({ ...NOTICE, scope: 'a' })
    ).resolves.toEqual({ ok: true, routed: false, direct: 1 });
    await settle();
    expect(noticesSent(sender.sent).map((item) => item.target)).toEqual([
      OTHER_HASH,
    ]);
    expect(sender.fanned.filter((wire) => wire.k === 'gkey')).toHaveLength(0);
  });

  it("sends an admin-key notice only to Hubs bound to an admin's account", async () => {
    const admin = createIdentity();
    const otherAdmin = createIdentity();
    const thirdAdmin = createIdentity();
    const admins = [admin.address, otherAdmin.address, thirdAdmin.address];
    const sender = makeSender(admin, {
      isAdmin: (address) => admins.includes(address),
      members: [otherAdmin.address, thirdAdmin.address],
      leases: [
        { address: otherAdmin.address, destinationHash: OTHER_HASH },
        // A lease not bound to the session that signed the account's
        // presence: it could name the account on a Hub that isn't its own.
        {
          address: thirdAdmin.address,
          destinationHash: MEMBER_HASH,
          verification: 'direct-legacy',
        },
      ],
    });
    await expect(
      sender.manager.sendGroupKeyNotice({ ...NOTICE, scope: 'a' })
    ).resolves.toEqual({ ok: true, routed: false, direct: 1 });
    await settle();
    expect(noticesSent(sender.sent).map((item) => item.target)).toEqual([
      OTHER_HASH,
    ]);
  });

  it("answers that an admin key's notice reached nobody when no other admin's Hub is known", async () => {
    const admin = createIdentity();
    const member = createIdentity();
    const sender = makeSender(admin, {
      members: [member.address],
      leases: [{ address: member.address, destinationHash: MEMBER_HASH }],
    });
    addRoute(sender.manager, RELAY_HASH);
    await expect(
      sender.manager.sendGroupKeyNotice({ ...NOTICE, scope: 'a' })
    ).resolves.toEqual({ ok: false, error: 'error' });
    await settle();
    expect(noticesSent(sender.sent)).toHaveLength(0);
    expect(sender.fanned.filter((wire) => wire.k === 'gkey')).toHaveLength(0);
  });

  it("never passes an admin key's notice on, admin's Hub or not", async () => {
    const admin = createIdentity();
    const wire = signNotice(admin, Date.now(), { scope: 'a' });
    const relay = makeReceiver(createIdentity(), {
      member: false,
      localHash: RELAY_HASH,
    });
    addRoute(relay.manager, OTHER_HASH);
    relay.manager.handleWire(wire as any, SENDER_HASH);
    const adminHub = makeReceiver(createIdentity(), { isAdmin: true });
    addRoute(adminHub.manager, OTHER_HASH);
    adminHub.manager.handleWire(wire as any, SENDER_HASH);
    await settle();
    expect(noticesSent(relay.sent)).toHaveLength(0);
    expect(noticesSent(adminHub.sent)).toHaveLength(0);
    // The admin's Hub still acts on it.
    expect(adminHub.notices).toEqual([
      expect.objectContaining({ scope: 'a', signer: admin.address }),
    ]);
  });

  it("sends nothing straight to other accounts' Hubs without a Core membership check", async () => {
    const admin = createIdentity();
    const member = createIdentity();
    const sender = makeSender(admin, {
      validateMembers: false,
      leases: [{ address: member.address, destinationHash: MEMBER_HASH }],
    });
    await expect(sender.manager.sendGroupKeyNotice(NOTICE)).resolves.toEqual({
      ok: true,
      routed: true,
      direct: 0,
    });
    await settle();
    expect(noticesSent(sender.sent)).toHaveLength(0);
  });

  it('uses the group routes when it has them', async () => {
    const admin = createIdentity();
    const sender = makeSender(admin);
    addRoute(sender.manager, RELAY_HASH);
    await expect(sender.manager.sendGroupKeyNotice(NOTICE)).resolves.toEqual({
      ok: true,
      routed: true,
      direct: 0,
    });
    expect(noticesSent(sender.sent).map((item) => item.target)).toEqual([
      RELAY_HASH,
    ]);
    expect(sender.fanned).toHaveLength(0);
  });

  it('never handles its own notice when it comes back along a route', async () => {
    const admin = createIdentity();
    const sender = makeSender(admin);
    const notices: unknown[] = [];
    sender.manager.on('groupKeyNotice', (payload) => notices.push(payload));
    await sender.manager.sendGroupKeyNotice(NOTICE);
    const wire = sender.fanned.find((item) => item.k === 'gkey');
    sender.manager.handleWire(wire as any, RELAY_HASH);
    await settle();
    expect(notices).toHaveLength(0);
  });

  it('queues a failed routed send for another try, never a direct one', async () => {
    const admin = createIdentity();
    const member = createIdentity();
    const sender = makeSender(admin, {
      members: [member.address],
      leases: [{ address: member.address, destinationHash: MEMBER_HASH }],
      failSendsTo: [MEMBER_HASH, RELAY_HASH],
    });
    addRoute(sender.manager, RELAY_HASH);
    addRoute(sender.manager, OTHER_HASH);
    await expect(sender.manager.sendGroupKeyNotice(NOTICE)).resolves.toEqual({
      ok: true,
      routed: true,
      direct: 0,
    });
    await vi.waitFor(() => expect(sender.tried).toContain(MEMBER_HASH));
    await settle();
    const queued = [...(sender.manager as any).controlRetryQueue.values()]
      .filter((item) => item.wire?.k === 'gkey')
      .map((item) => item.peerHash)
      .sort();
    // A lease may be stale: its Hub gets one try, and the key refresh
    // covers it, so it never fills the shared retry queue.
    expect(queued).toEqual([RELAY_HASH]);
  });

  it('asks Core about every leased account at once, not only the latest 64, when it can', async () => {
    const admin = createIdentity();
    const member = createIdentity();
    const now = Date.now();
    const strangers = Array.from({ length: 150 }, (_, i) => ({
      address: createIdentity().address,
      destinationHash: (i + 1).toString(16).padStart(32, '0'),
      lastSeen: now - i,
    }));
    const sender = makeSender(admin, {
      members: [member.address],
      batchMembers: {},
      leases: [
        ...strangers,
        // Seen longest ago: behind every stranger in the newest-first order.
        {
          address: member.address,
          destinationHash: MEMBER_HASH,
          lastSeen: now - 10_000,
        },
      ],
    });
    await expect(
      sender.manager.sendGroupKeyNotice(NOTICE)
    ).resolves.toMatchObject({ ok: true, routed: true });
    await vi.waitFor(() =>
      expect(noticesSent(sender.sent).map((item) => item.target)).toEqual([
        MEMBER_HASH,
      ])
    );
    // Two questions (100 accounts each at most), none one by one.
    expect(sender.memberBatches.map((batch) => batch.length)).toEqual([
      100, 51,
    ]);
    expect(sender.memberChecks).toEqual([]);
  });

  it("reaches every member account's Hub before any account's second one", async () => {
    const admin = createIdentity();
    const many = createIdentity();
    const one = createIdentity();
    const now = Date.now();
    // One member account is leased from 130 Hubs, all newer than the other
    // member's one Hub.
    const manyLeases = Array.from({ length: 130 }, (_, i) => ({
      address: many.address,
      destinationHash: (i + 1).toString(16).padStart(32, '0'),
      lastSeen: now - i,
    }));
    const sender = makeSender(admin, {
      members: [many.address, one.address],
      batchMembers: {},
      leases: [
        ...manyLeases,
        {
          address: one.address,
          destinationHash: MEMBER_HASH,
          lastSeen: now - 5_000,
        },
      ],
    });
    await expect(
      sender.manager.sendGroupKeyNotice(NOTICE)
    ).resolves.toMatchObject({ ok: true, routed: true });
    await vi.waitFor(() =>
      expect(noticesSent(sender.sent)).toHaveLength(
        RETICULUM_CHAT_GROUP_KEY_NOTICE_DIRECT_MAX_PEERS
      )
    );
    const targets = noticesSent(sender.sent).map((item) => item.target);
    expect(targets.slice(0, 3)).toEqual([
      manyLeases[0].destinationHash,
      MEMBER_HASH,
      manyLeases[1].destinationHash,
    ]);
    expect(new Set(targets).size).toBe(targets.length);
  });

  it('sends a Hub one copy when two member accounts are leased on it', async () => {
    const admin = createIdentity();
    const member = createIdentity();
    const other = createIdentity();
    const sender = makeSender(admin, {
      members: [member.address, other.address],
      batchMembers: {},
      leases: [
        { address: member.address, destinationHash: MEMBER_HASH },
        { address: other.address, destinationHash: MEMBER_HASH },
        { address: other.address, destinationHash: OTHER_HASH },
      ],
    });
    await sender.manager.sendGroupKeyNotice(NOTICE);
    await vi.waitFor(() =>
      expect(
        noticesSent(sender.sent)
          .map((item) => item.target)
          .sort()
      ).toEqual([MEMBER_HASH, OTHER_HASH].sort())
    );
  });

  it("answers once the routed copy went out, without waiting for members' Hubs", async () => {
    const admin = createIdentity();
    const member = createIdentity();
    let release: () => void = () => undefined;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const sender = makeSender(admin, {
      members: [member.address],
      batchMembers: { hold },
      leases: [{ address: member.address, destinationHash: MEMBER_HASH }],
    });
    const answer = await Promise.race([
      sender.manager.sendGroupKeyNotice(NOTICE),
      new Promise((resolve) => setTimeout(() => resolve('held'), 500)),
    ]);
    expect(answer).toEqual({ ok: true, routed: true, direct: 0 });
    expect(noticesSent(sender.sent)).toHaveLength(0);
    release();
    await vi.waitFor(() =>
      expect(noticesSent(sender.sent).map((item) => item.target)).toEqual([
        MEMBER_HASH,
      ])
    );
  });

  it("reaches members' Hubs in one bridge call where the bridge can", async () => {
    const admin = createIdentity();
    const member = createIdentity();
    const other = createIdentity();
    const sender = makeSender(admin, {
      members: [member.address, other.address],
      targetsBatch: true,
      failFanout: true,
      leases: [
        { address: member.address, destinationHash: MEMBER_HASH },
        { address: other.address, destinationHash: OTHER_HASH },
      ],
    });
    await expect(sender.manager.sendGroupKeyNotice(NOTICE)).resolves.toEqual({
      ok: true,
      routed: false,
      direct: 2,
    });
    expect(sender.targetBatches.map((batch) => batch.sort())).toEqual([
      [MEMBER_HASH, OTHER_HASH].sort(),
    ]);
    expect(sender.tried).toEqual([]);
  });

  it("waits for members' Hubs when the routed copy couldn't go, and counts them", async () => {
    const admin = createIdentity();
    const member = createIdentity();
    const sender = makeSender(admin, {
      members: [member.address],
      failFanout: true,
      leases: [{ address: member.address, destinationHash: MEMBER_HASH }],
    });
    await expect(sender.manager.sendGroupKeyNotice(NOTICE)).resolves.toEqual({
      ok: true,
      routed: false,
      direct: 1,
    });
    const nobody = makeSender(admin, { failFanout: true });
    await expect(nobody.manager.sendGroupKeyNotice(NOTICE)).resolves.toEqual({
      ok: false,
      error: 'error',
    });
  });

  it('refuses what it cannot send', async () => {
    const admin = createIdentity();
    const sender = makeSender(admin);
    for (const invalid of [
      null,
      { ...NOTICE, groupId: 0 },
      { ...NOTICE, scope: 'd' },
      { ...NOTICE, keyNumber: 0 },
      { ...NOTICE, fingerprint: 'XYZ' },
      { ...NOTICE, memberCount: -1 },
      { ...NOTICE, kind: 'r' },
    ]) {
      await expect(sender.manager.sendGroupKeyNotice(invalid)).resolves.toEqual(
        { ok: false, error: 'invalid' }
      );
    }
    sender.manager.setLocked(true);
    await expect(sender.manager.sendGroupKeyNotice(NOTICE)).resolves.toEqual({
      ok: false,
      error: 'locked',
    });
    sender.manager.setLocked(false);
    sender.manager.setLocalGroupMemberships([]);
    sender.manager.setLocalDmAddresses([]);
    await expect(sender.manager.sendGroupKeyNotice(NOTICE)).resolves.toEqual({
      ok: false,
      error: 'no_account',
    });
    const offline = makeSender(admin, { noBridge: true });
    await expect(offline.manager.sendGroupKeyNotice(NOTICE)).resolves.toEqual({
      ok: false,
      error: 'not_running',
    });
    expect(sender.sent).toHaveLength(0);
    expect(sender.fanned).toHaveLength(0);
  });
});

// An admin key's notice comes only to admins' Hubs. It can reach a member
// just made an admin before that Hub's window has read the account's admin
// groups again (every few minutes).
describe("an admin key's notice before the window says the account is an admin", () => {
  const promote = (manager: ReticulumChatManager, address: string) =>
    manager.setLocalGroupMemberships([
      {
        groupId: GROUP_ID,
        isPrivate: true,
        isAdmin: true,
        adminStatusAuthoritative: true,
        localAddress: address,
      },
    ]);
  const askedToReread = (manager: ReticulumChatManager) => {
    const asked: unknown[] = [];
    manager.on('adminGroupsStale', (payload) => asked.push(payload));
    return asked;
  };

  it("is kept, the window is asked to read the account's admin groups, and it is told once the window says the account is an admin", async () => {
    const admin = createIdentity();
    const member = createIdentity();
    const receiver = makeReceiver(member);
    const asked = askedToReread(receiver.manager);
    receiver.manager.handleWire(
      signNotice(admin, Date.now(), { scope: 'a' }) as any,
      SENDER_HASH
    );
    await settle();
    expect(receiver.notices).toEqual([]);
    expect(asked).toEqual([{ groupId: GROUP_ID, account: member.address }]);
    promote(receiver.manager, member.address);
    expect(receiver.notices).toEqual([
      expect.objectContaining({ scope: 'a', signer: admin.address }),
    ]);
  });

  it('asks the window at most once in 30 s for a group', async () => {
    const admin = createIdentity();
    const member = createIdentity();
    let now = Date.now();
    const receiver = makeReceiver(member, { now: () => now });
    const asked = askedToReread(receiver.manager);
    for (const keyNumber of [5, 6]) {
      receiver.manager.handleWire(
        signNotice(admin, now, { scope: 'a', keyNumber }) as any,
        SENDER_HASH
      );
      await settle();
      now += 10_000;
    }
    expect(asked).toHaveLength(1);
    now += 20_000;
    receiver.manager.handleWire(
      signNotice(admin, now, { scope: 'a', keyNumber: 7 }) as any,
      SENDER_HASH
    );
    await settle();
    expect(asked).toHaveLength(2);
    // All three are told once the window says the account is an admin.
    promote(receiver.manager, member.address);
    expect(receiver.notices.map((notice) => notice.keyNumber)).toEqual([
      5, 6, 7,
    ]);
  });

  it('is dropped when another account signs in, and once it is old', async () => {
    const admin = createIdentity();
    const member = createIdentity();
    let now = Date.now();
    const switched = makeReceiver(member, { now: () => now });
    switched.manager.handleWire(
      signNotice(admin, now, { scope: 'a' }) as any,
      SENDER_HASH
    );
    await settle();
    // Another account, an admin of the group, signs in on this Hub.
    promote(switched.manager, createIdentity().address);
    expect(switched.notices).toEqual([]);

    const late = makeReceiver(member, { now: () => now });
    late.manager.handleWire(
      signNotice(admin, now, { scope: 'a' }) as any,
      SENDER_HASH
    );
    await settle();
    now += 6 * 60_000 + 1;
    promote(late.manager, member.address);
    expect(late.notices).toEqual([]);
  });

  it("isn't kept, nor the window asked, when Core doesn't list its signer as an admin", async () => {
    const signer = createIdentity();
    const member = createIdentity();
    const receiver = makeReceiver(member, {
      signerIsAdmin: (address) => address !== signer.address,
    });
    const asked = askedToReread(receiver.manager);
    receiver.manager.handleWire(
      signNotice(signer, Date.now(), { scope: 'a' }) as any,
      SENDER_HASH
    );
    await settle();
    expect(asked).toEqual([]);
    promote(receiver.manager, member.address);
    expect(receiver.notices).toEqual([]);
  });
});
