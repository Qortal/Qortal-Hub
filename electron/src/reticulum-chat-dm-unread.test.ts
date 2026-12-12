import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ReticulumDmEvent } from './reticulum-chat';
import {
  ReticulumChatDatabase,
  reticulumDmConversationId,
} from './reticulum-chat-db';

const OWNER = 'QaU2XUB6iMgM9YUJnYRkxwVKJd322hJh91';
const PEER = 'QeLB8NZBjQkWYkRdw3renvRgB63DWR9E5E';
const CONVERSATION_ID = reticulumDmConversationId(OWNER, PEER);

function tempDbPath(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rchat-dm-unread-test-'));
  return path.join(root, 'reticulum-chat.db');
}

function directEvent(
  eventId: string,
  senderAddress: string,
  recipientAddress: string,
  timestamp: number,
  eventType: ReticulumDmEvent['eventType'] = 'message',
  targetEventId?: string
): ReticulumDmEvent {
  return {
    eventId,
    conversationId: CONVERSATION_ID,
    senderAddress,
    recipientAddress,
    senderPublicKey: `public-key-${senderAddress}`,
    senderSeq: timestamp,
    timestamp,
    eventType,
    targetEventId,
    payload: `payload-${eventId}`,
    payloadHash: `hash-${eventId}`,
    signature: `signature-${eventId}`,
  };
}

describe('Reticulum DM unread count and deleted messages', () => {
  const databases: ReticulumChatDatabase[] = [];

  afterEach(() => {
    while (databases.length) databases.pop()?.close();
  });

  const openDb = () => {
    const db = new ReticulumChatDatabase(tempDbPath());
    databases.push(db);
    return db;
  };

  it('does not count a message its sender deleted before it was read', () => {
    const db = openDb();
    const base = Date.now() - 10_000;
    expect(
      db.insertDirectEvent(directEvent('sent', PEER, OWNER, base + 1), false)
    ).toBe(true);
    expect(db.getDirectSummaries(OWNER)[0]?.unreadCount).toBe(1);

    expect(
      db.insertDirectEvent(
        directEvent('deletion', PEER, OWNER, base + 2, 'delete', 'sent'),
        false
      )
    ).toBe(true);

    expect(db.getDirectSummaries(OWNER)[0]?.unreadCount).toBe(0);
    expect(db.getDirectSummaries(OWNER, PEER)[0]?.unreadCount).toBe(0);
  });

  it('stays read after the chat is read up to the newest message it shows', () => {
    // The chat shows the older message only, so it is read up to that one:
    // the deleted message, newer than it, must not keep the chat unread.
    const db = openDb();
    const base = Date.now() - 10_000;
    db.insertDirectEvent(directEvent('shown', PEER, OWNER, base + 1), false);
    db.insertDirectEvent(directEvent('sent', PEER, OWNER, base + 3), false);
    db.insertDirectEvent(
      directEvent('deletion', PEER, OWNER, base + 4, 'delete', 'sent'),
      false
    );

    db.markDirectRead(CONVERSATION_ID, OWNER, base + 1);

    expect(db.getDirectSummaries(OWNER)[0]?.unreadCount).toBe(0);
  });

  it('still counts the other unread messages of that chat', () => {
    const db = openDb();
    const base = Date.now() - 10_000;
    db.insertDirectEvent(directEvent('kept', PEER, OWNER, base + 1), false);
    db.insertDirectEvent(directEvent('sent', PEER, OWNER, base + 2), false);
    db.insertDirectEvent(directEvent('later', PEER, OWNER, base + 3), false);
    db.insertDirectEvent(
      directEvent('deletion', PEER, OWNER, base + 4, 'delete', 'sent'),
      false
    );

    expect(db.getDirectSummaries(OWNER)[0]?.unreadCount).toBe(2);
  });

  it('counts a message that only an edit replaced', () => {
    const db = openDb();
    const base = Date.now() - 10_000;
    db.insertDirectEvent(directEvent('sent', PEER, OWNER, base + 1), false);
    db.insertDirectEvent(
      directEvent('edited', PEER, OWNER, base + 2, 'edit', 'sent'),
      false
    );

    expect(db.getDirectSummaries(OWNER)[0]?.unreadCount).toBe(1);
  });
});
