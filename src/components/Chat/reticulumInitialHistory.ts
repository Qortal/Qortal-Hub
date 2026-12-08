import { mergeReticulumPayloadWithVerifiedEnvelope } from '../../utils/reticulumEventEnvelope';

export type ReticulumHistoryChatItem = Record<string, any>;

export type ReticulumHistoryReferences = Record<
  string,
  {
    deleted?: boolean;
    edit?: ReticulumHistoryChatItem;
    reactions?: Record<string, ReticulumHistoryChatItem[]>;
  }
>;

type BuildReticulumInitialHistoryOptions = {
  initialMessages?: ReticulumHistoryChatItem[];
  initialChatReferences?: ReticulumHistoryReferences;
  shouldExclude?: (item: ReticulumHistoryChatItem) => boolean;
  reconcileItem?: (item: ReticulumHistoryChatItem) => ReticulumHistoryChatItem;
};

export const reticulumHistoryItemSpecialId = (item: ReticulumHistoryChatItem) =>
  item?.specialId || item?.decryptedData?.specialId;

const RETICULUM_EDIT_PAYLOAD_STATES = new Set([
  'plain',
  'opened',
  'waiting_key',
  'unreadable',
]);

export const buildReticulumEditReference = (
  item: ReticulumHistoryChatItem
): ReticulumHistoryChatItem =>
  mergeReticulumPayloadWithVerifiedEnvelope(item.decryptedData || item, {
    // Content comes from the decrypted payload, but identity and ordering
    // metadata must come from the verified event envelope. Besides
    // preventing spoofing, retaining senderName lets the live reducer
    // recognize that this edit already received its name refresh.
    id: item.id,
    signature: item.signature,
    groupId: item.groupId,
    channelId: item.channelId,
    sender: item.sender,
    senderName: item.senderName,
    timestamp: item.timestamp,
    expiresAt: item.expiresAt,
    chatReference: item.chatReference,
    eventType: item.eventType,
    repliedTo: item.repliedTo,
    reticulumChat: item.reticulumChat,
    // The edit's own payload state and "Not encrypted" mark, as the chat set
    // them from the verified event (a payload can't set either): the mark
    // shown with an edit follows that edit, and the chat keeps it in step
    // with the group's state (docs/qchat-encryption.md).
    ...(RETICULUM_EDIT_PAYLOAD_STATES.has(item.reticulumPayloadState)
      ? { reticulumPayloadState: item.reticulumPayloadState }
      : {}),
    ...(typeof item.isNotEncrypted === 'boolean'
      ? { isNotEncrypted: item.isNotEncrypted }
      : {}),
    directMentionAuthorized: item.directMentionAuthorized === true,
    privilegedMentionAuthorized: item.privilegedMentionAuthorized === true,
  });

export const isSameReticulumEditReference = (
  left: ReticulumHistoryChatItem | null | undefined,
  right: ReticulumHistoryChatItem | null | undefined
) =>
  Boolean(
    left &&
    right &&
    left.signature &&
    left.signature === right.signature &&
    left.sender === right.sender &&
    left.senderName === right.senderName &&
    left.timestamp === right.timestamp &&
    left.directMentionAuthorized === right.directMentionAuthorized &&
    left.privilegedMentionAuthorized === right.privilegedMentionAuthorized
  );

export const reticulumHistoryEnvelopeNeedsRefresh = (
  current: ReticulumHistoryChatItem | null | undefined,
  senderName: string | undefined,
  privilegedMentionAuthorized: boolean
) =>
  Boolean(
    current &&
    ((senderName && current.senderName !== senderName) ||
      current.privilegedMentionAuthorized !== privilegedMentionAuthorized)
  );

/**
 * Whether an event already applied must be converted again because what can
 * be read from its payload changed: an envelope that opened once its key
 * arrived, or one that can't be read any more. `appliedState` is the payload
 * state the event had when it was applied (undefined: not recorded).
 */
export const reticulumPayloadStateNeedsRefresh = (
  appliedState: string | undefined,
  currentState: string
) => appliedState !== undefined && appliedState !== currentState;

/**
 * Applies an ordered, already-converted Reticulum history batch in memory.
 * This mirrors the live event reducer in ChatGroup and can start from existing
 * state, allowing initial history, pagination, and live bursts to each commit
 * to React state once instead of once per event.
 */
export const buildReticulumInitialHistoryState = (
  items: Array<ReticulumHistoryChatItem | null | undefined>,
  options: BuildReticulumInitialHistoryOptions = {}
) => {
  const messages: Array<ReticulumHistoryChatItem | null> = [
    ...(options.initialMessages || []),
  ];
  const messageIndexBySignature = new Map<string, number>();
  const messageIndexByTemporarySignature = new Map<string, number>();
  const chatReferences: ReticulumHistoryReferences = {
    ...(options.initialChatReferences || {}),
  };
  const appliedEventIds = new Set<string>();

  messages.forEach((message, index) => {
    if (message?.signature) {
      messageIndexBySignature.set(String(message.signature), index);
    }
    if (message?.tempSignature) {
      messageIndexByTemporarySignature.set(
        String(message.tempSignature),
        index
      );
    }
  });

  const removeMessageAt = (index: number) => {
    const message = messages[index];
    if (!message) return;
    if (message.signature) {
      messageIndexBySignature.delete(String(message.signature));
    }
    if (message.tempSignature) {
      messageIndexByTemporarySignature.delete(String(message.tempSignature));
    }
    messages[index] = null;
  };

  for (const originalItem of items) {
    if (!originalItem) continue;

    const eventId =
      typeof originalItem.signature === 'string'
        ? originalItem.signature
        : typeof originalItem.id === 'string'
          ? originalItem.id
          : '';
    // The live path claims converted events before applying UI filtering.
    if (eventId) appliedEventIds.add(eventId);
    if (options.shouldExclude?.(originalItem)) continue;

    const targetReference = originalItem.chatReference;
    const itemType =
      originalItem.eventType ||
      originalItem.decryptedData?.type ||
      originalItem.type;
    const isReactionItem =
      itemType === 'reaction' ||
      itemType === 'reaction_add' ||
      itemType === 'reaction_remove';

    if (targetReference && itemType === 'delete') {
      const target = String(targetReference);
      const signatureIndex = messageIndexBySignature.get(target);
      const temporaryIndex = messageIndexByTemporarySignature.get(target);
      if (signatureIndex !== undefined) removeMessageAt(signatureIndex);
      if (temporaryIndex !== undefined && temporaryIndex !== signatureIndex) {
        removeMessageAt(temporaryIndex);
      }
      chatReferences[target] = { deleted: true };
      continue;
    }

    const nextItem = options.reconcileItem?.(originalItem) || originalItem;
    if (options.shouldExclude?.(nextItem)) continue;

    if (
      targetReference &&
      (itemType === 'edit' || nextItem.isEdited || isReactionItem)
    ) {
      const target = String(targetReference);
      const existingReference = chatReferences[target] || {};
      if (itemType === 'edit' || nextItem.isEdited) {
        const nextEdit = buildReticulumEditReference(nextItem);
        if (isSameReticulumEditReference(existingReference.edit, nextEdit)) {
          continue;
        }
        chatReferences[target] = {
          ...existingReference,
          edit: nextEdit,
        };
        continue;
      }

      const content = nextItem.content || nextItem.decryptedData?.content;
      const sender = nextItem.sender;
      if (!content || !sender) continue;
      const contentState =
        nextItem.contentState !== undefined
          ? nextItem.contentState
          : nextItem.decryptedData?.contentState;
      const reactions = { ...(existingReference.reactions || {}) };
      const matchingReactions = [...(reactions[content] || [])].filter(
        (reaction) => reaction.sender !== sender
      );
      if (contentState !== false) matchingReactions.push(nextItem);
      if (matchingReactions.length > 0) {
        reactions[content] = matchingReactions;
      } else {
        delete reactions[content];
      }
      chatReferences[target] = {
        ...existingReference,
        reactions,
      };
      continue;
    }

    const signature =
      typeof nextItem.signature === 'string' ? nextItem.signature : '';
    const existingIndex = signature
      ? messageIndexBySignature.get(signature)
      : undefined;
    if (existingIndex !== undefined) {
      const existingMessage = messages[existingIndex];
      if (!existingMessage) continue;
      // A message shown as waiting for its key takes its content once it
      // opens (and the other way round), in the same place.
      if (
        (existingMessage.reticulumPayloadState ?? 'plain') !==
        (nextItem.reticulumPayloadState ?? 'plain')
      ) {
        messages[existingIndex] = nextItem;
        continue;
      }
      let updatedMessage = existingMessage;
      if (
        existingMessage.privilegedMentionAuthorized !==
        nextItem.privilegedMentionAuthorized
      ) {
        updatedMessage = {
          ...updatedMessage,
          directMentionAuthorized: nextItem.directMentionAuthorized === true,
          privilegedMentionAuthorized:
            nextItem.privilegedMentionAuthorized === true,
        };
      }
      if (
        nextItem.senderName &&
        updatedMessage.senderName !== nextItem.senderName
      ) {
        updatedMessage = {
          ...updatedMessage,
          senderName: nextItem.senderName,
        };
      }
      messages[existingIndex] = updatedMessage;
      continue;
    }

    const nextIndex = messages.length;
    messages.push(nextItem);
    if (signature) messageIndexBySignature.set(signature, nextIndex);
    if (nextItem.tempSignature) {
      messageIndexByTemporarySignature.set(
        String(nextItem.tempSignature),
        nextIndex
      );
    }
  }

  return {
    messages: messages.filter(
      (message): message is ReticulumHistoryChatItem => message !== null
    ),
    chatReferences,
    appliedEventIds,
  };
};
