/**
 * The keys this account may seal new group events with
 * (docs/qchat-encryption.md, "Group keys").
 *
 * Main opens events with every key the account holds. Sealing NEW data uses
 * only the highest-numbered key that a CURRENT admin's key file holds: a key
 * known only from a file kept from a former admin is used to open older
 * events and is carried into new key files, but never seals anything new.
 * While such a key is above every current admin's key (or has the highest
 * current key's number and this Hub saw it after that key), the list has no
 * sending key at all: new data waits until a current admin's key
 * that file doesn't hold comes in a newer file, whatever its number, one
 * this Hub first saw after the kept key and in a file newer than it; the
 * highest such key then seals (`chatSendingKey` in groupKeyUnion.ts).
 *
 * The group key loader sets one sending key per (account, group, scope) after
 * each load and clears it when the list has none; every key is dropped (and
 * zeroed) on lock, sign-out and account switch. Readers get a copy they may
 * zero.
 */
import {
  E2E_KEY_BYTES,
  isValidGroupKeyNumber,
  keyFingerprint,
} from '../../../electron/src/reticulum-e2e';

export type GroupSendingKeyScope = 'g' | 'a';

export type GroupSendingKey = {
  keyNumber: number;
  /** keyFingerprint(key): 16 lowercase hex. */
  fingerprint: string;
  /** The 32 key bytes. */
  key: Uint8Array;
};

const keys = new Map<string, GroupSendingKey>();
const listeners = new Set<() => void>();

function slotKey(account: string, groupId: number, scope: string) {
  return `${account}|${groupId}|${scope}`;
}

function validArgs(account: unknown, groupId: unknown, scope: unknown) {
  return (
    typeof account === 'string' &&
    account.trim() !== '' &&
    Number.isSafeInteger(groupId) &&
    (groupId as number) > 0 &&
    (scope === 'g' || scope === 'a')
  );
}

function zero(entry: GroupSendingKey | undefined) {
  if (entry?.key) entry.key.fill(0);
}

function notify() {
  for (const listener of [...listeners]) {
    try {
      listener();
    } catch {
      // A listener's failure must not stop the others.
    }
  }
}

function validKey(value: GroupSendingKey | null | undefined) {
  if (!value) return false;
  if (!isValidGroupKeyNumber(value.keyNumber)) return false;
  if (!(value.key instanceof Uint8Array)) return false;
  if (value.key.length !== E2E_KEY_BYTES) return false;
  if (value.key.every((byte) => byte === 0)) return false;
  return (
    typeof value.fingerprint === 'string' &&
    value.fingerprint === keyFingerprint(value.key)
  );
}

/**
 * Sets (or with `key: null` clears) the sending key of one group list.
 * A key that isn't valid (number, 32 non-zero bytes, matching fingerprint)
 * clears the slot: nothing is ever sealed with a doubtful key.
 */
export function setGroupSendingKey(args: {
  account: string;
  groupId: number;
  scope: GroupSendingKeyScope;
  key: GroupSendingKey | null;
}): void {
  if (!validArgs(args?.account, args?.groupId, args?.scope)) return;
  const id = slotKey(args.account.trim(), args.groupId, args.scope);
  const previous = keys.get(id);
  if (!validKey(args.key)) {
    if (!previous) return;
    zero(previous);
    keys.delete(id);
    notify();
    return;
  }
  if (
    previous &&
    previous.keyNumber === args.key.keyNumber &&
    previous.fingerprint === args.key.fingerprint
  ) {
    return;
  }
  zero(previous);
  keys.set(id, {
    keyNumber: args.key.keyNumber,
    fingerprint: args.key.fingerprint,
    key: new Uint8Array(args.key.key),
  });
  notify();
}

/** A copy of the sending key of one group list, or null when none is held. */
export function getGroupSendingKey(args: {
  account: string;
  groupId: number;
  scope: GroupSendingKeyScope;
}): GroupSendingKey | null {
  if (!validArgs(args?.account, args?.groupId, args?.scope)) return null;
  const held = keys.get(slotKey(args.account.trim(), args.groupId, args.scope));
  if (!held) return null;
  return {
    keyNumber: held.keyNumber,
    fingerprint: held.fingerprint,
    key: new Uint8Array(held.key),
  };
}

/**
 * Drops (and zeroes) the sending keys of `account`, or of every account when
 * none is given: on lock, sign-out and account switch.
 */
export function dropGroupSendingKeys(account?: string): void {
  let changed = false;
  for (const [id, entry] of [...keys]) {
    if (account === undefined || id.startsWith(`${account}|`)) {
      zero(entry);
      keys.delete(id);
      changed = true;
    }
  }
  if (changed) notify();
}

/** Calls `cb` after any change. Returns the unsubscribe. */
export function subscribeGroupSendingKeys(cb: () => void): () => void {
  if (typeof cb !== 'function') return () => {};
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}
