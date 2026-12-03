import type { QchatE2eDmSendMode } from '../../constants/featureFlags';

/** How far back a peer's author streams count (docs/qchat-encryption.md). */
export const RETICULUM_DM_E2E_READY_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * The largest DM payload main takes, envelope included
 * (RETICULUM_CHAT_RELAY_EVENT_MAX_BYTES in electron/src/reticulum-chat-db.ts).
 */
export const RETICULUM_DM_PAYLOAD_MAX_BYTES = 32 * 1024;

export type ReticulumDirectE2eStream = {
  streamId: string;
  lastSeenAt: number;
  ready: boolean;
};

export type ReticulumDirectE2eState = {
  conversationId: string;
  /** The conversation has held an envelope: it always encrypts. */
  encrypted: boolean;
  streams: ReticulumDirectE2eStream[];
  peerPublicKey: string | null;
};

/**
 * Main's answer for a conversation, or null when it can't be read. Never
 * taken as "plain": a caller that gets null doesn't send.
 */
export async function readReticulumDirectE2eState(
  localAddress: string,
  peerAddress: string
): Promise<ReticulumDirectE2eState | null> {
  const getter = window.reticulumChat?.getDirectE2eState;
  if (typeof getter !== 'function') return null;
  try {
    const result = await getter(localAddress, peerAddress);
    if (!result || result.success !== true) return null;
    if (
      typeof result.conversationId !== 'string' ||
      typeof result.encrypted !== 'boolean' ||
      !Array.isArray(result.streams)
    ) {
      return null;
    }
    return {
      conversationId: result.conversationId,
      encrypted: result.encrypted,
      streams: result.streams
        .filter(
          (stream) =>
            stream &&
            typeof stream.streamId === 'string' &&
            Number.isFinite(stream.lastSeenAt)
        )
        .map((stream) => ({
          streamId: stream.streamId,
          lastSeenAt: Number(stream.lastSeenAt),
          ready: stream.ready === true,
        })),
      peerPublicKey:
        typeof result.peerPublicKey === 'string' && result.peerPublicKey
          ? result.peerPublicKey
          : null,
    };
  } catch {
    return null;
  }
}

/**
 * Whether the next event of a DM conversation is sealed:
 * - a conversation that has held an envelope always is (whatever the switch);
 * - `'always'`: always;
 * - `'when_ready'`: when the peer used at least one author stream in it in
 *   the last 30 days (their own, for a self-DM) and every one is ready;
 * - `'off'`: never.
 */
export function shouldSealReticulumDirectEvent(
  mode: QchatE2eDmSendMode,
  state: Pick<ReticulumDirectE2eState, 'encrypted' | 'streams'>,
  now: number
): boolean {
  if (state.encrypted === true) return true;
  if (mode === 'always') return true;
  if (mode !== 'when_ready') return false;
  const recent = state.streams.filter(
    (stream) => now - stream.lastSeenAt <= RETICULUM_DM_E2E_READY_WINDOW_MS
  );
  return recent.length > 0 && recent.every((stream) => stream.ready === true);
}

export const utf8ByteLength = (value: string): number =>
  new TextEncoder().encode(value).length;
