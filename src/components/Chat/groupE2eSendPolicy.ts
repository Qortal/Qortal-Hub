/**
 * Whether a new group event goes out plain, sealed (and with which key), or
 * waits (docs/qchat-encryption.md, "Encrypted group messages").
 *
 * Pure: every input is passed in, except the sending keys, which are read
 * from the registry (`getGroupSendingKey`) so a key is only ever handed out
 * as a copy the caller zeroes after sealing.
 *
 * The rules:
 * - In a public group everything is plain.
 * - With the send switch on, a private group encrypts when this PC records it
 *   as encrypting (for any reason), or when its group key list's newest entry
 *   lists its recipients (a key an updated Hub published), or while it waits
 *   for a group key this window published (until a load finds the file and
 *   records it, or the wait ends). Groups with only older key files stay
 *   plain; their admins see "Turn on encryption". While
 *   a group that isn't recorded is on its first key load, or that load
 *   couldn't check the key list (network), events wait: a check that failed
 *   is never taken as "no key". A group none of whose admins has a
 *   registered name is plain only while nothing here says a key exists
 *   (see `groupEncrypts`).
 *   A member the newest key file leaves out waits for the key whether or not
 *   the group is recorded: that file may have turned encryption on, and only
 *   those in it can tell (nothing is sent plain). Where
 *   that can't be told, admins-only events wait too: they never seal, as a
 *   sealed event would switch the group to encrypted with no admin's choice.
 * - With the switch off no group starts encrypting: a group encrypts only
 *   when sealed events were stored on this PC (`envelopeStored`, plan
 *   section 4: a group that already encrypts keeps encrypting, never plain).
 *   A record from a key with recipients or a key notice alone doesn't make it
 *   encrypt.
 * - Whether the group encrypts can't be told (no key state yet, the record
 *   unreadable, or with the switch off whether sealed events were stored
 *   here): a private group waits, never plain and never sealed (as DMs
 *   do when their state can't be read).
 * - Once a group encrypts, nothing goes out plain: an unknown privacy flag, a
 *   key list still loading or that couldn't be checked, no key file, no key
 *   for this account, or a newer key on its way all make the event wait.
 * - Scope `a` (admins only) is sealed only with the admin key: never with the
 *   group key, never plain. In a group that doesn't encrypt the decision is
 *   `plain` whatever the scope: the caller doesn't offer an admins-only
 *   message there, and refuses one marked elsewhere (the composer's
 *   `not_encrypted`).
 * - The key sealing new data is the registry's sending key: the highest key a
 *   current admin's file holds, set only while the newest current admin's
 *   file covers this account. A member the newest file doesn't name waits
 *   (no key is known to be the newest there); should a key be held there
 *   anyway, it seals only when it is the list's current key by number and
 *   fingerprint.
 * - After a key notice names a newer key, events wait until that key is held
 *   or the wait ends (`until`); the caller re-decides on
 *   `subscribeGroupSendingKeys` and when `until` passes.
 * - When the highest key known is held only in a key file no current admin
 *   publishes (a former admin's, kept here), the list has no sending key
 *   (`sendingKeyWithheld`): events wait until a current admin makes a new
 *   key, before any other key rule, never plain and never with a lower key
 *   (one the newer key replaced may be held by someone it left out).
 */
import type { GroupKeyStateInfo } from '../Group/groupE2eKeyLoader';
import {
  getGroupSendingKey,
  type GroupSendingKey,
} from '../../lib/reticulum/e2eGroupKeys';

export type GroupSendScope = 'g' | 'a';

export type GroupSendWaitReason =
  /** `isPrivate` is still null. */
  | 'privacy_unknown'
  /** The key state is loading, and nothing is held yet. */
  | 'checking'
  /** The key list couldn't be checked (network, no admin names, marker). */
  | 'check_failed'
  /** The group encrypts, but no key file was found. */
  | 'no_file'
  /** The newest key doesn't include this account (and its key isn't newest). */
  | 'not_covered'
  /** A notice named a newer key; wait for it until `until`. */
  | 'awaiting_key'
  /** Admins only was asked for, and no admin key is held. */
  | 'no_admin_key'
  /**
   * The highest key known is held only in a key file no current admin
   * publishes: a current admin needs to make a new key.
   */
  | 'newest_key_not_current'
  | 'locked';

export type GroupSendDecision =
  | { mode: 'plain' }
  | { mode: 'seal'; scope: GroupSendScope; key: GroupSendingKey }
  | { mode: 'wait'; reason: GroupSendWaitReason; until?: number };

type KeyStatePair = { g?: GroupKeyStateInfo; a?: GroupKeyStateInfo } | null;

function hasRecipients(info: GroupKeyStateInfo | undefined) {
  return (
    Array.isArray(info?.recipients) &&
    info.recipients.length > 0 &&
    info.recipients.every(
      (address) => typeof address === 'string' && address !== ''
    )
  );
}

/**
 * With the switch off, whether sealed events were stored here: true, false,
 * or null when that can't be read (the record unreadable, or recorded but
 * the flag unknown).
 */
function sealedEventsStoredHere(g: GroupKeyStateInfo): boolean | null {
  if (g.envelopeStored === true) return true;
  if (g.marked === false) return false;
  if (g.marked === true && g.envelopeStored === false) return false;
  return null;
}

/**
 * A group key this window published is waited for (`awaitingKey.own`), and
 * the wait hasn't ended by `now` (when given).
 */
function awaitingOwnGroupKey(g: GroupKeyStateInfo, now?: number) {
  const awaiting = g.awaitingKey;
  if (awaiting?.own !== true) return false;
  return now === undefined || awaiting.until > now;
}

/**
 * A key notice's wait runs for the list (`awaitingKey`): its end is a
 * number and hasn't passed by `now` (when given), as for a newer key's wait.
 */
function keyNoticeWaitRuns(g: GroupKeyStateInfo, now?: number) {
  const awaiting = g.awaitingKey;
  if (!awaiting || !Number.isFinite(awaiting.until)) return false;
  return now === undefined || awaiting.until > now;
}

/**
 * Whether the group encrypts. Switch on: recorded (for any reason), the g
 * list's newest entry has recipients, or the g list waits for a key this
 * window published (its file not found yet: messages wait for it rather
 * than go out plain). Switch off: sealed events were stored on this PC. Null
 * while that can't be told yet (privacy unknown with the switch on or sealed
 * events possibly stored, no key state, the record or its flag unreadable,
 * and with the switch on an unrecorded list's first load running or failed,
 * or the newest file leaving this account out). With the switch on, an
 * unrecorded group none of whose admins has a registered name is plain,
 * unless a key notice's wait runs for it (null then).
 */
export function groupEncrypts(input: {
  sendSwitchOn: boolean;
  isPrivate: boolean | null;
  keyState: KeyStatePair;
  /** When given, a key's wait that ended by then no longer counts. */
  now?: number;
}): boolean | null {
  const switchOn = input?.sendSwitchOn === true;
  if (input?.isPrivate === false) return false;
  const g = input?.keyState?.g;
  if (input?.isPrivate !== true) {
    // With the switch off, a group of unknown privacy stays as it was unless
    // sealed events were (or may have been) stored here for it.
    if (!switchOn && (!g || g.marked !== true || g.envelopeStored === false))
      return false;
    return null;
  }
  if (!g) return null;
  if (!switchOn) {
    // Off never starts encrypting a group: only one whose sealed events this
    // PC stored keeps encrypting.
    return sealedEventsStoredHere(g);
  }
  if (g.marked === true) return true;
  if (hasRecipients(g)) return true;
  if (awaitingOwnGroupKey(g, input.now)) return true;
  // The record couldn't be read: the group may encrypt.
  if (g.marked !== false) return null;
  // No admin has a registered name now. That doesn't show no key was ever
  // published: a key file stays up under a name its admin sold. So it is
  // plain, like a group with no key file, only while nothing here says a key
  // exists: nothing records it, no key kept here lists recipients (above),
  // and no key notice's wait runs (an admin's notice names a key; the load
  // after a first-key notice records the group: groupE2eKeyLoader.ts).
  if (g.state === 'error' && g.errorReason === 'no_admin_names')
    return keyNoticeWaitRuns(g, input.now) ? null : false;
  // Not recorded as encrypting, and the first load hasn't said yet whether
  // an updated Hub published a key for it, or couldn't check.
  if (g.state === 'loading' || g.state === 'error') return null;
  // The newest key file leaves this account out: whether it lists its
  // recipients (an updated Hub's key, which turns encryption on) can be read
  // only by those in it, so it can't be told here.
  if (g.state === 'not_covered') return null;
  return false;
}

function wait(reason: GroupSendWaitReason, until?: number): GroupSendDecision {
  return until === undefined
    ? { mode: 'wait', reason }
    : { mode: 'wait', reason, until };
}

function zero(key: GroupSendingKey | null) {
  if (key?.key instanceof Uint8Array) key.key.fill(0);
}

/** A notice named a key above the one held, and its wait hasn't ended. */
function awaitingNewerKey(
  info: GroupKeyStateInfo,
  key: GroupSendingKey | null,
  now: number
): { until: number } | null {
  const awaiting = info.awaitingKey;
  if (!awaiting) return null;
  if (!Number.isFinite(awaiting.until) || !(awaiting.until > now)) return null;
  if (key && key.keyNumber >= awaiting.keyNumber) return null;
  return { until: awaiting.until };
}

/** The decision for one key list of a group that encrypts. */
function decideScope(
  scope: GroupSendScope,
  info: GroupKeyStateInfo | undefined,
  key: GroupSendingKey | null,
  now: number
): GroupSendDecision {
  const noKey: GroupSendWaitReason =
    scope === 'a' ? 'no_admin_key' : 'checking';
  if (!info) return wait(noKey);
  // A former admin's kept file holds a key above every current admin's: no
  // key seals until a current admin makes a new one, not the kept key (only
  // current admins' keys seal new data) and not the lower current key (the
  // newer key may have left out someone who holds it).
  if (info.sendingKeyWithheld === 'newest_key_not_current')
    return wait('newest_key_not_current');
  const awaiting = awaitingNewerKey(info, key, now);
  if (awaiting) return wait('awaiting_key', awaiting.until);
  switch (info.state) {
    case 'covered':
      return key ? { mode: 'seal', scope, key } : wait('checking');
    case 'not_covered':
      // The newest file doesn't name this account, so the newest key isn't
      // known here and none seals. A belt for a key held anyway: only the
      // list's current key, by number and fingerprint.
      if (
        key &&
        typeof info.currentFingerprint === 'string' &&
        key.keyNumber === info.currentKeyNumber &&
        key.fingerprint === info.currentFingerprint
      ) {
        return { mode: 'seal', scope, key };
      }
      return wait(scope === 'a' ? 'no_admin_key' : 'not_covered');
    case 'no_key':
      return wait(scope === 'a' ? 'no_admin_key' : 'no_file');
    case 'error':
      if (info.errorReason === 'no_file') {
        return wait(scope === 'a' ? 'no_admin_key' : 'no_file');
      }
      return wait('check_failed');
    default:
      return wait('checking');
  }
}

export function decideGroupSend(input: {
  sendSwitchOn: boolean;
  isPrivate: boolean | null;
  keyState: KeyStatePair;
  wantScope: GroupSendScope;
  account: string;
  groupId: number;
  locked: boolean;
  now: number;
}): GroupSendDecision {
  const encrypts = groupEncrypts({
    sendSwitchOn: input?.sendSwitchOn,
    isPrivate: input?.isPrivate,
    keyState: input?.keyState ?? null,
    now: input?.now,
  });
  if (encrypts === false) return { mode: 'plain' };
  if (input.locked !== false) return wait('locked');
  if (input.isPrivate !== true) return wait('privacy_unknown');
  const scope: GroupSendScope = input.wantScope === 'a' ? 'a' : 'g';
  if (encrypts === null) {
    // Whether the group encrypts can't be told yet: wait, never plain, and
    // never seal either (a sealed event, of either scope, would record the
    // group as encrypting on every Hub that stores it).
    const g = input.keyState?.g;
    if (!g || g.state === 'loading') return wait('checking');
    // With the switch on, a member the newest key file leaves out waits for
    // the group key whatever the scope, with that list's own wait (a key
    // only a former admin's file holds, a newer key on its way, or not
    // covered). Anything else couldn't be checked: with the switch
    // off that is the record that couldn't be read.
    if (input.sendSwitchOn !== true || g.state !== 'not_covered') {
      return wait('check_failed');
    }
    const groupKey = getGroupSendingKey({
      account: input.account,
      groupId: input.groupId,
      scope: 'g',
    });
    const groupWait = decideScope('g', g, groupKey, input.now);
    zero(groupKey);
    return groupWait.mode === 'wait' ? groupWait : wait('not_covered');
  }
  const key = getGroupSendingKey({
    account: input.account,
    groupId: input.groupId,
    scope,
  });
  const decision = decideScope(scope, input.keyState?.[scope], key, input.now);
  if (decision.mode !== 'seal') zero(key);
  return decision;
}
