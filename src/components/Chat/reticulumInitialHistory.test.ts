import { describe, expect, it, vi } from 'vitest';
import {
  buildReticulumEditReference,
  buildReticulumInitialHistoryState,
  reticulumHistoryEnvelopeNeedsRefresh,
  reticulumPayloadStateNeedsRefresh,
} from './reticulumInitialHistory';

const message = (signature: string, overrides: Record<string, any> = {}) => ({
  signature,
  id: signature,
  eventType: 'message',
  sender: 'sender-a',
  message: signature,
  ...overrides,
});

describe('buildReticulumInitialHistoryState', () => {
  it('shows an encrypted message in its place once it opens', () => {
    const waiting = message('message-1', {
      message: '',
      messageText: '',
      text: '',
      reticulumPayloadPending: 'waiting_key',
      reticulumPayloadState: 'waiting_key',
    });
    const opened = message('message-1', {
      message: '<p>opened text</p>',
      messageText: '<p>opened text</p>',
      text: '<p>opened text</p>',
      reticulumPayloadState: 'opened',
    });
    const later = message('message-2');

    const result = buildReticulumInitialHistoryState([opened], {
      initialMessages: [waiting, later],
    });

    expect(result.messages).toEqual([opened, later]);
    expect(result.messages[0]).not.toHaveProperty('reticulumPayloadPending');

    // A copy with the same state leaves the message shown as it is.
    const again = buildReticulumInitialHistoryState(
      [{ ...opened, text: 'other' }],
      { initialMessages: result.messages }
    );
    expect(again.messages[0]).toBe(opened);
  });

  it('preserves ordered message content and refreshes duplicate metadata', () => {
    const reply = message('message-2', {
      repliedTo: 'message-1',
      attachments: [{ fileName: 'report.txt' }],
    });
    const result = buildReticulumInitialHistoryState([
      message('message-1', {
        senderName: 'Old name',
        privilegedMentionAuthorized: false,
      }),
      reply,
      message('message-1', {
        senderName: 'Current name',
        directMentionAuthorized: true,
        privilegedMentionAuthorized: true,
      }),
    ]);

    expect(result.messages).toHaveLength(2);
    expect(result.messages.map((item) => item.signature)).toEqual([
      'message-1',
      'message-2',
    ]);
    expect(result.messages[0]).toMatchObject({
      senderName: 'Current name',
      directMentionAuthorized: true,
      privilegedMentionAuthorized: true,
    });
    expect(result.messages[1]).toBe(reply);
  });

  it('projects reaction add and remove events by sender', () => {
    const result = buildReticulumInitialHistoryState([
      message('message-1'),
      {
        signature: 'reaction-1',
        eventType: 'reaction_add',
        chatReference: 'message-1',
        sender: 'sender-a',
        content: '👍',
      },
      {
        signature: 'reaction-2',
        eventType: 'reaction_add',
        chatReference: 'message-1',
        sender: 'sender-b',
        content: '👍',
      },
      {
        signature: 'reaction-3',
        eventType: 'reaction_remove',
        chatReference: 'message-1',
        sender: 'sender-a',
        content: '👍',
        contentState: false,
      },
    ]);

    expect(result.chatReferences['message-1'].reactions?.['👍']).toEqual([
      expect.objectContaining({ signature: 'reaction-2', sender: 'sender-b' }),
    ]);
  });

  it('projects edits and deletes without leaving a deleted message row', () => {
    const result = buildReticulumInitialHistoryState([
      message('message-1'),
      {
        signature: 'edit-1',
        eventType: 'edit',
        chatReference: 'message-1',
        sender: 'sender-a',
        decryptedData: { message: 'edited' },
        privilegedMentionAuthorized: true,
      },
      {
        signature: 'delete-1',
        eventType: 'delete',
        chatReference: 'message-1',
        sender: 'sender-a',
      },
    ]);

    expect(result.messages).toEqual([]);
    expect(result.chatReferences['message-1']).toEqual({ deleted: true });
    expect([...result.appliedEventIds]).toEqual([
      'message-1',
      'edit-1',
      'delete-1',
    ]);
  });

  it('preserves mixed edit and reaction state until a delete supersedes it', () => {
    const beforeDelete = buildReticulumInitialHistoryState([
      message('message-1', { tempSignature: 'temporary-1' }),
      {
        signature: 'reaction-1',
        eventType: 'reaction_add',
        chatReference: 'message-1',
        sender: 'sender-b',
        content: '❤️',
      },
      {
        signature: 'edit-1',
        eventType: 'edit',
        chatReference: 'message-1',
        sender: 'sender-a',
        decryptedData: { message: 'edited' },
      },
    ]);

    expect(beforeDelete.chatReferences['message-1']).toMatchObject({
      edit: { message: 'edited' },
      reactions: {
        '❤️': [expect.objectContaining({ signature: 'reaction-1' })],
      },
    });

    const afterDelete = buildReticulumInitialHistoryState([
      message('message-1', { tempSignature: 'temporary-1' }),
      {
        signature: 'delete-1',
        eventType: 'delete',
        chatReference: 'temporary-1',
        sender: 'sender-a',
      },
    ]);
    expect(afterDelete.messages).toEqual([]);
    expect(afterDelete.chatReferences['temporary-1']).toEqual({
      deleted: true,
    });
  });

  it('retains authoritative edit envelope metadata after decrypting content', () => {
    const edit = {
      signature: 'edit-1',
      eventType: 'edit',
      chatReference: 'message-1',
      sender: 'sender-a',
      senderName: 'Alice',
      timestamp: 42,
      privilegedMentionAuthorized: true,
      decryptedData: {
        message: 'edited',
        sender: 'spoofed-sender',
        senderName: 'Spoofed name',
        timestamp: 1,
      },
    };
    const result = buildReticulumInitialHistoryState([
      message('message-1'),
      edit,
    ]);

    expect(result.chatReferences['message-1'].edit).toMatchObject({
      message: 'edited',
      sender: 'sender-a',
      senderName: 'Alice',
      signature: 'edit-1',
      timestamp: 42,
      privilegedMentionAuthorized: true,
    });
    expect(
      reticulumHistoryEnvelopeNeedsRefresh(
        result.chatReferences['message-1'].edit,
        'Alice',
        true
      )
    ).toBe(false);

    const replayed = buildReticulumInitialHistoryState([edit], {
      initialMessages: result.messages,
      initialChatReferences: result.chatReferences,
    });
    expect(replayed.messages[0]).toBe(result.messages[0]);
    expect(replayed.chatReferences['message-1']).toBe(
      result.chatReferences['message-1']
    );

    const refreshed = buildReticulumInitialHistoryState(
      [{ ...edit, senderName: 'Alice Updated' }],
      {
        initialMessages: result.messages,
        initialChatReferences: result.chatReferences,
      }
    );
    expect(refreshed.chatReferences['message-1']).not.toBe(
      result.chatReferences['message-1']
    );
    expect(refreshed.chatReferences['message-1'].edit?.senderName).toBe(
      'Alice Updated'
    );
    expect(
      reticulumHistoryEnvelopeNeedsRefresh(
        refreshed.chatReferences['message-1'].edit,
        'Alice Updated',
        true
      )
    ).toBe(false);
  });

  it('requests one refresh for incomplete edit metadata and then reaches a fixed point', () => {
    const incompleteEdit = {
      signature: 'edit-1',
      sender: 'sender-a',
      timestamp: 42,
      privilegedMentionAuthorized: false,
      message: 'edited',
    };
    expect(
      reticulumHistoryEnvelopeNeedsRefresh(incompleteEdit, 'Alice', true)
    ).toBe(true);

    const refreshed = buildReticulumInitialHistoryState(
      [
        {
          ...incompleteEdit,
          eventType: 'edit',
          chatReference: 'message-1',
          senderName: 'Alice',
          privilegedMentionAuthorized: true,
          decryptedData: { message: 'edited' },
        },
      ],
      {
        initialChatReferences: {
          'message-1': { edit: incompleteEdit },
        },
      }
    );
    const storedEdit = refreshed.chatReferences['message-1'].edit;
    expect(
      reticulumHistoryEnvelopeNeedsRefresh(storedEdit, 'Alice', true)
    ).toBe(false);

    const replayed = buildReticulumInitialHistoryState(
      [
        {
          ...incompleteEdit,
          eventType: 'edit',
          chatReference: 'message-1',
          senderName: 'Alice',
          privilegedMentionAuthorized: true,
          decryptedData: { message: 'edited' },
        },
      ],
      { initialChatReferences: refreshed.chatReferences }
    );
    expect(replayed.chatReferences['message-1']).toBe(
      refreshed.chatReferences['message-1']
    );
  });

  it('claims filtered events while keeping them out of rendered state', () => {
    const result = buildReticulumInitialHistoryState(
      [message('visible'), message('blocked', { sender: 'blocked-user' })],
      { shouldExclude: (item) => item.sender === 'blocked-user' }
    );

    expect(result.messages.map((item) => item.signature)).toEqual(['visible']);
    expect(result.appliedEventIds.has('blocked')).toBe(true);
  });

  it('only inserts the reconciled optimistic item', () => {
    const reconcileItem = vi.fn((item) => ({
      ...item,
      optimisticReconciled: true,
    }));
    const result = buildReticulumInitialHistoryState([message('message-1')], {
      reconcileItem,
    });

    expect(reconcileItem).toHaveBeenCalledOnce();
    expect(result.messages[0].optimisticReconciled).toBe(true);
  });

  it('merges a paginated batch into existing messages and references', () => {
    const existingReaction = {
      signature: 'reaction-existing',
      eventType: 'reaction_add',
      chatReference: 'message-current',
      sender: 'sender-b',
      content: '👍',
    };
    const initialReferences = {
      'message-current': {
        reactions: { '👍': [existingReaction] },
      },
    };
    const result = buildReticulumInitialHistoryState(
      [
        message('message-older', { timestamp: 1 }),
        {
          signature: 'reaction-new',
          eventType: 'reaction_add',
          chatReference: 'message-current',
          sender: 'sender-c',
          content: '👍',
        },
      ],
      {
        initialMessages: [message('message-current', { timestamp: 2 })],
        initialChatReferences: initialReferences,
      }
    );

    expect(result.messages.map((item) => item.signature)).toEqual([
      'message-current',
      'message-older',
    ]);
    expect(
      result.chatReferences['message-current'].reactions?.['👍']?.map(
        (reaction) => reaction.signature
      )
    ).toEqual(['reaction-existing', 'reaction-new']);
    expect(initialReferences['message-current'].reactions['👍']).toEqual([
      existingReaction,
    ]);
    expect([...result.appliedEventIds]).toEqual([
      'message-older',
      'reaction-new',
    ]);
  });
});

describe('reticulumPayloadStateNeedsRefresh', () => {
  it('converts an applied event again only when its payload state changed', () => {
    expect(reticulumPayloadStateNeedsRefresh('waiting_key', 'opened')).toBe(
      true
    );
    expect(reticulumPayloadStateNeedsRefresh('opened', 'waiting_key')).toBe(
      true
    );
    expect(reticulumPayloadStateNeedsRefresh('opened', 'opened')).toBe(false);
    expect(reticulumPayloadStateNeedsRefresh(undefined, 'opened')).toBe(false);
  });
});

describe('buildReticulumEditReference', () => {
  it('keeps the edit\'s own payload state and "Not encrypted" mark, never the payload\'s', () => {
    const edit = message('edit-1', {
      eventType: 'edit',
      chatReference: 'message-1',
      reticulumChat: true,
      reticulumPayloadState: 'plain',
      isNotEncrypted: true,
      decryptedData: {
        messageText: 'changed',
        // A payload can't set either.
        reticulumPayloadState: 'opened',
        isNotEncrypted: false,
      },
    });
    expect(buildReticulumEditReference(edit)).toMatchObject({
      messageText: 'changed',
      reticulumPayloadState: 'plain',
      isNotEncrypted: true,
    });
    const sealed = buildReticulumEditReference({
      ...edit,
      reticulumPayloadState: 'opened',
      isNotEncrypted: false,
    });
    expect(sealed).toMatchObject({
      reticulumPayloadState: 'opened',
      isNotEncrypted: false,
    });
  });

  it('leaves both out when the chat set neither', () => {
    const reference = buildReticulumEditReference(
      message('edit-2', {
        eventType: 'edit',
        reticulumPayloadState: 'forged',
        decryptedData: {
          messageText: 'x',
          reticulumPayloadState: 'plain',
          isNotEncrypted: true,
        },
      })
    );
    expect(reference).not.toHaveProperty('reticulumPayloadState');
    expect(reference).not.toHaveProperty('isNotEncrypted');
  });
});
