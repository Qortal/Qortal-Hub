/**
 * Files of messages only admins read stay among admins
 * (docs/reticulum-chat-sync-architecture.md, "Admins' Own Sync"): their
 * lookups go only to the Hub that served the message and to admins' Hubs,
 * and nobody passes them on; a Hub serves a file, and says it has one, only
 * to someone who may read a message there that holds it.
 *
 * The lookups between Hubs go through the scenario harness's router, which
 * keeps every wire it hands to a Hub (`received`).
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import nacl from 'tweetnacl';
import { assertAllowedReticulumSigningPayload } from '../../src/background/reticulum-signing-policy';
import {
  buildReticulumChatResourceRequestSignedFields,
  buildReticulumChatSignedFields,
  hashReticulumChatPayload,
  ReticulumChatManager,
  type ReticulumChatEvent,
  type ReticulumChatManagerOptions,
} from './reticulum-chat';
import type { ReticulumChatDatabase } from './reticulum-chat-db';
import {
  RETICULUM_RESOURCE_RANGE_SIZE,
  ReticulumResourceStore,
  type ReticulumResourceManifest,
} from './reticulum-resource-store';
import {
  base58Encode,
  canonicalizeForSigning,
  deriveAddressFromPublicKey,
} from './presence';
import { sealPayload } from './reticulum-e2e';
// The scenario harness's in-process router (plain JavaScript, no types).
// @ts-ignore
import { createRouter } from '../scenarios/router.mjs';

const GROUP_ID = 7511;
const SHARED_STREAM = 'c'.repeat(32);
const ADMIN_STREAM = 'a'.repeat(32);

type Received = {
  to: string;
  from: string;
  kind: string;
  dropped: boolean;
  wire: any;
};

const closers: Array<() => void> = [];

afterEach(() => {
  while (closers.length) {
    try {
      closers.pop()?.();
    } catch {
      // Closing is not what these tests are about.
    }
  }
});

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function presenceHash(): string {
  return Buffer.from(nacl.randomBytes(16)).toString('hex');
}

function identity(label = 'hub') {
  const kp = nacl.sign.keyPair();
  const publicKey = base58Encode(kp.publicKey);
  return {
    label,
    address: deriveAddressFromPublicKey(publicKey),
    publicKey,
    secretKey: kp.secretKey,
    presence: presenceHash(),
  };
}

type Identity = ReturnType<typeof identity>;

function key(fill: number): Uint8Array {
  const bytes = new Uint8Array(32).fill(fill);
  bytes[0] = 1;
  return bytes;
}

const GROUP_KEY = key(31);
const ADMIN_KEY = key(32);

/** Signs as the wallet does: the policy first, then the author fields. */
function walletSigner(
  who: Identity
): NonNullable<ReticulumChatManagerOptions['signLocalFields']> {
  return async (fields) => {
    assertAllowedReticulumSigningPayload(fields);
    const full = {
      ...fields,
      authorAddress: who.address,
      authorPublicKey: who.publicKey,
    };
    return {
      authorAddress: who.address,
      authorPublicKey: who.publicKey,
      signature: base58Encode(
        nacl.sign.detached(
          new Uint8Array(canonicalizeForSigning(full)),
          who.secretKey
        )
      ),
    };
  };
}

function signGroupEvent(
  author: Identity,
  fields: {
    eventId: string;
    authorStreamId: string;
    authorSeq: number;
    channelId?: string;
    scope: 'g' | 'a';
  }
): ReticulumChatEvent {
  const channelId = fields.channelId ?? 'general';
  const encryptedPayload = sealPayload({
    plaintext: '{"messageText":"see the file"}',
    scope: fields.scope,
    key: fields.scope === 'a' ? ADMIN_KEY : GROUP_KEY,
    keyNumber: 1,
    expiryDurationMs: 0,
    info: {
      groupId: GROUP_ID,
      channelId,
      eventId: fields.eventId,
      authorAddress: author.address,
      eventType: 'message',
    },
  });
  const event: ReticulumChatEvent = {
    eventId: fields.eventId,
    groupId: GROUP_ID,
    channelId,
    authorAddress: author.address,
    authorPublicKey: author.publicKey,
    authorStreamId: fields.authorStreamId,
    authorSeq: fields.authorSeq,
    timestamp: Date.now(),
    eventType: 'message',
    encryptedPayload,
    payloadHash: hashReticulumChatPayload(encryptedPayload),
    mentionAddressHashes: [],
    signature: '',
  };
  event.signature = base58Encode(
    nacl.sign.detached(
      new Uint8Array(
        canonicalizeForSigning(buildReticulumChatSignedFields(event))
      ),
      author.secretKey
    )
  );
  return event;
}

function resourceStore(): ReticulumResourceStore {
  const root = tempDir('rchat-admin-files-store-');
  const store = new ReticulumResourceStore({
    dbPath: path.join(root, 'resources.db'),
    rootDir: path.join(root, 'resources'),
  });
  closers.push(() => store.close());
  return store;
}

/** A file of this group, held whole by `store`. */
function importFile(
  store: ReticulumResourceStore,
  owner: Identity,
  fill: number
): ReticulumResourceManifest {
  const source = path.join(tempDir('rchat-admin-files-src-'), 'board.pdf');
  fs.writeFileSync(source, Buffer.alloc(RETICULUM_RESOURCE_RANGE_SIZE, fill));
  return store.importLocalFile({
    sourcePath: source,
    namespace: 'reticulum-group-resource',
    ownerId: `${GROUP_ID}:${owner.address}`,
    fileName: 'board.pdf',
    mimeType: 'application/pdf',
    encrypted: false,
    metadata: { groupId: GROUP_ID },
  });
}

type Hub = {
  who: Identity;
  manager: ReticulumChatManager;
  db: ReticulumChatDatabase;
  store: ReticulumResourceStore;
};

/**
 * Hubs on one router, each with a file store. `admins` and `members` are
 * what Core says; every Hub knows the others by bound account leases, and
 * the Hubs of admins and members have said in their hellos that they open
 * envelopes. Every Hub is every other Hub's overlay neighbour, so a lookup
 * sent along the group's routes reaches all of them.
 */
async function network(
  people: Identity[],
  admins: Set<string>,
  members: Set<string>
) {
  const router = createRouter();
  const hubs = new Map<string, Hub>();
  for (const who of people) {
    const bridge = router.register(who);
    const store = resourceStore();
    const manager = new ReticulumChatManager({
      dbPath: path.join(tempDir('rchat-admin-files-'), 'reticulum-chat.db'),
      bridge,
      resourceStore: store,
      signLocalFields: walletSigner(who),
      validateGroupMember: async (_groupId, address) => members.has(address),
      validateGroupAdmin: async (_groupId, address) => admins.has(address),
      hasGoodOverlayHealth: () => true,
      getAccountEndpointLeases: () =>
        people
          .filter((other) => other !== who)
          .map((other) => ({
            address: other.address,
            destinationHash: other.presence,
            sessionId: `test-${other.presence}`,
            lastSeen: Date.now(),
            expiresAt: Date.now() + 60_000,
            verification: 'direct-bound' as const,
          })),
    });
    closers.push(() => manager.close());
    router.attachManager(who, manager);
    manager.setLocalDmAddresses([who.address]);
    if (members.has(who.address)) {
      manager.setLocalGroupMemberships([
        {
          groupId: GROUP_ID,
          localAddress: who.address,
          isAdmin: admins.has(who.address),
          adminStatusAuthoritative: true,
        } as any,
      ]);
      manager.subscribeGroup(GROUP_ID);
    }
    hubs.set(who.address, {
      who,
      manager,
      db: (manager as any).db as ReticulumChatDatabase,
      store,
    });
  }
  const hub = (who: Identity) => hubs.get(who.address)!;
  for (const listener of people) {
    for (const speaker of people) {
      if (listener === speaker || !members.has(speaker.address)) continue;
      (hub(listener).manager as any).handleWire(
        (hub(speaker).manager as any).buildHelloWire(),
        speaker.presence,
        speaker.presence,
        false,
        -1,
        `link-${speaker.label}`
      );
    }
  }
  await settle(100);
  return { router, hub };
}

async function settle(ms = 50): Promise<void> {
  for (let i = 0; i < 10; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, Math.ceil(ms / 10)));
  }
}

async function waitFor(test: () => boolean, ms = 8_000): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (!test() && Date.now() < deadline) await settle(100);
  return test();
}

function receivedSince(router: any, mark: number): Received[] {
  return (router.received as Received[]).slice(mark);
}

describe('looking up a file of a message only admins read', () => {
  async function fiveHubs() {
    const alice = identity('alice-admin');
    const bob = identity('bob-admin');
    const erin = identity('erin-admin');
    const carol = identity('carol-member');
    const dave = identity('dave-relay');
    const admins = new Set([alice.address, bob.address, erin.address]);
    const members = new Set([...admins, carol.address]);
    const net = await network([alice, bob, erin, carol, dave], admins, members);
    return { alice, bob, erin, carol, dave, ...net };
  }

  /** Alice's message, fetched by `reader`'s Hub from hers, and its file. */
  async function postWithFile(
    net: Awaited<ReturnType<typeof fiveHubs>>,
    reader: Identity,
    scope: 'g' | 'a',
    eventId: string,
    fill: number
  ) {
    const { alice, hub } = net;
    const sequence = hub(alice).db.reserveAuthorSequence(
      GROUP_ID,
      alice.address,
      scope === 'a' ? 'a' : undefined
    );
    const event = signGroupEvent(alice, {
      eventId,
      authorStreamId: sequence.authorStreamId,
      authorSeq: sequence.authorSeq,
      scope,
    });
    expect((await hub(alice).manager.publishEvent(event)).ok).toBe(true);
    expect(await waitFor(() => hub(reader).db.hasEvent(eventId))).toBe(true);
    const manifest = importFile(hub(alice).store, alice, fill);
    hub(alice).store.recordGroupReference({
      fileHash: manifest.fileHash,
      groupId: GROUP_ID,
      eventId,
      ownerId: manifest.ownerId,
    });
    return { event, manifest };
  }

  it("goes only to the Hub that served the message and to admins' Hubs, with hop limit 0, and none passes it on", async () => {
    const net = await fiveHubs();
    const { alice, bob, erin, carol, dave, router, hub } = net;
    const { event, manifest } = await postWithFile(
      net,
      bob,
      'a',
      'file-admins-1',
      41
    );
    await settle(200);

    const mark = router.received.length;
    expect(
      await hub(bob).manager.requestResource(GROUP_ID, manifest, event.eventId)
    ).toMatchObject({ ok: true });
    expect(
      await waitFor(() =>
        receivedSince(router, mark).some(
          (item) => item.to === bob.presence && item.kind === 'resource_have'
        )
      )
    ).toBe(true);
    await settle(200);

    const lookups = receivedSince(router, mark).filter(
      (item) => item.kind === 'rf'
    );
    // Straight from Bob's Hub to Alice's (it served the message, and she is
    // an admin) and Erin's (an admin's), each signed with hop limit 0.
    expect(lookups.map((item) => item.from)).toEqual(
      lookups.map(() => bob.presence)
    );
    expect(new Set(lookups.map((item) => item.to))).toEqual(
      new Set([alice.presence, erin.presence])
    );
    for (const lookup of lookups) {
      expect(lookup.wire.m).toBe(0);
      expect(lookup.wire.f).toBe(manifest.fileHash);
    }
    // Nothing of it reaches a member's Hub or a relay, from anyone.
    for (const who of [carol, dave]) {
      expect(
        receivedSince(router, mark).filter(
          (item) =>
            item.to === who.presence &&
            JSON.stringify(item.wire).includes(manifest.fileHash.slice(0, 16))
        )
      ).toEqual([]);
    }
    // Alice's Hub, which holds the file, says so; Erin's, which doesn't,
    // doesn't pass the lookup on.
    expect(
      receivedSince(router, mark).filter(
        (item) => item.kind === 'resource_have' && item.to === bob.presence
      )[0]?.from
    ).toBe(alice.presence);
  });

  it("asks the Hub that served the message even when no admin's Hub is known", async () => {
    const net = await fiveHubs();
    const { alice, bob, router, hub } = net;
    const { event, manifest } = await postWithFile(
      net,
      bob,
      'a',
      'file-admins-3',
      45
    );
    await settle(200);
    vi.spyOn(hub(bob).manager as any, 'adminHubPeers').mockResolvedValue([]);
    const mark = router.received.length;
    await hub(bob).manager.requestResource(GROUP_ID, manifest, event.eventId);
    await settle(300);
    const lookups = receivedSince(router, mark).filter(
      (item) => item.kind === 'rf'
    );
    expect(lookups.map((item) => [item.from, item.to, item.wire.m])).toEqual([
      [bob.presence, alice.presence, 0],
    ]);
  });

  it("asks older admins' Hubs too for a file in a channel whose plain settings say only admins read it, but not for an admins-only message's", async () => {
    const net = await fiveHubs();
    const { bob, erin, router, hub } = net;
    const atBob = hub(bob).manager as any;
    // Erin's Hub said in its hello that it doesn't open envelopes.
    const hello = atBob.buildHelloWire() as { f: string[] };
    atBob.handleWire(
      { ...hello, f: hello.f.filter((feature) => feature !== 'e2') },
      erin.presence,
      erin.presence,
      false,
      -1,
      'link-erin'
    );
    hub(bob).db.upsertChannel({
      groupId: GROUP_ID,
      channelId: 'board',
      name: 'board',
      position: 1,
      archived: false,
      writeMode: 'admins',
      readMode: 'admins',
      createdBy: net.alice.address,
      createdAt: 10_000,
      updatedAt: 10_000,
    } as any);
    const plain = signGroupEvent(net.alice, {
      eventId: 'file-board-1',
      authorStreamId: SHARED_STREAM,
      authorSeq: 1,
      channelId: 'board',
      scope: 'g',
    });
    expect(hub(bob).db.insertEvent(plain, false)).toBe(true);
    const boardFile = importFile(hub(net.alice).store, net.alice, 46);
    const admins = await postWithFile(net, bob, 'a', 'file-admins-4', 47);
    await settle(200);

    const targetsOf = async (
      manifest: ReticulumResourceManifest,
      eventId: string
    ) => {
      const mark = router.received.length;
      await hub(bob).manager.requestResource(GROUP_ID, manifest, eventId);
      await settle(300);
      const lookups = receivedSince(router, mark).filter(
        (item) => item.kind === 'rf' && item.from === bob.presence
      );
      // Straight to admins' Hubs, with hop limit 0, either way.
      expect(lookups.every((item) => item.wire.m === 0)).toBe(true);
      return lookups.map((item) => item.to);
    };
    const boardTargets = await targetsOf(boardFile, plain.eventId);
    expect(boardTargets).toContain(erin.presence);
    expect(boardTargets).not.toContain(net.carol.presence);
    expect(boardTargets).not.toContain(net.dave.presence);
    expect(
      await targetsOf(admins.manifest, admins.event.eventId)
    ).not.toContain(erin.presence);
  });

  it('goes by the messages here that hold the file when no message is named', async () => {
    const net = await fiveHubs();
    const { bob, hub } = net;
    const admins = await postWithFile(net, bob, 'a', 'file-admins-5', 48);
    const members = await postWithFile(net, bob, 'g', 'file-members-5', 49);
    const atBob = hub(bob).manager as any;
    const audience = (manifest: ReticulumResourceManifest) =>
      atBob.groupFileLookupAudience(GROUP_ID, manifest.fileHash);
    // Nothing here holds them yet: asked for along the routes.
    expect(audience(admins.manifest)).toBe('members');
    for (const { event, manifest } of [admins, members]) {
      hub(bob).store.storeManifest(manifest);
      hub(bob).store.recordGroupReference({
        fileHash: manifest.fileHash,
        groupId: GROUP_ID,
        eventId: event.eventId,
        ownerId: manifest.ownerId,
      });
    }
    expect(audience(admins.manifest)).toBe('admins_e2');
    expect(audience(members.manifest)).toBe('members');
    // The same file in a message everyone reads too: nothing to hide.
    hub(bob).store.recordGroupReference({
      fileHash: admins.manifest.fileHash,
      groupId: GROUP_ID,
      eventId: members.event.eventId,
      ownerId: admins.manifest.ownerId,
    });
    expect(audience(admins.manifest)).toBe('members');
  });

  it("goes along the group's routes, as always, for a file of a message everyone reads", async () => {
    const net = await fiveHubs();
    const { bob, carol, dave, router, hub } = net;
    const { event, manifest } = await postWithFile(
      net,
      bob,
      'g',
      'file-members-1',
      42
    );
    await settle(200);
    const mark = router.received.length;
    await hub(bob).manager.requestResource(GROUP_ID, manifest, event.eventId);
    expect(
      await waitFor(() =>
        receivedSince(router, mark).some(
          (item) => item.to === bob.presence && item.kind === 'resource_have'
        )
      )
    ).toBe(true);
    const lookups = receivedSince(router, mark).filter(
      (item) => item.kind === 'rf' && item.from === bob.presence
    );
    expect(lookups.map((item) => item.to)).toEqual(
      expect.arrayContaining([carol.presence, dave.presence])
    );
    // The usual hop limit, left out of the wire.
    expect(lookups.every((item) => item.wire.m === undefined)).toBe(true);
  });

  it("never says 'I have it' to someone who may not read a message holding the file, and passes the lookup on as a Hub without it", async () => {
    const net = await fiveHubs();
    const { alice, carol, router, hub } = net;
    const { manifest } = await postWithFile(
      net,
      net.bob,
      'a',
      'file-admins-2',
      43
    );
    const members = await postWithFile(net, carol, 'g', 'file-members-2', 44);
    await settle(200);

    // Carol has the admins-only file's hash and size, and asks for it with
    // no message named, as a call from DevTools would.
    const mark = router.received.length;
    await hub(carol).manager.requestResource(GROUP_ID, manifest);
    await settle(400);
    expect(
      receivedSince(router, mark).filter(
        (item) => item.kind === 'resource_have' && item.to === carol.presence
      )
    ).toEqual([]);
    // Alice's Hub passed her lookup on, as any Hub without the file does.
    expect(
      receivedSince(router, mark).some(
        (item) =>
          item.kind === 'rf' &&
          item.from === alice.presence &&
          item.wire.f === manifest.fileHash &&
          item.wire.h === 1
      )
    ).toBe(true);

    // A file of a message she reads: answered, with no message named too.
    const membersMark = router.received.length;
    await hub(carol).manager.requestResource(GROUP_ID, members.manifest);
    expect(
      await waitFor(() =>
        receivedSince(router, membersMark).some(
          (item) =>
            item.kind === 'resource_have' &&
            item.to === carol.presence &&
            item.wire.fh === members.manifest.fileHash
        )
      )
    ).toBe(true);
  });
});

describe('serving a file of a message only admins read', () => {
  /** Signs a file request as the requester's wallet would. */
  function fileRequest(
    requester: Identity,
    manifest: ReticulumResourceManifest,
    transferId: string,
    eventId?: string
  ): Record<string, unknown> {
    const range: [number, number] = [0, RETICULUM_RESOURCE_RANGE_SIZE];
    const timestamp = Date.now();
    const fields = buildReticulumChatResourceRequestSignedFields({
      groupId: GROUP_ID,
      eventId,
      fileHash: manifest.fileHash,
      byteRanges: [range],
      authorAddress: requester.address,
      authorPublicKey: requester.publicKey,
      timestamp,
    });
    return {
      fh: manifest.fileHash,
      ...(eventId ? { eid: eventId } : {}),
      b: [range],
      pk: requester.publicKey,
      ts: timestamp,
      sig: base58Encode(
        nacl.sign.detached(
          new Uint8Array(canonicalizeForSigning(fields)),
          requester.secretKey
        )
      ),
      type: 'RETICULUM_GROUP_RESOURCE_AUTH',
      transferId,
      groupId: GROUP_ID,
      contextId: GROUP_ID,
      fileHash: manifest.fileHash,
      totalSizeBytes: manifest.sizeBytes,
      byteRanges: [range],
      requesterPeerHash: requester.presence,
    };
  }

  function provider() {
    const local = identity('alice-admin');
    const bob = identity('bob-admin');
    const erin = identity('erin-admin');
    const carol = identity('carol-member');
    const admins = new Set([local.address, bob.address, erin.address]);
    const store = resourceStore();
    const offered: Array<Record<string, any>> = [];
    const rejected: Array<Record<string, any>> = [];
    const sent: Array<{ peer: string; wire: Record<string, any> }> = [];
    const manager = new ReticulumChatManager({
      dbPath: path.join(tempDir('rchat-admin-files-'), 'reticulum-chat.db'),
      resourceStore: store,
      bridge: {
        on: () => undefined,
        off: () => undefined,
        getLocalDestinationHash: () => local.presence,
        sendReticulumChatDetailed: async (peer: string, wire: any) => {
          sent.push({ peer, wire });
          return { ok: true as const };
        },
        sendReticulumResourceDetailed: async (payload: any) => {
          offered.push(payload);
          return { ok: true as const };
        },
        authorizeReticulumResourceDetailed: async () => ({ ok: true as const }),
        rejectReticulumResourceDetailed: async (payload: any) => {
          rejected.push(payload);
          return { ok: true as const };
        },
      } as any,
      validateGroupMember: async () => true,
      validateGroupAdmin: async (_groupId: number, address: string) =>
        admins.has(address),
    } as ReticulumChatManagerOptions);
    closers.push(() => manager.close());
    manager.setLocalDmAddresses([local.address]);
    manager.setLocalGroupMemberships([
      {
        groupId: GROUP_ID,
        localAddress: local.address,
        isAdmin: true,
        adminStatusAuthoritative: true,
      } as any,
    ]);
    manager.subscribeGroup(GROUP_ID);
    const db = (manager as any).db as ReticulumChatDatabase;
    const hold = (
      scope: 'g' | 'a',
      eventId: string,
      fill: number,
      channelId?: string
    ) => {
      const event = signGroupEvent(local, {
        eventId,
        authorStreamId: scope === 'a' ? ADMIN_STREAM : SHARED_STREAM,
        authorSeq: fill,
        scope,
        channelId,
      });
      expect(db.insertEvent(event, true)).toBe(true);
      const manifest = importFile(store, local, fill);
      store.recordGroupReference({
        fileHash: manifest.fileHash,
        groupId: GROUP_ID,
        eventId,
        ownerId: manifest.ownerId,
      });
      return { event, manifest };
    };
    const hello = (who: Identity) => {
      const own = (manager as any).buildHelloWire();
      (manager as any).handleWire(
        own,
        who.presence,
        who.presence,
        false,
        -1,
        `link-${who.presence}`
      );
    };
    const ask = async (
      requester: Identity,
      manifest: ReticulumResourceManifest,
      transferId: string,
      eventId?: string
    ): Promise<'served' | string> => {
      manager.handleGenericResourceEvent({
        status: 'auth',
        linkId: `link-${transferId}`,
        transferId,
        peerPresenceHash: requester.presence,
        auth: fileRequest(requester, manifest, transferId, eventId),
      } as any);
      await vi.waitUntil(
        () =>
          offered.some((item) => item.transferId === transferId) ||
          rejected.some((item) => item.transferId === transferId),
        { timeout: 4_000 }
      );
      if (offered.some((item) => item.transferId === transferId))
        return 'served';
      return rejected.find((item) => item.transferId === transferId)!.reason;
    };
    return {
      local,
      bob,
      erin,
      carol,
      db,
      store,
      sent,
      hold,
      hello,
      ask,
    };
  }

  it('serves it with no message named only to someone who may read a message here that holds it', async () => {
    const { bob, carol, hold, hello, ask } = provider();
    const admins = hold('a', 'serve-admins-1', 51);
    const everyone = hold('g', 'serve-members-1', 52);
    hello(bob);
    hello(carol);

    // A member who isn't an admin, with no message named (as from
    // DevTools): refused as a file this Hub doesn't hold.
    expect(await ask(carol, admins.manifest, 'aaaaaaaa00000001')).toBe(
      'manifest_not_found'
    );
    // Naming the admins-only message doesn't help.
    expect(
      await ask(
        carol,
        admins.manifest,
        'aaaaaaaa00000002',
        admins.event.eventId
      )
    ).toBe('manifest_not_found');
    // An admin whose Hub opens envelopes, with no message named.
    expect(await ask(bob, admins.manifest, 'aaaaaaaa00000003')).toBe('served');
    // A file of a message everyone reads, as before.
    expect(await ask(carol, everyone.manifest, 'aaaaaaaa00000004')).toBe(
      'served'
    );
  });

  it('gives nothing for an admins-only message named, even when a message everyone reads holds the same file', async () => {
    const { erin, carol, store, hold, hello, ask } = provider();
    const admins = hold('a', 'serve-admins-3', 55);
    const everyone = hold('g', 'serve-members-3', 56);
    store.recordGroupReference({
      fileHash: admins.manifest.fileHash,
      groupId: GROUP_ID,
      eventId: everyone.event.eventId,
      ownerId: admins.manifest.ownerId,
    });
    hello(carol);
    // A member naming the admins-only message: as if it weren't here.
    expect(
      await ask(
        carol,
        admins.manifest,
        'dddddddd00000001',
        admins.event.eventId
      )
    ).toBe('manifest_not_found');
    // An admin whose Hub isn't known to open envelopes, naming it: the same.
    expect(
      await ask(erin, admins.manifest, 'dddddddd00000002', admins.event.eventId)
    ).toBe('manifest_not_found');
    // Naming the message everyone reads, it is served.
    expect(
      await ask(
        carol,
        admins.manifest,
        'dddddddd00000003',
        everyone.event.eventId
      )
    ).toBe('served');
  });

  it("serves an admin whose Hub isn't heard from yet only after its hello, which it is asked for", async () => {
    const { erin, sent, hold, hello, ask } = provider();
    const admins = hold('a', 'serve-admins-2', 53);
    expect(
      await ask(erin, admins.manifest, 'bbbbbbbb00000001', admins.event.eventId)
    ).toBe('manifest_not_found');
    expect(
      sent.filter(
        ({ peer, wire }) => peer === erin.presence && wire.k === 'hello_v3'
      )
    ).toHaveLength(1);
    hello(erin);
    expect(
      await ask(erin, admins.manifest, 'bbbbbbbb00000002', admins.event.eventId)
    ).toBe('served');
  });

  it("doesn't serve a file through a reference whose message isn't held here", async () => {
    const { local, carol, store, hello, ask } = provider();
    hello(carol);
    const manifest = importFile(store, local, 54);
    store.recordGroupReference({
      fileHash: manifest.fileHash,
      groupId: GROUP_ID,
      eventId: 'not-held-here-1',
      ownerId: manifest.ownerId,
    });
    // Refused as a file no live message here holds.
    expect(await ask(carol, manifest, 'cccccccc00000001')).toBe(
      'request_not_allowed'
    );
  });
});
