/**
 * Opening a channel with thousands of messages is quick.
 *
 * Hub counts the replies of all threads of a channel when it opens, and notes
 * how far each author was read when it is marked read. Both run in the main
 * process: while they take, no window of Hub answers. They have to follow an
 * index from message to message, not walk through the channel, or the whole
 * group, for each of them.
 *
 * `QCHAT_LARGE_BUILD` measures another build (a folder laid out like
 * `electron/build`), to compare.
 */

import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

const GROUP = 716;
const CHANNEL = 'general';
const AUTHORS = 20;
const MESSAGES = 4_000;
/** The thirtieth of what walking through the channel for each message takes. */
const QUICK_MS = 250;
const KEY = new Uint8Array(32).fill(7);

/** Every third message answers one of the ten before it. */
function messages(ctx) {
  // Signed once per author: the database doesn't check signatures.
  const authors = Array.from({ length: AUTHORS }, (_, index) =>
    ctx.signEvent(ctx.makeIdentity({ label: `author-${index}` }), ctx.chat, {
      groupId: GROUP,
      authorStreamId: `${index}`.padStart(32, 'a'),
    })
  );
  const start = Date.now() - 24 * 60 * 60_000;
  const events = [];
  for (let index = 0; index < MESSAGES; index += 1) {
    const answered = index % 3 === 2 ? events[index - 1 - (index % 10)] : null;
    events.push({
      ...authors[index % AUTHORS],
      eventId: `event-${index}`,
      // The newest messages of half of the authors are in another channel.
      channelId:
        index >= MESSAGES - AUTHORS && index % 2 === 0 ? 'help' : CHANNEL,
      authorSeq: 1 + Math.floor(index / AUTHORS),
      timestamp: start + index * 1_000,
      ...(answered ? { replyToEventId: answered.eventId } : {}),
    });
  }
  return events;
}

/** The replies below each message that answers none itself. */
function countReplies(events) {
  const rootOf = new Map();
  const counts = {};
  for (const { eventId, channelId, replyToEventId } of events) {
    if (channelId !== CHANNEL) continue;
    const root = rootOf.get(replyToEventId);
    rootOf.set(eventId, root ?? eventId);
    if (root) counts[root] = (counts[root] ?? 0) + 1;
  }
  return counts;
}

/** The middle one of five times, in ms, and the answer. */
function measure(ask) {
  const times = [];
  let answer;
  for (let round = 0; round < 5; round += 1) {
    const start = performance.now();
    answer = ask();
    times.push(performance.now() - start);
  }
  return { answer, ms: times.sort((a, b) => a - b)[2] };
}

const sorted = (record) => JSON.stringify(Object.entries(record).sort());

export default {
  name: 'large-channel',
  delivery: 'resource',
  timeoutMs: 120_000,

  async run(ctx) {
    const reader = ctx.makeIdentity({ label: 'reader' });
    const dir = join(ctx.workDir, 'reader');
    mkdirSync(dir, { recursive: true });
    const manager = ctx.makeManager({
      identity: reader,
      bridge: ctx.createRouter().register(reader),
      dbPath: join(dir, 'chat.db'),
      build: process.env.QCHAT_LARGE_BUILD || undefined,
    });
    ctx.onCleanup(() => manager.close());
    const { db } = manager;
    const events = messages(ctx);
    db.db.transaction(() => {
      for (const event of events) db.insertEvent(event, false);
    })();
    const expected = countReplies(events);

    await ctx.check('the replies of all threads are counted quickly', () => {
      const { answer, ms } = measure(() =>
        db.getDiscussionIndex(GROUP, CHANNEL)
      );
      if (sorted(answer.replyCounts) !== sorted(expected)) {
        throw new Error('the counts are wrong');
      }
      if (ms > QUICK_MS) throw new Error(`${Math.round(ms)} ms`);
      return `${Object.keys(expected).length} threads`;
    });

    await ctx.check('a thread has all its messages', () => {
      const [root, replies] = Object.entries(expected).sort(
        ([, a], [, b]) => b - a
      )[0];
      const thread = db.getDiscussionMessages(GROUP, CHANNEL, root);
      if (thread.length !== replies + 1 || thread[0].eventId !== root) {
        throw new Error(`${thread.length} messages, expected ${replies + 1}`);
      }
    });

    await ctx.check('every author is read up to their newest message', () => {
      const newest = new Map();
      for (const { channelId, authorAddress, authorSeq } of events) {
        if (channelId === CHANNEL) newest.set(authorAddress, authorSeq);
      }
      const { timestamp } = events[events.length - 1];
      db.markChannelsRead(
        [{ groupId: GROUP, channelId: CHANNEL, timestamp }],
        reader.address
      );
      const covered = db.getLocalAuthorCoverageUpTo(
        GROUP,
        CHANNEL,
        timestamp,
        reader.address
      );
      const wrong = covered.filter(
        ({ authorAddress, coveredSeq }) =>
          newest.get(authorAddress) !== coveredSeq
      );
      if (covered.length !== newest.size || wrong.length > 0) {
        throw new Error(`${covered.length} authors, ${wrong.length} wrong`);
      }
      const steps = db.db
        .prepare(
          `EXPLAIN QUERY PLAN ${db.stmtGetLocalAuthorCoverageAtArrival.source}`
        )
        .all(CHANNEL, Date.now(), GROUP)
        .map(({ detail }) => detail);
      if (!steps.some((step) => /author_stream_id=\?/.test(step))) {
        throw new Error(`reads the whole group: ${steps.join('; ')}`);
      }
    });

    await ctx.check('a note from another Hub is no walk through them', () => {
      // An older Hub forgets the attachments of a message and of an edited one.
      const encrypted = (eventId, authorSeq, more) =>
        ctx.signEvent(reader, ctx.chat, {
          eventId,
          groupId: GROUP,
          channelId: CHANNEL,
          authorStreamId: 'b'.repeat(32),
          authorSeq,
          seal: { scope: 'g', key: KEY, plaintext: '{"messageText":"hello"}' },
          ...more,
        });
      const remember = db.db.prepare(
        `INSERT OR REPLACE INTO rchat_e2e_derived
           (event_id, has_attachment, updated_at) VALUES (?, 1, ?)`
      );
      db.insertEvent(encrypted('sealed', 1), false);
      db.insertEvent(encrypted('edited', 2), false);
      db.insertEvent(
        encrypted('edit', 3, { eventType: 'edit', targetEventId: 'edited' }),
        false
      );
      for (const eventId of ['sealed', 'edit']) {
        remember.run(eventId, Date.now());
      }
      const asked = [];
      const prepare = db.db.prepare.bind(db.db);
      db.db.prepare = (sql) => {
        if (/^\s*SELECT/.test(sql)) asked.push(sql);
        return prepare(sql);
      };
      const { reapplied } = db.backfillE2eRows();
      db.db.prepare = prepare;
      if (reapplied !== 2) throw new Error(`put back ${reapplied} of 2`);
      const steps = asked
        .filter((sql) => /AS derived/.test(sql))
        .flatMap((sql) => prepare(`EXPLAIN QUERY PLAN ${sql}`).all());
      if (!steps.some(({ detail }) => /SEARCH projection/.test(detail))) {
        throw new Error(steps.map(({ detail }) => detail).join('; '));
      }
    });
  },
};
