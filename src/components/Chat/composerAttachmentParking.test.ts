import { describe, expect, it } from 'vitest';
import {
  attachmentParkingKey,
  hasComposerAttachments,
  swapParkedAttachments,
  type ComposerAttachments,
} from './composerAttachmentParking';

type Attachments = ComposerAttachments<string, string>;
const none: Attachments = { files: [], images: [] };

describe('swapParkedAttachments', () => {
  it('keeps a file in the channel it was picked in', () => {
    const parked = new Map<string, Attachments>();
    const inA: Attachments = { files: ['photo.jpg'], images: [] };

    const inB = swapParkedAttachments(parked, 'group:1/ch-a', 'group:1', inA);
    expect(inB).toEqual(none);
    expect(parked.get('group:1/ch-a')).toBe(inA);

    const backInA = swapParkedAttachments(
      parked,
      'group:1',
      'group:1/ch-a',
      inB
    );
    expect(backInA).toBe(inA);
    expect(parked.size).toBe(0);
  });

  it('parks a picture picked for a legacy group the same way', () => {
    const parked = new Map<string, Attachments>();
    const withImage: Attachments = { files: [], images: ['base64-picture'] };
    swapParkedAttachments(parked, 'group:1', 'group:2', withImage);
    expect(parked.get('group:1')).toBe(withImage);
  });

  it('keeps DMs apart like channels', () => {
    const parked = new Map<string, Attachments>();
    const forFirst: Attachments = { files: ['notes.pdf'], images: [] };
    const next = swapParkedAttachments(
      parked,
      'direct:Qfirst',
      'direct:Qsecond',
      forFirst
    );
    expect(next).toEqual(none);
    expect(
      swapParkedAttachments(parked, 'direct:Qsecond', 'direct:Qfirst', next)
    ).toBe(forFirst);
  });

  it('parks nothing for an empty composer', () => {
    const parked = new Map<string, Attachments>();
    swapParkedAttachments(parked, 'group:1', 'group:1/ch-a', none);
    expect(parked.size).toBe(0);
  });

  it('changes nothing when the key stays', () => {
    const parked = new Map<string, Attachments>();
    const current: Attachments = { files: ['a.pdf'], images: [] };
    expect(swapParkedAttachments(parked, 'group:1', 'group:1', current)).toBe(
      current
    );
    expect(parked.size).toBe(0);
  });

  it('does not park attachments without a key they belong to', () => {
    const parked = new Map<string, Attachments>();
    const current: Attachments = { files: ['a.pdf'], images: [] };
    expect(swapParkedAttachments(parked, null, 'group:1', current)).toEqual(
      none
    );
    expect(parked.size).toBe(0);
  });

  it('keeps each channel apart', () => {
    const parked = new Map<string, Attachments>();
    const a: Attachments = { files: ['a.jpg'], images: [] };
    const b: Attachments = { files: ['b.jpg'], images: [] };
    let current = swapParkedAttachments(
      parked,
      'group:1/ch-a',
      'group:1/ch-b',
      a
    );
    current = swapParkedAttachments(parked, 'group:1/ch-b', 'group:2', b);
    expect(current).toEqual(none);
    expect(
      swapParkedAttachments(parked, 'group:2', 'group:1/ch-b', current)
    ).toBe(b);
    expect(parked.get('group:1/ch-a')).toBe(a);
  });
});

describe('hasComposerAttachments', () => {
  it('sees files or pictures', () => {
    expect(hasComposerAttachments(none)).toBe(false);
    expect(hasComposerAttachments({ files: ['x'], images: [] })).toBe(true);
    expect(hasComposerAttachments({ files: [], images: ['p'] })).toBe(true);
  });
});

describe('attachmentParkingKey', () => {
  it('keeps the same conversation of two accounts apart', () => {
    const key = 'group:1';
    expect(attachmentParkingKey({ account: 'QaccountOne', key })).not.toBe(
      attachmentParkingKey({ account: 'QaccountTwo', key })
    );
    expect(attachmentParkingKey(null)).toBeNull();
  });
});
