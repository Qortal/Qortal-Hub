import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useAtomValue } from 'jotai';
import { appLockedAtom } from '../atoms/presence';
import { getPrimaryNamesForAddresses } from '../components/Group/groupApi';
import { mergeReticulumPayloadWithVerifiedEnvelope } from '../utils/reticulumEventEnvelope';
import {
  reticulumDirectPayloadText,
  reticulumPayloadState,
} from '../utils/reticulumOpenedPayload';
import { TIME_MONTHS_1_IN_MILLISECONDS } from '../constants/constants';
import {
  qchatE2eDmSend,
  type QchatE2eDmSendMode,
} from '../constants/featureFlags';
import { envelopeBytes, sealPayload } from '../../electron/src/reticulum-e2e';
import {
  isReticulumChatDatabaseBusyError,
  RETICULUM_CHAT_DATABASE_BUSY_ERROR,
  RETICULUM_DM_E2E_REQUIRED_ERROR,
} from '../../electron/src/reticulum-chat-shared';
import { getReticulumDmKey } from '../lib/reticulum/e2eDmKeys';
import {
  RETICULUM_DM_PAYLOAD_MAX_BYTES,
  readReticulumDirectE2eState,
  shouldSealReticulumDirectEvent,
  utf8ByteLength,
  type ReticulumDirectE2eState,
} from '../lib/reticulum/dmE2eSend';

const RETICULUM_DIRECT_EVENT_BATCH_MS = 250;

export type ReticulumDmEvent = {
  eventId: string;
  conversationId: string;
  senderAddress: string;
  recipientAddress: string;
  senderPublicKey: string;
  senderStreamId?: string;
  senderSeq: number;
  timestamp: number;
  eventType: 'message' | 'edit' | 'delete' | 'reaction_add' | 'reaction_remove';
  targetEventId?: string;
  replyToEventId?: string;
  payload: string;
  payloadHash: string;
  signature: string;
  legacySignature?: string;
  authorPrimaryName?: string;
  senderName?: string;
  localDeliveryStatus?: 'pending' | 'sent' | 'received';
  localDeliveryUpdatedAt?: number;
  expiresAt?: number | null;
  /** Set by main: the opened text of an end-to-end envelope. */
  openedPayload?: string;
  payloadState?: 'plain' | 'opened' | 'waiting_key' | 'unreadable';
};

/**
 * A DM as the chat shows it. `reticulumNotEncrypted` marks a plain DM in a
 * conversation that encrypts ("Not encrypted"); this hook sets it after the
 * payload's own fields, on messages and on the edits shown in their place.
 */
export type ReticulumDmChatMessage = ReturnType<
  typeof reticulumDmEventToChatMessage
> & {
  reticulumNotEncrypted?: boolean;
};

type ReticulumDmChatReference = {
  deleted?: boolean;
  edit?: ReticulumDmChatMessage;
  reactions?: Record<
    string,
    Array<ReturnType<typeof reticulumDmEventToChatMessage>>
  >;
};

const sha256Hex = async (value: string): Promise<string> => {
  const bytes = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
};

const conversationIdFor = async (addressA: string, addressB: string) => {
  const [a, b] = [addressA, addressB].sort();
  return sha256Hex(`rchat-dm-v1:${a}:${b}`);
};

const isReticulumDmEventBetween = (
  event: Pick<ReticulumDmEvent, 'senderAddress' | 'recipientAddress'>,
  myAddress: string,
  peerAddress: string
): boolean =>
  (event.senderAddress === myAddress &&
    event.recipientAddress === peerAddress) ||
  (event.senderAddress === peerAddress && event.recipientAddress === myAddress);

export const isReticulumDmEventForConversation = (
  event: Pick<
    ReticulumDmEvent,
    'conversationId' | 'senderAddress' | 'recipientAddress'
  >,
  conversationId: string,
  myAddress: string,
  peerAddress: string
): boolean => {
  if (!conversationId || event.conversationId !== conversationId) return false;
  return isReticulumDmEventBetween(event, myAddress, peerAddress);
};

const parsePayload = (payload: string): any => {
  try {
    const parsed = JSON.parse(payload);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return { messageText: payload };
  }
};

const hasPayloadData = (value: unknown): value is Record<string, unknown> =>
  Boolean(
    value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.keys(value as Record<string, unknown>).length > 0
  );

const randomDirectEventId = () => {
  const bytes = new Uint8Array(8);
  const browserCrypto = globalThis.crypto;
  if (typeof browserCrypto?.getRandomValues === 'function') {
    browserCrypto.getRandomValues(bytes);
    return Array.from(bytes)
      .map((byte) => byte.toString(16).padStart(2, '0'))
      .join('');
  }
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
};

type ReticulumDmEventType = ReticulumDmEvent['eventType'];

/**
 * A DM event's payload string. Plain payloads carry `"e2eReady": 1`, which
 * tells the peer's Hub this installation reads encrypted DMs; a sealed one is
 * today's payload, unchanged (docs/qchat-encryption.md, "Encrypted DMs").
 */
export const buildReticulumDirectPayload = ({
  chatReference,
  messageText,
  otherData,
  eventType,
  expiryDurationMs,
  e2eReady,
}: {
  chatReference?: string;
  messageText: string;
  otherData?: Record<string, unknown>;
  eventType: ReticulumDmEventType;
  expiryDurationMs: number | null | undefined;
  e2eReady: boolean;
}): string => {
  const hasOtherData = hasPayloadData(otherData);
  const hasExpiry = eventType === 'message';
  if (!chatReference && !hasOtherData && !hasExpiry && !e2eReady) {
    return messageText;
  }
  return JSON.stringify({
    ...(chatReference ? { chatReference } : {}),
    messageText,
    ...(hasOtherData ? { otherData } : {}),
    ...(hasExpiry ? { expiryDurationMs: expiryDurationMs ?? 0 } : {}),
    ...(e2eReady ? { e2eReady: 1 } : {}),
  });
};

export type ReticulumDirectPublishFailureCode =
  /** The message would be sealed but the peer's key isn't known yet. */
  | 'peer_key_unknown'
  /** Over main's 32 KiB, envelope included. */
  | 'too_large'
  /** Whether the conversation encrypts couldn't be read: nothing sent. */
  | 'e2e_state_unavailable'
  /** The conversation key couldn't be made: nothing sent. */
  | 'e2e_key_failed'
  /** Main refused a plain event in a conversation that encrypts. */
  | 'e2e_required'
  /** Another Hub of this PC kept the database busy: nothing stored or sent. */
  | 'database_busy'
  /** The caller no longer wanted it (`stillWanted`): nothing signed or sent. */
  | 'withdrawn';

export type ReticulumDirectPublishResult = {
  success: boolean;
  error?: string;
  eventId?: string;
  code?: ReticulumDirectPublishFailureCode;
  /** getReticulumDmKey's code when `code` is e2e_key_failed. */
  keyFailure?: string;
};

const publishFailure = (
  code: ReticulumDirectPublishFailureCode,
  keyFailure?: string
): ReticulumDirectPublishResult => ({
  success: false,
  error: code,
  code,
  ...(keyFailure ? { keyFailure } : {}),
});

/**
 * The conversation key for sealing, from the peer keys to try in order
 * (the caller's, then the one on the peer's stored DMs). A key that doesn't
 * belong to the peer's address is skipped; any other failure stops.
 */
const conversationKeyForSealing = async (
  account: string,
  peerAddress: string,
  conversationId: string,
  peerPublicKeys: string[],
  resolvePeerPublicKey?: () => Promise<string | null | undefined>
): Promise<
  | { ok: true; key: Uint8Array }
  | { ok: false; code: 'peer_key_unknown' | 'e2e_key_failed'; reason?: string }
> => {
  const tried = new Set<string>();
  let reason = '';
  let resolved = false;
  for (let index = 0; ; index += 1) {
    let peerPublicKey = peerPublicKeys[index];
    if (peerPublicKey === undefined) {
      // Asked only when the known keys are used up (it may ask Core).
      if (resolved || typeof resolvePeerPublicKey !== 'function') break;
      resolved = true;
      try {
        peerPublicKey = String((await resolvePeerPublicKey()) || '').trim();
      } catch {
        peerPublicKey = '';
      }
    }
    if (!peerPublicKey || tried.has(peerPublicKey)) continue;
    tried.add(peerPublicKey);
    const result = await getReticulumDmKey({
      account,
      peerAddress,
      peerPublicKey,
    });
    if (result.ok === true) {
      if (
        result.account !== account ||
        result.conversationId !== conversationId
      ) {
        result.key.fill(0);
        return { ok: false, code: 'e2e_key_failed', reason: 'mismatch' };
      }
      return { ok: true, key: result.key };
    }
    reason = (result as { code?: string }).code || 'error';
    if (reason !== 'bad_peer_key') break;
  }
  // No key at all: the message waits for one. A key that isn't the peer's,
  // or any other failure, is an error: never plain instead.
  return reason
    ? { ok: false, code: 'e2e_key_failed', reason }
    : { ok: false, code: 'peer_key_unknown' };
};

/**
 * The bytes main counts for a DM payload (envelope included when sealed),
 * against RETICULUM_DM_PAYLOAD_MAX_BYTES.
 */
export const reticulumDirectWireBytes = ({
  chatReference,
  messageText,
  otherData,
  eventType,
  expiryDurationMs,
  sealed,
}: {
  chatReference?: string;
  messageText: string;
  otherData?: Record<string, unknown>;
  eventType: ReticulumDmEventType;
  expiryDurationMs: number | null | undefined;
  sealed: boolean;
}): number => {
  const plainBytes = utf8ByteLength(
    buildReticulumDirectPayload({
      chatReference,
      messageText,
      otherData,
      eventType,
      expiryDurationMs,
      e2eReady: !sealed,
    })
  );
  return sealed
    ? envelopeBytes(plainBytes, {
        scope: 'd',
        ...(eventType === 'message'
          ? { expiryDurationMs: expiryDurationMs ?? 0 }
          : {}),
      })
    : plainBytes;
};

export const reticulumDmEventToChatMessage = (event: ReticulumDmEvent) => {
  // Main opens end-to-end envelopes; one that isn't open shows no text.
  const payloadText = reticulumDirectPayloadText(event);
  const payload = payloadText === null ? {} : parsePayload(payloadText);
  const payloadState = reticulumPayloadState(event, event.payload);
  const otherData =
    payload.otherData && typeof payload.otherData === 'object'
      ? payload.otherData
      : {};
  const senderName =
    event.senderName?.trim() ||
    event.authorPrimaryName?.trim() ||
    event.senderAddress;
  return mergeReticulumPayloadWithVerifiedEnvelope(otherData, {
    id: event.eventId,
    eventId: event.eventId,
    signature: event.eventId,
    conversationId: event.conversationId,
    eventType: event.eventType,
    chatReference: event.targetEventId || payload.chatReference,
    repliedTo: event.replyToEventId || otherData.repliedTo,
    targetEventId: event.targetEventId,
    replyToEventId: event.replyToEventId,
    timestamp: event.timestamp,
    sender: event.senderAddress,
    senderAddress: event.senderAddress,
    senderName,
    authorPrimaryName: event.authorPrimaryName,
    recipientAddress: event.recipientAddress,
    senderPublicKey: event.senderPublicKey,
    senderStreamId: event.senderStreamId,
    senderSeq: event.senderSeq,
    text: payload.messageText || '',
    message: payload.messageText || '',
    messageText: payload.messageText || '',
    unread: false,
    reticulumChat: true,
    reticulumDirect: true,
    reticulumDeliveryStatus: event.localDeliveryStatus,
    reticulumDeliveryUpdatedAt: event.localDeliveryUpdatedAt,
    reticulumPayloadState: payloadState,
    reticulumPayloadPending:
      payloadState === 'waiting_key' || payloadState === 'unreadable'
        ? payloadState
        : undefined,
    expiresAt:
      event.expiresAt == null || !Number.isFinite(Number(event.expiresAt))
        ? null
        : Number(event.expiresAt),
  });
};

export const projectReticulumDmEvents = (events: ReticulumDmEvent[]) => {
  const ordered = [...events].sort(
    (a, b) => a.timestamp - b.timestamp || a.eventId.localeCompare(b.eventId)
  );
  const originalMessages = new Map(
    ordered
      .filter((event) => event.eventType === 'message')
      .map((event) => [event.eventId, event])
  );
  const chatReferences: Record<string, ReticulumDmChatReference> = {};

  for (const event of ordered) {
    if (event.eventType === 'message' || !event.targetEventId) continue;
    const target = originalMessages.get(event.targetEventId);
    if (!target || target.conversationId !== event.conversationId) continue;
    const reference = (chatReferences[event.targetEventId] ||= {});

    if (event.eventType === 'edit' || event.eventType === 'delete') {
      if (target.senderAddress !== event.senderAddress) continue;
      if (event.eventType === 'delete') {
        reference.deleted = true;
        continue;
      }
      // An edit still sealed for its key leaves the message as it was.
      if (reticulumDirectPayloadText(event) === null) continue;
      reference.edit = reticulumDmEventToChatMessage(event);
      continue;
    }

    if (
      event.eventType !== 'reaction_add' &&
      event.eventType !== 'reaction_remove'
    ) {
      continue;
    }
    const reactionEvent = reticulumDmEventToChatMessage(event);
    const reaction = String(reactionEvent?.content || '').trim();
    if (!reaction) continue;
    const reactions = (reference.reactions ||= {});
    const current = reactions[reaction] || [];
    const withoutSender = current.filter(
      (item) => item.sender !== event.senderAddress
    );
    if (event.eventType === 'reaction_add') {
      withoutSender.push(reactionEvent);
    }
    if (withoutSender.length > 0) reactions[reaction] = withoutSender;
    else delete reactions[reaction];
  }

  const messages = ordered
    .filter(
      (event) =>
        event.eventType === 'message' &&
        chatReferences[event.eventId]?.deleted !== true
    )
    .map(reticulumDmEventToChatMessage);
  return { messages, chatReferences };
};

const addPrimaryNamesToDirectEvents = async (
  events: ReticulumDmEvent[],
  primaryNameCache: Map<string, string>
): Promise<ReticulumDmEvent[]> => {
  const addresses = Array.from(
    new Set(
      events
        .map((event) => event.senderAddress)
        .filter(
          (address): address is string =>
            typeof address === 'string' && !!address
        )
    )
  );
  if (addresses.length === 0) return events;

  const missingAddresses = addresses.filter(
    (address) => !primaryNameCache.has(address)
  );

  if (missingAddresses.length > 0) {
    try {
      const primaryNames = await getPrimaryNamesForAddresses(missingAddresses);
      for (const address of missingAddresses) {
        primaryNameCache.set(address, primaryNames[address]?.trim() || '');
      }
    } catch (error) {
      console.error(
        '[useReticulumDirectChat] Failed to resolve primary names:',
        error
      );
    }
  }

  return events.map((event) => {
    const primaryName = primaryNameCache.get(event.senderAddress)?.trim() || '';
    if (!primaryName) return event;
    return {
      ...event,
      authorPrimaryName: primaryName,
      senderName: event.senderName?.trim() || primaryName,
    };
  });
};

const mergeEvents = (
  prev: ReticulumDmEvent[],
  incoming: ReticulumDmEvent[]
) => {
  const byId = new Map(prev.map((event) => [event.eventId, event]));
  for (const event of incoming) byId.set(event.eventId, event);
  return [...byId.values()].sort(
    (a, b) => a.timestamp - b.timestamp || a.eventId.localeCompare(b.eventId)
  );
};

export function useReticulumDirectChat(
  myAddress?: string,
  peerAddress?: string
) {
  const [enabled, setEnabled] = useState(false);
  const [events, setEvents] = useState<ReticulumDmEvent[]>([]);
  const [loadedInitialHistoryKey, setLoadedInitialHistoryKey] = useState('');
  const [typingUsers, setTypingUsers] = useState<Set<string>>(new Set());
  const pendingRef = useRef<ReticulumDmEvent[]>([]);
  const batchTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastSenderSeqRef = useRef(0);
  const primaryNameCacheRef = useRef<Map<string, string>>(new Map());
  const activeConversationGenerationRef = useRef(0);
  const visibilityRevisionRef = useRef(0);

  const valid = Boolean(myAddress && peerAddress);
  const activeHistoryKey = valid ? `${myAddress}:${peerAddress}` : '';
  // `events` is replaced only when a DM's history arrives. Until then it can
  // still hold another DM's events: the DM open before, a message sent there
  // that finished sending after the switch, or a live message of a DM that
  // was left before its history came in. Show and count only this DM's.
  const conversationEvents = useMemo(
    () =>
      valid
        ? events.filter((event) =>
            isReticulumDmEventBetween(event, myAddress, peerAddress)
          )
        : [],
    [events, myAddress, peerAddress, valid]
  );
  const projection = useMemo(
    () => projectReticulumDmEvents(conversationEvents),
    [conversationEvents]
  );
  const [e2eState, setE2eState] = useState<ReticulumDirectE2eState | null>(
    null
  );
  const e2eStateKeyRef = useRef('');
  // Main's answer for this conversation, read again as its events change (a
  // peer's newer DM can make it ready, an envelope makes it encrypt).
  const conversationEventCount = conversationEvents.length;
  const lastConversationEventId =
    conversationEvents[conversationEventCount - 1]?.eventId || '';
  useEffect(() => {
    if (!enabled || !valid || !myAddress || !peerAddress) {
      e2eStateKeyRef.current = '';
      setE2eState(null);
      return;
    }
    const key = `${myAddress}:${peerAddress}`;
    if (e2eStateKeyRef.current !== key) {
      e2eStateKeyRef.current = key;
      setE2eState(null);
    }
    let cancelled = false;
    void readReticulumDirectE2eState(myAddress, peerAddress).then((state) => {
      if (cancelled || e2eStateKeyRef.current !== key || !state) return;
      setE2eState((current) =>
        // Encrypted is for good: an older answer never takes it back.
        current?.encrypted && current.conversationId === state.conversationId
          ? { ...state, encrypted: true }
          : state
      );
    });
    return () => {
      cancelled = true;
    };
  }, [
    enabled,
    valid,
    myAddress,
    peerAddress,
    conversationEventCount,
    lastConversationEventId,
  ]);
  // An encrypted conversation gets its key when it is opened, so main can
  // open its envelopes (the DM list derives keys only for the conversations
  // whose peer key it finds). Asked again only when the lock, the account,
  // the conversation or main's peer key changes: keys are dropped on lock
  // and account change. The peer key is main's, from the peer's stored
  // events: the node is asked nothing.
  const locked = useAtomValue(appLockedAtom);
  const e2eEncrypted = e2eState?.encrypted === true;
  const e2eConversationId = e2eState?.conversationId || '';
  const e2ePeerPublicKey = e2eState?.peerPublicKey?.trim() || '';
  useEffect(() => {
    if (locked || !enabled || !valid || !myAddress || !peerAddress) return;
    if (!e2eEncrypted || !e2eConversationId || !e2ePeerPublicKey) return;
    let cancelled = false;
    void (async () => {
      // Until main answers for this conversation, the state can still be the
      // one opened before.
      const conversationId = await conversationIdFor(myAddress, peerAddress);
      // Closed, locked or another conversation meanwhile: not asked for.
      if (cancelled || conversationId !== e2eConversationId) return;
      const result = await getReticulumDmKey({
        account: myAddress,
        peerAddress,
        peerPublicKey: e2ePeerPublicKey,
      });
      // Only main needs it; a failure shows nothing (sending handles its own).
      if (result.ok === true) result.key.fill(0);
    })();
    return () => {
      cancelled = true;
    };
  }, [
    locked,
    enabled,
    valid,
    myAddress,
    peerAddress,
    e2eEncrypted,
    e2eConversationId,
    e2ePeerPublicKey,
  ]);
  /**
   * The next event here is sealed (shown as "End-to-end encrypted"). Worked
   * out when the state changes, not on every render; publish decides from the
   * state it reads at that moment.
   */
  const e2eSealsNext = useMemo(
    () =>
      e2eState
        ? shouldSealReticulumDirectEvent(
            qchatE2eDmSend as QchatE2eDmSendMode,
            e2eState,
            Date.now()
          )
        : false,
    [e2eState]
  );
  const messages = useMemo(
    () =>
      projection.messages.map(
        (message): ReticulumDmChatMessage => ({
          ...message,
          // A plain message in a conversation that encrypts gets the
          // "Not encrypted" mark; set here, after the payload's own fields.
          reticulumNotEncrypted:
            e2eSealsNext && message.reticulumPayloadState === 'plain',
        })
      ),
    [projection.messages, e2eSealsNext]
  );
  // An edit that is shown in place of its message carries its own mark: a
  // plain edit of a sealed message is marked, a sealed edit of a plain one
  // isn't.
  const chatReferences = useMemo(() => {
    const references: typeof projection.chatReferences = {};
    for (const [id, reference] of Object.entries(projection.chatReferences)) {
      references[id] = reference.edit
        ? {
            ...reference,
            edit: {
              ...reference.edit,
              reticulumNotEncrypted:
                e2eSealsNext &&
                reference.edit.reticulumPayloadState === 'plain',
            },
          }
        : reference;
    }
    return references;
  }, [projection.chatReferences, e2eSealsNext]);

  const flushPending = useCallback(() => {
    const pending = pendingRef.current;
    pendingRef.current = [];
    if (batchTimerRef.current) {
      clearTimeout(batchTimerRef.current);
      batchTimerRef.current = null;
    }
    if (pending.length === 0) return;
    const generation = activeConversationGenerationRef.current;
    const visibilityRevision = visibilityRevisionRef.current;
    void addPrimaryNamesToDirectEvents(
      pending,
      primaryNameCacheRef.current
    ).then((enriched) => {
      if (
        activeConversationGenerationRef.current !== generation ||
        visibilityRevisionRef.current !== visibilityRevision
      ) {
        return;
      }
      setEvents((prev) => mergeEvents(prev, enriched));
    });
  }, []);

  const enqueue = useCallback(
    (event: ReticulumDmEvent) => {
      pendingRef.current.push(event);
      if (batchTimerRef.current) return;
      batchTimerRef.current = setTimeout(
        flushPending,
        RETICULUM_DIRECT_EVENT_BATCH_MS
      );
    },
    [flushPending]
  );

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const value = await window.reticulumChat?.isEnabled?.();
      if (cancelled) return;
      const nextEnabled = value === true;
      setEnabled(nextEnabled);
    })();
    return () => {
      cancelled = true;
    };
  }, [myAddress]);

  useEffect(() => {
    if (!enabled || !valid || !myAddress || !peerAddress) {
      activeConversationGenerationRef.current += 1;
      setEvents([]);
      setTypingUsers(new Set());
      return;
    }
    const generation = activeConversationGenerationRef.current + 1;
    activeConversationGenerationRef.current = generation;
    let cancelled = false;
    let currentConversationId = '';
    const currentConversationIdPromise = conversationIdFor(
      myAddress,
      peerAddress
    ).then((conversationId) => {
      if (!cancelled) currentConversationId = conversationId;
      return conversationId;
    });
    const refreshHistory = (reconcileExpiry = false) => {
      const expectedVisibilityRevision = visibilityRevisionRef.current;
      return window.reticulumChat
        ?.getDirectHistory?.(myAddress, peerAddress, 200)
        ?.then((history) => {
          if (cancelled || !Array.isArray(history)) return;
          void addPrimaryNamesToDirectEvents(
            history as ReticulumDmEvent[],
            primaryNameCacheRef.current
          ).then((enriched) => {
            if (
              !cancelled &&
              activeConversationGenerationRef.current === generation &&
              visibilityRevisionRef.current === expectedVisibilityRevision
            ) {
              if (reconcileExpiry) {
                const now = Date.now();
                setEvents((previous) =>
                  mergeEvents(
                    enriched,
                    previous.filter(
                      (event) =>
                        event.expiresAt == null || event.expiresAt > now
                    )
                  )
                );
              } else {
                setEvents(enriched);
              }
              setLoadedInitialHistoryKey(`${myAddress}:${peerAddress}`);
            }
          });
        })
        .catch(() => {
          if (
            !cancelled &&
            activeConversationGenerationRef.current === generation &&
            visibilityRevisionRef.current === expectedVisibilityRevision
          ) {
            setEvents([]);
            setLoadedInitialHistoryKey(`${myAddress}:${peerAddress}`);
          }
        });
    };
    void refreshHistory();
    const off = window.reticulumChat?.onDirectEvent?.(({ event }) => {
      const candidate = event as ReticulumDmEvent;
      if (!candidate) return;
      const applyEvent = (conversationId: string) => {
        if (
          cancelled ||
          activeConversationGenerationRef.current !== generation ||
          !isReticulumDmEventForConversation(
            candidate,
            conversationId,
            myAddress,
            peerAddress
          )
        ) {
          return;
        }
        enqueue(candidate);
      };
      if (currentConversationId) {
        applyEvent(currentConversationId);
        return;
      }
      void currentConversationIdPromise.then(applyEvent);
    });
    const offTyping = window.reticulumChat?.onDirectTyping?.((payload) => {
      if (!payload || typeof payload !== 'object') return;
      const applyTyping = (conversationId: string) => {
        if (cancelled) return;
        if (payload.conversationId !== conversationId) return;
        if (payload.authorAddress === myAddress) return;
        if (payload.authorAddress !== peerAddress) return;
        setTypingUsers((prev) => {
          const next = new Set(prev);
          if (payload.active) next.add(payload.authorAddress);
          else next.delete(payload.authorAddress);
          return next;
        });
      };
      if (currentConversationId) {
        applyTyping(currentConversationId);
        return;
      }
      void currentConversationIdPromise.then((conversationId) => {
        applyTyping(conversationId);
      });
    });
    const offSilence = window.reticulumChat?.onSilenceChanged?.((payload) => {
      if (
        payload.scopeType !== 'dm' ||
        payload.ownerAddress !== myAddress ||
        payload.targetAddress !== peerAddress
      ) {
        return;
      }
      const silenceVisibilityRevision = visibilityRevisionRef.current + 1;
      visibilityRevisionRef.current = silenceVisibilityRevision;
      if (payload.active) {
        pendingRef.current = pendingRef.current.filter(
          (event) => event.senderAddress !== peerAddress
        );
        setEvents((previous) =>
          previous.filter((event) => event.senderAddress !== peerAddress)
        );
        setTypingUsers((prev) => {
          if (!prev.has(peerAddress)) return prev;
          const next = new Set(prev);
          next.delete(peerAddress);
          return next;
        });
      }
      void window.reticulumChat
        ?.getDirectHistory?.(myAddress, peerAddress, 200)
        ?.then((history) => {
          if (
            cancelled ||
            activeConversationGenerationRef.current !== generation ||
            visibilityRevisionRef.current !== silenceVisibilityRevision ||
            !Array.isArray(history)
          ) {
            return;
          }
          void addPrimaryNamesToDirectEvents(
            history as ReticulumDmEvent[],
            primaryNameCacheRef.current
          ).then((enriched) => {
            if (
              !cancelled &&
              activeConversationGenerationRef.current === generation &&
              visibilityRevisionRef.current === silenceVisibilityRevision
            ) {
              setEvents(enriched);
            }
          });
        })
        .catch((error) => {
          console.warn(
            '[useReticulumDirectChat] Failed to refresh after silence change:',
            error
          );
        });
    });
    const offSummary = window.reticulumChat?.onDirectSummaryChanged?.(
      (payload) => {
        if (payload.reason !== 'expiry') return;
        const applyExpiry = (conversationId: string) => {
          if (!cancelled && payload.conversationId === conversationId) {
            void refreshHistory(true);
          }
        };
        if (currentConversationId) applyExpiry(currentConversationId);
        else void currentConversationIdPromise.then(applyExpiry);
      }
    );
    return () => {
      cancelled = true;
      activeConversationGenerationRef.current += 1;
      off?.();
      offTyping?.();
      offSilence?.();
      offSummary?.();
      setTypingUsers(new Set());
      if (batchTimerRef.current) {
        clearTimeout(batchTimerRef.current);
        batchTimerRef.current = null;
      }
      pendingRef.current = [];
      primaryNameCacheRef.current.clear();
    };
  }, [enabled, enqueue, myAddress, peerAddress, valid]);

  const publishOnce = useCallback(
    async ({
      chatReference,
      messageText,
      otherData,
      peerAddressOverride,
      expiryDurationMs,
      peerPublicKey,
      resolvePeerPublicKey,
      stillWanted,
    }: {
      chatReference?: string;
      messageText: string;
      otherData?: Record<string, unknown>;
      peerAddressOverride?: string;
      expiryDurationMs?: number | null;
      /** The peer's public key (base58), for sealing; checked against the address. */
      peerPublicKey?: string;
      /** Asked for the peer's key only when sealing and no known key fits. */
      resolvePeerPublicKey?: () => Promise<string | null | undefined>;
      /**
       * Asked after the waits, before signing and again before sending: false
       * drops the event (a waiting DM cancelled, or its panel closed, meanwhile).
       */
      stillWanted?: () => boolean;
    }): Promise<ReticulumDirectPublishResult> => {
      const actualPeerAddress = String(
        peerAddressOverride || peerAddress || ''
      ).trim();
      if (!enabled || !myAddress || !actualPeerAddress) {
        return { success: false, error: 'Reticulum chat is disabled' };
      }
      const conversationId = await conversationIdFor(
        myAddress,
        actualPeerAddress
      );
      const timestamp = Date.now();
      const eventId = randomDirectEventId();
      const type = String(otherData?.type || '');
      const eventType =
        type === 'edit'
          ? 'edit'
          : type === 'reaction' && otherData?.contentState === false
            ? 'reaction_remove'
            : type === 'reaction'
              ? 'reaction_add'
              : type === 'delete'
                ? 'delete'
                : 'message';
      const effectiveExpiryDurationMs =
        eventType === 'message'
          ? expiryDurationMs === null
            ? null
            : (expiryDurationMs ?? TIME_MONTHS_1_IN_MILLISECONDS)
          : undefined;
      // Whether this conversation encrypts. A failed read is never "plain":
      // a conversation that already encrypts must never get a plain event.
      const e2eState = await readReticulumDirectE2eState(
        myAddress,
        actualPeerAddress
      );
      if (!e2eState || e2eState.conversationId !== conversationId) {
        return publishFailure('e2e_state_unavailable');
      }
      const seal = shouldSealReticulumDirectEvent(
        qchatE2eDmSend as QchatE2eDmSendMode,
        e2eState,
        timestamp
      );
      const plainPayload = buildReticulumDirectPayload({
        chatReference,
        messageText,
        otherData,
        eventType,
        expiryDurationMs: effectiveExpiryDurationMs,
        e2eReady: !seal,
      });
      let payload = plainPayload;
      if (seal) {
        const peerPublicKeys = Array.from(
          new Set(
            [peerPublicKey, e2eState.peerPublicKey]
              .map((key) => String(key || '').trim())
              .filter(Boolean)
          )
        );
        const conversationKey = await conversationKeyForSealing(
          myAddress,
          actualPeerAddress,
          conversationId,
          peerPublicKeys,
          resolvePeerPublicKey
        );
        if (conversationKey.ok === false) {
          return publishFailure(conversationKey.code, conversationKey.reason);
        }
        try {
          payload = sealPayload({
            plaintext: plainPayload,
            scope: 'd',
            key: conversationKey.key,
            info: {
              conversationId,
              eventId,
              senderAddress: myAddress,
              eventType,
            },
            // The DM's expiry stays readable, exactly as in a plain payload.
            ...(eventType === 'message'
              ? { expiryDurationMs: effectiveExpiryDurationMs ?? 0 }
              : {}),
          });
        } catch {
          return publishFailure('e2e_key_failed', 'seal');
        } finally {
          conversationKey.key.fill(0);
        }
      }
      if (utf8ByteLength(payload) > RETICULUM_DM_PAYLOAD_MAX_BYTES) {
        return publishFailure('too_large');
      }
      const payloadHash = await sha256Hex(payload);
      let senderStreamId: string | undefined;
      try {
        senderStreamId =
          await window.reticulumChat?.getDirectAuthorStreamId?.(myAddress);
      } catch (error) {
        if (!isReticulumChatDatabaseBusyError(error)) throw error;
        return publishFailure('database_busy');
      }
      if (!senderStreamId) {
        throw new Error('DM author stream is unavailable');
      }
      if (stillWanted && !stillWanted()) return publishFailure('withdrawn');
      const existingSeqs = events
        .filter((event) => event.senderAddress === myAddress)
        .map((event) => Number(event.senderSeq || 0));
      const senderSeq = Math.max(
        lastSenderSeqRef.current + 1,
        timestamp * 1000,
        ...existingSeqs.map((seq) => seq + 1)
      );
      lastSenderSeqRef.current = senderSeq;
      const baseFields = {
        conversationId,
        eventId,
        eventType,
        payload,
        payloadHash,
        recipientAddress: actualPeerAddress,
        replyToEventId: (otherData?.repliedTo as string) || null,
        senderStreamId,
        senderSeq,
        targetEventId: chatReference || null,
        timestamp,
      };
      // Both signatures cover the payload as sent: the envelope when sealed.
      const signed = await window.sendMessage(
        'signReticulumChatEvent',
        baseFields
      );
      if (signed?.error) throw new Error(signed.error);
      if (signed?.authorAddress !== myAddress) {
        throw new Error('Signed DM author mismatch');
      }
      const { senderStreamId: _senderStreamId, ...legacyBaseFields } =
        baseFields;
      const legacySigned = await window.sendMessage(
        'signReticulumChatEvent',
        legacyBaseFields
      );
      if (
        legacySigned?.error ||
        legacySigned?.authorAddress !== myAddress ||
        legacySigned?.authorPublicKey !== signed.authorPublicKey ||
        typeof legacySigned?.signature !== 'string'
      ) {
        throw new Error(
          legacySigned?.error || 'Legacy DM compatibility signature failed'
        );
      }
      const event: ReticulumDmEvent = {
        ...baseFields,
        replyToEventId: baseFields.replyToEventId || undefined,
        targetEventId: baseFields.targetEventId || undefined,
        senderAddress: signed.authorAddress,
        senderPublicKey: signed.authorPublicKey,
        signature: signed.signature,
        legacySignature: legacySigned.signature,
        localDeliveryStatus:
          actualPeerAddress === myAddress ? 'sent' : 'pending',
        localDeliveryUpdatedAt: Date.now(),
      };
      if (stillWanted && !stillWanted()) return publishFailure('withdrawn');
      const result = await window.reticulumChat?.publishDirectEvent?.(event);
      if (result?.success) {
        const optimisticEvent: ReticulumDmEvent = {
          ...event,
          expiresAt:
            eventType === 'message' && effectiveExpiryDurationMs != null
              ? timestamp + effectiveExpiryDurationMs
              : null,
          // Only this window's own copy carries the text it sealed.
          ...(seal
            ? { openedPayload: plainPayload, payloadState: 'opened' as const }
            : { payloadState: 'plain' as const }),
        };
        const enriched = await addPrimaryNamesToDirectEvents(
          [optimisticEvent],
          primaryNameCacheRef.current
        );
        setEvents((prev) => mergeEvents(prev, enriched));
        if (seal) {
          setE2eState((current) =>
            current && current.conversationId === conversationId
              ? { ...current, encrypted: true }
              : current
          );
        }
      }
      if (result?.success) return { success: true, eventId };
      // Main refused a plain event: the conversation turned encrypted after
      // the state was read. Nothing went out.
      if (!seal && result?.error === RETICULUM_DM_E2E_REQUIRED_ERROR) {
        return publishFailure('e2e_required');
      }
      if (result?.error === RETICULUM_CHAT_DATABASE_BUSY_ERROR) {
        return publishFailure('database_busy');
      }
      return { success: false, error: result?.error };
    },
    [enabled, events, myAddress, peerAddress]
  );

  const publish = useCallback(
    async (
      args: Parameters<typeof publishOnce>[0]
    ): Promise<ReticulumDirectPublishResult> => {
      const first = await publishOnce(args);
      if (first.code !== 'e2e_required') return first;
      // Once more, now sealed; never plain.
      const second = await publishOnce(args);
      return second.code === 'e2e_required'
        ? publishFailure('e2e_state_unavailable')
        : second;
    },
    [publishOnce]
  );

  const markRead = useCallback(
    async (upToTimestamp: number) => {
      if (!enabled || !myAddress || !peerAddress) return;
      await window.reticulumChat?.markDirectRead?.(
        myAddress,
        peerAddress,
        upToTimestamp
      );
    },
    [enabled, myAddress, peerAddress]
  );

  const sendTyping = useCallback(
    async (active: boolean) => {
      if (!enabled || !myAddress || !peerAddress) {
        return { success: false, error: 'Reticulum chat is disabled' };
      }
      if (myAddress === peerAddress) return { success: true };
      return (
        window.reticulumChat?.sendDirectTyping?.(
          myAddress,
          peerAddress,
          active
        ) ?? { success: false, error: 'Reticulum chat is unavailable' }
      );
    },
    [enabled, myAddress, peerAddress]
  );

  return {
    enabled,
    events: conversationEvents,
    initialHistoryReady:
      activeHistoryKey !== '' && loadedInitialHistoryKey === activeHistoryKey,
    messages,
    chatReferences,
    typingUsers,
    /** Whether this conversation encrypts, once main has answered. */
    e2e: {
      known: e2eState !== null,
      sealsNext: e2eSealsNext,
    },
    publish,
    markRead,
    sendTyping,
  };
}
