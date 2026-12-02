import { describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import nacl from 'tweetnacl';
import {
  buildReticulumChatSignedFields,
  hashReticulumChatPayload,
  metadataSnapshotHasConsistentRevisions,
  ReticulumChatManager,
  selectV3SnapshotEntities,
  type ReticulumChatEvent,
} from './reticulum-chat';
import {
  base58Encode,
  canonicalizeForSigning,
  deriveAddressFromPublicKey,
} from './presence';
import {
  hashReticulumChatMetadataEntityState,
  ReticulumChatDatabase,
  sealedMetadataEntityStateHash,
  type ReticulumChatMetadataEntityRevision,
  type ReticulumGroupCategory,
  type ReticulumGroupChannel,
} from './reticulum-chat-db';
import { sealPayload } from './reticulum-e2e';

// v3 metadata snapshots carry channel and category settings in the clear:
// what a Hub builds must leave out every entity whose settings came from an
// envelope (docs/qchat-encryption.md, "Snapshots").

const GROUP_ID = 5150;

function tempDbPath(): string {
  return path.join(
    fs.mkdtempSync(path.join(os.tmpdir(), 'reticulum-chat-e2e-snapshot-')),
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
const GROUP_KEY_2 = groupKey(5);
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
    sealed?: boolean;
    seal?: {
      scope: 'g' | 'a';
      key: Uint8Array;
      keyNumber: number;
      expiryDurationMs?: number;
    };
  }
): ReticulumChatEvent {
  const channelId = fields.channelId ?? 'general';
  const plaintext = JSON.stringify(fields.settings);
  const seal =
    fields.seal ??
    (fields.sealed
      ? { scope: 'g' as const, key: GROUP_KEY, keyNumber: 1 }
      : null);
  const encryptedPayload = seal
    ? sealPayload({
        plaintext,
        scope: seal.scope,
        key: seal.key,
        keyNumber: seal.keyNumber,
        expiryDurationMs: seal.expiryDurationMs ?? 0,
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

function adminManager(
  keys: Array<{ scope: 'g' | 'a'; keyNumber: number; key: Uint8Array }> = [
    { scope: 'g', keyNumber: 1, key: GROUP_KEY },
  ]
) {
  return adminManagerWithIdentity(keys).manager;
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

function channel(
  channelId: string,
  extra: Partial<ReticulumGroupChannel> = {}
): ReticulumGroupChannel {
  return {
    groupId: GROUP_ID,
    channelId,
    name: channelId,
    position: 2,
    archived: false,
    writeMode: 'members',
    readMode: 'members',
    writeModeUpdatedAt: 1,
    createdBy: 'Qadmin',
    createdAt: 1,
    updatedAt: 1,
    ...extra,
  };
}

function category(categoryId: string): ReticulumGroupCategory {
  return {
    groupId: GROUP_ID,
    categoryId,
    name: categoryId.slice(4),
    position: 1,
    createdBy: 'Qadmin',
    createdAt: 1,
    updatedAt: 1,
  };
}

function revisionOf(
  entity: ReticulumGroupChannel | ReticulumGroupCategory,
  eventId: string
): ReticulumChatMetadataEntityRevision {
  const isChannel = 'channelId' in entity;
  const entityId = isChannel
    ? (entity as ReticulumGroupChannel).channelId
    : (entity as ReticulumGroupCategory).categoryId;
  return {
    entityType: isChannel ? 'channel' : 'category',
    entityId,
    eventId,
    eventType: isChannel ? 'channel_update' : 'category_update',
    timestamp: 1,
    deleted: false,
    stateHash: hashReticulumChatMetadataEntityState(
      isChannel ? 'channel' : 'category',
      entityId,
      entity
    ),
  };
}

function snapshotOf(parts: {
  channels: ReticulumGroupChannel[];
  categories: ReticulumGroupCategory[];
  revisions: ReticulumChatMetadataEntityRevision[];
}) {
  return {
    groupId: GROUP_ID,
    snapshotId: 'snap',
    scope: 'full' as const,
    parentSnapshotHash: '',
    version: 1,
    createdAt: 1,
    latestEventId: '',
    latestFeedTimestamp: 0,
    snapshotHash: '',
    adminAddress: '',
    adminPublicKey: '',
    signature: '',
    ...parts,
  };
}

describe('v3 snapshots: what an updated Hub leaves out', () => {
  it('leaves out a channel whose settings were sealed, with its revision', () => {
    const plain = channel('ch-plain');
    const sealed = channel('ch-sealed', { name: 'Secret' });
    const general = channel('general', { position: 0 });
    const result = selectV3SnapshotEntities({
      channels: [general, plain, sealed],
      categories: [],
      revisions: [revisionOf(plain, 'p1'), revisionOf(sealed, 's1')],
      isSealed: (revision) => revision.eventId === 's1',
    });
    expect(result.channels.map((item) => item.channelId)).toEqual([
      'general',
      'ch-plain',
    ]);
    expect(result.revisions.map((item) => item.entityId)).toEqual(['ch-plain']);
  });

  it('takes the channels filed under a category it leaves out along', () => {
    const secretCategory = category('cat-secret');
    const openCategory = category('cat-open');
    const filed = channel('ch-filed', { categoryId: 'cat-secret' });
    const other = channel('ch-other', { categoryId: 'cat-open' });
    const result = selectV3SnapshotEntities({
      channels: [filed, other],
      categories: [secretCategory, openCategory],
      revisions: [
        revisionOf(secretCategory, 'c1'),
        revisionOf(openCategory, 'c2'),
        revisionOf(filed, 'f1'),
        revisionOf(other, 'o1'),
      ],
      isSealed: (revision) => revision.eventId === 'c1',
    });
    expect(result.categories.map((item) => item.categoryId)).toEqual([
      'cat-open',
    ]);
    expect(result.channels.map((item) => item.channelId)).toEqual(['ch-other']);
    expect(result.revisions.map((item) => item.entityId).sort()).toEqual([
      'cat-open',
      'ch-other',
    ]);
    expect(metadataSnapshotHasConsistentRevisions(snapshotOf(result))).toBe(
      true
    );
  });

  it('leaves out a built-in channel whose settings were sealed, and keeps one never changed', () => {
    const general = channel('general', {
      position: 0,
      description: 'Secret description',
    });
    const land = channel('qortal-land', { position: 1 });
    const result = selectV3SnapshotEntities({
      channels: [general, land],
      categories: [],
      revisions: [revisionOf(general, 'g1')],
      isSealed: (revision) => revision.eventId === 'g1',
    });
    expect(result.channels.map((item) => item.channelId)).toEqual([
      'qortal-land',
    ]);
    expect(result.revisions).toEqual([]);
  });
});

describe('v3 snapshots: sealed settings are remembered', () => {
  it('records the channels and categories whose settings came from an envelope', async () => {
    const manager = adminManager();
    const admin = identity();
    const now = Date.now();
    await project(
      manager,
      signGroupEvent(admin, {
        eventId: 'mark-plain-create',
        channelId: 'ch-plain',
        eventType: 'channel_create',
        timestamp: now - 5_000,
        authorSeq: 1,
        settings: { channelId: 'ch-plain', name: 'Plain' },
      })
    );
    await project(
      manager,
      signGroupEvent(admin, {
        eventId: 'mark-sealed-create',
        channelId: 'ch-sealed',
        eventType: 'channel_create',
        timestamp: now - 4_000,
        authorSeq: 2,
        settings: { channelId: 'ch-sealed', name: 'Sealed' },
        sealed: true,
      })
    );
    await project(
      manager,
      signGroupEvent(admin, {
        eventId: 'mark-sealed-category',
        eventType: 'category_create',
        timestamp: now - 3_000,
        authorSeq: 3,
        settings: { categoryId: 'cat-sealed', name: 'Sealed', position: 1 },
        sealed: true,
      })
    );
    await project(
      manager,
      signGroupEvent(admin, {
        eventId: 'mark-plain-category',
        eventType: 'category_create',
        timestamp: now - 2_000,
        authorSeq: 4,
        settings: { categoryId: 'cat-plain', name: 'Plain', position: 2 },
      })
    );
    const db = (manager as any).db as ReticulumChatDatabase;
    expect(db.getChannel(GROUP_ID, 'ch-sealed')?.name).toBe('Sealed');
    expect(db.getCategory(GROUP_ID, 'cat-sealed')?.name).toBe('Sealed');
    expect([...db.getE2eSealedMetadataKeys(GROUP_ID)].sort()).toEqual([
      'category:cat-sealed',
      'channel:ch-sealed',
    ]);
    manager.close();
  });

  it('builds a valid snapshot without any sealed settings, also after the sealed events are gone', async () => {
    const manager = adminManager();
    const admin = identity();
    const now = Date.now() - 60_000;
    let seq = 0;
    const event = (
      eventId: string,
      eventType: ReticulumChatEvent['eventType'],
      settings: Record<string, unknown>,
      options: { channelId?: string; sealed?: boolean } = {}
    ) =>
      signGroupEvent(admin, {
        eventId,
        eventType,
        settings,
        timestamp: now + ++seq * 1_000,
        authorSeq: seq,
        ...options,
      });
    const events = [
      // A plain channel: stays.
      event(
        'snap-plain',
        'channel_create',
        { channelId: 'ch-plain', name: 'Plain', position: 2 },
        { channelId: 'ch-plain' }
      ),
      // General described in a sealed update.
      event(
        'snap-general',
        'channel_update',
        { channelId: 'general', description: 'Secret general text' },
        { channelId: 'general', sealed: true }
      ),
      // Renamed in a sealed update, then reordered plain (an older admin's
      // Hub can't seal): the head is plain, the name isn't.
      event(
        'snap-renamed-create',
        'channel_create',
        { channelId: 'ch-renamed', name: 'Old', position: 3 },
        { channelId: 'ch-renamed' }
      ),
      event(
        'snap-renamed-update',
        'channel_update',
        { channelId: 'ch-renamed', name: 'Secret new name' },
        { channelId: 'ch-renamed', sealed: true }
      ),
      event(
        'snap-renamed-reorder',
        'channel_reorder',
        { channelId: 'ch-renamed', position: 4 },
        { channelId: 'ch-renamed' }
      ),
      // Created sealed; its event is later evicted from the cache.
      event(
        'snap-gone',
        'channel_create',
        { channelId: 'ch-gone', name: 'Secret gone name', position: 5 },
        { channelId: 'ch-gone', sealed: true }
      ),
      // A category renamed in a sealed update, holding a plain channel.
      event('snap-cat-create', 'category_create', {
        categoryId: 'cat-team',
        name: 'Team',
        position: 1,
      }),
      event(
        'snap-cat-update',
        'category_update',
        {
          categoryId: 'cat-team',
          name: 'Secret category',
          position: 1,
        },
        { sealed: true }
      ),
      event(
        'snap-filed',
        'channel_create',
        {
          channelId: 'ch-filed',
          name: 'Filed',
          position: 6,
          categoryId: 'cat-team',
        },
        { channelId: 'ch-filed' }
      ),
    ];
    for (const item of events) {
      expect(await project(manager, item)).not.toBe('deferred');
    }
    const db = (manager as any).db;
    expect(db.getChannel(GROUP_ID, 'ch-renamed')).toMatchObject({
      name: 'Secret new name',
      position: 4,
    });
    expect(db.getChannel(GROUP_ID, 'general')?.description).toBe(
      'Secret general text'
    );
    expect(db.getCategory(GROUP_ID, 'cat-team')?.name).toBe('Secret category');
    db.deleteCachedEvent('snap-gone');
    expect(db.getEvent('snap-gone')).toBeNull();
    expect(db.getChannel(GROUP_ID, 'ch-gone')?.name).toBe('Secret gone name');

    db.hasRemoteChannelMetadataEvents = () => false;
    const snapshot = await (manager as any).buildLocalMetadataSnapshot(
      GROUP_ID
    );
    // Null would mean it didn't pass its own verification.
    expect(snapshot).toBeTruthy();
    expect(metadataSnapshotHasConsistentRevisions(snapshot)).toBe(true);
    expect(
      snapshot.channels.map((item: ReticulumGroupChannel) => item.channelId)
    ).toEqual(expect.arrayContaining(['ch-plain', 'qortal-land']));
    const ids = [
      ...snapshot.channels.map((item: ReticulumGroupChannel) => item.channelId),
      ...snapshot.categories.map(
        (item: ReticulumGroupCategory) => item.categoryId
      ),
      ...snapshot.revisions.map(
        (item: ReticulumChatMetadataEntityRevision) => item.entityId
      ),
    ];
    for (const id of [
      'general',
      'ch-renamed',
      'ch-gone',
      'cat-team',
      'ch-filed',
    ]) {
      expect(ids).not.toContain(id);
    }
    expect(JSON.stringify(snapshot)).not.toMatch(/Secret/);
    manager.close();
  });
});

// An older Hub (3.0.x) applies a sealed settings change as one that keeps the
// old settings, and its own later plain reorder, archive or restore carries
// those on. Its snapshots then name a plain head with the old settings, or the
// sealed head itself: neither may replace what this Hub opened.
describe('v3 snapshots never replace settings that came from an envelope', () => {
  async function renamedChannel(options: { reorder: boolean }) {
    const manager = adminManager();
    const admin = identity();
    const olderAdmin = identity();
    const t0 = Date.now() - 60_000;
    const create = signGroupEvent(admin, {
      eventId: 'old-create',
      channelId: 'ch-y',
      eventType: 'channel_create',
      timestamp: t0,
      authorSeq: 1,
      settings: { channelId: 'ch-y', name: 'Old name', position: 3 },
    });
    const rename = signGroupEvent(admin, {
      eventId: 'sealed-rename',
      channelId: 'ch-y',
      eventType: 'channel_update',
      timestamp: t0 + 1_000,
      authorSeq: 2,
      settings: { channelId: 'ch-y', name: 'Secret new name' },
      sealed: true,
    });
    const reorder = signGroupEvent(olderAdmin, {
      eventId: 'plain-reorder',
      channelId: 'ch-y',
      eventType: 'channel_reorder',
      timestamp: t0 + 2_000,
      authorSeq: 1,
      settings: { channelId: 'ch-y', position: 4 },
    });
    for (const item of options.reorder
      ? [create, rename, reorder]
      : [create, rename]) {
      expect(await project(manager, item)).not.toBe('deferred');
    }
    const db = (manager as any).db as ReticulumChatDatabase;
    expect(db.getChannel(GROUP_ID, 'ch-y')?.name).toBe('Secret new name');
    // What the older admin's Hub holds and signs: the old name, under the
    // head it last applied.
    const head = options.reorder ? reorder : rename;
    const olderView = {
      ...(db.getChannel(GROUP_ID, 'ch-y') as ReticulumGroupChannel),
      name: 'Old name',
    };
    const olderSnapshot = snapshotOf({
      channels: [olderView],
      categories: [],
      revisions: [
        {
          entityType: 'channel',
          entityId: 'ch-y',
          eventId: head.eventId,
          eventType: head.eventType,
          timestamp: head.timestamp,
          deleted: false,
          stateHash: hashReticulumChatMetadataEntityState(
            'channel',
            'ch-y',
            olderView
          ),
        },
      ],
    });
    return { manager, db, olderSnapshot, olderView, reorder, rename };
  }

  it("keeps the opened name when an older admin's plain reorder carries the old one", async () => {
    const { manager, db, olderSnapshot } = await renamedChannel({
      reorder: true,
    });
    db.applyStoredMetadataSnapshotProjection(olderSnapshot);
    expect(db.getChannel(GROUP_ID, 'ch-y')?.name).toBe('Secret new name');
    await (manager as any).rebuildChannelMetadataProjection(GROUP_ID, 'ch-y');
    expect(db.getChannel(GROUP_ID, 'ch-y')).toMatchObject({
      name: 'Secret new name',
      position: 4,
    });
    manager.close();
  });

  it('keeps the opened name once the sealed head is gone from the cache', async () => {
    const { manager, db, olderSnapshot, rename } = await renamedChannel({
      reorder: false,
    });
    db.applyStoredMetadataSnapshotProjection(olderSnapshot);
    expect(db.getChannel(GROUP_ID, 'ch-y')?.name).toBe('Secret new name');
    db.deleteCachedEvent(rename.eventId);
    expect(db.getEvent(rename.eventId)).toBeNull();
    db.applyStoredMetadataSnapshotProjection(olderSnapshot);
    expect(db.getChannel(GROUP_ID, 'ch-y')?.name).toBe('Secret new name');
    manager.close();
  });

  it("gives a snapshot's record of a sealed channel back to its events", async () => {
    const { manager, db, olderView, reorder } = await renamedChannel({
      reorder: true,
    });
    // As a Hub left it that took such a snapshot before they were refused.
    db.upsertChannel(olderView);
    expect(
      db.upsertMetadataEntityRevision(
        GROUP_ID,
        {
          entityType: 'channel',
          entityId: 'ch-y',
          eventId: reorder.eventId,
          eventType: reorder.eventType,
          timestamp: reorder.timestamp,
          deleted: false,
          stateHash: hashReticulumChatMetadataEntityState(
            'channel',
            'ch-y',
            olderView
          ),
        },
        { replaceSameEvent: true, source: 'snapshot' }
      )
    ).toBe(true);
    expect(db.getChannel(GROUP_ID, 'ch-y')?.name).toBe('Old name');
    await (manager as any).rebuildChannelMetadataProjection(GROUP_ID, 'ch-y');
    expect(db.getChannel(GROUP_ID, 'ch-y')?.name).toBe('Secret new name');
    expect(
      db.getMetadataEntityRevisionRecord(GROUP_ID, 'channel', 'ch-y')?.source
    ).toBe('event');
    manager.close();
  });
});

// The shared table never holds a hash of opened settings: an older Hub on the
// same database building a snapshot from these rows finds the row and its
// revision disagree, and its own check refuses to sign one.
describe('the stored revision of sealed settings', () => {
  it('carries the sealed state hash, never the hash of the opened settings', async () => {
    const manager = adminManager();
    const admin = identity();
    const t0 = Date.now() - 60_000;
    const events = [
      signGroupEvent(admin, {
        eventId: 'rev-cat-plain',
        eventType: 'category_create',
        timestamp: t0,
        authorSeq: 1,
        settings: { categoryId: 'cat-plain', name: 'Plain', position: 1 },
      }),
      signGroupEvent(admin, {
        eventId: 'rev-cat-create',
        eventType: 'category_create',
        timestamp: t0 + 1_000,
        authorSeq: 2,
        settings: { categoryId: 'cat-team', name: 'Team', position: 2 },
      }),
      signGroupEvent(admin, {
        eventId: 'rev-cat-rename',
        eventType: 'category_update',
        timestamp: t0 + 2_000,
        authorSeq: 3,
        settings: {
          categoryId: 'cat-team',
          name: 'Secret category',
          position: 2,
        },
        sealed: true,
      }),
      signGroupEvent(admin, {
        eventId: 'rev-ch-create',
        channelId: 'ch-x',
        eventType: 'channel_create',
        timestamp: t0 + 3_000,
        authorSeq: 4,
        settings: { channelId: 'ch-x', name: 'Old channel', position: 3 },
      }),
      signGroupEvent(admin, {
        eventId: 'rev-ch-rename',
        channelId: 'ch-x',
        eventType: 'channel_update',
        timestamp: t0 + 4_000,
        authorSeq: 5,
        settings: { channelId: 'ch-x', name: 'Secret channel' },
        sealed: true,
      }),
    ];
    for (const item of events) {
      expect(await project(manager, item)).not.toBe('deferred');
    }
    const db = (manager as any).db as ReticulumChatDatabase;
    const category = db.getCategory(GROUP_ID, 'cat-team')!;
    const channelRow = db.getChannel(GROUP_ID, 'ch-x')!;
    expect(category.name).toBe('Secret category');
    expect(channelRow.name).toBe('Secret channel');
    const revisionOfEntity = (type: 'channel' | 'category', id: string) =>
      db
        .getMetadataEntityRevisions(GROUP_ID)
        .find((item) => item.entityType === type && item.entityId === id)!;
    expect(revisionOfEntity('category', 'cat-team')).toMatchObject({
      eventId: 'rev-cat-rename',
      stateHash: sealedMetadataEntityStateHash(
        'category',
        'cat-team',
        'rev-cat-rename'
      ),
    });
    expect(revisionOfEntity('channel', 'ch-x')).toMatchObject({
      eventId: 'rev-ch-rename',
      stateHash: sealedMetadataEntityStateHash(
        'channel',
        'ch-x',
        'rev-ch-rename'
      ),
    });
    const openedHashes = [
      hashReticulumChatMetadataEntityState('category', 'cat-team', category),
      hashReticulumChatMetadataEntityState('channel', 'ch-x', channelRow),
    ];
    const stored = JSON.stringify(db.getMetadataEntityRevisions(GROUP_ID));
    for (const hash of openedHashes) expect(stored).not.toContain(hash);
    // A category that never saw an envelope keeps its own hash.
    expect(revisionOfEntity('category', 'cat-plain').stateHash).toBe(
      hashReticulumChatMetadataEntityState(
        'category',
        'cat-plain',
        db.getCategory(GROUP_ID, 'cat-plain')
      )
    );
    // What a Hub of an older version signs: every row and revision as they
    // are. Its check (the same as this one) refuses it.
    const olderBuild = snapshotOf({
      channels: db
        .getChannels(GROUP_ID, true)
        .filter((item) => item.channelId === 'ch-x'),
      categories: db.getCategories(GROUP_ID),
      revisions: db
        .getMetadataEntityRevisions(GROUP_ID)
        .filter((item) => item.entityId !== 'general'),
    });
    expect(JSON.stringify(olderBuild)).toMatch(/Secret/);
    expect(metadataSnapshotHasConsistentRevisions(olderBuild)).toBe(false);
    // This Hub's own snapshot leaves them out and stays valid.
    (db as any).hasRemoteChannelMetadataEvents = () => false;
    const snapshot = await (manager as any).buildLocalMetadataSnapshot(
      GROUP_ID
    );
    expect(snapshot).toBeTruthy();
    expect(JSON.stringify(snapshot)).not.toMatch(/Secret/);
    manager.close();
  });
});

describe('sealed category settings applied again', () => {
  it('compare as stored and change nothing', async () => {
    const manager = adminManager();
    const admin = identity();
    const t0 = Date.now() - 60_000;
    const db = (manager as any).db as ReticulumChatDatabase;
    const sealed: ReticulumChatEvent[] = [];
    for (let index = 0; index < 8; index += 1) {
      const categoryId = `cat-again-${index}`;
      expect(
        await project(
          manager,
          signGroupEvent(admin, {
            eventId: `again-create-${index}`,
            eventType: 'category_create',
            timestamp: t0 + index * 10,
            authorSeq: index * 2 + 1,
            settings: { categoryId, name: `Plain ${index}`, position: index },
          })
        )
      ).toBe('applied');
      const update = signGroupEvent(admin, {
        eventId: `again-sealed-${index}`,
        eventType: 'category_update',
        timestamp: t0 + 5_000 + index * 10,
        authorSeq: index * 2 + 2,
        settings: {
          categoryId,
          name: `Secret ${index} ${'x'.repeat(index)}`,
          position: index,
        },
        sealed: true,
      });
      expect(await project(manager, update)).toBe('applied');
      sealed.push(update);
    }
    let writes = 0;
    const upsertCategory = db.upsertCategory.bind(db);
    db.upsertCategory = (category) => {
      writes += 1;
      return upsertCategory(category);
    };
    for (const update of sealed) {
      expect(await (manager as any).tryApplyPublicChannelMetadata(update)).toBe(
        'applied'
      );
    }
    expect(writes).toBe(0);
    manager.close();
  });
});

// A settings envelope an admin's Hub can't open yet (no admin key, or a key
// number it doesn't hold) still decides the channel's read mode and expiry:
// the row then differs from its last plain revision. The channel is left out
// of snapshots all the same, and the snapshot is built.
describe('v3 snapshots: a settings head waiting for its key', () => {
  async function settle(manager: ReticulumChatManager) {
    const m = manager as any;
    for (let i = 0; i < 200; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      if (
        !m.channelMetadataProjectionActive &&
        m.channelMetadataProjectionQueue.length === 0
      )
        return;
    }
  }

  async function waitingHead(seal: {
    scope: 'g' | 'a';
    key: Uint8Array;
    keyNumber: number;
    expiryDurationMs: number;
  }) {
    const manager = adminManager();
    const m = manager as any;
    const db = m.db as ReticulumChatDatabase;
    (db as any).hasRemoteChannelMetadataEvents = () => false;
    const otherAdmin = identity();
    const t0 = Date.now() - 60_000;
    expect(
      m.acceptEvent(
        signGroupEvent(otherAdmin, {
          eventId: 'wait-create',
          channelId: 'ch-u',
          eventType: 'channel_create',
          timestamp: t0,
          authorSeq: 1,
          settings: {
            channelId: 'ch-u',
            name: 'Team room',
            position: 2,
            readMode: 'members',
            writeMode: 'members',
            expiryDurationMs: 0,
          },
        }),
        false
      )
    ).toBe(true);
    await settle(manager);
    expect(await m.buildLocalMetadataSnapshot(GROUP_ID)).toBeTruthy();
    expect(
      m.acceptEvent(
        signGroupEvent(otherAdmin, {
          eventId: 'wait-update',
          channelId: 'ch-u',
          eventType: 'channel_update',
          timestamp: t0 + 2_000,
          authorSeq: 2,
          settings: {
            channelId: 'ch-u',
            name: 'Secret team',
            readMode: seal.scope === 'a' ? 'admins' : 'members',
            expiryDurationMs: seal.expiryDurationMs,
          },
          seal,
        }),
        false
      )
    ).toBe(true);
    await settle(manager);
    return { manager, m, db };
  }

  async function expectLeftOut(m: any) {
    for (const round of [1, 2]) {
      // The second time as after a restart, which rebuilds the channel.
      if (round === 2) m.channelMetadataProjectionAttemptedIds.clear();
      const snapshot = await m.buildLocalMetadataSnapshot(GROUP_ID);
      expect(snapshot).toBeTruthy();
      expect(metadataSnapshotHasConsistentRevisions(snapshot)).toBe(true);
      const ids = [
        ...snapshot.channels.map(
          (item: ReticulumGroupChannel) => item.channelId
        ),
        ...snapshot.revisions.map(
          (item: ReticulumChatMetadataEntityRevision) => item.entityId
        ),
      ];
      expect(ids).not.toContain('ch-u');
      expect(ids).toContain('qortal-land');
    }
  }

  it('an admins-only head for an admin without the admin key', async () => {
    const { manager, m, db } = await waitingHead({
      scope: 'a',
      key: ADMIN_KEY,
      keyNumber: 1,
      expiryDurationMs: 0,
    });
    expect(db.getChannel(GROUP_ID, 'ch-u')?.readMode).toBe('admins');
    expect(db.getE2eSealedMetadataKeys(GROUP_ID).has('channel:ch-u')).toBe(
      true
    );
    await expectLeftOut(m);
    manager.close();
  });

  it('a group key head under a key number not held, with another expiry', async () => {
    const { manager, m, db } = await waitingHead({
      scope: 'g',
      key: GROUP_KEY_2,
      keyNumber: 2,
      expiryDurationMs: 86_400_000,
    });
    expect(db.getChannel(GROUP_ID, 'ch-u')?.expiryDurationMs).toBe(86_400_000);
    await expectLeftOut(m);
    manager.close();
  });
});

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

// A member's Hub reads the newest public snapshot's silence about a channel
// as "no longer public", unless the channel is one no snapshot can carry
// (docs/qchat-encryption.md, "Snapshots"): there the row and the admins-only
// flag say who reads it.
describe("a member's Hub beside the newest public snapshot", () => {
  it('lists members channels whose settings came sealed, and not an admins-only or a dropped plain one', async () => {
    const local = identity();
    const admin = identity();
    const manager = new ReticulumChatManager({
      dbPath: tempDbPath(),
      signLocalFields: testSigner(local) as any,
      validateGroupMember: async () => true,
      validateGroupAdmin: async () => true,
    });
    manager.setLocalDmAddresses([local.address]);
    manager.setLocalGroupMemberships([
      { groupId: GROUP_ID, isAdmin: false, localAddress: local.address } as any,
    ]);
    expect(
      manager.setE2eKeys({
        group: [
          { groupId: GROUP_ID, scope: 'g', keyNumber: 1, key: GROUP_KEY },
        ],
      }).ok
    ).toBe(true);
    const db = (manager as any).db as ReticulumChatDatabase;
    const t0 = Date.now() - 60_000;
    let seq = 0;
    const create = async (channelId: string, sealed: boolean) =>
      project(
        manager,
        signGroupEvent(admin, {
          eventId: `ms-${channelId}-create`,
          channelId,
          eventType: 'channel_create',
          timestamp: t0 + ++seq * 1_000,
          authorSeq: seq,
          settings: {
            channelId,
            name: channelId,
            position: 2,
            readMode: 'members',
            writeMode: 'members',
          },
          sealed,
        })
      );
    // Settings sealed for members, as every channel made in a group that
    // encrypts.
    expect(await create('ch-sealed', true)).not.toBe('deferred');
    // Sealed too, then made admins only by an envelope's scope.
    expect(await create('ch-board', true)).not.toBe('deferred');
    // Plain: an admin's newer snapshot leaves it out.
    expect(await create('ch-plain-gone', false)).not.toBe('deferred');
    // Plain row, but its newest settings event is held here as an envelope
    // (an older build sharing this database left no record of it).
    expect(await create('ch-held', false)).not.toBe('deferred');
    // Sealed, then reordered by an older admin's Hub, which can't seal: its
    // newest settings event is plain, only the record says it came sealed.
    expect(await create('ch-reordered', true)).not.toBe('deferred');
    expect(
      await project(
        manager,
        signGroupEvent(identity(), {
          eventId: 'ms-ch-reordered-reorder',
          channelId: 'ch-reordered',
          eventType: 'channel_reorder',
          timestamp: t0 + ++seq * 1_000,
          authorSeq: 1,
          settings: { channelId: 'ch-reordered', position: 3 },
        })
      )
    ).not.toBe('deferred');
    const reordered = db.getMetadataEntityRevision(
      GROUP_ID,
      'channel',
      'ch-reordered'
    );
    expect(reordered?.eventId).toBe('ms-ch-reordered-reorder');
    expect(db.isEventHeldAsEnvelope(reordered?.eventId)).toBe(false);
    db.isE2eChannelAdminOnly = (groupId: number, channelId: string) =>
      groupId === GROUP_ID && channelId === 'ch-board';
    const held = db.isEventHeldAsEnvelope.bind(db);
    db.isEventHeldAsEnvelope = (eventId) =>
      eventId === 'ms-ch-held-create' || held(eventId);
    expect([...db.getE2eSnapshotExcludedKeys(GROUP_ID)].sort()).toEqual([
      'channel:ch-board',
      'channel:ch-reordered',
      'channel:ch-sealed',
    ]);
    const listed = () =>
      manager.getChannels(GROUP_ID).map((item) => item.channelId);
    expect(listed()).toEqual(
      expect.arrayContaining([
        'ch-sealed',
        'ch-held',
        'ch-reordered',
        'ch-plain-gone',
      ])
    );
    expect(listed()).not.toContain('ch-board');

    // The newest public snapshot, made after all of them: it can't carry
    // sealed settings, and it no longer carries the plain channel.
    const createdAt = t0 + 10_000;
    for (const channelId of [
      'ch-sealed',
      'ch-held',
      'ch-reordered',
      'ch-plain-gone',
    ]) {
      expect(
        db.getMetadataEntityRevision(GROUP_ID, 'channel', channelId)?.timestamp
      ).toBeLessThan(createdAt);
    }
    expect(
      db.upsertMetadataSnapshot({
        groupId: GROUP_ID,
        snapshotId: 'public-newer',
        scope: 'public',
        parentSnapshotHash: '',
        version: 2,
        createdAt,
        latestEventId: '',
        latestFeedTimestamp: 0,
        snapshotHash: 'b'.repeat(64),
        adminAddress: admin.address,
        adminPublicKey: admin.publicKey,
        signature: 'sig',
        channels: [],
        categories: [],
        revisions: [],
      })
    ).toBe(true);
    expect(listed()).toEqual(
      expect.arrayContaining(['ch-sealed', 'ch-held', 'ch-reordered'])
    );
    expect(listed()).not.toContain('ch-plain-gone');
    expect(listed()).not.toContain('ch-board');
    const bundled = manager
      .getChannelMetadataBundle(GROUP_ID)
      .channels.map((item) => item.channelId);
    expect(bundled).toEqual(
      expect.arrayContaining(['ch-sealed', 'ch-held', 'ch-reordered'])
    );
    expect(bundled).not.toContain('ch-plain-gone');
    expect(bundled).not.toContain('ch-board');
    expect(
      manager.getHistory(GROUP_ID, 'ch-sealed').map((event) => event.eventId)
    ).toContain('ms-ch-sealed-create');
    expect(manager.getHistory(GROUP_ID, 'ch-plain-gone')).toEqual([]);
    expect(manager.getHistory(GROUP_ID, 'ch-board')).toEqual([]);
    manager.close();
  });
});
