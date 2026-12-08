/**
 * The seal point of a group Q-Chat event (docs/qchat-encryption.md,
 * "Encrypted group messages"): turns the event's plaintext payload into what
 * is signed and sent.
 *
 * - `resolveGroupSendPlan` asks the send policy (`decideGroupSend`) and waits
 *   while a newer key is on its way (`awaiting_key`, at most until its
 *   `until`), re-deciding whenever the sending keys change. Every other wait
 *   throws `GroupSendWaitError`: nothing is signed or sent, and never plain.
 * - `buildGroupEventPayload` seals the payload with the plan's key, for the
 *   event's own signed fields (group, channel normalised as main signs it,
 *   event ID, author, type, scope), and keys the mention hashes per event.
 *   A plain plan gives today's payload and today's mention hashes.
 * - `groupEnvelopeExpiry` gives the expiry fields an envelope carries in the
 *   clear.
 *
 * The plan's key is a copy: the caller zeroes it once the payload is built.
 */
import {
  envelopeBytes,
  isE2eEnvelope,
  keyedMentionHash,
  mentionKey,
  normalizeE2eChannelId,
  sealPayload,
} from '../../../electron/src/reticulum-e2e';
import type { GroupSendingKey } from '../../lib/reticulum/e2eGroupKeys';
import type {
  GroupSendDecision,
  GroupSendScope,
  GroupSendWaitReason,
} from './groupE2eSendPolicy';

/** How often a waiting send looks again, besides key changes. */
export const GROUP_SEND_AWAIT_POLL_MS = 1_000;
/** The longest a send waits for a newer key (the hold is 2 minutes). */
export const GROUP_SEND_AWAIT_MAX_MS = 2 * 60_000 + 10_000;

export class GroupSendWaitError extends Error {
  readonly reason: GroupSendWaitReason;

  constructor(reason: GroupSendWaitReason) {
    super(`group_send_wait:${reason}`);
    this.name = 'GroupSendWaitError';
    this.reason = reason;
  }
}

export function isGroupSendWaitError(
  error: unknown
): error is GroupSendWaitError {
  return (
    error instanceof GroupSendWaitError ||
    (!!error &&
      typeof error === 'object' &&
      (error as { name?: unknown }).name === 'GroupSendWaitError' &&
      typeof (error as { reason?: unknown }).reason === 'string')
  );
}

export type GroupSendPlan =
  | { mode: 'plain' }
  | { mode: 'seal'; scope: GroupSendScope; key: GroupSendingKey };

/** Zeroes a plan's key copy (a plain plan holds none). */
export function zeroGroupSendPlan(plan: GroupSendPlan | null | undefined) {
  if (plan?.mode === 'seal' && plan.key?.key instanceof Uint8Array) {
    plan.key.key.fill(0);
  }
}

/**
 * The decision, waiting while a newer key is on its way. Re-decides when the
 * sending keys change, every `pollMs`, and when the wait's `until` passes.
 */
export async function resolveGroupSendPlan(options: {
  decide: () => GroupSendDecision;
  subscribe: (listener: () => void) => () => void;
  now?: () => number;
  pollMs?: number;
  maxWaitMs?: number;
}): Promise<GroupSendPlan> {
  const now = options.now ?? Date.now;
  const pollMs = options.pollMs ?? GROUP_SEND_AWAIT_POLL_MS;
  const deadline = now() + (options.maxWaitMs ?? GROUP_SEND_AWAIT_MAX_MS);
  for (;;) {
    const decision = options.decide();
    if (decision?.mode === 'plain') return { mode: 'plain' };
    if (decision?.mode === 'seal') {
      return { mode: 'seal', scope: decision.scope, key: decision.key };
    }
    const reason: GroupSendWaitReason =
      decision?.mode === 'wait' ? decision.reason : 'checking';
    const until = decision?.mode === 'wait' ? Number(decision.until) : NaN;
    const current = now();
    if (
      reason !== 'awaiting_key' ||
      !Number.isFinite(until) ||
      until <= current ||
      current >= deadline
    ) {
      throw new GroupSendWaitError(reason);
    }
    const delay = Math.max(
      0,
      Math.min(until - current, deadline - current, pollMs)
    );
    await new Promise<void>((resolve) => {
      let done = false;
      let unsubscribe: (() => void) | null = null;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        unsubscribe?.();
        resolve();
      };
      const timer = setTimeout(finish, delay);
      unsubscribe = options.subscribe(finish);
      if (done) unsubscribe();
    });
  }
}

function wholeMs(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return undefined;
  }
  return Math.min(Number.MAX_SAFE_INTEGER, Math.floor(value));
}

/**
 * The expiry fields a group envelope carries in the clear:
 * - a message: `expiryDurationMs` only when its sender chose one (0 = never),
 *   otherwise `expiresInMs` with the channel's expiry when it is sent (0 for
 *   none), which 3.0.x Hubs read since they can't read encrypted channel
 *   settings;
 * - `channel_*` settings: the payload's `expiryDurationMs` when it has one
 *   (create and update write the channel's expiry, 0 for none), so Hubs
 *   without the key keep the channel's expiry; nothing otherwise, as in the
 *   plain payload;
 * - edits, reactions, deletes and categories: none (an edit or delete
 *   follows its message's expiry).
 */
export function groupEnvelopeExpiry(input: {
  eventType: string;
  payloadExpiryDurationMs?: unknown;
  channelExpiryDurationMs?: unknown;
}): { expiryDurationMs?: number; expiresInMs?: number } {
  const eventType = String(input?.eventType || '');
  const own = wholeMs(input?.payloadExpiryDurationMs);
  if (eventType === 'message' || eventType === 'attachment_manifest') {
    if (own !== undefined) return { expiryDurationMs: own };
    return { expiresInMs: wholeMs(input?.channelExpiryDurationMs) ?? 0 };
  }
  if (eventType.startsWith('channel_')) {
    return own !== undefined ? { expiryDurationMs: own } : {};
  }
  return {};
}

/** The payload's own `expiryDurationMs`, when the payload is a JSON object. */
export function payloadExpiryDurationMs(plaintext: string): unknown {
  try {
    const parsed = JSON.parse(plaintext) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return undefined;
    }
    return (parsed as Record<string, unknown>).expiryDurationMs;
  } catch {
    return undefined;
  }
}

export type GroupEventPayloadSource =
  | string
  | ((context: { mentionTargets: Array<Record<string, unknown>> }) => string);

export type BuiltGroupEventPayload = {
  /** What is hashed, signed and sent: the envelope, or the plain payload. */
  encryptedPayload: string;
  /** The payload before sealing, for the sender's own copy; null when plain. */
  openedPayload: string | null;
  scope: GroupSendScope | null;
  mentionAddressHashes: string[];
  mentionTargets: Array<Record<string, unknown>>;
};

/**
 * The payload, mention hashes and mention targets of one event, sealed when
 * the plan says so. `mentionTargets` entries `{ type: 'user', address }` get
 * the address's hash; a `user` target that already carries a plain hash is
 * left out of a sealed event (it would name the person to anyone).
 */
export async function buildGroupEventPayload(input: {
  plan: GroupSendPlan;
  payload: GroupEventPayloadSource;
  info: {
    groupId: number;
    channelId: string;
    eventId: string;
    authorAddress: string;
    eventType: string;
  };
  mentionedAddresses?: string[];
  mentionTargets?: Array<Record<string, unknown>>;
  expiry?: { expiryDurationMs?: number; expiresInMs?: number };
  plainMentionHash: (address: string) => Promise<string>;
}): Promise<BuiltGroupEventPayload> {
  const { plan, info } = input;
  const sealing = plan?.mode === 'seal';
  let keyedMentionKey: Uint8Array | null = null;
  try {
    if (sealing) {
      keyedMentionKey = mentionKey(plan.key.key, {
        groupId: info.groupId,
        eventId: info.eventId,
      });
    }
    const hash = async (address: string) =>
      keyedMentionKey
        ? keyedMentionHash(keyedMentionKey, address)
        : await input.plainMentionHash(address);
    const addresses = (input.mentionedAddresses || [])
      .map((address) => (typeof address === 'string' ? address.trim() : ''))
      .filter(Boolean);
    const mentionAddressHashes = [
      ...new Set(await Promise.all(addresses.map(hash))),
    ];
    const mentionTargets: Array<Record<string, unknown>> = [];
    for (const target of input.mentionTargets || []) {
      if (!target || typeof target !== 'object') continue;
      if (target.type !== 'user') {
        mentionTargets.push(target);
        continue;
      }
      const address =
        typeof target.address === 'string' ? target.address.trim() : '';
      if (address) {
        mentionTargets.push({ type: 'user', addressHash: await hash(address) });
      } else if (!sealing && typeof target.addressHash === 'string') {
        mentionTargets.push({ type: 'user', addressHash: target.addressHash });
      }
    }
    const plaintext =
      typeof input.payload === 'function'
        ? input.payload({ mentionTargets })
        : input.payload;
    if (typeof plaintext !== 'string') {
      throw new TypeError('payload must be a string');
    }
    if (!sealing) {
      return {
        encryptedPayload: plaintext,
        openedPayload: null,
        scope: null,
        mentionAddressHashes,
        mentionTargets,
      };
    }
    const encryptedPayload = sealPayload({
      plaintext,
      scope: plan.scope,
      key: plan.key.key,
      keyNumber: plan.key.keyNumber,
      keyFingerprint: plan.key.fingerprint,
      info: {
        groupId: info.groupId,
        channelId: normalizeE2eChannelId(info.channelId),
        eventId: info.eventId,
        authorAddress: info.authorAddress,
        eventType: info.eventType,
      },
      ...(input.expiry || {}),
    });
    if (!isE2eEnvelope(encryptedPayload)) {
      throw new Error('sealing did not give an envelope');
    }
    return {
      encryptedPayload,
      openedPayload: plaintext,
      scope: plan.scope,
      mentionAddressHashes,
      mentionTargets,
    };
  } finally {
    keyedMentionKey?.fill(0);
  }
}

/** What a send would do now, without holding a key copy (for the UI). */
export type GroupSendPreview =
  | { mode: 'plain' }
  | { mode: 'seal'; scope: GroupSendScope; keyNumber: number }
  | { mode: 'wait'; reason: GroupSendWaitReason; until?: number };

export function previewGroupSend(
  decision: GroupSendDecision
): GroupSendPreview {
  if (decision?.mode === 'seal') {
    const keyNumber = decision.key?.keyNumber;
    if (decision.key?.key instanceof Uint8Array) decision.key.key.fill(0);
    return { mode: 'seal', scope: decision.scope, keyNumber };
  }
  if (decision?.mode === 'wait') {
    return decision.until === undefined
      ? { mode: 'wait', reason: decision.reason }
      : { mode: 'wait', reason: decision.reason, until: decision.until };
  }
  return { mode: 'plain' };
}

/**
 * Whether the joiner's automatic welcome may go now (it goes only once the
 * joiner holds the group key):
 * - sealed: yes; waiting: not yet (it runs again when the keys change);
 * - plain: in a public group, or with the send switch off (a group this PC
 *   doesn't know to encrypt stays as today); with the switch on, in
 *   a private group only where its key list covers this account or there is
 *   no key file. A joiner the newest key file leaves out can't tell an older
 *   file from a key an updated Hub published (its recipients are readable
 *   only to those in it), so the welcome waits for the key there: a late
 *   welcome, or none after the 24-hour window, never a plain one in a group
 *   that encrypts.
 */
export function groupWelcomeMayGo(input: {
  sendSwitchOn: boolean;
  isPrivate: boolean | null;
  /** The group key list's state (`GroupKeyStateInfo.state`). */
  groupKeyState: string | null | undefined;
  decision: GroupSendPreview;
}): boolean {
  if (input?.decision?.mode === 'seal') return true;
  if (input?.decision?.mode !== 'plain') return false;
  if (input.isPrivate === false || input.sendSwitchOn !== true) return true;
  return input.groupKeyState === 'covered' || input.groupKeyState === 'no_key';
}

/**
 * The bytes a payload of `plainBytes` takes once sent: the envelope's size
 * when the preview seals (with the expiry fields it would carry), else as is.
 */
export function groupPayloadSentBytes(
  plainBytes: number,
  preview: GroupSendPreview | null | undefined,
  expiry: { expiryDurationMs?: number; expiresInMs?: number } = {}
): number {
  const bytes = Math.max(0, Math.floor(Number(plainBytes) || 0));
  if (preview?.mode !== 'seal') return bytes;
  try {
    return envelopeBytes(bytes, {
      scope: preview.scope,
      keyNumber: preview.keyNumber,
      ...expiry,
    });
  } catch {
    return bytes;
  }
}

/**
 * The largest plain size whose sent size (`sentBytes`, which never shrinks as
 * the plain size grows) is within `maxBytes`: what a long text's parts are
 * cut to, so each still fits once sealed.
 */
export function plainBytesWithin(
  sentBytes: (plainBytes: number) => number,
  maxBytes: number
): number {
  if (sentBytes(maxBytes) <= maxBytes) return maxBytes;
  let low = 0;
  let high = maxBytes;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (sentBytes(mid) <= maxBytes) low = mid;
    else high = mid - 1;
  }
  return low;
}

/**
 * Why a message from the composer can't go now: a wait of the send policy,
 * or `not_encrypted`: it must be sealed ("Admins only", or an edit or reply
 * to an encrypted message) and the group doesn't encrypt, so the seal point
 * would refuse it.
 */
export type GroupComposerWaitReason = GroupSendWaitReason | 'not_encrypted';

export type GroupComposerE2eState = {
  /** Why a message from the composer would wait now (null: it wouldn't). */
  waitReason: GroupComposerWaitReason | null;
  /** The not-covered panel stands in for the composer (switch on). */
  showsNotCoveredPanel: boolean;
  /** Sending is refused (the draft stays): any wait but a newer key's. */
  sendBlocked: boolean;
  /** "Admins only" for one message can be offered. */
  adminsOnlyAvailable: boolean;
  /** "Create the admin key" stands in for that toggle. */
  canCreateAdminKey: boolean;
  /** Making a channel admins only needs the admin key first. */
  adminChannelNeedsAdminKey: boolean;
  /** The chat header's encryption state. */
  headerStatus: GroupHeaderE2eStatus;
};

/**
 * The chat header's encryption state: "End-to-end encrypted", "Not encrypted
 * yet" (admins: "Turn on encryption"), waiting for the group key (a member
 * the newest key file leaves out), no group key found (admins: make it), or
 * nothing.
 */
export type GroupHeaderE2eStatus =
  | 'encrypted'
  | 'not_encrypted_yet'
  | 'not_covered'
  | 'no_file'
  | 'none';

/**
 * What the group chat shows about encryption, from the send previews
 * (docs/qchat-encryption.md, "What people see"):
 * - a wait other than a newer key's refuses sending and shows its notice, and
 *   so does a message that must be sealed (`sealRequired`) where the group
 *   doesn't encrypt (`not_encrypted`: the "Admins only" mark kept with a
 *   draft taken into such a group), which the seal point would refuse; a
 *   member not in the group key of a group that encrypts sees the
 *   not-covered panel in place of the composer (with the send switch on, as
 *   every coverage state); where it can't be told whether the group
 *   encrypts, the notice stands in for it (others may still send plain, so
 *   new messages may be readable);
 * - "Admins only" is offered to admins where an admins-only message can be
 *   sealed, outside channels only admins read; where the admin key is
 *   missing, "Create the admin key" is offered instead to an admin who may
 *   create it (`adminKeyCreatable`: the group key covers them and no admin
 *   key file was found, as the composer notice says), and no channel is made
 *   admins only until the admin key is held;
 * - the header says "End-to-end encrypted", or "Not encrypted yet" for a
 *   private group that doesn't encrypt (admins get "Turn on encryption"),
 *   only with the send switch on. "Not encrypted yet" needs the group key
 *   list to cover this account or to have no key file: one the newest file
 *   leaves out can't tell whether that file turned encryption on (its
 *   recipients are readable only to those in it), and its admins can't
 *   publish over it (the key prompt says to ask another admin there). Where
 *   the group key list itself waits (`group`, its send preview) the header
 *   says so instead: a member the newest file leaves out waits for the key
 *   in any group, and where no key file was found admins get the button
 *   that makes the group key.
 */
export function groupComposerE2eState(input: {
  sendSwitchOn: boolean;
  reticulumChatEnabled: boolean;
  isAdmin: boolean;
  isPrivate: boolean | null;
  encrypts: boolean | null;
  /** The group key list's state (`GroupKeyStateInfo.state`). */
  groupKeyState?: string | null;
  /**
   * The group key covers this admin and no admin key file was found
   * (groupE2eUi.canCreateAdminKey): an admin key that leaves them out, or
   * one not checked yet, is never offered to be made again.
   */
  adminKeyCreatable: boolean;
  channelAdminsOnly: boolean;
  composer: GroupSendPreview;
  /**
   * The composer's message must be sealed: marked "Admins only", or an edit
   * or reply to an encrypted message. Never sent plain.
   */
  sealRequired?: boolean;
  admin: GroupSendPreview;
  /** What a send with the group key would do now (the header's state). */
  group?: GroupSendPreview;
}): GroupComposerE2eState {
  const enabled = input.reticulumChatEnabled === true;
  const waitReason: GroupComposerWaitReason | null = !enabled
    ? null
    : input.composer?.mode === 'wait'
      ? input.composer.reason
      : input.composer?.mode === 'plain' && input.sealRequired === true
        ? 'not_encrypted'
        : null;
  const adminWait =
    enabled && input.isAdmin && input.admin?.mode === 'wait'
      ? input.admin.reason
      : null;
  // The header reports the group's state, not this send's: only a member
  // left out of the newest key file, or a group with no key file, shows in
  // it. Other waits (a newer key on its way, the newest key not from a
  // current admin, the list being checked or not checkable) leave a group
  // that encrypts "End-to-end encrypted": the composer's notice says why its
  // send waits, and nothing goes plain meanwhile.
  const groupWait =
    input.group?.mode === 'wait' &&
    (input.group.reason === 'not_covered' || input.group.reason === 'no_file')
      ? input.group.reason
      : null;
  return {
    waitReason,
    // The panel says new messages can't be read either: only where the group
    // encrypts. Where that can't be told (others may still send
    // plain), the composer notice says only that sending waits.
    showsNotCoveredPanel:
      input.sendSwitchOn === true &&
      waitReason === 'not_covered' &&
      input.encrypts === true,
    sendBlocked: waitReason !== null && waitReason !== 'awaiting_key',
    adminsOnlyAvailable:
      enabled &&
      input.isAdmin &&
      input.admin?.mode === 'seal' &&
      !input.channelAdminsOnly,
    canCreateAdminKey:
      adminWait === 'no_admin_key' && input.adminKeyCreatable === true,
    adminChannelNeedsAdminKey: adminWait === 'no_admin_key',
    headerStatus:
      enabled && input.sendSwitchOn === true && input.isPrivate === true
        ? (groupWait ??
          (input.encrypts === true
            ? 'encrypted'
            : input.encrypts === false &&
                (input.groupKeyState === 'covered' ||
                  input.groupKeyState === 'no_key')
              ? 'not_encrypted_yet'
              : 'none'))
        : 'none',
  };
}
