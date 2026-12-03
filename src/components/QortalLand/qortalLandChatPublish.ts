/**
 * Q-Land chat's publisher (docs/qchat-encryption.md, "Encrypted group
 * messages"): Q-Land chat is a group event in the built-in `qortal-land`
 * channel, so in a group that encrypts it is sealed with the group key like
 * every other group message. Q-Land is never admins-only: always scope `g`.
 *
 * Nothing goes out plain in place of a sealed event: the caller decides with
 * `decideGroupSend` and hands the decision in; a decision to wait throws a
 * `QortalLandSendError` with code `wait` before anything is reserved, signed
 * or sent.
 */
import { sealPayload } from '../../../electron/src/reticulum-e2e';
import {
  subscribeGroupSendingKeys,
  type GroupSendingKey,
} from '../../lib/reticulum/e2eGroupKeys';
import type {
  GroupSendDecision,
  GroupSendWaitReason,
} from '../Chat/groupE2eSendPolicy';

export const QORTAL_LAND_CHANNEL_ID = 'qortal-land';

/**
 * The built-in Q-Land channel's fixed expiry (main's
 * RETICULUM_CHAT_QORTAL_LAND_CHANNEL_EXPIRY_MS). A sealed Q-Land message
 * carries it as `expiresInMs`, as other sealed group messages without an
 * expiry of their own carry their channel's.
 */
export const QORTAL_LAND_CHANNEL_EXPIRY_MS = 24 * 60 * 60 * 1000;

export type QortalLandSendErrorCode =
  | 'wait'
  | 'sequence_failed'
  | 'encrypt_failed'
  | 'sign_failed'
  | 'author_mismatch'
  | 'send_failed';

export class QortalLandSendError extends Error {
  readonly code: QortalLandSendErrorCode;
  readonly reason?: GroupSendWaitReason;
  readonly until?: number;

  constructor(
    code: QortalLandSendErrorCode,
    detail: {
      reason?: GroupSendWaitReason;
      until?: number;
      cause?: string;
    } = {}
  ) {
    super(detail.cause ? `${code}: ${detail.cause}` : code);
    this.name = 'QortalLandSendError';
    this.code = code;
    if (detail.reason) this.reason = detail.reason;
    if (detail.until !== undefined) this.until = detail.until;
  }
}

export function isQortalLandSendError(
  error: unknown
): error is QortalLandSendError {
  return error instanceof QortalLandSendError;
}

type AuthorSequence = { authorStreamId: string; authorSeq: number };

type SignedFields = {
  authorAddress?: string;
  authorPublicKey?: string;
  signature?: string;
  error?: string;
};

/** What the publisher needs from Hub's window, injected for tests. */
export type QortalLandPublishDeps = {
  reserveAuthorSequence: (
    groupId: number,
    address: string
  ) => Promise<AuthorSequence | null | undefined>;
  releaseAuthorSequence: (
    groupId: number,
    address: string,
    authorStreamId: string,
    authorSeq: number
  ) => Promise<unknown>;
  sign: (fields: Record<string, unknown>) => Promise<SignedFields | undefined>;
  publishEvent: (
    event: Record<string, unknown>
  ) => Promise<{ success?: boolean; error?: string } | undefined>;
  sha256Hex: (value: string) => Promise<string>;
  createEventId: () => string;
  now: () => number;
};

function zero(key: GroupSendingKey | undefined) {
  if (key?.key instanceof Uint8Array) key.key.fill(0);
}

/**
 * The payload string to sign: the plain JSON, or that JSON sealed with the
 * group key the decision carries (zeroed here, whatever happens).
 */
export function qortalLandEventPayload(input: {
  plaintext: string;
  decision: GroupSendDecision;
  groupId: number;
  eventId: string;
  authorAddress: string;
}): string {
  const { decision } = input;
  if (decision.mode === 'plain') return input.plaintext;
  if (decision.mode !== 'seal') {
    throw new QortalLandSendError('wait', {
      reason: decision.reason,
      until: decision.until,
    });
  }
  try {
    // Q-Land is never admins-only: a decision for the admin key isn't one
    // for this channel.
    if (decision.scope !== 'g') {
      throw new QortalLandSendError('encrypt_failed', { cause: 'scope' });
    }
    return sealPayload({
      plaintext: input.plaintext,
      scope: 'g',
      key: decision.key.key,
      keyNumber: decision.key.keyNumber,
      keyFingerprint: decision.key.fingerprint,
      info: {
        groupId: input.groupId,
        channelId: QORTAL_LAND_CHANNEL_ID,
        eventId: input.eventId,
        authorAddress: input.authorAddress,
        eventType: 'message',
      },
      expiresInMs: QORTAL_LAND_CHANNEL_EXPIRY_MS,
    });
  } catch (error) {
    if (isQortalLandSendError(error)) throw error;
    throw new QortalLandSendError('encrypt_failed', {
      cause: error instanceof Error ? error.message : 'seal',
    });
  } finally {
    zero(decision.key);
  }
}

/**
 * Reserves an author sequence, builds the event (sealed when the decision
 * says so), signs it, checks the signer is the author it was sealed for, and
 * publishes it. The sequence is released when the event didn't go out.
 * `decide` is asked once, after the sequence is reserved and right before
 * sealing, so the key is the newest held then.
 */
export async function publishQortalLandEvent(input: {
  deps: QortalLandPublishDeps;
  groupId: number;
  myAddress: string;
  sessionId: string;
  payload: Record<string, unknown>;
  decide: () => GroupSendDecision;
}): Promise<{ eventId: string; timestamp: number; sealed: boolean }> {
  const { deps, groupId, myAddress } = input;
  // Decided first: a wait reserves, signs and sends nothing.
  const firstDecision = input.decide();
  if (firstDecision.mode === 'wait') {
    throw new QortalLandSendError('wait', {
      reason: firstDecision.reason,
      until: firstDecision.until,
    });
  }
  if (firstDecision.mode === 'seal') zero(firstDecision.key);
  const timestamp = deps.now();
  const eventId = deps.createEventId();
  const authorSequence = await deps.reserveAuthorSequence(groupId, myAddress);
  if (
    !authorSequence ||
    !/^[0-9a-f]{32}$/.test(authorSequence.authorStreamId) ||
    !Number.isInteger(authorSequence.authorSeq) ||
    authorSequence.authorSeq <= 0
  ) {
    throw new QortalLandSendError('sequence_failed');
  }
  let sequenceCommitted = false;
  try {
    const plaintext = JSON.stringify({
      ...input.payload,
      qortalLand: true,
      sessionId: input.sessionId,
      version: 1,
    });
    const decision = input.decide();
    const encryptedPayload = qortalLandEventPayload({
      plaintext,
      decision,
      groupId,
      eventId,
      authorAddress: myAddress,
    });
    // The first decision was to seal: never plain now, whatever changed.
    if (firstDecision.mode === 'seal' && decision.mode !== 'seal') {
      throw new QortalLandSendError('encrypt_failed', { cause: 'changed' });
    }
    const payloadHash = await deps.sha256Hex(encryptedPayload);
    const baseFields = {
      eventId,
      groupId,
      channelId: QORTAL_LAND_CHANNEL_ID,
      authorStreamId: authorSequence.authorStreamId,
      authorSeq: authorSequence.authorSeq,
      timestamp,
      eventType: 'message',
      targetEventId: null,
      replyToEventId: null,
      encryptedPayload,
      payloadHash,
      mentionAddressHashes: [],
    };
    let signed: SignedFields | undefined;
    try {
      signed = await deps.sign(baseFields);
    } catch (error) {
      throw new QortalLandSendError('sign_failed', {
        cause: error instanceof Error ? error.message : undefined,
      });
    }
    if (!signed || signed.error) {
      throw new QortalLandSendError('sign_failed', { cause: signed?.error });
    }
    // A sealed event's key is bound to its author: the signer must be the
    // address it was sealed for.
    if (signed.authorAddress !== myAddress) {
      throw new QortalLandSendError('author_mismatch');
    }
    let result: { success?: boolean; error?: string } | undefined;
    try {
      result = await deps.publishEvent({
        ...baseFields,
        authorAddress: signed.authorAddress,
        authorPublicKey: signed.authorPublicKey,
        signature: signed.signature,
      });
    } catch (error) {
      throw new QortalLandSendError('send_failed', {
        cause: error instanceof Error ? error.message : undefined,
      });
    }
    if (!result?.success) {
      throw new QortalLandSendError('send_failed', { cause: result?.error });
    }
    sequenceCommitted = true;
    return { eventId, timestamp, sealed: decision.mode === 'seal' };
  } finally {
    if (!sequenceCommitted) {
      try {
        await deps.releaseAuthorSequence(
          groupId,
          myAddress,
          authorSequence.authorStreamId,
          authorSequence.authorSeq
        );
      } catch (releaseError) {
        console.warn(
          'Unable to release QortalLand chat event sequence',
          releaseError
        );
      }
    }
  }
}

/**
 * Waits while a notice named a newer group key (`awaiting_key`): re-decides
 * whenever the sending keys change, every `pollMs` (the key state comes from
 * React state the caller reads through `decide`), and once `until` passes.
 * Resolves with the first decision that isn't waiting for that key, or null
 * when `isCancelled()` turns true. A sealing decision's key is zeroed unless
 * it is the one returned.
 */
export function waitForGroupKeyDecision(input: {
  decide: () => GroupSendDecision;
  until: number;
  now?: () => number;
  isCancelled: () => boolean;
  pollMs?: number;
}): Promise<GroupSendDecision | null> {
  const now = input.now ?? Date.now;
  const pollMs = input.pollMs ?? 2_000;
  return new Promise((resolve) => {
    let done = false;
    let unsubscribe: () => void = () => {};
    let poll: ReturnType<typeof setInterval> | null = null;
    let deadline: ReturnType<typeof setTimeout> | null = null;
    const finish = (decision: GroupSendDecision | null) => {
      if (done) {
        if (decision?.mode === 'seal') zero(decision.key);
        return;
      }
      done = true;
      unsubscribe();
      if (poll) clearInterval(poll);
      if (deadline) clearTimeout(deadline);
      resolve(decision);
    };
    const check = () => {
      if (done) return;
      if (input.isCancelled()) {
        finish(null);
        return;
      }
      const decision = input.decide();
      if (decision.mode === 'wait' && decision.reason === 'awaiting_key') {
        return;
      }
      finish(decision);
    };
    unsubscribe = subscribeGroupSendingKeys(check);
    poll = setInterval(check, pollMs);
    deadline = setTimeout(check, Math.max(0, input.until - now()) + 50);
    check();
  });
}
