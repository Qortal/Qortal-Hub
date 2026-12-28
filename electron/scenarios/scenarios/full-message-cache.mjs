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
 * `QCHAT_FULL_BUILD` measures another build (a folder laid out like
 * `electron/build`), to compare.
 */

import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

const GROUP = 716;
const CHANNEL = 'general';
const LIMIT_BYTES = 50 * 1024 * 1024;
const LARGE_BYTES = 300 * 1024;
/** So many of the large ones are the 2 % that are emptied at once. */
const EMPTIED = 4;
const NEW_MESSAGES = 40;

function openHub(ctx, router, identity, others) {
  const dir = join(ctx.workDir, identity.label);
  mkdirSync(dir, { recursive: true });
  const manager = ctx.makeManager({
    identity,
    bridge: router.register(identity),
    dbPath: join(dir, 'chat.db'),
    canSign: true,
    verifiedPeers: others,
    build: process.env.QCHAT_FULL_BUILD || undefined,
  });
  ctx.onCleanup(() => manager.close());
  router.attachManager(identity, manager);
  ctx.joinGroups(manager, [GROUP], identity.address);
  return manager;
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
  timeoutMs: 60_000,

  async run(ctx) {
    const [writerIdentity, readerIdentity] = ['writer', 'reader'].map((label) =>
      ctx.makeIdentity({ label })
    );
    const router = ctx.createRouter();
    const earlier = openHub(ctx, ctx.createRouter(), readerIdentity, []);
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
    }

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

    await ctx.check(
      'the oldest messages made room, for more than these',
      () => {
        const left = old.filter(({ eventId }) => reader.db.getEvent(eventId));
        if (left.length !== old.length - EMPTIED || left[0] !== old[EMPTIED]) {
          throw new Error(`${left.length} of ${old.length} old ones left`);
        }
      }
    );

    reader.close();
    const next = openHub(ctx, ctx.createRouter(), readerIdentity, []);
    await ctx.check('they are still there after a restart', () => {
      const missing = posted.filter(
        ({ eventId }) => !next.db.getEvent(eventId)
      );
      if (missing.length > 0) throw new Error(`${missing.length} are gone`);
    });
  },
};
