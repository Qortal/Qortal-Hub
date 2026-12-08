import { describe, expect, it } from 'vitest';
import { mergeChatPayloadUnderTransaction } from './chatPayloadMerge';
import { decodeBase64ForUIChatMessages } from '../qdn/encryption/group-encryption';

const tx = {
  sender: 'QMemberA',
  senderName: 'Member-A',
  senderPublicKey: 'pubA',
  recipient: 'QMemberB',
  signature: 'sigA',
  timestamp: 1000,
  reference: 'refA',
  txGroupId: 5,
  chatReference: 'chatRefA',
  data: 'AAAA',
};
const forged = {
  sender: 'QPublisher',
  senderName: 'Publisher',
  senderPublicKey: 'pubP',
  recipient: 'QOther',
  signature: 'sigP',
  timestamp: 9999,
  reference: 'refP',
  txGroupId: 9,
  chatReference: 'chatRefP',
};
const toB64 = (o: unknown) =>
  btoa(unescape(encodeURIComponent(JSON.stringify(o))));

describe('mergeChatPayloadUnderTransaction', () => {
  it("keeps the transaction's own identity and ordering fields", () => {
    const out = mergeChatPayloadUnderTransaction(tx, forged);
    for (const k of Object.keys(forged)) expect(out[k]).toBe((tx as any)[k]);
  });
  it('does not let the payload add identity fields the transaction lacks', () => {
    const out = mergeChatPayloadUnderTransaction({ signature: 's' }, forged);
    expect(out.sender).toBeUndefined();
    expect(out.senderName).toBeUndefined();
  });
  it('still passes the content fields through', () => {
    const out = mergeChatPayloadUnderTransaction(tx, {
      message: '<p>hi</p>',
      repliedTo: 'sigX',
      isEdited: true,
      reactions: { a: 1 },
      ...forged,
    });
    expect(out.message).toBe('<p>hi</p>');
    expect(out.repliedTo).toBe('sigX');
    expect(out.isEdited).toBe(true);
    expect(out.reactions).toEqual({ a: 1 });
    expect(out.data).toBe('AAAA');
  });
  it('copes with a missing or non-object payload', () => {
    expect(mergeChatPayloadUnderTransaction(tx, null)).toEqual(tx);
    expect(mergeChatPayloadUnderTransaction(tx, 'x')).toEqual(tx);
  });
});

describe('decodeBase64ForUIChatMessages', () => {
  it("shows the transaction's sender, name and time, not the payload's", () => {
    const [m] = decodeBase64ForUIChatMessages([
      { ...tx, data: toB64({ message: '<p>hi</p>', ...forged }) },
    ]);
    expect(m.sender).toBe('QMemberA');
    expect(m.senderName).toBe('Member-A');
    expect(m.timestamp).toBe(1000);
    expect(m.signature).toBe('sigA');
    expect(m.message).toBe('<p>hi</p>');
  });
});
