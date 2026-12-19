import { describe, expect, it } from 'vitest';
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
import { ReticulumChatDatabase } from './reticulum-chat-db';
import { sealPayload } from './reticulum-e2e';

const GROUP_ID = 5150;

function tempDbPath(): string {
  return path.join(
    fs.mkdtempSync(path.join(os.tmpdir(), 'reticulum-chat-e2e-admin-only-')),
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

function groupKey(fill: number): Uint8Array {
  const bytes = new Uint8Array(32).fill(fill);
  bytes[0] = 1;
  return bytes;
}

const GROUP_KEY = groupKey(9);
const ADMIN_KEY = groupKey(7);

function signGroupEvent(
  author: Identity,
  fields: {
    eventId: string;
    channelId?: string;
    eventType: ReticulumChatEvent['eventType'];
    timestamp: number;
    authorSeq: number;
    /** Default: the author's admin stream for admins-only events, else its shared one. */
    authorStreamId?: string;
    settings: Record<string, unknown>;
    targetEventId?: string;
    seal?: {
      scope: 'g' | 'a';
      key: Uint8Array;
      keyNumber: number;
    };
  }
): ReticulumChatEvent {
  const channelId = fields.channelId ?? 'general';
  const plaintext = JSON.stringify(fields.settings);
  const seal = fields.seal ?? null;
  const encryptedPayload = seal
    ? sealPayload({
        plaintext,
        scope: seal.scope,
        key: seal.key,
        keyNumber: seal.keyNumber,
        expiryDurationMs: 0,
        info: {
          groupId: GROUP_ID,
          channelId,
          eventId: fields.eventId,
          authorAddress: author.address,
          eventType: fields.eventType,
        },
      })
    : plaintext;
  const event: ReticulumChatEvent = {
    eventId: fields.eventId,
    groupId: GROUP_ID,
    channelId,
    authorAddress: author.address,
    authorPublicKey: author.publicKey,
    authorStreamId:
      fields.authorStreamId ??
      (seal?.scope === 'a' ? 'a'.repeat(32) : 'e'.repeat(32)),
    authorSeq: fields.authorSeq,
    timestamp: fields.timestamp,
    eventType: fields.eventType,
    ...(fields.targetEventId ? { targetEventId: fields.targetEventId } : {}),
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

function testSigner(signer: Identity) {
  return async (fields: Record<string, unknown>) => {
    const full = {
      ...fields,
      authorAddress: signer.address,
      authorPublicKey: signer.publicKey,
    };
    return {
      authorAddress: signer.address,
      authorPublicKey: signer.publicKey,
      signature: base58Encode(
        nacl.sign.detached(
          new Uint8Array(canonicalizeForSigning(full)),
          signer.secretKey
        )
      ),
    };
  };
}

function adminManagerWithIdentity(
  keys: Array<{ scope: 'g' | 'a'; keyNumber: number; key: Uint8Array }>
) {
  const local = identity();
  const manager = new ReticulumChatManager({
    dbPath: tempDbPath(),
    signLocalFields: testSigner(local) as any,
    validateGroupMember: async () => true,
    validateGroupAdmin: async () => true,
  });
  manager.setLocalDmAddresses([local.address]);
  manager.setLocalGroupMemberships([
    { groupId: GROUP_ID, isAdmin: true, localAddress: local.address } as any,
  ]);
  expect(
    manager.setE2eKeys({
      group: keys.map((item) => ({ groupId: GROUP_ID, ...item })),
    }).ok
  ).toBe(true);
  return { manager, local };
}

async function project(
  manager: ReticulumChatManager,
  event: ReticulumChatEvent
) {
  expect((manager as any).acceptEvent(event, false)).toBe(true);
  return (manager as any).tryApplyPublicChannelMetadata(event);
}

// Admins-only by an envelope's scope: Hub's window is told so, and main never
// publishes an event sealed with the group key there (every member could read
// it). The flag lives in a table this test database doesn't keep: it is set
// through the database's own check here, and on real SQLite in the scenarios.
describe('a channel admins-only by an envelope', () => {
  it('reads as admins-only and takes only admins-only events', async () => {
    const { manager, local } = adminManagerWithIdentity([
      { scope: 'g', keyNumber: 1, key: GROUP_KEY },
      { scope: 'a', keyNumber: 1, key: ADMIN_KEY },
    ]);
    const m = manager as any;
    const db = m.db as ReticulumChatDatabase;
    const t0 = Date.now() - 60_000;
    expect(
      await project(
        manager,
        signGroupEvent(local, {
          eventId: 'ao-create',
          channelId: 'ch-z',
          eventType: 'channel_create',
          timestamp: t0,
          authorSeq: 1,
          settings: {
            channelId: 'ch-z',
            name: 'Team room',
            position: 2,
            readMode: 'members',
            writeMode: 'members',
          },
        })
      )
    ).not.toBe('deferred');
    // Another version's write left the row at members.
    expect(db.getChannel(GROUP_ID, 'ch-z')?.readMode).toBe('members');
    const flagged = (groupId: number, channelId: string) =>
      groupId === GROUP_ID && channelId === 'ch-z';
    db.isE2eChannelAdminOnly = flagged;
    expect(
      manager
        .getChannels(GROUP_ID, true)
        .find((item) => item.channelId === 'ch-z')?.readMode
    ).toBe('admins');
    expect(
      manager
        .getChannelMetadataBundle(GROUP_ID, true)
        .channels.find((item) => item.channelId === 'ch-z')?.readMode
    ).toBe('admins');

    // This Hub's own admins-only events go on its admin stream.
    const adminStream = db.reserveAuthorSequence(GROUP_ID, local.address, 'a');
    db.releaseAuthorSequence(
      GROUP_ID,
      local.address,
      adminStream.authorStreamId,
      adminStream.authorSeq
    );
    const message = (
      eventId: string,
      authorSeq: number,
      seal: { scope: 'g' | 'a'; key: Uint8Array } | null,
      eventType: ReticulumChatEvent['eventType'] = 'message'
    ) =>
      signGroupEvent(local, {
        eventId,
        channelId: 'ch-z',
        eventType,
        timestamp: Date.now(),
        authorSeq: seal?.scope === 'a' ? adminStream.authorSeq : authorSeq,
        ...(seal?.scope === 'a'
          ? { authorStreamId: adminStream.authorStreamId }
          : {}),
        settings:
          eventType === 'message'
            ? { messageText: 'board talk' }
            : { channelId: 'ch-z', name: 'Team room', readMode: 'members' },
        ...(seal ? { seal: { ...seal, keyNumber: 1 } } : {}),
      });
    const refusedG = await manager.publishEvent(
      message('ao-g-msg', 2, { scope: 'g', key: GROUP_KEY })
    );
    expect(refusedG.ok).toBe(false);
    // A code the window turns into its own words, never why.
    expect(refusedG.error).toBe('channel_admins_only');
    expect(db.hasEvent('ao-g-msg')).toBe(false);
    const sentA = await manager.publishEvent(
      message('ao-a-msg', 3, { scope: 'a', key: ADMIN_KEY })
    );
    expect(String(sentA.error ?? '')).not.toMatch(/channel_admins_only/);
    expect(sentA.ok).toBe(true);
    // Settings may open it to members again.
    const reopened = await manager.publishEvent(
      message('ao-g-open', 4, { scope: 'g', key: GROUP_KEY }, 'channel_update')
    );
    expect(String(reopened.error ?? '')).not.toMatch(/channel_admins_only/);
    expect(reopened.ok).toBe(true);
    manager.close();
  });

  it('refuses a plain event there too, whatever its type', async () => {
    const { manager, local } = adminManagerWithIdentity([
      { scope: 'g', keyNumber: 1, key: GROUP_KEY },
      { scope: 'a', keyNumber: 1, key: ADMIN_KEY },
    ]);
    const m = manager as any;
    const db = m.db as ReticulumChatDatabase;
    expect(
      await project(
        manager,
        signGroupEvent(local, {
          eventId: 'ao-plain-create',
          channelId: 'ch-z',
          eventType: 'channel_create',
          timestamp: Date.now() - 60_000,
          authorSeq: 1,
          settings: {
            channelId: 'ch-z',
            name: 'Team room',
            position: 2,
            readMode: 'members',
            writeMode: 'members',
          },
        })
      )
    ).not.toBe('deferred');
    db.isE2eChannelAdminOnly = (groupId: number, channelId: string) =>
      groupId === GROUP_ID && channelId === 'ch-z';
    // A Hub whose record read is stale (switch off) decides plain for an
    // admins-only channel's message: main never lets it out readable.
    let seq = 2;
    for (const eventType of [
      'message',
      'edit',
      'delete',
      'reaction_add',
      'reaction_remove',
    ] as const) {
      const eventId = `ao-plain-${eventType}`;
      const refused = await manager.publishEvent(
        signGroupEvent(local, {
          eventId,
          channelId: 'ch-z',
          eventType,
          timestamp: Date.now(),
          authorSeq: seq++,
          settings: { messageText: 'board talk' },
          ...(eventType === 'message' ? {} : { targetEventId: 'ao-a-root' }),
        })
      );
      expect(refused.ok, eventType).toBe(false);
      expect(refused.error, eventType).toBe('channel_admins_only');
      expect(db.hasEvent(eventId), eventType).toBe(false);
    }
    // Plain settings may still open it to members again (as an older
    // admin's Hub would), and a channel without the flag takes plain.
    const reopened = await manager.publishEvent(
      signGroupEvent(local, {
        eventId: 'ao-plain-open',
        channelId: 'ch-z',
        eventType: 'channel_update',
        timestamp: Date.now(),
        authorSeq: seq++,
        settings: { channelId: 'ch-z', name: 'Team room', readMode: 'members' },
      })
    );
    expect(String(reopened.error ?? '')).not.toMatch(/channel_admins_only/);
    db.isE2eChannelAdminOnly = () => false;
    const plainElsewhere = await manager.publishEvent(
      signGroupEvent(local, {
        eventId: 'ao-plain-unflagged',
        channelId: 'ch-z',
        eventType: 'message',
        timestamp: Date.now(),
        authorSeq: seq++,
        settings: { messageText: 'hello' },
      })
    );
    expect(String(plainElsewhere.error ?? '')).not.toMatch(
      /channel_admins_only/
    );
    expect(plainElsewhere.ok).toBe(true);
    manager.close();
  });
});
