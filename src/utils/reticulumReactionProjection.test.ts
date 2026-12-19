import { describe, expect, it } from 'vitest';
import { projectReticulumReactionReferences } from './reticulumReactionProjection';

const reaction = ({
  eventId,
  eventType = 'reaction_add',
  content = '👍',
  sender = 'alice',
  targetEventId = 'message-1',
  timestamp,
}: {
  eventId: string;
  eventType?: 'reaction_add' | 'reaction_remove';
  content?: string;
  sender?: string;
  targetEventId?: string;
  timestamp: number;
}) => ({
  authorAddress: sender,
  authorSeq: timestamp,
  authorStreamId: `${sender}-stream`,
  encryptedPayload: JSON.stringify({ content, type: 'reaction' }),
  eventId,
  eventType,
  targetEventId,
  timestamp,
});

const sealedPayload =
  '{"e2e":1,"s":"g","kn":1,"kf":"0123456789abcdef","n":"AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA","c":"AAAAAAAAAAAAAAAAAAAAAA=="}';

describe('Reticulum reaction projection', () => {
  it('counts an encrypted reaction once main has opened it', () => {
    const waiting = {
      ...reaction({ eventId: 'reaction-sealed', timestamp: 10 }),
      encryptedPayload: sealedPayload,
      payloadState: 'waiting_key',
    };
    expect(projectReticulumReactionReferences([waiting])).toEqual({});

    const references = projectReticulumReactionReferences([
      {
        ...waiting,
        payloadState: 'opened',
        openedPayload: JSON.stringify({ content: '🎉', type: 'reaction' }),
      },
    ]);
    expect(Object.keys(references['message-1'].reactions)).toEqual(['🎉']);
    expect(references['message-1'].reactions['🎉'][0].sender).toBe('alice');
  });

  it('keeps add-only reactions when the event list refreshes', () => {
    const references = projectReticulumReactionReferences([
      reaction({ eventId: 'reaction-1', timestamp: 10 }),
      { eventId: 'message-2', eventType: 'message', timestamp: 20 },
    ]);

    expect(references['message-1'].reactions['👍']).toHaveLength(1);
    expect(references['message-1'].reactions['👍'][0].sender).toBe('alice');
  });

  it('uses event order rather than arrival order', () => {
    const references = projectReticulumReactionReferences([
      reaction({
        eventId: 'reaction-remove',
        eventType: 'reaction_remove',
        timestamp: 20,
      }),
      reaction({ eventId: 'reaction-add', timestamp: 10 }),
    ]);

    expect(references['message-1']).toBeUndefined();
  });

  it('uses author sequence when timestamps from one stream are skewed', () => {
    const add = reaction({ eventId: 'reaction-add', timestamp: 20 });
    const remove = reaction({
      eventId: 'reaction-remove',
      eventType: 'reaction_remove',
      timestamp: 10,
    });
    add.authorSeq = 1;
    remove.authorSeq = 2;

    expect(
      projectReticulumReactionReferences([remove, add])['message-1']
    ).toBeUndefined();
  });

  it('does not let one sender replace another sender reaction', () => {
    const references = projectReticulumReactionReferences([
      reaction({ eventId: 'reaction-1', sender: 'alice', timestamp: 10 }),
      reaction({ eventId: 'reaction-2', sender: 'bob', timestamp: 20 }),
    ]);

    expect(references['message-1'].reactions['👍']).toHaveLength(2);
  });

  it('keeps the name a reaction was sent as, with its sender from the event', () => {
    const add = reaction({ eventId: 'reaction-add', timestamp: 10 });
    add.encryptedPayload = JSON.stringify({
      asName: 'Second Name',
      content: '👍',
      sender: 'someone-else',
      type: 'reaction',
    });

    const references = projectReticulumReactionReferences([add]);
    const [shown] = references['message-1'].reactions['👍'];

    expect(shown).toMatchObject({ asName: 'Second Name', sender: 'alice' });
  });

  it('takes back a reaction removed under another of its sender’s names', () => {
    const add = reaction({ eventId: 'reaction-add', timestamp: 10 });
    const remove = reaction({
      eventId: 'reaction-remove',
      eventType: 'reaction_remove',
      timestamp: 20,
    });
    remove.encryptedPayload = JSON.stringify({
      asName: 'Second Name',
      content: '👍',
      type: 'reaction',
    });

    expect(
      projectReticulumReactionReferences([add, remove])['message-1']
    ).toBeUndefined();
  });
});
