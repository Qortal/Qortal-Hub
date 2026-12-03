import { afterEach, describe, expect, it, vi } from 'vitest';
import { keyFingerprint } from '../../../electron/src/reticulum-e2e';
import {
  dropGroupSendingKeys,
  getGroupSendingKey,
  setGroupSendingKey,
  subscribeGroupSendingKeys,
} from './e2eGroupKeys';

const keyOf = (fill: number) => new Uint8Array(32).fill(fill);
const sendingKey = (keyNumber: number, fill: number) => ({
  keyNumber,
  fingerprint: keyFingerprint(keyOf(fill)),
  key: keyOf(fill),
});
const slot = { account: 'Qa', groupId: 5, scope: 'g' as const };

afterEach(() => dropGroupSendingKeys());

describe('the group sending keys', () => {
  it('gives back a copy of the key set for a list', () => {
    const given = sendingKey(3, 3);
    setGroupSendingKey({ ...slot, key: given });
    // The caller's bytes are copied: zeroing them changes nothing held.
    given.key.fill(0);
    const first = getGroupSendingKey(slot);
    expect(first).toEqual(sendingKey(3, 3));
    first?.key.fill(0);
    expect(getGroupSendingKey(slot)?.key).toEqual(keyOf(3));
  });

  it('keeps lists apart by account, group and scope', () => {
    setGroupSendingKey({ ...slot, key: sendingKey(3, 3) });
    expect(getGroupSendingKey({ ...slot, account: 'Qb' })).toBeNull();
    expect(getGroupSendingKey({ ...slot, groupId: 6 })).toBeNull();
    expect(getGroupSendingKey({ ...slot, scope: 'a' })).toBeNull();
  });

  it.each([
    [
      'a wrong fingerprint',
      { ...sendingKey(3, 3), fingerprint: 'a'.repeat(16) },
    ],
    ['an all-zero key', { ...sendingKey(3, 3), key: new Uint8Array(32) }],
    ['a short key', { ...sendingKey(3, 3), key: new Uint8Array(16).fill(1) }],
    ['a bad number', { ...sendingKey(3, 3), keyNumber: 0 }],
  ])('clears the list rather than hold %s', (_name, key) => {
    setGroupSendingKey({ ...slot, key: sendingKey(2, 2) });
    setGroupSendingKey({ ...slot, key: key as never });
    expect(getGroupSendingKey(slot)).toBeNull();
  });

  it('clears a list given none', () => {
    setGroupSendingKey({ ...slot, key: sendingKey(2, 2) });
    setGroupSendingKey({ ...slot, key: null });
    expect(getGroupSendingKey(slot)).toBeNull();
  });

  it("drops one account's keys, or everyone's", () => {
    setGroupSendingKey({ ...slot, key: sendingKey(2, 2) });
    setGroupSendingKey({ ...slot, account: 'Qb', key: sendingKey(2, 2) });
    dropGroupSendingKeys('Qa');
    expect(getGroupSendingKey(slot)).toBeNull();
    expect(getGroupSendingKey({ ...slot, account: 'Qb' })).not.toBeNull();
    dropGroupSendingKeys();
    expect(getGroupSendingKey({ ...slot, account: 'Qb' })).toBeNull();
  });

  it('tells subscribers of each change, not of a key set again', () => {
    const listener = vi.fn();
    const unsubscribe = subscribeGroupSendingKeys(listener);
    setGroupSendingKey({ ...slot, key: sendingKey(2, 2) });
    setGroupSendingKey({ ...slot, key: sendingKey(2, 2) });
    expect(listener).toHaveBeenCalledTimes(1);
    setGroupSendingKey({ ...slot, key: sendingKey(3, 3) });
    dropGroupSendingKeys('Qa');
    expect(listener).toHaveBeenCalledTimes(3);
    unsubscribe();
    setGroupSendingKey({ ...slot, key: sendingKey(4, 4) });
    expect(listener).toHaveBeenCalledTimes(3);
  });

  it('ignores calls without a valid account, group or scope', () => {
    setGroupSendingKey({ ...slot, account: ' ', key: sendingKey(2, 2) });
    setGroupSendingKey({ ...slot, groupId: 0, key: sendingKey(2, 2) });
    expect(getGroupSendingKey({ ...slot, account: ' ' })).toBeNull();
    expect(getGroupSendingKey({ ...slot, groupId: 0 })).toBeNull();
  });
});
