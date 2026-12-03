/**
 * The channel heads every Hub compares (the group digest's channelHeadsHash,
 * then each channel's `hash` in state heads pages), as main's thread builds
 * them when a heads request or page comes while the heads cache is cold. They
 * must be the digest worker's: the newest 25 members' events of each channel.
 * In a plain group that is what 3.0.x and GO hash
 * (`computeWindowHash(getRecentEvents(groupId, 25, channelId))`), and an
 * admin's Hub gives the same heads as a member's.
 */

import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import nacl from 'tweetnacl';
import {
  buildReticulumChatSignedFields,
  hashReticulumChatPayload,
  ReticulumChatManager,
  type ReticulumChatEvent,
} from './reticulum-chat';
import {
  base58Encode,
  canonicalizeForSigning,
  deriveAddressFromPublicKey,
} from './presence';
import { sealPayload } from './reticulum-e2e';

const GROUP_ID = 5419;
const SHARED_STREAM = 'd'.repeat(32);
const ADMIN_STREAM = 'a'.repeat(32);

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
    fs.mkdtempSync(path.join(os.tmpdir(), 'rchat-channel-heads-')),
    'reticulum-chat.db'
  );
}

function identity() {
  const kp = nacl.sign.keyPair();
  const publicKey = base58Encode(kp.publicKey);
  return {
    address: deriveAddressFromPublicKey(publicKey),
    publicKey,
    secretKey: kp.secretKey,
  };
}

type Identity = ReturnType<typeof identity>;

function key(fill: number): Uint8Array {
  const bytes = new Uint8Array(32).fill(fill);
  bytes[0] = 1;
  return bytes;
}

const GROUP_KEY = key(7);
const ADMIN_KEY = key(8);

function signMessage(
  author: Identity,
  input: {
    eventId: string;
    authorStreamId: string;
    authorSeq: number;
    timestamp: number;
    scope?: 'g' | 'a';
  }
): ReticulumChatEvent {
  const plaintext = JSON.stringify({
    messageText: `<p>${input.eventId}</p>`,
    version: 3,
  });
  const encryptedPayload = input.scope
    ? sealPayload({
        plaintext,
        scope: input.scope,
        key: input.scope === 'a' ? ADMIN_KEY : GROUP_KEY,
        keyNumber: 1,
        info: {
          groupId: GROUP_ID,
          channelId: 'general',
          eventId: input.eventId,
          authorAddress: author.address,
          eventType: 'message',
        },
      })
    : plaintext;
  const event: ReticulumChatEvent = {
    eventId: input.eventId,
    groupId: GROUP_ID,
    channelId: 'general',
    authorAddress: author.address,
    authorPublicKey: author.publicKey,
    authorStreamId: input.authorStreamId,
    authorSeq: input.authorSeq,
    timestamp: input.timestamp,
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

function hub(who: Identity, admin: Identity, isAdmin: boolean) {
  const manager = new ReticulumChatManager({
    dbPath: tempDbPath(),
    validateGroupMember: async () => true,
    validateGroupAdmin: async (_groupId: number, address: string) =>
      address === admin.address,
  });
  managers.push(manager);
  manager.setLocalDmAddresses([who.address]);
  manager.setLocalGroupMemberships([
    { groupId: GROUP_ID, isAdmin, localAddress: who.address } as any,
  ]);
  return { manager, db: (manager as any).db };
}

/** Main's heads, built afresh, as after any stored event. */
function generalHead(manager: ReticulumChatManager) {
  (manager as any).stateHeadsCache.delete(GROUP_ID);
  const heads = (manager as any).getStateHeadsCache(GROUP_ID);
  const general = heads.channelHeads.find(
    (head: { channelId: string }) => head.channelId === 'general'
  );
  return { channelHash: heads.channelHash as string, general };
}

function storeMembersMessages(
  dbs: Array<{
    insertEvent: (event: ReticulumChatEvent, own: boolean) => boolean;
  }>,
  author: Identity,
  count: number,
  t0: number,
  scope?: 'g'
): void {
  for (let i = 1; i <= count; i += 1) {
    const event = signMessage(author, {
      eventId: `members-${String(i).padStart(3, '0')}`,
      authorStreamId: SHARED_STREAM,
      authorSeq: i,
      timestamp: t0 + i * 1_000,
      scope,
    });
    for (const db of dbs) expect(db.insertEvent(event, false)).toBe(true);
  }
}

describe("main's channel heads", () => {
  it('in a plain group, hash the newest 25 events, as 3.0.x and GO hash them', () => {
    const author = identity();
    const member = identity();
    const { manager, db } = hub(member, author, false);
    storeMembersMessages([db], author, 40, Date.now() - 10 * 60_000);
    const olderHubHash = db.computeWindowHash(
      db.getRecentEvents(GROUP_ID, 25, 'general')
    );
    const { general } = generalHead(manager);
    expect(general?.hash).toBe(olderHubHash);
    expect(general?.latest?.eventId).toBe('members-040');
  });

  it("are the same on an admin's Hub and a member's once admins wrote an admins-only message", () => {
    const admin = identity();
    const author = identity();
    const member = identity();
    const onAdmin = hub(admin, admin, true);
    const onMember = hub(member, admin, false);
    const t0 = Date.now() - 20 * 60_000;
    storeMembersMessages([onAdmin.db, onMember.db], author, 210, t0, 'g');
    // An admins-only message on the admin's own admin stream: only admins'
    // Hubs hold it.
    const adminsOnly = signMessage(admin, {
      eventId: 'admins-only-1',
      authorStreamId: ADMIN_STREAM,
      authorSeq: 1,
      timestamp: t0 + 211 * 1_000,
      scope: 'a',
    });
    expect(onAdmin.db.insertEvent(adminsOnly, true)).toBe(true);

    const adminHead = generalHead(onAdmin.manager);
    const memberHead = generalHead(onMember.manager);
    expect(adminHead.general?.latest).toEqual(memberHead.general?.latest);
    expect(adminHead.general?.latest?.eventId).toBe('members-210');
    expect(adminHead.general?.hash).toBe(memberHead.general?.hash);
    expect(adminHead.channelHash).toBe(memberHead.channelHash);
  });

  it("don't change on an admin's Hub when admins write an admins-only message", () => {
    const admin = identity();
    const author = identity();
    const onAdmin = hub(admin, admin, true);
    const t0 = Date.now() - 20 * 60_000;
    storeMembersMessages([onAdmin.db], author, 210, t0, 'g');
    const before = generalHead(onAdmin.manager);
    const adminsOnly = signMessage(admin, {
      eventId: 'admins-only-2',
      authorStreamId: ADMIN_STREAM,
      authorSeq: 1,
      timestamp: t0 + 211 * 1_000,
      scope: 'a',
    });
    expect(onAdmin.db.insertEvent(adminsOnly, true)).toBe(true);
    const after = generalHead(onAdmin.manager);
    expect(after.general).toEqual(before.general);
    expect(after.channelHash).toBe(before.channelHash);
  });
});
