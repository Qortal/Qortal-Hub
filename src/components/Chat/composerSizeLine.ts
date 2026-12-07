/**
 * What the composer says about its text's size: the byte count as it nears
 * the limit, and over the limit how many messages the text will be sent as,
 * or why it cannot be sent (MessageSizeLimitLip says the same).
 */
import { MAX_SPLIT_MESSAGE_PARTS } from '../../constants/constants';
import type { MessageSplitError } from './MessageSizeLimitLip';
import type { SplitChatDocumentError } from '../../utils/chat/splitLongMessage';

/** How the composer text would go out while it is over the size limit. */
export type ComposerMessageSplit = {
  /** Messages the text will be sent as; null while within the limit. */
  parts: number | null;
  error: SplitChatDocumentError | null;
};

export const COMPOSER_MESSAGE_SPLIT_NONE: ComposerMessageSplit = {
  parts: null,
  error: null,
};

export type ComposerSizeLine = {
  key: string;
  options: Record<string, unknown>;
  tone: 'neutral' | 'notice' | 'error';
};

/**
 * The line under the group composer once the text nears the size limit.
 * Over the limit it says what MessageSizeLimitLip says: how many messages the
 * text will be sent as, or why it cannot be sent. Null when the over-limit
 * text fits once its blank lines are trimmed, so it is sent as it is.
 */
export function getComposerSizeLine({
  maximum,
  maxParts = MAX_SPLIT_MESSAGE_PARTS,
  size,
  splitError = null,
  splitParts = null,
}: {
  maximum: number;
  maxParts?: number;
  size: number;
  splitError?: MessageSplitError | null;
  splitParts?: number | null;
}): ComposerSizeLine | null {
  if (size > maximum) {
    if (splitError === 'too_many_parts') {
      return {
        key: 'core:message.error.long_message_too_many_parts',
        options: { maximum: maxParts },
        tone: 'error',
      };
    }
    if (splitError === 'unsplittable') {
      return {
        key: 'core:message.error.long_message_unsplittable',
        options: {},
        tone: 'error',
      };
    }
    if (splitError === 'edit') {
      return {
        key: 'core:message.error.edit_message_too_long',
        options: { maximum, size },
        tone: 'error',
      };
    }
    if (splitParts === 1) return null;
    if (typeof splitParts === 'number' && splitParts > 1) {
      return {
        key: 'core:message.generic.long_message_split',
        options: { count: splitParts },
        tone: 'notice',
      };
    }
  }
  return {
    key: 'core:message.error.message_size',
    options: { maximum, size, postProcess: 'capitalizeFirstChar' },
    tone: size > maximum ? 'error' : 'neutral',
  };
}
