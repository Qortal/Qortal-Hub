/**
 * The key notice: a signed Reticulum note from an admin who just published a
 * group's key file, so members' Hubs fetch the new file at once instead of at
 * their next regular refresh (docs/qchat-encryption.md, "Adding a key").
 *
 * Wire `{t: 'RCHAT', k: 'gkey', g, w: {s, kn, kf, mc, y, n, p, z}}`:
 * `s` the list (`g` the group key, `a` the admin key), `kn` the new key's
 * number, `kf` its fingerprint (16 hex), `mc` how many accounts it was sealed
 * for, `y` `f` (a group's first key) or `n` (a new key), `n` when it was
 * signed, `p` the signer's public key and `z` the signature. The publisher's
 * name isn't carried (size): Hubs find the file among the admins' files.
 *
 * Signed as `RCHAT_GROUP_KEY_NOTICE_V1` `{type, groupId, scope, keyNumber,
 * fingerprint, memberCount, kind, timestamp}`; the wallet's signer adds
 * `authorAddress` and `authorPublicKey` after its policy allows exactly these
 * keys (src/background/reticulum-signing-policy.ts).
 *
 * Hubs on 3.0.x drop kinds they don't know and don't pass them on, so the
 * notice is best effort: the regular key refresh stays the fallback.
 */

import {
  base58Decode,
  canonicalizeForSigning,
  deriveAddressFromPublicKey,
} from './presence';
import { verifyEd25519Detached } from './ed25519-verify-common';
import { isValidGroupKeyNumber } from './reticulum-e2e';

/** The wire kind (short: 3.0.x Hubs have no use for it, and size counts). */
export const RETICULUM_CHAT_GROUP_KEY_NOTICE_KIND = 'gkey';
export const RETICULUM_CHAT_GROUP_KEY_NOTICE_TYPE = 'RCHAT_GROUP_KEY_NOTICE_V1';
/** The most accounts a notice may say a key was sealed for. */
export const RETICULUM_CHAT_GROUP_KEY_NOTICE_MAX_MEMBER_COUNT = 10_000_000;
/** How old a notice may be when it arrives (the control-wire window). */
export const RETICULUM_CHAT_GROUP_KEY_NOTICE_MAX_AGE_MS = 2 * 60_000;
/** How far ahead of this PC's clock a notice may be signed. */
export const RETICULUM_CHAT_GROUP_KEY_NOTICE_MAX_FUTURE_SKEW_MS = 30_000;
/** One notice per account, group, list and key number in this time. */
export const RETICULUM_CHAT_GROUP_KEY_NOTICE_RESEND_MS = 10 * 60_000;
/** A receiving Hub passes one notice per key to its window in this time. */
export const RETICULUM_CHAT_GROUP_KEY_NOTICE_EMIT_INTERVAL_MS = 3 * 60_000;
/**
 * Accounts with a known Hub (newest leases first) whose membership is checked
 * for direct sends, when Core can be asked about many at once.
 */
export const RETICULUM_CHAT_GROUP_KEY_NOTICE_DIRECT_MAX_ACCOUNTS = 1_024;
/** Accounts in one such question to Core. */
export const RETICULUM_CHAT_GROUP_KEY_NOTICE_DIRECT_CHECK_BATCH = 100;
/** Accounts checked one by one, when Core can only be asked that way. */
export const RETICULUM_CHAT_GROUP_KEY_NOTICE_DIRECT_MAX_SINGLE_CHECKS = 64;
/** Hubs a notice goes to directly, at most. */
export const RETICULUM_CHAT_GROUP_KEY_NOTICE_DIRECT_MAX_PEERS = 128;
/** One-by-one Core checks run at once for direct sends. */
export const RETICULUM_CHAT_GROUP_KEY_NOTICE_DIRECT_CHECKS_AT_ONCE = 8;
/** Entries kept in each of the notice maps. */
export const RETICULUM_CHAT_GROUP_KEY_NOTICE_TRACKED_MAX = 4_096;

/** Why main refused to send a key notice. */
export type ReticulumChatGroupKeyNoticeSendError =
  | 'not_running'
  | 'locked'
  | 'no_account'
  | 'invalid'
  | 'not_admin'
  | 'rate_limited'
  | 'too_large'
  | 'error';

export type ReticulumChatGroupKeyNoticeSendResult =
  | {
      ok: true;
      /** Whether a copy went along the group's routes (or to neighbours). */
      routed: boolean;
      /**
       * Members' Hubs it went to directly before this answer. When the routed
       * copy went out, the direct copies go on after the answer, and this is
       * 0; otherwise the answer waits for them.
       */
      direct: number;
    }
  | { ok: false; error: ReticulumChatGroupKeyNoticeSendError };

/** What a Hub passes to its window for a notice it checked. */
export type ReticulumChatGroupKeyNoticeEvent =
  ReticulumChatGroupKeyNoticeInput & {
    /** The signing admin's address. */
    signer: string;
    receivedAt: number;
  };

export type ReticulumChatGroupKeyNoticeScope = 'g' | 'a';
/** `f` a group's first key, `n` a new key. */
export type ReticulumChatGroupKeyNoticeKind = 'f' | 'n';

/** What a publishing admin announces. */
export type ReticulumChatGroupKeyNoticeInput = {
  groupId: number;
  scope: ReticulumChatGroupKeyNoticeScope;
  keyNumber: number;
  /** The new key's fingerprint (keyFingerprint): 16 lowercase hex. */
  fingerprint: string;
  memberCount: number;
  kind: ReticulumChatGroupKeyNoticeKind;
};

export type ReticulumChatGroupKeyNoticeWire = {
  s: ReticulumChatGroupKeyNoticeScope;
  kn: number;
  kf: string;
  mc: number;
  y: ReticulumChatGroupKeyNoticeKind;
  /** When it was signed (ms). */
  n: number;
  /** Signer public key, base58. */
  p: string;
  /** Signature over the signed fields, base58. */
  z: string;
};

/** A notice whose signature checks out, with its signer. */
export type ReticulumChatGroupKeyNotice = ReticulumChatGroupKeyNoticeInput & {
  signer: string;
  signedAt: number;
};

const FINGERPRINT_PATTERN = /^[0-9a-f]{16}$/;

function isGroupId(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) > 0;
}

/**
 * The input with exactly its fields, or null when any is missing or out of
 * range. Every value is checked: it comes from the renderer.
 */
export function normalizeReticulumChatGroupKeyNoticeInput(
  value: unknown
): ReticulumChatGroupKeyNoticeInput | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const input = value as Record<string, unknown>;
  if (
    !isGroupId(input.groupId) ||
    (input.scope !== 'g' && input.scope !== 'a') ||
    typeof input.keyNumber !== 'number' ||
    !isValidGroupKeyNumber(input.keyNumber) ||
    typeof input.fingerprint !== 'string' ||
    !FINGERPRINT_PATTERN.test(input.fingerprint) ||
    !Number.isSafeInteger(input.memberCount) ||
    (input.memberCount as number) < 0 ||
    (input.memberCount as number) >
      RETICULUM_CHAT_GROUP_KEY_NOTICE_MAX_MEMBER_COUNT ||
    (input.kind !== 'f' && input.kind !== 'n')
  ) {
    return null;
  }
  return {
    groupId: input.groupId,
    scope: input.scope,
    keyNumber: input.keyNumber,
    fingerprint: input.fingerprint,
    memberCount: input.memberCount as number,
    kind: input.kind,
  };
}

/**
 * Signed fields of a key notice. The signer adds `authorAddress` and
 * `authorPublicKey`; the wallet's policy allows exactly these eight keys.
 */
export function buildReticulumChatGroupKeyNoticeSignedFields(
  input: ReticulumChatGroupKeyNoticeInput & { timestamp: number }
): Record<string, unknown> {
  return {
    type: RETICULUM_CHAT_GROUP_KEY_NOTICE_TYPE,
    groupId: input.groupId,
    scope: input.scope,
    keyNumber: input.keyNumber,
    fingerprint: input.fingerprint,
    memberCount: input.memberCount,
    kind: input.kind,
    timestamp: input.timestamp,
  };
}

/** The wire body for a notice signed at `signedAt`. */
export function reticulumChatGroupKeyNoticeWireBody(
  input: ReticulumChatGroupKeyNoticeInput,
  signedAt: number,
  publicKey: string,
  signature: string
): ReticulumChatGroupKeyNoticeWire {
  return {
    s: input.scope,
    kn: input.keyNumber,
    kf: input.fingerprint,
    mc: input.memberCount,
    y: input.kind,
    n: signedAt,
    p: publicKey,
    z: signature,
  };
}

export type ReticulumChatGroupKeyNoticeSignatureMaterial = {
  authorAddress: string;
  signedBytes: Uint8Array;
  signature: Uint8Array;
  publicKey: Uint8Array;
  notice: ReticulumChatGroupKeyNotice;
  /** The wire body rebuilt from the checked fields only. */
  wire: ReticulumChatGroupKeyNoticeWire;
};

/**
 * Checks a notice's shape and age and builds what its signature covers.
 *
 * Null for anything malformed, signed in the future (beyond the usual skew)
 * or older than a control wire may be, so a copied notice can't be replayed
 * later. The signature itself is checked by the caller, off the main thread.
 */
export function reticulumChatGroupKeyNoticeSignatureMaterial(
  groupId: unknown,
  wire: unknown,
  now = Date.now()
): ReticulumChatGroupKeyNoticeSignatureMaterial | null {
  try {
    if (!isGroupId(groupId)) return null;
    if (!wire || typeof wire !== 'object' || Array.isArray(wire)) return null;
    const body = wire as Partial<ReticulumChatGroupKeyNoticeWire>;
    const input = normalizeReticulumChatGroupKeyNoticeInput({
      groupId,
      scope: body.s,
      keyNumber: body.kn,
      fingerprint: body.kf,
      memberCount: body.mc,
      kind: body.y,
    });
    if (!input) return null;
    const signedAt = body.n;
    if (
      typeof signedAt !== 'number' ||
      !Number.isSafeInteger(signedAt) ||
      signedAt <= 0 ||
      signedAt > now + RETICULUM_CHAT_GROUP_KEY_NOTICE_MAX_FUTURE_SKEW_MS ||
      now - signedAt > RETICULUM_CHAT_GROUP_KEY_NOTICE_MAX_AGE_MS
    ) {
      return null;
    }
    if (
      typeof body.p !== 'string' ||
      body.p.length < 32 ||
      body.p.length > 64 ||
      typeof body.z !== 'string' ||
      body.z.length < 32 ||
      body.z.length > 128
    ) {
      return null;
    }
    const publicKey = new Uint8Array(base58Decode(body.p));
    const signature = new Uint8Array(base58Decode(body.z));
    if (publicKey.length !== 32 || signature.length !== 64) return null;
    const authorAddress = deriveAddressFromPublicKey(body.p);
    const fields = {
      ...buildReticulumChatGroupKeyNoticeSignedFields({
        ...input,
        timestamp: signedAt,
      }),
      authorAddress,
      authorPublicKey: body.p,
    };
    return {
      authorAddress,
      signedBytes: new Uint8Array(canonicalizeForSigning(fields)),
      signature,
      publicKey,
      notice: { ...input, signer: authorAddress, signedAt },
      wire: reticulumChatGroupKeyNoticeWireBody(
        input,
        signedAt,
        body.p,
        body.z
      ),
    };
  } catch {
    return null;
  }
}

/** Verifies a key notice on this thread (tests and tools). */
export function verifyReticulumChatGroupKeyNoticeWire(
  groupId: unknown,
  wire: unknown,
  now = Date.now()
): ReticulumChatGroupKeyNotice | null {
  const material = reticulumChatGroupKeyNoticeSignatureMaterial(
    groupId,
    wire,
    now
  );
  if (!material) return null;
  try {
    return verifyEd25519Detached(
      material.signedBytes,
      material.signature,
      material.publicKey
    )
      ? material.notice
      : null;
  } catch {
    return null;
  }
}
