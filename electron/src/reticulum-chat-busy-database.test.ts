/**
 * What Q-Chat does while another Hub of the same PC keeps the shared database
 * busy. The lock itself is checked with a real database in
 * `scenarios/two-hubs-one-database.mjs`.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import nacl from 'tweetnacl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildReticulumChatSignedFields,
  buildReticulumDmSignedFields,
  hashReticulumChatPayload,
  RETICULUM_CHAT_DATABASE_BUSY_GIVE_UP_MS,
  ReticulumChatManager,
  type ReticulumChatEvent,
  type ReticulumDmEvent,
} from './reticulum-chat';
import {
  type ReticulumChatDatabase,
  reticulumDmConversationId,
} from './reticulum-chat-db';
import { RETICULUM_CHAT_DATABASE_BUSY_ERROR } from './reticulum-chat-shared';
import {
  base58Encode,
  canonicalizeForSigning,
  deriveAddressFromPublicKey,
} from './presence';

const GROUP_ID = 1_311;
const CHANNEL_ID = 'general';

const busy = () =>
  Object.assign(new Error('database is locked'), {
    code: 'SQLITE_BUSY_SNAPSHOT',
  });

function identity() {
  const keyPair = nacl.sign.keyPair();
  const publicKey = base58Encode(keyPair.publicKey);
  return {
    address: deriveAddressFromPublicKey(publicKey),
    publicKey,
    sign: (fields: unknown) =>
      base58Encode(
        nacl.sign.detached(
          new Uint8Array(canonicalizeForSigning(fields as never)),
          keyPair.secretKey
        )
      ),
  };
}

type Identity = ReturnType<typeof identity>;

function groupMessage(author: Identity): ReticulumChatEvent {
  const event: ReticulumChatEvent = {
    eventId: 'group-event-1',
    groupId: GROUP_ID,
    channelId: CHANNEL_ID,
    authorAddress: author.address,
    authorPublicKey: author.publicKey,
    authorStreamId: 'a'.repeat(32),
    authorSeq: 1,
    timestamp: Date.now(),
    eventType: 'message',
    encryptedPayload: 'ciphertext',
    payloadHash: hashReticulumChatPayload('ciphertext'),
    mentionAddressHashes: [],
    signature: '',
  };
  event.signature = author.sign(buildReticulumChatSignedFields(event));
  return event;
}

function directMessage(from: Identity, to: Identity): ReticulumDmEvent {
  const payload = '{"messageText":"hello"}';
  const event: ReticulumDmEvent = {
    eventId: 'dm-event-0001',
    conversationId: reticulumDmConversationId(from.address, to.address),
    senderAddress: from.address,
    recipientAddress: to.address,
    senderPublicKey: from.publicKey,
    senderSeq: 1,
    timestamp: Date.now(),
    eventType: 'message',
    payload,
    payloadHash: hashReticulumChatPayload(payload),
    signature: '',
  };
  event.signature = from.sign(buildReticulumDmSignedFields(event));
  return event;
}

describe('Q-Chat while another Hub keeps the database busy', () => {
  const me = identity();
  const friend = identity();
  let root: string;
  let manager: ReticulumChatManager;
  let db: ReticulumChatDatabase;
  let internals: any;

  beforeEach(() => {
    vi.useFakeTimers();
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'rchat-busy-'));
    manager = new ReticulumChatManager({
      dbPath: path.join(root, 'reticulum-chat.db'),
      validateGroupMember: async () => true,
      validateGroupAdmin: async () => false,
    });
    manager.setLocalDmAddresses([me.address]);
    manager.setLocalGroupMemberships([
      { groupId: GROUP_ID, isPrivate: false, localAddress: me.address },
    ]);
    internals = manager;
    db = internals.db;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    manager.close();
    vi.useRealTimers();
    fs.rmSync(root, { recursive: true, force: true });
  });

  /** `method` meets a busy database until `free()`. */
  function keepBusy(method: keyof ReticulumChatDatabase) {
    const real = (db[method] as (...args: unknown[]) => unknown).bind(db);
    let isFree = false;
    const spy = vi.spyOn(db, method as never).mockImplementation(((
      ...args: unknown[]
    ) => {
      if (!isFree) throw busy();
      return real(...args);
    }) as never);
    return { spy, free: () => (isFree = true) };
  }

  const history = () =>
    manager.getHistory(GROUP_ID, CHANNEL_ID).map((event) => event.eventId);

  describe('sending', () => {
    it('sends a group message once the database is free, and stores it once', async () => {
      const event = groupMessage(me);
      const insert = keepBusy('insertEvent');
      const sent = manager.publishEvent(event);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(history()).toEqual([]);

      insert.free();
      await vi.advanceTimersByTimeAsync(15_000);
      await expect(sent).resolves.toMatchObject({ ok: true });
      expect(history()).toEqual([event.eventId]);
    });

    it('says that a group message was not sent when the database stays busy', async () => {
      keepBusy('insertEvent');
      const sent = manager.publishEvent(groupMessage(me));
      await vi.advanceTimersByTimeAsync(
        RETICULUM_CHAT_DATABASE_BUSY_GIVE_UP_MS
      );
      await expect(sent).resolves.toEqual({
        ok: false,
        reason: 'send-command-failed',
        error: RETICULUM_CHAT_DATABASE_BUSY_ERROR,
      });
      expect(history()).toEqual([]);
    });

    it('sends a direct message once the database is free', async () => {
      const event = directMessage(me, friend);
      const insert = keepBusy('insertDirectEvent');
      const sent = manager.publishDirectEvent(event);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(db.hasDirectEvent(event.eventId)).toBe(false);

      insert.free();
      await vi.advanceTimersByTimeAsync(15_000);
      await expect(sent).resolves.toMatchObject({ ok: true });
      expect(db.hasDirectEvent(event.eventId)).toBe(true);
    });

    it('says that a direct message was not sent when the database stays busy', async () => {
      const event = directMessage(me, friend);
      keepBusy('insertDirectEvent');
      const sent = manager.publishDirectEvent(event);
      await vi.advanceTimersByTimeAsync(
        RETICULUM_CHAT_DATABASE_BUSY_GIVE_UP_MS
      );
      await expect(sent).resolves.toEqual({
        ok: false,
        reason: 'send-command-failed',
        error: RETICULUM_CHAT_DATABASE_BUSY_ERROR,
      });
      expect(db.hasDirectEvent(event.eventId)).toBe(false);
    });

    it('does not say that a direct message was sent when the account changed meanwhile', async () => {
      const event = directMessage(me, friend);
      const insert = keepBusy('insertDirectEvent');
      const sent = manager.publishDirectEvent(event);
      await vi.advanceTimersByTimeAsync(1_000);
      manager.setLocalDmAddresses([friend.address + 'x']);

      insert.free();
      await vi.advanceTimersByTimeAsync(15_000);
      await expect(sent).resolves.toMatchObject({ ok: false });
      expect(db.hasDirectEvent(event.eventId)).toBe(false);
    });

    it('waits for the number of the next message', async () => {
      const reserve = keepBusy('reserveAuthorSequence');
      const reserved = manager.reserveAuthorSequence(GROUP_ID, me.address);
      await vi.advanceTimersByTimeAsync(3_000);
      reserve.free();
      await vi.advanceTimersByTimeAsync(1_000);
      await expect(reserved).resolves.toMatchObject({ authorSeq: 1 });
    });

    it('says why there is no number for a message, and leaves main time meanwhile', async () => {
      const reserve = keepBusy('reserveAuthorSequence');
      const reserved = manager.reserveAuthorSequence(GROUP_ID, me.address);
      const refused = expect(reserved).rejects.toThrow(
        RETICULUM_CHAT_DATABASE_BUSY_ERROR
      );
      await vi.advanceTimersByTimeAsync(
        RETICULUM_CHAT_DATABASE_BUSY_GIVE_UP_MS
      );
      await refused;
      // Main stands still for two seconds each time.
      expect(reserve.spy.mock.calls.length).toBeLessThan(9);
    });
  });

  describe('background jobs', () => {
    it('removes expired direct messages a little later', async () => {
      vi.spyOn(db, 'getNextDirectExpiryAt').mockReturnValueOnce(
        Date.now() + 1_000
      );
      const prune = keepBusy('pruneExpiredDirectMessages');
      internals.scheduleNextDirectExpiry();
      vi.mocked(db.getNextDirectExpiryAt).mockReturnValueOnce(Date.now());
      await vi.advanceTimersByTimeAsync(1_000);
      expect(prune.spy).toHaveBeenCalledTimes(1);

      prune.free();
      await vi.advanceTimersByTimeAsync(6_000);
      expect(prune.spy).toHaveBeenCalledTimes(2);
    });

    it('asks for missing messages a little later', async () => {
      const repair = vi
        .spyOn(internals, 'processBackgroundAuthorGapRepair')
        .mockImplementationOnce(() => {
          throw busy();
        })
        .mockImplementation(() => undefined);
      internals.scheduleBackgroundAuthorGapRepair(1);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(repair).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(repair).toHaveBeenCalledTimes(2);
    });

    it('still shows an error that has nothing to do with another Hub', () => {
      vi.spyOn(
        internals,
        'processBackgroundAuthorGapRepair'
      ).mockImplementation(() => {
        throw new Error('no such column');
      });
      internals.scheduleBackgroundAuthorGapRepair(1);
      expect(() => vi.advanceTimersByTime(1_000)).toThrow('no such column');
    });

    it('fires a calendar reminder a little later, and once', async () => {
      const startsAt = Date.now() + 60_000;
      const local = (at: number) => new Date(at).toISOString().slice(0, 19);
      let reminder = {
        ownerAddress: me.address,
        groupId: GROUP_ID,
        eventId: 'calendar-1',
        offsetMs: 0,
        lastFiredOccurrenceId: '',
        updatedAt: Date.now(),
      };
      vi.spyOn(db, 'listCalendarReminders').mockImplementation(() => [
        reminder,
      ]);
      vi.spyOn(db, 'getCalendarEventMutations').mockReturnValue(
        new Map([
          [
            'calendar-1',
            {
              eventId: 'calendar-1',
              groupId: GROUP_ID,
              operation: 'upsert',
              state: {
                title: 'Meeting',
                allDay: false,
                timezone: 'UTC',
                startLocal: local(startsAt),
                endLocal: local(startsAt + 60 * 60_000),
                recurrence: null,
              },
            },
          ],
        ]) as never
      );
      let isFree = false;
      const save = vi.spyOn(db, 'setCalendarReminder').mockImplementation(((
        updated: typeof reminder
      ) => {
        if (!isFree) throw busy();
        reminder = updated;
      }) as never);
      const due = vi.fn();
      manager.on('calendarReminderDue', due);
      internals.scheduleNextCalendarReminder();

      await vi.advanceTimersByTimeAsync(61_000);
      expect(save).toHaveBeenCalled();
      expect(due).not.toHaveBeenCalled();

      isFree = true;
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(due).toHaveBeenCalledTimes(1);
    });

    it('looks after the pictures of a calendar later, all in one go', async () => {
      internals.resourceStore = {};
      vi.spyOn(db, 'getCalendarProjectionMutations').mockReturnValue([
        { eventId: 'calendar-1' },
        { eventId: 'calendar-2' },
      ] as never);
      let isFree = false;
      const reconcile = vi
        .spyOn(internals, 'reconcileCalendarCoverReference')
        .mockImplementation(() => {
          if (!isFree) throw busy();
        });
      internals.initializeMembershipGroup(GROUP_ID);
      // Main stands still for each try, so it stops at the first one.
      expect(reconcile).toHaveBeenCalledTimes(1);

      isFree = true;
      await vi.advanceTimersByTimeAsync(5_000);
      expect(
        reconcile.mock.calls
          .slice(1)
          .map(([, eventId, active]) => [eventId, active])
      ).toEqual([
        ['calendar-1', true],
        ['calendar-2', true],
      ]);
      internals.resourceStore = null;
    });

    it('keeps a channel in line when its messages cannot be updated yet', async () => {
      const reconcile = keepBusy('reconcileChannelMessageExpiries');
      const key = `${GROUP_ID}:${CHANNEL_ID}`;
      internals.channelExpiryReconciliationItems.set(key, {
        groupId: GROUP_ID,
        channelId: CHANNEL_ID,
        changed: false,
      });
      internals.channelExpiryReconciliationQueue.push(key);
      internals.processChannelExpiryReconciliationQueue();
      expect(reconcile.spy).toHaveBeenCalledTimes(1);
      expect(internals.channelExpiryReconciliationQueue).toEqual([key]);

      // It waits: a queue that starts over at once would block main for good.
      await vi.advanceTimersByTimeAsync(1_000);
      expect(reconcile.spy).toHaveBeenCalledTimes(1);

      reconcile.free();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(reconcile.spy.mock.calls.length).toBeGreaterThan(1);
      expect(internals.channelExpiryReconciliationQueue).toEqual([]);
    });

    it('tries the settings of a channel again', async () => {
      const event = { ...groupMessage(friend), eventType: 'channel_update' };
      vi.spyOn(db, 'getEvent').mockReturnValue(event as never);
      const apply = vi
        .spyOn(internals, 'applyChannelMetadataEventForProjection')
        .mockRejectedValueOnce(busy())
        .mockResolvedValue('applied');
      vi.spyOn(internals, 'openGroupEventPayload').mockReturnValue({
        state: 'plain',
        text: '{}',
      });
      internals.queueChannelMetadataProjection(event);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(apply).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(apply).toHaveBeenCalledTimes(2);
    });

    it('repeats a write that has to happen until it went through', async () => {
      const write = vi.fn(() => {
        if (write.mock.calls.length < 3) throw busy();
      });
      internals.writeWhenFree('group activity', write);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(write).toHaveBeenCalledTimes(3);
    });
  });

  it('keeps another Hub waiting only for storing a message, not for making room', async () => {
    const { db: raw } = db as unknown as { db: { inTransaction: boolean } };
    const locked: boolean[] = [];
    const makeRoom = vi
      .spyOn(db, 'getRelayCacheBytes')
      .mockImplementation(() => {
        locked.push(raw.inTransaction);
        return 0;
      });
    const event = groupMessage(friend);
    expect(db.insertEvent(event, false)).toBe(true);
    expect(locked).toEqual([false]);
    // It is stored, also when no room can be made now.
    makeRoom.mockImplementation(() => {
      throw busy();
    });
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    const next = { ...event, eventId: 'group-event-2', authorSeq: 2 };
    expect(db.insertEvent(next, false)).toBe(true);
    makeRoom.mockImplementation(() => {
      throw new Error('disk I/O error');
    });
    const last = { ...event, eventId: 'group-event-3', authorSeq: 3 };
    expect(() => db.insertEvent(last, false)).toThrow('disk I/O error');
  });

  it('shows the history while expired messages cannot be removed', async () => {
    const event = groupMessage(friend);
    expect(internals.acceptValidatedEvent(event, false)).toBe(true);
    const prune = vi
      .spyOn(db, 'pruneExpiredMessages')
      .mockImplementation(() => {
        throw busy();
      });
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(history()).toEqual([event.eventId]);
    expect(prune).toHaveBeenCalled();
  });
});
