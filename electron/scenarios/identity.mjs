/**
 * Synthetic Q-Chat identities for scenarios.
 *
 * An identity is an Ed25519 keypair, the Qortal address derived from its public
 * key, a hex presence hash standing in for a Reticulum destination, and a
 * `signLocalFields` implementation compatible with `ReticulumChatManager`.
 *
 * No wallet, no Qortal Core, no Reticulum daemon. The address derivation is the
 * same `deriveAddressFromPublicKey` the shipping code uses, so events produced
 * here verify against the real validation path.
 */

import { createRequire } from 'node:module';
import { join } from 'node:path';
import { ELECTRON_DIR, resolveBuild } from './builds.mjs';

const req = createRequire(join(ELECTRON_DIR, 'package.json'));

const nacl = req('tweetnacl');

/**
 * Presence hashes must normalise as hex, 16–64 chars. `localPeerHash()` returns
 * `undefined` for anything else, and every route lookup then finds no next hop —
 * a failure mode that produces no error, just silence.
 */
export function hexPresence() {
  return Buffer.from(nacl.randomBytes(16)).toString('hex');
}

/**
 * @param {object} [options]
 * @param {string} [options.presence]
 * @param {string} [options.label]
 * @param {string | object} [options.build] the Hub build whose `presence.js`
 *   derives the address and canonicalises what this identity signs, as
 *   `makeManager` takes it (such as `ctx.legacyBuild` for an older Hub).
 *   Default: this checkout's.
 */
export function makeIdentity(options = {}) {
  const build = resolveBuild(options.build);
  const { deriveAddressFromPublicKey, canonicalizeForSigning, base58Encode } =
    build.presence;
  const keyPair = nacl.sign.keyPair();
  const publicKey = base58Encode(keyPair.publicKey);
  const address = deriveAddressFromPublicKey(publicKey);
  const presenceHash = options.presence ?? hexPresence();
  const label = options.label ?? address.slice(0, 6);

  const identity = {
    label,
    keyPair,
    publicKey,
    address,
    presence: presenceHash,

    /**
     * Sign as the *verifier* will canonicalise, not as the caller wrote it.
     *
     * Several request builders omit `authorAddress` and `authorPublicKey` from
     * the fields they pass in — the manager adds them to the wire afterwards —
     * but the matching `verify*` function includes both in the signed set. Signing
     * only what arrives therefore produces a signature that every peer rejects,
     * and the caller sees a bare `null` with no reason. Injecting the identity
     * fields here mirrors what the real renderer signer does.
     *
     * The full return shape is also mandatory: returning only `publicKey` and
     * `signature` made `isValidatedGroupMember` throw on `undefined.trim()`,
     * crashing the process instead of logging a rejection.
     */
    signLocalFields: async (fields) => {
      const signedFields = {
        authorAddress: fields.authorAddress ?? address,
        authorPublicKey: fields.authorPublicKey ?? publicKey,
        ...fields,
      };
      return {
        authorAddress: address,
        authorPublicKey: publicKey,
        // Some receipt paths still read `publicKey`.
        publicKey,
        signature: base58Encode(
          nacl.sign.detached(
            new Uint8Array(canonicalizeForSigning(signedFields)),
            keyPair.secretKey
          )
        ),
      };
    },
  };
  Object.defineProperty(identity, 'scenarioBuild', {
    value: build,
    enumerable: false,
    configurable: true,
  });
  return identity;
}

/**
 * Build a signed group-chat event as `identity`, in the canonical form of the
 * build the identity was made with.
 *
 * `payloadHash` is derived from `encryptedPayload` because the manager
 * recomputes it during shape validation; a placeholder hash is rejected as
 * `Invalid event`.
 *
 * Every override is carried through, not just a whitelist. Renderer-side flags
 * such as `directMentionAuthorized` and `privilegedMentionAuthorized` are read by
 * the notification path and are not part of the signed field set, so silently
 * dropping them made scenarios resolve to "generic message" with no error.
 */
export function signEvent(identity, chat, overrides = {}) {
  const identityBuild = resolveBuild(identity.scenarioBuild);
  const { canonicalizeForSigning, base58Encode } = identityBuild.presence;
  const eventId = overrides.eventId ?? `evt-${hexPresence()}`;
  const timestamp = overrides.timestamp ?? Date.now();
  // `seal: { scope, key, keyNumber, plaintext, expiryDurationMs?,
  // expiresInMs? }` seals the payload as Hub's composer would: the event's own
  // signed fields are the derivation's info.
  const encryptedPayload = overrides.seal
    ? sealForEvent(identityBuild, {
        ...overrides.seal,
        groupId: overrides.groupId ?? 716,
        channelId: overrides.channelId ?? 'general',
        eventId,
        authorAddress: identity.address,
        eventType: overrides.eventType ?? 'message',
      })
    : (overrides.encryptedPayload ?? `payload-${eventId}`);

  // Split rather than spreading `overrides` wholesale and re-asserting the
  // authoritative fields afterwards: duplicate object keys are a lint error, and
  // a future signed field added to `overrides` still needs to be covered by the
  // signature, which it is because signing happens below.
  const authoritative = new Set([
    'seal',
    'eventId',
    'encryptedPayload',
    'payloadHash',
    'authorAddress',
    'authorPublicKey',
    'signature',
  ]);
  const passthrough = Object.fromEntries(
    Object.entries(overrides).filter(([key]) => !authoritative.has(key))
  );

  const event = {
    ...passthrough,
    eventId,
    groupId: overrides.groupId ?? 716,
    channelId: overrides.channelId ?? 'general',
    authorAddress: identity.address,
    authorPublicKey: identity.publicKey,
    authorStreamId: overrides.authorStreamId ?? 'c'.repeat(32),
    authorSeq: overrides.authorSeq ?? timestamp,
    timestamp,
    eventType: overrides.eventType ?? 'message',
    encryptedPayload,
    payloadHash: chat.hashReticulumChatPayload(encryptedPayload),
    mentionAddressHashes: overrides.mentionAddressHashes ?? [],
    signature: '',
  };

  event.signature = base58Encode(
    nacl.sign.detached(
      new Uint8Array(
        canonicalizeForSigning(chat.buildReticulumChatSignedFields(event))
      ),
      identity.keyPair.secretKey
    )
  );

  return event;
}

function sealForEvent(build, seal) {
  if (!build.e2e) {
    throw new Error(`the build in ${build.dir} can't seal envelopes`);
  }
  return build.e2e.sealPayload({
    plaintext: seal.plaintext,
    scope: seal.scope,
    key: seal.key,
    ...(seal.scope === 'd' ? {} : { keyNumber: seal.keyNumber ?? 1 }),
    info: {
      groupId: seal.groupId,
      channelId: seal.channelId,
      eventId: seal.eventId,
      authorAddress: seal.authorAddress,
      eventType: seal.eventType,
    },
    ...(seal.expiryDurationMs !== undefined
      ? { expiryDurationMs: seal.expiryDurationMs }
      : {}),
    ...(seal.expiresInMs !== undefined
      ? { expiresInMs: seal.expiresInMs }
      : {}),
  });
}

/**
 * Build a signed DM event from `sender` to `recipient`, as Hub's DM composer
 * signs it (with `legacySignature` when it has a stream). `seal: { key }`
 * seals `payload` with the conversation key.
 */
export function signDirectEvent(sender, recipient, chat, overrides = {}) {
  const senderBuild = resolveBuild(sender.scenarioBuild);
  const { canonicalizeForSigning, base58Encode } = senderBuild.presence;
  const eventId = overrides.eventId ?? `dm-${hexPresence()}`;
  const eventType = overrides.eventType ?? 'message';
  const conversationId = resolveBuild(
    sender.scenarioBuild
  ).db.reticulumDmConversationId(sender.address, recipient.address);
  const plain =
    overrides.payload ??
    JSON.stringify({ messageText: `dm ${eventId}`, expiryDurationMs: 0 });
  let payload = plain;
  if (overrides.seal) {
    if (!senderBuild.e2e) {
      throw new Error(`the build in ${senderBuild.dir} can't seal envelopes`);
    }
    payload = senderBuild.e2e.sealPayload({
      plaintext: plain,
      scope: 'd',
      key: overrides.seal.key,
      info: {
        conversationId,
        eventId,
        senderAddress: sender.address,
        eventType,
      },
      expiryDurationMs: overrides.seal.expiryDurationMs ?? 0,
    });
  }
  const event = {
    eventId,
    conversationId,
    senderAddress: sender.address,
    recipientAddress: recipient.address,
    senderPublicKey: sender.publicKey,
    ...(overrides.senderStreamId
      ? { senderStreamId: overrides.senderStreamId }
      : {}),
    senderSeq: overrides.senderSeq ?? 1,
    timestamp: overrides.timestamp ?? Date.now(),
    eventType,
    payload,
    payloadHash: chat.hashReticulumChatPayload(payload),
    signature: '',
  };
  const sign = (fields) =>
    base58Encode(
      nacl.sign.detached(
        new Uint8Array(canonicalizeForSigning(fields)),
        sender.keyPair.secretKey
      )
    );
  event.signature = sign(chat.buildReticulumDmSignedFields(event));
  if (event.senderStreamId) {
    event.legacySignature = sign(
      chat.buildReticulumDmSignedFields({ ...event, senderStreamId: undefined })
    );
  }
  return event;
}

export { nacl };
