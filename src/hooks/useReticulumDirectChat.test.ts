import { describe, expect, it } from 'vitest';
import {
  isReticulumDmEventForConversation,
  projectReticulumDmEvents,
  reticulumDmEventToChatMessage,
  type ReticulumDmEvent,
} from './useReticulumDirectChat';

const event = (
  overrides: Partial<ReticulumDmEvent> &
    Pick<ReticulumDmEvent, 'eventId' | 'eventType' | 'senderAddress'>
): ReticulumDmEvent => ({
  conversationId: 'conversation',
  recipientAddress: overrides.senderAddress === 'alice' ? 'bob' : 'alice',
  senderPublicKey: 'public-key',
  senderSeq: 1,
  timestamp: 1,
  payload: '',
  payloadHash: 'hash',
  signature: 'signature',
  ...overrides,
});

describe('Reticulum DM event projection', () => {
  it('does not let DM payload data replace verified event metadata', () => {
    const message = event({
      eventId: 'message-1',
      eventType: 'edit',
      senderAddress: 'alice',
      recipientAddress: 'bob',
      senderName: 'Alice',
      targetEventId: 'verified-target',
      replyToEventId: 'verified-reply',
      timestamp: 42,
      expiresAt: 1234,
      payload: JSON.stringify({
        chatReference: 'spoofed-target',
        messageText: 'hello',
        otherData: {
          id: 'spoofed-id',
          signature: 'spoofed-signature',
          eventType: 'delete',
          sender: 'mallory',
          senderAddress: 'mallory',
          senderName: 'Mallory',
          recipientAddress: 'mallory-recipient',
          timestamp: 1,
          expiresAt: 2,
          messageText: 'spoofed message',
          chatReference: 'spoofed-target',
          repliedTo: 'spoofed-reply',
          reticulumChat: false,
          reticulumDirect: false,
          reticulumDeliveryStatus: 'pending',
          decryptedData: { content: 'spoofed' },
        },
      }),
    });

    expect(reticulumDmEventToChatMessage(message)).toMatchObject({
      id: 'message-1',
      signature: 'message-1',
      eventType: 'edit',
      sender: 'alice',
      senderAddress: 'alice',
      senderName: 'Alice',
      recipientAddress: 'bob',
      timestamp: 42,
      expiresAt: 1234,
      chatReference: 'verified-target',
      repliedTo: 'verified-reply',
      messageText: 'hello',
      reticulumChat: true,
      reticulumDirect: true,
      reticulumDeliveryStatus: undefined,
      decryptedData: expect.objectContaining({
        sender: 'mallory',
      }),
    });
  });

  it('projects reaction state onto its target without rendering action events', () => {
    const message = event({
      eventId: 'message-1',
      eventType: 'message',
      senderAddress: 'alice',
      payload: 'hello',
    });
    const reaction = event({
      eventId: 'reaction-1',
      eventType: 'reaction_add',
      senderAddress: 'bob',
      targetEventId: message.eventId,
      timestamp: 2,
      payload: JSON.stringify({
        otherData: { content: '👍', contentState: true, type: 'reaction' },
      }),
    });

    const projected = projectReticulumDmEvents([message, reaction]);

    expect(projected.messages).toHaveLength(1);
    expect(
      projected.chatReferences[message.eventId].reactions?.['👍']?.[0]?.sender
    ).toBe('bob');
  });

  it('applies reaction removal as the latest sender state', () => {
    const message = event({
      eventId: 'message-1',
      eventType: 'message',
      senderAddress: 'alice',
    });
    const add = event({
      eventId: 'reaction-1',
      eventType: 'reaction_add',
      senderAddress: 'bob',
      targetEventId: message.eventId,
      timestamp: 2,
      payload: JSON.stringify({ otherData: { content: '😂' } }),
    });
    const remove = event({
      eventId: 'reaction-2',
      eventType: 'reaction_remove',
      senderAddress: 'bob',
      targetEventId: message.eventId,
      timestamp: 3,
      payload: JSON.stringify({ otherData: { content: '😂' } }),
    });

    const projected = projectReticulumDmEvents([remove, message, add]);

    expect(
      projected.chatReferences[message.eventId].reactions?.['😂']
    ).toBeUndefined();
  });

  it('keeps the name a reaction was sent as, with its sender from the event', () => {
    const message = event({
      eventId: 'message-1',
      eventType: 'message',
      senderAddress: 'alice',
    });
    const reaction = event({
      eventId: 'reaction-1',
      eventType: 'reaction_add',
      senderAddress: 'bob',
      targetEventId: message.eventId,
      timestamp: 2,
      payload: JSON.stringify({
        otherData: {
          asName: 'Second Name',
          content: '👍',
          sender: 'someone-else',
          senderAddress: 'someone-else',
        },
      }),
    });

    const projected = projectReticulumDmEvents([message, reaction]);

    expect(
      projected.chatReferences[message.eventId].reactions?.['👍']?.[0]
    ).toMatchObject({
      asName: 'Second Name',
      sender: 'bob',
      senderAddress: 'bob',
    });
  });

  it('takes back a reaction removed under another of its sender’s names', () => {
    const message = event({
      eventId: 'message-1',
      eventType: 'message',
      senderAddress: 'alice',
    });
    const add = event({
      eventId: 'reaction-1',
      eventType: 'reaction_add',
      senderAddress: 'bob',
      targetEventId: message.eventId,
      timestamp: 2,
      payload: JSON.stringify({ otherData: { content: '😂' } }),
    });
    const remove = event({
      eventId: 'reaction-2',
      eventType: 'reaction_remove',
      senderAddress: 'bob',
      targetEventId: message.eventId,
      timestamp: 3,
      payload: JSON.stringify({
        otherData: { asName: 'Second Name', content: '😂' },
      }),
    });

    const projected = projectReticulumDmEvents([message, add, remove]);

    expect(
      projected.chatReferences[message.eventId].reactions?.['😂']
    ).toBeUndefined();
  });

  it('allows only the original sender to delete a DM', () => {
    const message = event({
      eventId: 'message-1',
      eventType: 'message',
      senderAddress: 'alice',
    });
    const unauthorizedDelete = event({
      eventId: 'delete-1',
      eventType: 'delete',
      senderAddress: 'bob',
      targetEventId: message.eventId,
      timestamp: 2,
    });
    expect(
      projectReticulumDmEvents([message, unauthorizedDelete]).messages
    ).toHaveLength(1);

    const authorizedDelete = event({
      eventId: 'delete-2',
      eventType: 'delete',
      senderAddress: 'alice',
      targetEventId: message.eventId,
      timestamp: 3,
    });
    const projected = projectReticulumDmEvents([message, authorizedDelete]);
    expect(projected.messages).toHaveLength(0);
    expect(projected.chatReferences[message.eventId].deleted).toBe(true);
  });
});

describe('Reticulum DM end-to-end envelopes', () => {
  const sealedPayload =
    '{"e2e":1,"s":"d","n":"AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA","c":"AAAAAAAAAAAAAAAAAAAAAA==","expiryDurationMs":0}';

  it('shows the text main opened', () => {
    const message = reticulumDmEventToChatMessage(
      event({
        eventId: 'message-1',
        eventType: 'message',
        senderAddress: 'alice',
        payload: sealedPayload,
        payloadState: 'opened',
        openedPayload: JSON.stringify({ messageText: '<p>opened</p>' }),
      })
    );
    expect(message).toMatchObject({
      messageText: '<p>opened</p>',
      reticulumPayloadState: 'opened',
    });
    expect(message.reticulumPayloadPending).toBeUndefined();
  });

  it('shows an envelope that is not open as waiting, never as text', () => {
    for (const payloadState of ['waiting_key', 'unreadable'] as const) {
      const message = reticulumDmEventToChatMessage(
        event({
          eventId: 'message-1',
          eventType: 'message',
          senderAddress: 'alice',
          payload: sealedPayload,
          payloadState,
        })
      );
      expect(message).toMatchObject({
        messageText: '',
        text: '',
        reticulumPayloadPending: payloadState,
        reticulumPayloadState: payloadState,
      });
    }
  });

  it('leaves a message as it was while its edit waits for its key', () => {
    const { messages, chatReferences } = projectReticulumDmEvents([
      event({
        eventId: 'message-1',
        eventType: 'message',
        senderAddress: 'alice',
        payload: JSON.stringify({ messageText: 'first' }),
      }),
      event({
        eventId: 'edit-1',
        eventType: 'edit',
        senderAddress: 'alice',
        targetEventId: 'message-1',
        timestamp: 2,
        payload: sealedPayload,
        payloadState: 'waiting_key',
      }),
    ]);
    expect(messages[0].messageText).toBe('first');
    expect(chatReferences['message-1']?.edit).toBeUndefined();
  });
});

describe('Reticulum DM live conversation filtering', () => {
  it('does not place an unrelated DM event in Saved Messages', () => {
    expect(
      isReticulumDmEventForConversation(
        {
          conversationId: 'alice-and-bob',
          senderAddress: 'alice',
          recipientAddress: 'bob',
        },
        'alice-saved',
        'alice',
        'alice'
      )
    ).toBe(false);
  });

  it('accepts only exact self-to-self events in Saved Messages', () => {
    expect(
      isReticulumDmEventForConversation(
        {
          conversationId: 'alice-saved',
          senderAddress: 'alice',
          recipientAddress: 'alice',
        },
        'alice-saved',
        'alice',
        'alice'
      )
    ).toBe(true);
  });

  it('requires both the conversation ID and normal DM participant pair', () => {
    expect(
      isReticulumDmEventForConversation(
        {
          conversationId: 'alice-and-bob',
          senderAddress: 'bob',
          recipientAddress: 'alice',
        },
        'alice-and-bob',
        'alice',
        'bob'
      )
    ).toBe(true);
    expect(
      isReticulumDmEventForConversation(
        {
          conversationId: 'alice-and-bob',
          senderAddress: 'mallory',
          recipientAddress: 'alice',
        },
        'alice-and-bob',
        'alice',
        'bob'
      )
    ).toBe(false);
  });
});
