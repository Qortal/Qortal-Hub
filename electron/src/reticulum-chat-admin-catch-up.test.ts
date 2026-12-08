import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import nacl from 'tweetnacl';
import { assertAllowedReticulumSigningPayload } from '../../src/background/reticulum-signing-policy';
import {
  RETICULUM_CHAT_ADMIN_CATCH_UP_INTERVAL_MS,
  RETICULUM_CHAT_ADMIN_CATCH_UP_MAX_RETRIES,
  RETICULUM_CHAT_ADMIN_CATCH_UP_RETRY_MS,
  ReticulumChatManager,
  type ReticulumChatManagerOptions,
} from './reticulum-chat';
import {
  base58Encode,
  canonicalizeForSigning,
  deriveAddressFromPublicKey,
} from './presence';
import { log as loggerLog } from './logger';

vi.mock('./logger', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./logger')>()),
  log: vi.fn(),
}));

// A member promoted to admin gets the admins-only events sent before: they
// are in no group digest and are served only to admins, so once this Hub's
// account newly holds the group's admin key list, main asks admins' Hubs
// (an account's verified Hubs, whose account Core lists as an admin) for
// the group's newest history page; the authors' gap repair fetches the rest.
// The page requests here are the real ones, over a fake bridge.

const GROUP = 1224;
const ADMIN_HUB = 'a'.repeat(32);
const SECOND_ADMIN_HUB = 'b'.repeat(32);
const MEMBER_HUB = 'c'.repeat(32);

const address = () =>
  deriveAddressFromPublicKey(base58Encode(nacl.sign.keyPair().publicKey));

/** Signs as the wallet does: the signing policy first, then the fields. */
function walletSigner(): {
  address: string;
  sign: NonNullable<ReticulumChatManagerOptions['signLocalFields']>;
} {
  const kp = nacl.sign.keyPair();
  const publicKey = base58Encode(kp.publicKey);
  const signerAddress = deriveAddressFromPublicKey(publicKey);
  return {
    address: signerAddress,
    sign: async (fields) => {
      assertAllowedReticulumSigningPayload(fields);
      const full = {
        ...fields,
        authorAddress: signerAddress,
        authorPublicKey: publicKey,
      };
      const signature = nacl.sign.detached(
        new Uint8Array(canonicalizeForSigning(full)),
        kp.secretKey
      );
      return {
        authorAddress: signerAddress,
        authorPublicKey: publicKey,
        signature: base58Encode(signature),
      };
    },
  };
}

const managers: ReticulumChatManager[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const manager of managers.splice(0)) manager.close();
});

type Accept = {
  peerPresenceHash: string;
  transferId: string;
  metadata: { channelId: string; direction: string };
  authMessage: {
    type: string;
    d: string;
    before?: { id: string; ts: number };
    after?: unknown;
    inc?: number;
  };
};

const makeHub = (
  options: {
    admin?: boolean;
    leases?: Array<{ address: string; destinationHash: string }>;
    admins?: string[];
  } = {}
) => {
  const signer = walletSigner();
  const local = signer.address;
  const clock = { now: Date.now() };
  const adminChecks: string[] = [];
  const accepts: Accept[] = [];
  const bridgeAnswer = { ok: true as boolean };
  const bridge = {
    on: () => undefined,
    off: () => undefined,
    ensurePeerIdentityKnown: async () => true,
    acceptReticulumChatResourceDetailed: async (payload: Accept) => {
      accepts.push(payload);
      return bridgeAnswer.ok
        ? { ok: true as const }
        : { ok: false as const, reason: 'link-failed' };
    },
    sendReticulumChatDetailed: async () => ({ ok: true as const }),
  };
  const leases = options.leases ?? [];
  const manager = new ReticulumChatManager({
    dbPath: path.join(
      fs.mkdtempSync(path.join(os.tmpdir(), 'reticulum-chat-catch-up-')),
      'reticulum-chat.db'
    ),
    bridge: bridge as any,
    signLocalFields: signer.sign,
    validateGroupMember: async () => true,
    validateGroupAdmin: async (_groupId: number, candidate: string) => {
      adminChecks.push(candidate);
      return (options.admins ?? []).includes(candidate);
    },
    getAccountEndpointLeases: () =>
      leases.map((lease) => ({
        ...lease,
        sessionId: 'session',
        lastSeen: clock.now,
        expiresAt: clock.now + 60_000,
        verification: 'direct-bound' as const,
      })),
    now: () => clock.now,
  });
  managers.push(manager);
  manager.setLocalDmAddresses([local]);
  manager.setLocalGroupMemberships([
    { groupId: GROUP, isAdmin: options.admin !== false, localAddress: local },
  ] as any);
  const handOver = (scope: 'g' | 'a', keyNumber: number) =>
    manager.setE2eKeys({
      account: local,
      group: [
        {
          groupId: GROUP,
          scope,
          keyNumber,
          key: new Uint8Array(32).fill(keyNumber + (scope === 'a' ? 50 : 0)),
        },
      ],
    });
  /** The pending page requests, as main keeps them. */
  const offers = () =>
    [...(manager as any).directHistoryPageRequests.values()] as Array<{
      transferId: string;
      sourcePeerHash: string;
      alternateSourcePeerHashes?: string[];
    }>;
  /** A page arrives for a request, through main's page import. */
  const answer = async (transferId: string, peer = ADMIN_HUB) => {
    const file = path.join(
      fs.mkdtempSync(path.join(os.tmpdir(), 'reticulum-chat-catch-up-page-')),
      'page.json'
    );
    fs.writeFileSync(
      file,
      JSON.stringify({
        v: 1,
        g: GROUP,
        c: '*',
        d: 'before',
        wh: '',
        events: [],
      })
    );
    await (manager as any).importReceivedEventPageResource({
      status: 'received',
      path: file,
      transferId,
      peerPresenceHash: peer,
    });
  };
  /** This account's catch-up of the group, as main keeps it. */
  const catchUp = () =>
    (manager as any).adminCatchUps.get(`${local}:${GROUP}`) as {
      answered: boolean;
      requested: number;
      pages: Set<string>;
    };
  return {
    manager,
    local,
    clock,
    accepts,
    adminChecks,
    handOver,
    leases,
    offers,
    answer,
    catchUp,
    bridgeAnswer,
  };
};

// setImmediate, so that the retry tests can fake setTimeout alone.
const settle = async () => {
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
};

/** The retry time passes, on the manager's clock too. */
const retryTime = async (hub: { clock: { now: number } }) => {
  hub.clock.now += RETICULUM_CHAT_ADMIN_CATCH_UP_RETRY_MS;
  await vi.advanceTimersByTimeAsync(RETICULUM_CHAT_ADMIN_CATCH_UP_RETRY_MS);
  await settle();
};

describe("a promoted admin's catch-up of admins-only events", () => {
  it("asks only admins' Hubs for the group's newest page once the admin key list is first held", async () => {
    const admin = address();
    const member = address();
    const hub = makeHub({
      leases: [
        { address: member, destinationHash: MEMBER_HUB },
        { address: admin, destinationHash: ADMIN_HUB },
      ],
      admins: [admin],
    });
    expect(hub.handOver('a', 1)).toMatchObject({ ok: true });
    await settle();
    expect(hub.accepts).toHaveLength(1);
    const [accept] = hub.accepts;
    expect(accept.peerPresenceHash).toBe(ADMIN_HUB);
    expect(accept.metadata).toMatchObject({
      channelId: '*',
      direction: 'before',
    });
    // The newest page: before a point past now (a page with no point is
    // answered from the oldest events).
    expect(accept.authMessage).toMatchObject({
      type: 'RETICULUM_CHAT_HISTORY_PAGE_REQUEST',
      d: 'before',
    });
    expect(accept.authMessage.after).toBeUndefined();
    expect(accept.authMessage.inc).toBeUndefined();
    expect(accept.authMessage.before!.ts).toBeGreaterThan(hub.clock.now);
    expect(accept.authMessage.before!.id.length).toBeGreaterThanOrEqual(8);
    // The signed-in account itself is never asked about.
    expect(hub.adminChecks).not.toContain(hub.local);
  });

  it('asks three admin Hubs at once, each with a request of its own', async () => {
    const admins = [address(), address()];
    const hub = makeHub({
      leases: [
        { address: admins[0], destinationHash: ADMIN_HUB },
        { address: admins[0], destinationHash: 'd'.repeat(32) },
        { address: admins[1], destinationHash: SECOND_ADMIN_HUB },
        { address: admins[1], destinationHash: 'e'.repeat(32) },
      ],
      admins,
    });
    hub.handOver('a', 1);
    await settle();
    // One link per Hub: an admin's Hub that missed an event can't stand
    // for the others, as a shared request's stand-ins would.
    expect(hub.accepts.map((accept) => accept.peerPresenceHash)).toEqual([
      ADMIN_HUB,
      'd'.repeat(32),
      SECOND_ADMIN_HUB,
    ]);
    const offers = hub.offers();
    expect(offers.map((offer) => offer.sourcePeerHash).sort()).toEqual(
      [ADMIN_HUB, 'd'.repeat(32), SECOND_ADMIN_HUB].sort()
    );
    for (const offer of offers) {
      expect(offer.alternateSourcePeerHashes ?? []).toEqual([]);
    }
  });

  it('asks nothing for a key added to a list already held, for the group key, or when this account is no admin', async () => {
    const admin = address();
    const leases = [{ address: admin, destinationHash: ADMIN_HUB }];
    const hub = makeHub({ leases, admins: [admin] });
    hub.handOver('g', 1);
    await settle();
    expect(hub.accepts).toHaveLength(0);
    hub.handOver('a', 1);
    await settle();
    expect(hub.accepts).toHaveLength(1);
    await hub.answer(hub.accepts[0].transferId);
    // Ten minutes on, a newer admin key: the list was held already.
    hub.clock.now += RETICULUM_CHAT_ADMIN_CATCH_UP_INTERVAL_MS;
    hub.handOver('a', 2);
    await settle();
    expect(hub.accepts).toHaveLength(1);

    const member = makeHub({ admin: false, leases, admins: [admin] });
    member.handOver('a', 1);
    await settle();
    expect(member.accepts).toHaveLength(0);
  });

  it('runs again after the keys come back (unlock) only once 10 minutes have passed', async () => {
    const admin = address();
    const hub = makeHub({
      leases: [{ address: admin, destinationHash: ADMIN_HUB }],
      admins: [admin],
    });
    hub.handOver('a', 1);
    await settle();
    hub.manager.setLocked(true);
    hub.manager.setLocked(false);
    hub.handOver('a', 1);
    await settle();
    expect(hub.accepts).toHaveLength(1);
    hub.manager.setLocked(true);
    hub.manager.setLocked(false);
    hub.clock.now += RETICULUM_CHAT_ADMIN_CATCH_UP_INTERVAL_MS;
    hub.handOver('a', 1);
    await settle();
    expect(hub.accepts).toHaveLength(2);
  });

  it('asks when the account is made an admin after the admin key list came', async () => {
    const admin = address();
    const hub = makeHub({
      admin: false,
      leases: [{ address: admin, destinationHash: ADMIN_HUB }],
      admins: [admin],
    });
    hub.handOver('a', 1);
    await settle();
    expect(hub.accepts).toHaveLength(0);
    hub.manager.setLocalGroupMemberships([
      { groupId: GROUP, isAdmin: true, localAddress: hub.local },
    ] as any);
    await settle();
    expect(hub.accepts).toHaveLength(1);
    expect(hub.accepts[0].peerPresenceHash).toBe(ADMIN_HUB);
  });

  it('asks again by the retry time when no admin Hub was known', async () => {
    const admin = address();
    const member = address();
    const hub = makeHub({
      leases: [{ address: member, destinationHash: MEMBER_HUB }],
      admins: [admin],
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    expect(hub.handOver('a', 1)).toMatchObject({ ok: true });
    await settle();
    expect(hub.accepts).toHaveLength(0);
    // The admin's Hub comes online.
    hub.leases.push({ address: admin, destinationHash: ADMIN_HUB });
    await retryTime(hub);
    expect(hub.accepts.map((accept) => accept.peerPresenceHash)).toEqual([
      ADMIN_HUB,
    ]);
  });

  it('a run that asked no Hub holds no later hand-over back', async () => {
    const admin = address();
    const hub = makeHub({ leases: [], admins: [admin] });
    hub.handOver('a', 1);
    await settle();
    expect(hub.accepts).toHaveLength(0);
    // Unlocked again a minute later, with the admin's Hub known by then.
    hub.leases.push({ address: admin, destinationHash: ADMIN_HUB });
    hub.clock.now += 60_000;
    hub.manager.setLocked(true);
    hub.manager.setLocked(false);
    hub.handOver('a', 1);
    await settle();
    expect(hub.accepts.map((accept) => accept.peerPresenceHash)).toEqual([
      ADMIN_HUB,
    ]);
  });

  it("asks again when the link fails or the admin's Hub is busy, at most three times in a row", async () => {
    const admin = address();
    const hub = makeHub({
      leases: [{ address: admin, destinationHash: ADMIN_HUB }],
      admins: [admin],
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    hub.bridgeAnswer.ok = false;
    hub.handOver('a', 1);
    await settle();
    expect(hub.accepts).toHaveLength(1);
    expect(hub.offers()).toHaveLength(0);
    // The link works again, but the Hub answers that it is busy.
    hub.bridgeAnswer.ok = true;
    await retryTime(hub);
    expect(hub.accepts).toHaveLength(2);
    (hub.manager as any).handleEventPageResourceFailure(
      hub.accepts[1].transferId,
      'history_provider_busy'
    );
    // No page came: asked again before 10 minutes are up.
    await retryTime(hub);
    expect(hub.accepts).toHaveLength(3);
    await retryTime(hub);
    expect(hub.accepts).toHaveLength(
      1 + RETICULUM_CHAT_ADMIN_CATCH_UP_MAX_RETRIES
    );
    // Then it stops until the next hand-over.
    await retryTime(hub);
    await retryTime(hub);
    expect(hub.accepts).toHaveLength(
      1 + RETICULUM_CHAT_ADMIN_CATCH_UP_MAX_RETRIES
    );
  });

  it('is done once every admin Hub asked sent its page, and logs how many answered', async () => {
    const admins = [address(), address()];
    const hub = makeHub({
      leases: [
        { address: admins[0], destinationHash: ADMIN_HUB },
        { address: admins[1], destinationHash: SECOND_ADMIN_HUB },
        { address: admins[1], destinationHash: 'e'.repeat(32) },
      ],
      admins,
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    vi.mocked(loggerLog).mockClear();
    hub.handOver('a', 1);
    await settle();
    expect(hub.accepts).toHaveLength(3);
    expect(hub.catchUp().requested).toBe(3);
    // One page of three: not done yet.
    await hub.answer(
      hub.accepts[0].transferId,
      hub.accepts[0].peerPresenceHash
    );
    expect(hub.catchUp().answered).toBe(false);
    expect(hub.catchUp().pages.size).toBe(1);
    for (const accept of hub.accepts.slice(1)) {
      await hub.answer(accept.transferId, accept.peerPresenceHash);
    }
    expect(hub.catchUp().answered).toBe(true);
    await retryTime(hub);
    expect(hub.accepts).toHaveLength(3);
    expect(
      vi.mocked(loggerLog).mock.calls.map((call) => String(call[0]))
    ).toContain(
      `[ReticulumChat] admin_catch_up_pages group=${GROUP} asked=3 answered=3`
    );
  });

  it('a page from one of three admin Hubs ends it by the retry time, and the log says one of three answered', async () => {
    const admins = [address(), address()];
    const hub = makeHub({
      leases: [
        { address: admins[0], destinationHash: ADMIN_HUB },
        { address: admins[1], destinationHash: SECOND_ADMIN_HUB },
        { address: admins[1], destinationHash: 'e'.repeat(32) },
      ],
      admins,
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    vi.mocked(loggerLog).mockClear();
    hub.handOver('a', 1);
    await settle();
    expect(hub.accepts).toHaveLength(3);
    await hub.answer(
      hub.accepts[1].transferId,
      hub.accepts[1].peerPresenceHash
    );
    await retryTime(hub);
    await retryTime(hub);
    // Not asked again: one page is enough by the retry time.
    expect(hub.accepts).toHaveLength(3);
    expect(hub.catchUp().answered).toBe(true);
    expect(
      vi.mocked(loggerLog).mock.calls.map((call) => String(call[0]))
    ).toContain(
      `[ReticulumChat] admin_catch_up_pages group=${GROUP} asked=3 answered=1`
    );
  });

  it('a page that came ends the catch-up for 10 minutes', async () => {
    const admin = address();
    const hub = makeHub({
      leases: [{ address: admin, destinationHash: ADMIN_HUB }],
      admins: [admin],
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    hub.handOver('a', 1);
    await settle();
    expect(hub.accepts).toHaveLength(1);
    await hub.answer(hub.accepts[0].transferId);
    await retryTime(hub);
    await retryTime(hub);
    expect(hub.accepts).toHaveLength(1);
  });
});
