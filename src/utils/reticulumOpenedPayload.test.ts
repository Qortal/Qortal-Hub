import { describe, expect, it } from 'vitest';
import { sealPayload } from '../../electron/src/reticulum-e2e';
import {
  reticulumDirectPayloadText,
  reticulumGroupPayloadText,
  reticulumPayloadFieldsChanged,
  reticulumPayloadState,
} from './reticulumOpenedPayload';

const plainPayload = JSON.stringify({ messageText: '<p>plain text</p>' });

const groupEnvelope = sealPayload({
  plaintext: JSON.stringify({ messageText: '<p>sealed text</p>' }),
  scope: 'g',
  key: new Uint8Array(32).fill(7),
  keyNumber: 1,
  info: {
    groupId: 42,
    channelId: 'general',
    eventId: 'event-1',
    authorAddress: 'Qauthor',
    eventType: 'message',
  },
});

const dmEnvelope = sealPayload({
  plaintext: JSON.stringify({ messageText: 'sealed dm' }),
  scope: 'd',
  key: new Uint8Array(32).fill(9),
  info: {
    conversationId: 'conversation-1',
    eventId: 'dm-1',
    senderAddress: 'Qsender',
    eventType: 'message',
  },
});

describe('reticulumPayloadState', () => {
  it('reads a plain payload as plain, whatever the copy claims', () => {
    expect(reticulumPayloadState({}, plainPayload)).toBe('plain');
    // A plain event carrying copied fields still shows its own signed text.
    const forged = {
      encryptedPayload: plainPayload,
      payloadState: 'opened',
      openedPayload: JSON.stringify({ messageText: 'other text' }),
    };
    expect(reticulumPayloadState(forged, forged.encryptedPayload)).toBe(
      'plain'
    );
    expect(reticulumGroupPayloadText(forged)).toBe(plainPayload);
  });

  it('reads an envelope main opened from its opened text', () => {
    const opened = {
      encryptedPayload: groupEnvelope,
      payloadState: 'opened',
      openedPayload: '{"messageText":"<p>sealed text</p>"}',
    };
    expect(reticulumPayloadState(opened, groupEnvelope)).toBe('opened');
    expect(reticulumGroupPayloadText(opened)).toBe(opened.openedPayload);
  });

  it('never reads an envelope that is not open as text', () => {
    for (const copy of [
      { payloadState: 'waiting_key' },
      { payloadState: 'opened' },
      { payloadState: 'plain' },
      {},
    ]) {
      const event = { ...copy, encryptedPayload: groupEnvelope };
      expect(reticulumPayloadState(event, groupEnvelope)).toBe('waiting_key');
      expect(reticulumGroupPayloadText(event)).toBeNull();
    }
    const unreadable = {
      encryptedPayload: groupEnvelope,
      payloadState: 'unreadable',
    };
    expect(reticulumPayloadState(unreadable, groupEnvelope)).toBe('unreadable');
    expect(reticulumGroupPayloadText(unreadable)).toBeNull();
  });

  it('reads DMs from their own payload field', () => {
    expect(reticulumDirectPayloadText({ payload: 'hello' })).toBe('hello');
    expect(
      reticulumDirectPayloadText({ payload: dmEnvelope, payloadState: 'plain' })
    ).toBeNull();
    expect(
      reticulumDirectPayloadText({
        payload: dmEnvelope,
        payloadState: 'opened',
        openedPayload: '{"messageText":"sealed dm"}',
      })
    ).toBe('{"messageText":"sealed dm"}');
  });
});

describe('reticulumPayloadFieldsChanged', () => {
  it('sees a change of state or of opened text', () => {
    expect(
      reticulumPayloadFieldsChanged(
        { payloadState: 'waiting_key' },
        { payloadState: 'opened', openedPayload: '{}' }
      )
    ).toBe(true);
    expect(
      reticulumPayloadFieldsChanged(
        { payloadState: 'opened', openedPayload: '{}' },
        { payloadState: 'waiting_key' }
      )
    ).toBe(true);
    expect(
      reticulumPayloadFieldsChanged(
        { payloadState: 'opened', openedPayload: '{"a":1}' },
        { payloadState: 'opened', openedPayload: '{"a":2}' }
      )
    ).toBe(true);
  });

  it("takes the sender's own copy without a state as plain", () => {
    expect(reticulumPayloadFieldsChanged({}, { payloadState: 'plain' })).toBe(
      false
    );
    expect(
      reticulumPayloadFieldsChanged(
        { payloadState: 'plain' },
        { payloadState: 'plain' }
      )
    ).toBe(false);
  });
});
