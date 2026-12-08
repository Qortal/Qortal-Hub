/**
 * Read state shared with a device of the same account that sends no per-author
 * read coverage (Hub 3.0.x). Its receipt carries one sender timestamp and
 * nothing else, so every counter has to honour that timestamp.
 *
 * Each test wires real managers together: only the read-sync wires are carried,
 * and a V1 device neither sends nor receives `read_cov`.
 */

import Database from 'better-sqlite3';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import nacl from 'tweetnacl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildReticulumChatSignedFields,
  hashReticulumChatPayload,
  ReticulumChatManager,
  type ReticulumChatEvent,
  type ReticulumChatManagerOptions,
  type ReticulumChatWire,
} from './reticulum-chat';
import {
  hashReticulumChatMentionAddress,
  RETICULUM_CHAT_UNBOUND_COVERAGE_SIGNED_AT,
  ReticulumChatDatabase,
} from './reticulum-chat-db';
import {
  base58Encode,
  canonicalizeForSigning,
  deriveAddressFromPublicKey,
} from './presence';

const GROUP_ID = 1_171;
const CHANNEL_ID = 'general';

function createIdentity() {
  const keyPair = nacl.sign.keyPair();
  const publicKey = base58Encode(keyPair.publicKey);
  return {
    address: deriveAddressFromPublicKey(publicKey),
    publicKey,
    secretKey: keyPair.secretKey,
  };
}

type Identity = ReturnType<typeof createIdentity>;

function sign(identity: Identity, fields: unknown): string {
  return base58Encode(
    nacl.sign.detached(
      new Uint8Array(canonicalizeForSigning(fields as never)),
      identity.secretKey
    )
  );
}

function createAuthor(identity = createIdentity()) {
  let authorSeq = 0;
  return {
    address: identity.address,
    message(overrides: Partial<ReticulumChatEvent> = {}): ReticulumChatEvent {
      authorSeq += 1;
      const event: ReticulumChatEvent = {
        eventId: `${identity.address}-${authorSeq}`,
        groupId: GROUP_ID,
        channelId: CHANNEL_ID,
        authorAddress: identity.address,
        authorPublicKey: identity.publicKey,
        authorStreamId: 'a'.repeat(32),
        authorSeq,
        timestamp: Date.now(),
        eventType: 'message',
        encryptedPayload: 'ciphertext',
        payloadHash: hashReticulumChatPayload('ciphertext'),
        mentionAddressHashes: [],
        ...overrides,
        signature: '',
      };
      event.signature = sign(identity, buildReticulumChatSignedFields(event));
      return event;
    },
  };
}

type Device = {
  hash: string;
  dbPath: string;
  manager: ReticulumChatManager;
  sendsCoverage: boolean;
  online: boolean;
  /** Each signature waits for this while it is set. */
  signing?: Promise<void>;
  signatures: number;
};

class OwnDevices {
  readonly devices = new Map<string, Device>();
  private readonly roots: string[] = [];
  /** What becomes of a wire; `hold` keeps it in `held`, oldest first. */
  fate: (
    from: Device,
    to: Device,
    wire: ReticulumChatWire
  ) => 'deliver' | 'hold' | 'fail' = () => 'deliver';
  readonly held: Array<() => void> = [];

  constructor(readonly owner: Identity) {}

  add(name: string, options: { sendsCoverage: boolean }): Device {
    const hash = Buffer.from(name).toString('hex').padEnd(32, '0');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rchat-read-sync-v1-'));
    this.roots.push(root);
    const device = {
      hash,
      dbPath: path.join(root, 'reticulum-chat.db'),
      sendsCoverage: options.sendsCoverage,
      online: true,
      signatures: 0,
    } as Device;
    this.devices.set(hash, device);
    this.open(device);
    return device;
  }

  /** Restarts a device on its database; `whileOff` runs in between. */
  async restart(device: Device, whileOff?: () => void): Promise<void> {
    device.manager.close();
    whileOff?.();
    this.open(device);
    await settle();
  }

  private open(device: Device): void {
    const signLocalFields: NonNullable<
      ReticulumChatManagerOptions['signLocalFields']
    > = async (fields) => {
      device.signatures += 1;
      await device.signing;
      const signedFields = {
        ...fields,
        authorAddress: this.owner.address,
        authorPublicKey: this.owner.publicKey,
      };
      return {
        ...signedFields,
        signature: sign(this.owner, signedFields),
      } as never;
    };
    device.manager = new ReticulumChatManager({
      dbPath: device.dbPath,
      signLocalFields,
      hasGoodOverlayHealth: () => false,
      getVerifiedReticulumPeers: () =>
        [...this.devices.values()]
          .filter((peer) => peer.hash !== device.hash)
          .map((peer) => ({
            destinationHash: peer.hash,
            address: this.owner.address,
            lastSeen: Date.now(),
          })),
      bridge: {
        on: () => undefined,
        off: () => undefined,
        getLocalDestinationHash: () => device.hash,
        sendReticulumChatDetailed: async (
          target: string,
          wire: ReticulumChatWire
        ) => this.carry(device, target, wire),
      } as any,
    });
    device.manager.setLocalGroupMemberships([
      { groupId: GROUP_ID, isPrivate: false, localAddress: this.owner.address },
    ]);
  }

  private carry(from: Device, target: string, wire: ReticulumChatWire) {
    const to = this.devices.get(target);
    if (!to || !from.online || !to.online) {
      return { ok: false as const, reason: 'no-path' };
    }
    if (
      wire.k !== 'read_sync' &&
      wire.k !== 'read_cov' &&
      wire.k !== 'read_sync_ack'
    ) {
      return { ok: true as const };
    }
    if (wire.k === 'read_cov') {
      if (!from.sendsCoverage)
        return { ok: false as const, reason: 'not-sent' };
      if (!to.sendsCoverage) return { ok: true as const };
    }
    const fate = this.fate(from, to, wire);
    if (fate === 'fail') return { ok: false as const, reason: 'no-path' };
    const deliver = () => to.manager.handleWire(wire as any, from.hash);
    if (fate === 'hold') this.held.push(deliver);
    else deliver();
    return { ok: true as const };
  }

  receive(event: ReticulumChatEvent, ...devices: Device[]): void {
    for (const device of devices) {
      expect((device.manager as any).acceptValidatedEvent(event, false)).toBe(
        true
      );
    }
  }

  /** For an event whose author may mention everyone. */
  receivePrivileged(event: ReticulumChatEvent, ...devices: Device[]): void {
    for (const device of devices) {
      expect(
        (device.manager as any).storeValidatedEvent(event, false, {}, 1)
      ).toBe(true);
    }
  }

  async read(
    device: Device,
    upToTimestamp: number,
    channelId = CHANNEL_ID
  ): Promise<void> {
    device.manager.markRead(
      GROUP_ID,
      channelId,
      upToTimestamp,
      this.owner.address
    );
    await settle();
  }

  async replay(device: Device): Promise<void> {
    await (device.manager as any).replayReadStatesToOwnDevices();
    await settle();
  }

  badges(device: Device, channelId = CHANNEL_ID) {
    const summary = device.manager
      .getChatSummaries(this.owner.address)
      .find((entry) => entry.groupId === GROUP_ID)
      ?.channels.find((entry) => entry.channelId === channelId);
    return {
      unread: summary?.unreadCount,
      replies: summary?.replyCount,
      mentions: summary?.mentionCount,
    };
  }

  close(): void {
    for (const device of this.devices.values()) {
      if (!(device.manager as any).isClosed) device.manager.close();
    }
    for (const root of this.roots) fs.rmSync(root, { recursive: true });
  }
}

/** Takes a database back to a Hub that kept no read receipts of their own. */
function dropReadReceiptTables(dbPath: string): void {
  const db = new Database(dbPath);
  db.exec(`
    DROP TABLE reticulum_chat_read_receipts;
    DROP TABLE reticulum_chat_read_coverage_devices;
  `);
  db.close();
}

/** Makes the database throw once it is closed, as better-sqlite3 does. */
function refuseCallsAfterClose(device: Device): void {
  const db = (device.manager as any).db as ReticulumChatDatabase;
  const close = db.close.bind(db);
  db.close = () => {
    close();
    const methods = Object.getOwnPropertyNames(ReticulumChatDatabase.prototype);
    for (const name of methods) {
      const descriptor = Object.getOwnPropertyDescriptor(
        ReticulumChatDatabase.prototype,
        name
      );
      if (name === 'constructor' || typeof descriptor?.value !== 'function') {
        continue;
      }
      Object.defineProperty(db, name, {
        value: () => {
          throw new TypeError('The database connection is not open');
        },
      });
    }
  };
}

async function settle(ticks = 12): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await Promise.resolve();
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

const CLEAR = { unread: 0, replies: 0, mentions: 0 };

describe('read state with an own device that sends no read coverage', () => {
  let owner: Identity;
  let mine: ReturnType<typeof createAuthor>;
  let friend: ReturnType<typeof createAuthor>;
  let account: OwnDevices;

  beforeEach(() => {
    // Held still, so that each step decides how much time passes.
    vi.useFakeTimers({ toFake: ['Date'] });
    owner = createIdentity();
    mine = createAuthor(owner);
    friend = createAuthor();
    account = new OwnDevices(owner);
  });

  afterEach(() => {
    account.close();
    vi.useRealTimers();
  });

  const later = (ms = 10_000) => vi.setSystemTime(Date.now() + ms);

  /** A reply to the owner that also mentions them. */
  const replyTo = (
    parent: ReticulumChatEvent,
    overrides: Partial<ReticulumChatEvent> = {}
  ) =>
    friend.message({
      replyToEventId: parent.eventId,
      mentionAddressHashes: [hashReticulumChatMentionAddress(owner.address)],
      ...overrides,
    });

  const mentionEveryone = () =>
    friend.message({
      mentionTargets: [{ type: 'everyone', groupId: GROUP_ID }],
    });

  it('clears the reply and mention badges, not only the unread count', async () => {
    const hub = account.add('hub', { sendsCoverage: true });
    const phone = account.add('phone', { sendsCoverage: false });

    const parent = mine.message();
    account.receive(parent, hub, phone);
    later();
    // The Hub has read the channel itself, so it has a read moment of its own.
    await account.read(hub, parent.timestamp);

    later();
    const reply = replyTo(parent);
    account.receive(reply, hub, phone);
    expect(account.badges(hub)).toEqual({ unread: 1, replies: 1, mentions: 1 });

    later();
    await account.read(phone, reply.timestamp);
    expect(account.badges(hub)).toEqual(CLEAR);
  });

  it('clears what arrived after the last read of an account with two updated Hubs', async () => {
    const hub = account.add('hub', { sendsCoverage: true });
    const laptop = account.add('laptop', { sendsCoverage: true });
    const phone = account.add('phone', { sendsCoverage: false });

    const parent = mine.message();
    account.receive(parent, hub, laptop, phone);
    later();
    await account.read(hub, parent.timestamp);
    later();
    // The laptop's coverage lands on the Hub: the channel now has per-author rows.
    await account.read(laptop, parent.timestamp);

    later();
    const reply = replyTo(parent);
    account.receive(reply, hub, laptop, phone);
    expect(account.badges(hub)).toEqual({ unread: 1, replies: 1, mentions: 1 });

    later();
    await account.read(phone, reply.timestamp);
    expect(account.badges(hub)).toEqual(CLEAR);
    expect(account.badges(laptop)).toEqual(CLEAR);
  });

  it('honours its read when that was signed before another Hub sent coverage', async () => {
    const hub = account.add('hub', { sendsCoverage: true });
    const laptop = account.add('laptop', { sendsCoverage: true });
    const phone = account.add('phone', { sendsCoverage: false });

    const parent = mine.message();
    account.receive(parent, hub, laptop, phone);
    later();
    await account.read(hub, parent.timestamp);

    later();
    const reply = replyTo(parent);
    account.receive(reply, hub, phone);

    // The phone reads the reply while the Hub is off. The laptop never gets the
    // reply, reads the channel later, and its coverage reaches the Hub first.
    hub.online = false;
    laptop.online = false;
    later();
    await account.read(phone, reply.timestamp);
    laptop.online = true;
    hub.online = true;
    phone.online = false;
    later();
    await account.read(laptop, parent.timestamp);
    expect(account.badges(hub)).toEqual({ unread: 1, replies: 1, mentions: 1 });

    phone.online = true;
    later();
    await account.replay(phone);
    expect(account.badges(hub)).toEqual(CLEAR);
  });

  it('reaches a Hub that only hears of it from another updated Hub', async () => {
    const hub = account.add('hub', { sendsCoverage: true });
    const laptop = account.add('laptop', { sendsCoverage: true });
    const phone = account.add('phone', { sendsCoverage: false });

    const parent = mine.message();
    const seen = friend.message();
    account.receive(parent, hub, laptop, phone);
    account.receive(seen, hub, laptop, phone);
    later();
    await account.read(hub, seen.timestamp);
    later();
    await account.read(laptop, seen.timestamp);

    later();
    const reply = replyTo(parent);
    account.receive(reply, hub, laptop, phone);

    // The laptop is off while the phone reads, and the phone is asleep when the
    // laptop is back.
    laptop.online = false;
    later();
    await account.read(phone, reply.timestamp);
    phone.online = false;
    laptop.online = true;
    later();
    await account.replay(hub);

    expect(account.badges(laptop)).toEqual(CLEAR);
  });

  it('passes the read on with coverage at signedAt 1, which the other Hub takes for no receipt', async () => {
    const hub = account.add('hub', { sendsCoverage: true });
    const laptop = account.add('laptop', { sendsCoverage: true });
    const phone = account.add('phone', { sendsCoverage: false });

    const seen = friend.message();
    account.receive(seen, hub, laptop, phone);
    laptop.online = false;
    later();
    await account.read(phone, seen.timestamp);

    const coverage: Array<Extract<ReticulumChatWire, { k: 'read_cov' }>> = [];
    let receipt: Extract<ReticulumChatWire, { k: 'read_sync' }> | undefined;
    account.fate = (from, to, wire) => {
      if (from === hub && to === laptop && wire.k === 'read_cov') {
        coverage.push(wire);
      }
      if (from === hub && to === laptop && wire.k === 'read_sync') {
        receipt = wire;
      }
      return 'deliver';
    };
    phone.online = false;
    laptop.online = true;
    expect(account.badges(laptop)).toEqual({ ...CLEAR, unread: 1 });
    later();
    await account.replay(hub);

    // The Hub sends the value the database relies on, and it is 1 on the wire.
    expect(RETICULUM_CHAT_UNBOUND_COVERAGE_SIGNED_AT).toBe(1);
    expect(coverage.map((wire) => wire.w.n)).toEqual([
      RETICULUM_CHAT_UNBOUND_COVERAGE_SIGNED_AT,
    ]);
    // The laptop takes the coverage in, but not as the coverage of the phone's
    // receipt.
    const db = (laptop.manager as any).db as ReticulumChatDatabase;
    expect(
      db.getReadAuthorCoverage(GROUP_ID, CHANNEL_ID, owner.address)
    ).toEqual(
      new Map([[`${friend.address}|${'a'.repeat(32)}`, seen.authorSeq]])
    );
    expect(receipt?.w.n).toBeGreaterThan(
      RETICULUM_CHAT_UNBOUND_COVERAGE_SIGNED_AT
    );
    expect(
      db.hasAuthorCoverageFromReceipt(
        GROUP_ID,
        CHANNEL_ID,
        owner.address,
        receipt!.w.n
      )
    ).toBe(false);
    expect(account.badges(laptop)).toEqual(CLEAR);
  });

  it('still badges what arrives after the read', async () => {
    const hub = account.add('hub', { sendsCoverage: true });
    const laptop = account.add('laptop', { sendsCoverage: true });
    const phone = account.add('phone', { sendsCoverage: false });

    const parent = mine.message();
    account.receive(parent, hub, laptop, phone);
    later();
    await account.read(hub, parent.timestamp);
    later();
    const reply = replyTo(parent);
    account.receive(reply, hub, laptop, phone);
    later();
    await account.read(phone, reply.timestamp);

    // Without per-author rows, then with them.
    later();
    const second = replyTo(parent);
    account.receive(second, hub, laptop, phone);
    expect(account.badges(hub)).toEqual({ unread: 1, replies: 1, mentions: 1 });
    await account.read(laptop, parent.timestamp);
    const third = replyTo(parent, { timestamp: Date.now() + 1 });
    account.receive(third, hub, laptop, phone);
    expect(account.badges(hub)).toEqual({ unread: 1, replies: 1, mentions: 1 });
  });

  it('clears the badge of a message that mentions everyone', async () => {
    const hub = account.add('hub', { sendsCoverage: true });
    const phone = account.add('phone', { sendsCoverage: false });

    const parent = mine.message();
    account.receive(parent, hub, phone);
    later();
    await account.read(hub, parent.timestamp);

    later();
    const ping = mentionEveryone();
    account.receivePrivileged(ping, hub, phone);
    expect(account.badges(hub)).toEqual({ unread: 1, replies: 0, mentions: 1 });

    later();
    await account.read(phone, ping.timestamp);
    expect(account.badges(hub)).toEqual(CLEAR);
  });

  it('clears a mention of everyone that lands after the receipt covering it', async () => {
    const hub = account.add('hub', { sendsCoverage: true });
    const phone = account.add('phone', { sendsCoverage: false });

    const parent = mine.message();
    account.receive(parent, hub, phone);
    later();
    await account.read(hub, parent.timestamp);

    later();
    const ping = mentionEveryone();
    account.receivePrivileged(ping, phone);
    later();
    await account.read(phone, ping.timestamp);
    account.receivePrivileged(ping, hub);
    expect(account.badges(hub)).toEqual(CLEAR);
  });

  it('clears a mention of everyone on a Hub that hears of the read from another', async () => {
    const hub = account.add('hub', { sendsCoverage: true });
    const laptop = account.add('laptop', { sendsCoverage: true });
    const phone = account.add('phone', { sendsCoverage: false });

    const parent = mine.message();
    account.receive(parent, hub, laptop, phone);
    later();
    await account.read(hub, parent.timestamp);
    later();
    await account.read(laptop, parent.timestamp);

    later();
    const ping = mentionEveryone();
    account.receivePrivileged(ping, hub, laptop, phone);
    laptop.online = false;
    later();
    await account.read(phone, ping.timestamp);
    phone.online = false;
    laptop.online = true;
    later();
    await account.replay(hub);
    expect(account.badges(laptop)).toEqual(CLEAR);
  });

  it.each(['before', 'after'])(
    'clears a mention indexed after the read, of a message that lands %s the receipt',
    async (order) => {
      const hub = account.add('hub', { sendsCoverage: true });
      const laptop = account.add('laptop', { sendsCoverage: true });
      const phone = account.add('phone', { sendsCoverage: false });

      const parent = mine.message();
      account.receive(parent, hub, laptop, phone);
      later();
      await account.read(laptop, parent.timestamp);
      later();
      await account.read(hub, parent.timestamp);

      later();
      const reply = replyTo(parent);
      account.receive(reply, phone);
      if (order === 'before') account.receive(reply, hub);
      later();
      await account.read(phone, reply.timestamp);
      if (order === 'after') account.receive(reply, hub);
      // The renderer names the mentioned accounts once it has decrypted the
      // message, which can be after the receipt.
      expect(
        hub.manager.replaceMentionsForEvent(reply.eventId, [owner.address])
      ).toBe(true);
      expect(account.badges(hub)).toEqual(CLEAR);
    }
  );

  it.each([1, 2])(
    'marks a message that lands after the receipt covering it, %i Hub(s)',
    async (hubs) => {
      const hub = account.add('hub', { sendsCoverage: true });
      const phone = account.add('phone', { sendsCoverage: false });
      const parent = mine.message();
      account.receive(parent, hub, phone);
      if (hubs === 2) {
        const laptop = account.add('laptop', { sendsCoverage: true });
        account.receive(parent, laptop);
        later();
        await account.read(laptop, parent.timestamp);
      }
      later();
      await account.read(hub, parent.timestamp);

      later();
      const reply = replyTo(parent);
      account.receive(reply, phone);
      later();
      await account.read(phone, reply.timestamp);

      const emitted: Array<{ readByOwner?: true }> = [];
      hub.manager.on('event', ({ event }) => emitted.push(event));
      account.receive(reply, hub);
      (hub.manager as any).emitGroupEventIfVisible(reply);
      expect(account.badges(hub)).toEqual(CLEAR);
      // What the renderer uses to leave out the notification.
      expect(emitted[emitted.length - 1]?.readByOwner).toBe(true);
    }
  );

  it('keeps the read when another Hub passes the receipt back', async () => {
    const hub = account.add('hub', { sendsCoverage: true });
    const laptop = account.add('laptop', { sendsCoverage: true });
    const phone = account.add('phone', { sendsCoverage: false });

    const parent = mine.message();
    account.receive(parent, hub, laptop, phone);
    later();
    await account.read(laptop, parent.timestamp);
    later();
    await account.read(hub, parent.timestamp);

    later();
    const reply = replyTo(parent);
    account.receive(reply, hub, phone);
    laptop.online = false;
    later();
    await account.read(phone, reply.timestamp);
    expect(account.badges(hub)).toEqual(CLEAR);

    // The laptop gets the receipt from the Hub before it has the message, and
    // sends it back with coverage of its own.
    laptop.online = true;
    phone.online = false;
    later();
    await account.replay(hub);
    later();
    await account.replay(laptop);
    expect(account.badges(hub)).toEqual(CLEAR);
  });

  it('keeps no boundary of an updated Hub whose receipt overtakes its coverage', async () => {
    const hub = account.add('hub', { sendsCoverage: true });
    const laptop = account.add('laptop', { sendsCoverage: true });
    const desktop = account.add('desktop', { sendsCoverage: true });
    const fast = createAuthor();

    const parent = mine.message();
    account.receive(parent, hub, laptop, desktop);
    later();
    await account.read(hub, parent.timestamp);
    later();
    await account.read(laptop, parent.timestamp);

    // The desktop reads a message whose sender's clock runs 30 s fast. Nothing
    // of the desktop has reached the Hub before.
    later();
    const early = fast.message({ timestamp: Date.now() + 30_000 });
    account.receive(early, hub, laptop, desktop);
    account.fate = (_from, _to, wire) =>
      wire.k === 'read_cov' ? 'hold' : 'deliver';
    await account.read(desktop, early.timestamp);
    account.fate = () => 'deliver';
    for (const deliver of account.held.splice(0)) deliver();

    // Nobody has read this one, though its timestamp is below the receipt's.
    vi.setSystemTime(Date.now() + 1_000);
    const reply = replyTo(parent);
    expect(reply.timestamp).toBeLessThan(early.timestamp);
    account.receive(reply, hub, laptop, desktop);
    expect(account.badges(hub)).toEqual({ unread: 1, replies: 1, mentions: 1 });
  });

  it('keeps no boundary of an updated Hub whose coverage is lost', async () => {
    const hub = account.add('hub', { sendsCoverage: true });
    const laptop = account.add('laptop', { sendsCoverage: true });
    const fast = createAuthor();

    const parent = mine.message();
    account.receive(parent, hub, laptop);
    later();
    await account.read(hub, parent.timestamp);
    later();
    await account.read(laptop, parent.timestamp);

    later();
    const early = fast.message({ timestamp: Date.now() + 30_000 });
    account.receive(early, hub, laptop);
    account.fate = (_from, _to, wire) =>
      wire.k === 'read_cov' ? 'hold' : 'deliver';
    await account.read(laptop, early.timestamp);
    account.fate = () => 'deliver';
    account.held.splice(0);

    vi.setSystemTime(Date.now() + 1_000);
    const reply = replyTo(parent);
    expect(reply.timestamp).toBeLessThan(early.timestamp);
    account.receive(reply, hub, laptop);
    expect(account.badges(hub)).toMatchObject({ replies: 1, mentions: 1 });
  });

  it('drops the boundary of a device once that device sends coverage', async () => {
    const hub = account.add('hub', { sendsCoverage: true });
    const phone = account.add('phone', { sendsCoverage: false });
    const fast = createAuthor();

    const parent = mine.message();
    account.receive(parent, hub, phone);
    later();
    await account.read(hub, parent.timestamp);
    later();
    const early = fast.message({ timestamp: Date.now() + 30_000 });
    account.receive(early, hub, phone);
    await account.read(phone, early.timestamp);
    expect(account.badges(hub)).toEqual(CLEAR);

    // The phone updates and reads the channel again.
    phone.sendsCoverage = true;
    vi.setSystemTime(Date.now() + 1_000);
    await account.read(phone, early.timestamp);
    const reply = replyTo(parent);
    expect(reply.timestamp).toBeLessThan(early.timestamp);
    account.receive(reply, hub, phone);
    expect(account.badges(hub)).toEqual({ unread: 1, replies: 1, mentions: 1 });
  });

  it.each(['lost on the way', 'missed while the Hub was off'])(
    'takes a receipt it only passes on for no read of its own, %s',
    async (how) => {
      const hub = account.add('hub', { sendsCoverage: true });
      const laptop = account.add('laptop', { sendsCoverage: true });
      const phone = account.add('phone', { sendsCoverage: false });

      const parent = mine.message();
      account.receive(parent, hub, laptop, phone);
      later();
      await account.read(hub, parent.timestamp);
      later();
      await account.read(laptop, parent.timestamp);

      // The laptop reads a message whose sender's clock runs 30 s fast. The Hub
      // gets that receipt from the phone, which has read nothing.
      later();
      const early = createAuthor().message({ timestamp: Date.now() + 30_000 });
      account.receive(early, hub, laptop, phone);
      if (how === 'lost on the way') {
        account.fate = (from, to, wire) =>
          from === laptop && to === hub && wire.k === 'read_sync'
            ? 'fail'
            : 'deliver';
        await account.read(laptop, early.timestamp);
        account.fate = () => 'deliver';
        await account.replay(phone);
      } else {
        hub.online = false;
        await account.read(laptop, early.timestamp);
        hub.online = true;
        await account.replay(phone);
        await account.replay(laptop);
      }

      // Nobody has read this one, though its timestamp is below the receipt's.
      vi.setSystemTime(Date.now() + 1_000);
      const reply = replyTo(parent);
      expect(reply.timestamp).toBeLessThan(early.timestamp);
      account.receive(reply, hub, laptop, phone);
      expect(account.badges(hub)).toEqual({
        unread: 1,
        replies: 1,
        mentions: 1,
      });
    }
  );

  it('takes a receipt of this Hub that it passes back for no read of its own', async () => {
    const hub = account.add('hub', { sendsCoverage: true });
    const phone = account.add('phone', { sendsCoverage: false });

    const parent = mine.message();
    account.receive(parent, hub, phone);
    later();
    await account.read(hub, parent.timestamp);

    later();
    const early = createAuthor().message({ timestamp: Date.now() + 30_000 });
    account.receive(early, hub, phone);
    await account.read(hub, early.timestamp);
    await account.replay(phone);

    vi.setSystemTime(Date.now() + 1_000);
    const reply = replyTo(parent);
    expect(reply.timestamp).toBeLessThan(early.timestamp);
    account.receive(reply, hub, phone);
    expect(account.badges(hub)).toEqual({ unread: 1, replies: 1, mentions: 1 });
  });

  it('takes an older receipt that it passes on for no read of its own either', async () => {
    const hub = account.add('hub', { sendsCoverage: true });
    const laptop = account.add('laptop', { sendsCoverage: true });
    const phone = account.add('phone', { sendsCoverage: false });

    const parent = mine.message();
    account.receive(parent, hub, laptop, phone);
    later();
    await account.read(hub, parent.timestamp);
    later();
    await account.read(laptop, parent.timestamp);

    // Sent now, delivered at the end, and read by nobody.
    later();
    const late = replyTo(parent);
    later();
    const first = createAuthor().message();
    account.receive(first, hub, laptop, phone);
    later();
    await account.read(laptop, first.timestamp);

    // The phone sleeps through the laptop's next read.
    phone.online = false;
    later();
    const second = createAuthor().message();
    account.receive(second, hub, laptop);
    later();
    await account.read(laptop, second.timestamp);
    phone.online = true;
    later();
    await account.replay(phone);

    account.receive(late, hub);
    expect(account.badges(hub)).toEqual({ unread: 1, replies: 1, mentions: 1 });
  });

  it('keeps its read when a receipt it passes on is described later', async () => {
    const hub = account.add('hub', { sendsCoverage: true });
    const laptop = account.add('laptop', { sendsCoverage: true });
    const phone = account.add('phone', { sendsCoverage: false });

    const parent = mine.message();
    account.receive(parent, hub, laptop, phone);
    later();
    await account.read(hub, parent.timestamp);
    later();
    await account.read(laptop, parent.timestamp);

    later();
    const reply = replyTo(parent);
    account.receive(reply, hub, phone);
    later();
    await account.read(phone, reply.timestamp);
    expect(account.badges(hub)).toEqual(CLEAR);

    // The laptop reads without the reply while the Hub is off. The phone tells
    // the Hub of that read first, the laptop with its coverage second.
    later();
    const other = createAuthor().message();
    account.receive(other, hub, laptop, phone);
    hub.online = false;
    later();
    await account.read(laptop, other.timestamp);
    hub.online = true;
    later();
    await account.replay(phone);
    await account.replay(laptop);
    expect(account.badges(hub)).toEqual(CLEAR);
  });

  it('keeps its read when the Hub that passed it on starts to send coverage', async () => {
    const SIDE = 'side';
    const hub = account.add('hub', { sendsCoverage: true });
    const laptop = account.add('laptop', { sendsCoverage: true });
    const phone = account.add('phone', { sendsCoverage: false });

    const parent = mine.message();
    const sideParent = mine.message({ channelId: SIDE });
    account.receive(parent, hub, phone);
    account.receive(sideParent, hub, laptop, phone);
    laptop.online = false;
    later();
    await account.read(hub, parent.timestamp);

    // The laptop is new and has no history of the channel. It passes the
    // phone's receipt on while the phone sleeps.
    later();
    const reply = replyTo(parent);
    account.receive(reply, hub, phone);
    laptop.online = true;
    hub.online = false;
    later();
    await account.read(phone, reply.timestamp);
    phone.online = false;
    hub.online = true;
    later();
    await account.replay(laptop);
    expect(account.badges(hub)).toEqual(CLEAR);

    later();
    await account.read(laptop, sideParent.timestamp, SIDE);
    phone.online = true;
    later();
    await account.replay(phone);
    expect(account.badges(hub)).toEqual(CLEAR);
  });

  it('keeps its read on the other Hub when the device updates', async () => {
    const hub = account.add('hub', { sendsCoverage: true });
    const laptop = account.add('laptop', { sendsCoverage: true });
    const phone = account.add('phone', { sendsCoverage: false });

    const parent = mine.message();
    account.receive(parent, hub, laptop, phone);
    later();
    await account.read(hub, parent.timestamp);
    later();
    await account.read(laptop, parent.timestamp);
    later();
    const reply = replyTo(parent);
    account.receive(reply, hub, laptop, phone);
    later();
    await account.read(phone, reply.timestamp);
    expect(account.badges(laptop)).toEqual(CLEAR);

    // The phone updates, with no record of the receipts it signed before, and
    // tells the Hub while the laptop is off. Then it sleeps, and the laptop hears
    // from the Hub, which was restarted.
    laptop.online = false;
    phone.sendsCoverage = true;
    vi.spyOn(
      (phone.manager as any).db,
      'isReadReceiptDescribed'
    ).mockReturnValue(false);
    (phone.manager as any).readSyncPeerAcks.clear();
    later();
    await account.replay(phone);
    expect(account.badges(hub)).toEqual(CLEAR);
    phone.online = false;
    laptop.online = true;
    (hub.manager as any).readSyncPeerAcks.clear();
    (hub.manager as any).sentReadCoverage.clear();
    later();
    await account.replay(hub);
    expect(account.badges(laptop)).toEqual(CLEAR);
  });

  it('is passed on next to a later read of the Hub itself', async () => {
    const hub = account.add('hub', { sendsCoverage: true });
    const laptop = account.add('laptop', { sendsCoverage: true });
    const phone = account.add('phone', { sendsCoverage: false });

    const parent = mine.message();
    account.receive(parent, hub, laptop, phone);
    later();
    await account.read(hub, parent.timestamp);
    later();
    await account.read(laptop, parent.timestamp);

    laptop.online = false;
    later();
    const reply = replyTo(parent);
    account.receive(reply, phone, laptop);
    later();
    await account.read(phone, reply.timestamp);
    // The Hub reads a newer message before the reply lands on it.
    later();
    const other = createAuthor().message();
    account.receive(other, hub, phone, laptop);
    later();
    await account.read(hub, other.timestamp);
    later();
    account.receive(reply, hub);
    expect(account.badges(hub)).toEqual(CLEAR);

    phone.online = false;
    laptop.online = true;
    later();
    await account.replay(hub);
    expect(account.badges(laptop)).toEqual(CLEAR);
  });

  it('honours its read next to a receipt that reads as far but covers less', async () => {
    const hub = account.add('hub', { sendsCoverage: true });
    const laptop = account.add('laptop', { sendsCoverage: true });
    const phone = account.add('phone', { sendsCoverage: false });

    const parent = mine.message();
    account.receive(parent, hub, laptop, phone);
    later();
    await account.read(hub, parent.timestamp);
    later();
    await account.read(laptop, parent.timestamp);

    // The phone has the reply, the Hub never gets it, the laptop does at the
    // end. The Hub's receipt is the later one and the one that is kept.
    later();
    const reply = replyTo(parent);
    account.receive(reply, phone);
    later();
    const newest = createAuthor().message();
    account.receive(newest, hub, laptop, phone);
    phone.online = false;
    later();
    await account.read(phone, newest.timestamp);
    later();
    await account.read(hub, newest.timestamp);
    account.receive(reply, laptop);
    expect(account.badges(laptop)).toEqual({
      unread: 1,
      replies: 1,
      mentions: 1,
    });

    const changes: Array<{ readStateChanged?: boolean }> = [];
    laptop.manager.on('summaryChanged', (change) => changes.push(change));
    phone.online = true;
    later();
    await account.replay(phone);
    expect(account.badges(laptop)).toEqual(CLEAR);
    expect(changes.some((change) => change.readStateChanged)).toBe(true);
  });

  it('honours its read of less than a fast-clocked message this Hub has read', async () => {
    const hub = account.add('hub', { sendsCoverage: true });
    const phone = account.add('phone', { sendsCoverage: false });

    const parent = mine.message();
    account.receive(parent, hub, phone);
    later();
    await account.read(hub, parent.timestamp);
    later();
    const early = createAuthor().message({ timestamp: Date.now() + 30_000 });
    account.receive(early, hub);
    await account.read(hub, early.timestamp);

    vi.setSystemTime(Date.now() + 1_000);
    const reply = replyTo(parent);
    account.receive(reply, hub, phone);
    expect(account.badges(hub)).toEqual({ unread: 1, replies: 1, mentions: 1 });
    vi.setSystemTime(Date.now() + 1_000);
    await account.read(phone, reply.timestamp);
    expect(account.badges(hub)).toEqual(CLEAR);
  });

  it('honours its read after a Hub without the message has passed it on', async () => {
    const hub = account.add('hub', { sendsCoverage: true });
    const laptop = account.add('laptop', { sendsCoverage: true });
    const phone = account.add('phone', { sendsCoverage: false });

    const parent = mine.message();
    account.receive(parent, hub, laptop, phone);
    later();
    await account.read(hub, parent.timestamp);
    later();
    await account.read(laptop, parent.timestamp);

    // The laptop has not heard of this read of the Hub either.
    later();
    const other = createAuthor().message();
    account.receive(other, hub);
    laptop.online = false;
    later();
    await account.read(hub, other.timestamp);

    later();
    const reply = replyTo(parent);
    account.receive(reply, laptop, phone);
    later();
    await account.read(phone, reply.timestamp);
    phone.online = false;
    laptop.online = true;
    later();
    await account.replay(hub);
    phone.online = true;
    later();
    await account.replay(phone);
    expect(account.badges(laptop)).toEqual(CLEAR);
  });

  it('reaches a Hub over two others', async () => {
    const hub = account.add('hub', { sendsCoverage: true });
    const laptop = account.add('laptop', { sendsCoverage: true });
    const desktop = account.add('desktop', { sendsCoverage: true });
    const phone = account.add('phone', { sendsCoverage: false });

    const parent = mine.message();
    account.receive(parent, hub, laptop, desktop, phone);
    for (const device of [hub, laptop, desktop]) {
      later();
      await account.read(device, parent.timestamp);
    }

    // The laptop's own read, which nobody has heard of either.
    later();
    const other = createAuthor().message();
    account.receive(other, laptop, desktop);
    hub.online = false;
    desktop.online = false;
    later();
    await account.read(laptop, other.timestamp);
    hub.online = true;

    later();
    const reply = replyTo(parent);
    account.receive(reply, hub, laptop, desktop, phone);
    laptop.online = false;
    later();
    await account.read(phone, reply.timestamp);
    phone.online = false;
    laptop.online = true;
    later();
    await account.replay(hub);
    hub.online = false;
    desktop.online = true;
    later();
    await account.replay(laptop);
    expect(account.badges(desktop)).toEqual(CLEAR);
  });

  it('keeps no boundary of a new Hub that passes a receipt on before it has the messages', async () => {
    const SIDE = 'side';
    const hub = account.add('hub', { sendsCoverage: true });
    const laptop = account.add('laptop', { sendsCoverage: true });
    const desktop = account.add('desktop', { sendsCoverage: true });

    const parent = mine.message();
    const sideParent = mine.message({ channelId: SIDE });
    account.receive(parent, hub, laptop, desktop);
    account.receive(sideParent, hub, laptop);
    desktop.online = false;
    later();
    await account.read(hub, sideParent.timestamp, SIDE);
    later();
    await account.read(laptop, sideParent.timestamp, SIDE);

    later();
    const early = createAuthor().message({
      channelId: SIDE,
      timestamp: Date.now() + 30_000,
    });
    account.receive(early, hub, laptop);
    desktop.online = true;
    hub.online = false;
    await account.read(laptop, early.timestamp, SIDE);
    laptop.online = false;
    hub.online = true;
    await account.replay(desktop);
    expect(account.badges(hub, SIDE)).toEqual(CLEAR);
    // What shows the Hub that the desktop sends coverage is another channel.
    await account.read(desktop, parent.timestamp);
    expect(account.badges(hub, SIDE)).toEqual({ ...CLEAR, unread: 1 });
    laptop.online = true;
    await account.replay(laptop);

    vi.setSystemTime(Date.now() + 1_000);
    const reply = replyTo(sideParent, { channelId: SIDE });
    account.receive(reply, hub, laptop);
    expect(account.badges(hub, SIDE)).toEqual({
      unread: 1,
      replies: 1,
      mentions: 1,
    });
  });

  it('takes a receipt of this Hub from before its update that is passed back for no read', async () => {
    const hub = account.add('hub', { sendsCoverage: true });
    const phone = account.add('phone', { sendsCoverage: false });

    const parent = mine.message();
    account.receive(parent, hub, phone);
    later();
    await account.read(hub, parent.timestamp);
    later();
    const early = createAuthor().message({ timestamp: Date.now() + 30_000 });
    account.receive(early, hub, phone);
    await account.read(hub, early.timestamp);

    // The phone passes on every receipt it holds when it starts.
    later(1_000);
    await account.restart(hub, () => dropReadReceiptTables(hub.dbPath));
    await account.restart(phone);
    await account.replay(phone);

    vi.setSystemTime(Date.now() + 1_000);
    const reply = replyTo(parent);
    expect(reply.timestamp).toBeLessThan(early.timestamp);
    account.receive(reply, hub, phone);
    expect(account.badges(hub)).toEqual({ unread: 1, replies: 1, mentions: 1 });
  });

  it('takes a receipt of another Hub from before the update that is passed on for no read', async () => {
    const hub = account.add('hub', { sendsCoverage: true });
    const laptop = account.add('laptop', { sendsCoverage: true });
    const phone = account.add('phone', { sendsCoverage: false });

    const parent = mine.message();
    account.receive(parent, hub, laptop, phone);
    later();
    await account.read(hub, parent.timestamp);
    later();
    await account.read(laptop, parent.timestamp);

    // Sent now, delivered at the end, and read by nobody.
    later();
    const late = replyTo(parent);
    later();
    const first = createAuthor().message();
    account.receive(first, hub, laptop, phone);
    later();
    await account.read(laptop, first.timestamp);

    later(1_000);
    await account.restart(hub, () => dropReadReceiptTables(hub.dbPath));
    await account.restart(phone);
    await account.replay(phone);

    account.receive(late, hub);
    expect(late.timestamp).toBeLessThan(first.timestamp);
    expect(account.badges(hub)).toEqual({ unread: 1, replies: 1, mentions: 1 });

    // A read of the phone itself still counts.
    later();
    await account.read(phone, first.timestamp);
    expect(account.badges(hub)).toEqual(CLEAR);
  });

  it('takes an older receipt from before the update, known by its coverage, for no read', async () => {
    const hub = account.add('hub', { sendsCoverage: true });
    const laptop = account.add('laptop', { sendsCoverage: true });
    const phone = account.add('phone', { sendsCoverage: false });

    const parent = mine.message();
    account.receive(parent, hub, laptop, phone);
    later();
    await account.read(hub, parent.timestamp);
    later();
    await account.read(laptop, parent.timestamp);

    later();
    const late = replyTo(parent);
    later();
    const first = createAuthor().message();
    account.receive(first, hub, laptop, phone);
    later();
    await account.read(laptop, first.timestamp);

    // The phone sleeps through the laptop's next read, which is the receipt
    // the Hub keeps, and through the Hub's update.
    phone.online = false;
    later();
    const second = createAuthor().message();
    account.receive(second, hub, laptop);
    later();
    await account.read(laptop, second.timestamp);
    later(1_000);
    await account.restart(hub, () => dropReadReceiptTables(hub.dbPath));
    phone.online = true;
    await account.restart(phone);
    await account.replay(phone);

    account.receive(late, hub);
    expect(account.badges(hub)).toEqual({ unread: 1, replies: 1, mentions: 1 });
  });

  it('ends a replay quietly when the Hub closes while it signs the coverage', async () => {
    const hub = account.add('hub', { sendsCoverage: true });
    const laptop = account.add('laptop', { sendsCoverage: true });

    const message = friend.message();
    account.receive(message, hub, laptop);
    later();
    await account.read(hub, message.timestamp);

    // A replay as after a start: no ACKs and no coverage known to be sent.
    (hub.manager as any).readSyncPeerAcks.clear();
    (hub.manager as any).sentReadCoverage.clear();
    refuseCallsAfterClose(hub);
    let signed!: () => void;
    hub.signing = new Promise<void>((resolve) => (signed = resolve));
    const signaturesBefore = hub.signatures;
    const replaying = (hub.manager as any).replayReadStatesToOwnDevices();
    await settle(4);
    expect(hub.signatures).toBeGreaterThan(signaturesBefore);
    hub.manager.close();
    signed();
    await expect(replaying).resolves.toBeUndefined();
  });
});

describe('known read receipts', () => {
  const DAY = 24 * 60 * 60_000;

  it('forgets a receipt 30 days before the newest, but not how far one read', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rchat-read-receipts-'));
    const db = new ReticulumChatDatabase(path.join(root, 'reticulum-chat.db'));
    const now = Date.now();
    const described = (signedAt: number) =>
      db.isReadReceiptDescribed(GROUP_ID, CHANNEL_ID, 'Qme', signedAt);
    const describe = (signedAt: number) =>
      db.recordDescribedReadReceipt(GROUP_ID, CHANNEL_ID, 'Qme', signedAt);
    const read = (signedAt: number, upToTimestamp: number) =>
      db.applyReadReceiptWithoutCoverage(
        GROUP_ID,
        CHANNEL_ID,
        upToTimestamp,
        'Qme',
        signedAt,
        'phone'
      );
    const readUpTo = () =>
      db.getReadReceiptTimestamp(GROUP_ID, CHANNEL_ID, 'Qme');
    try {
      describe(now - 40 * DAY);
      describe(now - 20 * DAY);
      expect(described(now - 40 * DAY)).toBe(true);
      describe(now);
      expect(described(now - 40 * DAY)).toBe(false);
      expect(described(now - 20 * DAY)).toBe(true);

      // The old one read further than the new one.
      expect(read(now - 40 * DAY, 5_000)).toBe(true);
      expect(read(now - 1, 4_000)).toBe(true);
      describe(now + 1);
      expect(readUpTo()).toBe(5_000);
      // Now it doesn't, so it goes: the read that replaced it being described
      // leaves the other one.
      expect(read(now + 2, 6_000)).toBe(true);
      describe(now + 2);
      expect(readUpTo()).toBe(4_000);
    } finally {
      db.close();
      fs.rmSync(root, { recursive: true });
    }
  });

  it('takes the receipts a database had before for described, once', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rchat-read-receipts-'));
    const dbPath = path.join(root, 'reticulum-chat.db');
    let db = new ReticulumChatDatabase(dbPath);
    const keep = (signedAt: number, channelId?: string) =>
      db.upsertDeviceReadState({
        ownerAddress: 'Qme',
        scopeType: 'group',
        scopeId: `${GROUP_ID}:${channelId ?? CHANNEL_ID}`,
        groupId: GROUP_ID,
        channelId,
        upToTimestamp: signedAt - 1_000,
        signedAt,
        authorPublicKey: 'key',
        signature: 'signature',
      });
    const described = (signedAt: number, channelId = CHANNEL_ID) =>
      db.isReadReceiptDescribed(GROUP_ID, channelId, 'Qme', signedAt);
    try {
      // The receipts kept for each channel, one stored without its channel,
      // and coverage that names an older receipt.
      keep(5_000);
      keep(6_000, 'side');
      db.applyRemoteAuthorReadCoverage(
        GROUP_ID,
        CHANNEL_ID,
        [
          {
            authorAddress: 'Qauthor',
            authorStreamId: 'a'.repeat(32),
            coveredSeq: 1,
          },
        ],
        'Qme',
        4_000
      );
      db.close();
      dropReadReceiptTables(dbPath);
      db = new ReticulumChatDatabase(dbPath);
      expect(described(5_000)).toBe(true);
      expect(described(6_000, 'side')).toBe(true);
      expect(described(4_000)).toBe(true);

      // Later receipts are described by what happens to them, not by a start.
      keep(7_000);
      db.close();
      db = new ReticulumChatDatabase(dbPath);
      expect(described(7_000)).toBe(false);
    } finally {
      db.close();
      fs.rmSync(root, { recursive: true });
    }
  });
});
