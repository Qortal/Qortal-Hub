import { useAtomValue } from 'jotai';
import { useCallback, useEffect, useRef } from 'react';
import { reticulumDirectSummariesAtom } from '../atoms/global';
import { appLockedAtom, isHubLocked } from '../atoms/presence';
import { reticulumDmConversationIdFor } from '../lib/reticulum/dmConversationId';
import {
  dropReticulumDmKeys,
  getReticulumDmKey,
  hasReticulumDmKey,
  markReticulumDmKeysNotInMain,
  resendReticulumDmKeysToMain,
  setReticulumDmKeyAccount,
  type ReticulumDmKeyErrorCode,
} from '../lib/reticulum/e2eDmKeys';
import { subscribeE2eMainReady } from '../lib/reticulum/e2eKeysBridge';

/** At most this many conversations, newest first, each time the list loads. */
export const RETICULUM_DM_KEYS_PER_PASS = 200;
/** Keys main didn't take are handed over again this often, a few times. */
export const RETICULUM_DM_KEYS_RESEND_MS = 15_000;
export const RETICULUM_DM_KEYS_RESEND_TRIES = 8;
const HISTORY_EVENTS_FOR_PEER_KEY = 50;

type DmEventLike = {
  eventId?: unknown;
  senderAddress?: unknown;
  senderPublicKey?: unknown;
  timestamp?: unknown;
};

type DmSummaryLike = {
  peerAddress?: unknown;
  lastEvent?: DmEventLike | null;
};

type DirectHistoryReader = (
  myAddress: string,
  peerAddress: string,
  limit?: number
) => Promise<unknown[]>;

/** The peer's public key from one of the peer's own signed events, or ''. */
export function peerPublicKeyFromEvents(
  peerAddress: string,
  events: readonly unknown[]
): string {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i] as DmEventLike | null;
    if (
      event?.senderAddress === peerAddress &&
      typeof event.senderPublicKey === 'string' &&
      event.senderPublicKey.trim()
    ) {
      return event.senderPublicKey.trim();
    }
  }
  return '';
}

function summaryTime(summary: DmSummaryLike): number {
  const timestamp = Number(summary?.lastEvent?.timestamp);
  return Number.isFinite(timestamp) ? timestamp : 0;
}

/**
 * Derives the DM conversation keys for the conversations in the DM list when
 * it loads, so main can open their encrypted messages, and keeps the keys
 * tied to the signed-in account (docs/qchat-encryption.md):
 *
 * - another account, a sign-out or Reticulum chat turned off drops them;
 * - locking Hub drops them, and unlocking derives them again;
 * - main gets them again when it starts again, and those it refused are
 *   handed over again a few times.
 *
 * The peer's public key comes only from this PC: the peer's own signed DMs.
 * Nothing is asked of the node here, so the DM list isn't revealed to it; a
 * conversation beyond the newest 200, or with no signed DM from the peer
 * among its 50 newest events, gets no key here.
 */
export function useReticulumDmKeys({
  managed,
  authenticated,
  enabled,
  address,
  getDirectHistory = window.reticulumChat?.getDirectHistory,
}: {
  /** Only Hub's main window derives keys. */
  managed: boolean;
  authenticated: boolean;
  /** Reticulum chat is on. */
  enabled: boolean;
  address: string;
  getDirectHistory?: DirectHistoryReader;
}): void {
  const locked = useAtomValue(appLockedAtom);
  const summaries = useAtomValue(reticulumDirectSummariesAtom);
  const account =
    managed && authenticated && enabled ? String(address || '').trim() : '';
  const active = !!account && !locked;
  // Peer → the last event its key was looked for at, so an unchanged
  // conversation isn't looked at again.
  const triedRef = useRef(new Map<string, string>());
  const resendTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const resendTriesRef = useRef(0);
  const accountRef = useRef(account);
  accountRef.current = account;
  // Read at use, so a new function each render doesn't start a new pass.
  const getDirectHistoryRef = useRef(getDirectHistory);
  getDirectHistoryRef.current = getDirectHistory;

  const stopResend = useCallback(() => {
    if (resendTimerRef.current) clearTimeout(resendTimerRef.current);
    resendTimerRef.current = null;
  }, []);

  const resendWaiting = useCallback(async () => {
    stopResend();
    const forAccount = accountRef.current;
    if (!forAccount || isHubLocked()) return;
    const waiting = await resendReticulumDmKeysToMain(forAccount);
    if (accountRef.current !== forAccount || isHubLocked()) return;
    if (
      waiting > 0 &&
      resendTriesRef.current < RETICULUM_DM_KEYS_RESEND_TRIES
    ) {
      resendTriesRef.current += 1;
      resendTimerRef.current = setTimeout(() => {
        resendTimerRef.current = null;
        void resendWaiting();
      }, RETICULUM_DM_KEYS_RESEND_MS);
    }
  }, [stopResend]);

  // Keys belong to one signed-in account.
  useEffect(() => {
    if (!managed) return;
    setReticulumDmKeyAccount(account || null);
    triedRef.current.clear();
    resendTriesRef.current = 0;
  }, [managed, account]);

  useEffect(() => {
    if (!managed) return;
    return () => {
      stopResend();
      setReticulumDmKeyAccount(null);
    };
  }, [managed, stopResend]);

  // Locking Hub drops every key.
  useEffect(() => {
    if (!managed || !locked) return;
    stopResend();
    dropReticulumDmKeys();
    triedRef.current.clear();
    resendTriesRef.current = 0;
  }, [managed, locked, stopResend]);

  // Main that starts again holds no keys.
  useEffect(() => {
    if (!active) return;
    return subscribeE2eMainReady(() => {
      markReticulumDmKeysNotInMain();
      resendTriesRef.current = 0;
      void resendWaiting();
    });
  }, [active, resendWaiting]);

  // The DM list loaded or changed: keys for its conversations.
  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    const isCurrent = () =>
      !cancelled && accountRef.current === account && !isHubLocked();
    void (async () => {
      const list = (Object.values(summaries ?? {}) as DmSummaryLike[])
        .filter(
          (summary) =>
            typeof summary?.peerAddress === 'string' &&
            summary.peerAddress.trim()
        )
        .sort((a, b) => summaryTime(b) - summaryTime(a))
        .slice(0, RETICULUM_DM_KEYS_PER_PASS);
      for (const summary of list) {
        if (!isCurrent()) return;
        const peerAddress = (summary.peerAddress as string).trim();
        const marker = String(summary.lastEvent?.eventId ?? '');
        if (triedRef.current.get(peerAddress) === marker) continue;
        const conversationId = await reticulumDmConversationIdFor(
          account,
          peerAddress
        );
        if (!isCurrent()) return;
        if (hasReticulumDmKey(account, conversationId)) {
          triedRef.current.set(peerAddress, marker);
          continue;
        }
        let peerPublicKey = peerPublicKeyFromEvents(peerAddress, [
          summary.lastEvent,
        ]);
        const readHistory = getDirectHistoryRef.current;
        if (!peerPublicKey && typeof readHistory === 'function') {
          try {
            const history = await readHistory(
              account,
              peerAddress,
              HISTORY_EVENTS_FOR_PEER_KEY
            );
            if (!isCurrent()) return;
            peerPublicKey = peerPublicKeyFromEvents(
              peerAddress,
              Array.isArray(history) ? history : []
            );
          } catch {
            peerPublicKey = '';
          }
        }
        if (!peerPublicKey) {
          triedRef.current.set(peerAddress, marker);
          continue;
        }
        const result = await getReticulumDmKey({
          account,
          peerAddress,
          peerPublicKey,
        });
        if (result.ok) result.key.fill(0);
        if (!isCurrent()) return;
        const code = result.ok
          ? null
          : (result as { code: ReticulumDmKeyErrorCode }).code;
        if (
          result.ok ||
          code === 'bad_peer_key' ||
          code === 'zero_shared' ||
          hasReticulumDmKey(account, conversationId)
        ) {
          triedRef.current.set(peerAddress, marker);
        }
      }
      if (isCurrent()) {
        resendTriesRef.current = 0;
        await resendWaiting();
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [active, account, summaries, resendWaiting]);
}
