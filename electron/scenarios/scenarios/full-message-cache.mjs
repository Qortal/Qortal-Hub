/**
 * A Hub keeps 50 MB of other people's messages. Once they are full, a new
 * message takes the place of the one nobody asked for the longest.
 *
 * The reader's database is full from an earlier session. The writer posts, and
 * the reader has to keep what it got, also after a restart: a message that is
 * gone again isn't fetched a second time. Storing one must not add up the sizes
 * of all the others either: in a real database that takes longer than the
 * storing, and the whole app stands still meanwhile.
 *
 * What makes room must not change what is left: an edited message keeps its new
 * text and a deleted one stays away as long as they are stored, and a channel
 * keeps its settings, which each start works out from what is stored of them.
 *
 * `QCHAT_FULL_BUILD` measures another build (a folder laid out like
 * `electron/build`), to compare.
 */

import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

const GROUP = 716;
const CHANNEL = 'general';
const LIMIT_BYTES = 50 * 1024 * 1024;
const LARGE_BYTES = 300 * 1024;
const NEW_MESSAGES = 40;
const NEWS = 'ch-news';

function openHub(ctx, router, identity, others) {
  const dir = join(ctx.workDir, identity.label);
  mkdirSync(dir, { recursive: true });
  const manager = ctx.makeManager({
    identity,
    bridge: router.register(identity),
    dbPath: join(dir, 'chat.db'),
    canSign: true,
    validateGroupAdmin: async () => true,
    verifiedPeers: others,
    build: process.env.QCHAT_FULL_BUILD || undefined,
  });
  ctx.onCleanup(() => manager.close());
  router.attachManager(identity, manager);
  ctx.joinGroups(manager, [GROUP], identity.address);
  return manager;
}

/** A channel of this account, which another admin changed before it was moved. */
async function storeChannel(ctx, manager, owner) {
  const admin = ctx.makeIdentity({ label: 'admin' });
  const start = Date.now() - 72 * 60 * 60_000;
  const settings = [
    [owner, 1, 'channel_create', { name: 'News', position: 5 }],
    [admin, 1, 'channel_update', { name: 'Weekly', writeMode: 'admins' }],
    [owner, 2, 'channel_reorder', { position: 2 }],
  ];
  for (const [index, [author, authorSeq, eventType, more]] of Object.entries(
    settings
  )) {
    const event = ctx.signEvent(author, ctx.chat, {
      groupId: GROUP,
      channelId: NEWS,
      authorStreamId: 'd'.repeat(32),
      authorSeq,
      eventType,
      timestamp: start + index * 1_000,
      encryptedPayload: JSON.stringify({ channelId: NEWS, ...more }),
    });
    manager.db.insertEvent(event, author === owner);
    manager.queueChannelMetadataProjection(event);
    await ctx.settle(100);
  }
}

function channelOf(manager) {
  const { name, writeMode, position } = manager.db.getChannel(GROUP, NEWS);
  return `${name}, ${writeMode} write, at ${position}`;
}

/**
 * The oldest of all: an edited and a deleted message, which came newest first,
 * as a history does, with some others in between.
 */
function storeChangedMessages(ctx, manager) {
  const author = ctx.makeIdentity({ label: 'changing' });
  const start = Date.now() - 48 * 60 * 60_000;
  let authorSeq = 0;
  const event = (more = {}) =>
    ctx.signEvent(author, ctx.chat, {
      groupId: GROUP,
      channelId: CHANNEL,
      authorStreamId: 'c'.repeat(32),
      authorSeq: (authorSeq += 1),
      timestamp: start + authorSeq * 1_000,
      ...more,
    });
  const edited = event({ encryptedPayload: '{"messageText":"first"}' });
  const deleted = event();
  const others = Array.from({ length: 10 }, () => event());
  const changes = [
    event({
      eventType: 'edit',
      targetEventId: edited.eventId,
      encryptedPayload: '{"messageText":"second"}',
    }),
    event({
      eventType: 'delete',
      targetEventId: deleted.eventId,
      encryptedPayload: '{}',
    }),
  ];
  for (const each of [edited, deleted, ...others, ...changes].reverse()) {
    manager.db.insertEvent(each, false);
  }
  return { edited, deleted };
}

/** Large messages of the day before, until not even a small one fits. */
function fill(ctx, manager) {
  const author = ctx.makeIdentity({ label: 'earlier' });
  const start = Date.now() - 24 * 60 * 60_000;
  const events = [];
  for (;;) {
    const free = LIMIT_BYTES - manager.db.getRelayCacheBytes();
    if (free < 2_000) return events;
    const event = ctx.signEvent(author, ctx.chat, {
      groupId: GROUP,
      channelId: CHANNEL,
      authorStreamId: 'e'.repeat(32),
      authorSeq: events.length + 1,
      timestamp: start + events.length * 1_000,
      encryptedPayload: 'x'.repeat(Math.min(LARGE_BYTES, free - 1_500)),
    });
    manager.db.insertEvent(event, false);
    events.push(event);
  }
}

export default {
  name: 'full-message-cache',
  delivery: 'resource',
  timeoutMs: 120_000,

  async run(ctx) {
    const [writerIdentity, readerIdentity] = ['writer', 'reader'].map((label) =>
      ctx.makeIdentity({ label })
    );
    const router = ctx.createRouter();
    const earlier = openHub(ctx, ctx.createRouter(), readerIdentity, []);
    const { edited, deleted } = storeChangedMessages(ctx, earlier);
    const old = fill(ctx, earlier);
    earlier.close();

    const reader = openHub(ctx, router, readerIdentity, [writerIdentity]);
    const writer = openHub(ctx, router, writerIdentity, [readerIdentity]);
    ctx.exchangeSubscriptions(writer, reader);
    await ctx.settle(500);

    let addedUp = 0;
    const addUp = reader.db.getRelayCacheBytes.bind(reader.db);
    reader.db.getRelayCacheBytes = () => {
      addedUp += 1;
      return addUp();
    };
    const posted = [];
    const wrong = [];
    for (let index = 0; index < NEW_MESSAGES; index += 1) {
      const event = ctx.signEvent(writerIdentity, ctx.chat, {
        groupId: GROUP,
        channelId: CHANNEL,
        authorStreamId: 'b'.repeat(32),
        authorSeq: index + 1,
      });
      posted.push(event);
      const stored = ctx.waitForEvent(
        reader,
        ({ eventId }) => eventId === event.eventId
      );
      await writer.publishEvent(event);
      await stored;
      for (const { eventId, encryptedPayload } of reader.db
        .getRecentMessageEvents(GROUP, 500, CHANNEL)
        .filter(({ authorStreamId }) => authorStreamId === 'c'.repeat(32))) {
        if (eventId === deleted.eventId) wrong.push('the deleted one is back');
        if (eventId === edited.eventId && !/second/.test(encryptedPayload)) {
          wrong.push('the edited one has its first text');
        }
      }
    }

    await ctx.check('no changed message was shown as it was before', () => {
      if (wrong.length > 0) throw new Error([...new Set(wrong)].join(', '));
      for (const { eventId } of [edited, deleted]) {
        if (reader.db.getEvent(eventId)) throw new Error('nothing made room');
      }
    });

    await ctx.check('the sizes are not added up for each new message', () => {
      if (addedUp > 1) throw new Error(`${addedUp} times`);
    });

    await ctx.check('the new messages are kept, and fit', () => {
      const history = new Set(ctx.historyIds(reader, GROUP, CHANNEL));
      const kept = posted.filter(({ eventId }) => history.has(eventId)).length;
      const bytes = addUp();
      const counts = `kept=${kept}/${posted.length} bytes=${bytes}`;
      if (kept < posted.length || bytes > LIMIT_BYTES) throw new Error(counts);
      return counts;
    });

    await ctx.check('the oldest message made room for them', () => {
      const left = old.filter(({ eventId }) => reader.db.getEvent(eventId));
      if (left.length !== old.length - 1 || left[0] !== old[1]) {
        throw new Error(`${left.length} of ${old.length} old ones left`);
      }
    });

    reader.close();
    const next = openHub(ctx, ctx.createRouter(), readerIdentity, []);
    await ctx.check('they are still there after a restart', () => {
      const missing = posted.filter(
        ({ eventId }) => !next.db.getEvent(eventId)
      );
      if (missing.length > 0) throw new Error(`${missing.length} are gone`);
    });

    await ctx.check('a channel is as its admins left it', async () => {
      const owner = ctx.makeIdentity({ label: 'owner' });
      const full = openHub(ctx, ctx.createRouter(), owner, []);
      await storeChannel(ctx, full, owner);
      const before = channelOf(full);
      fill(ctx, full);
      for (let authorSeq = 1; authorSeq <= NEW_MESSAGES; authorSeq += 1) {
        const event = ctx.signEvent(writerIdentity, ctx.chat, {
          groupId: GROUP,
          channelId: CHANNEL,
          authorStreamId: 'b'.repeat(32),
          authorSeq,
        });
        full.db.insertEvent(event, false);
      }
      full.close();
      const again = openHub(ctx, ctx.createRouter(), owner, []);
      await ctx.settle(1_000);
      const after = channelOf(again);
      if (before !== 'Weekly, admins write, at 2' || after !== before) {
        throw new Error(`${before}; after a restart ${after}`);
      }
    });
  },
};
