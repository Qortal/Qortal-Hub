/**
 * The messages a DM composer text goes out as. A text over the size limit
 * (MAX_SIZE_MESSAGE) is split into consecutive messages that each fit
 * (utils/chat/splitLongMessage), measured as the composer measures a DM: its
 * HTML as a JSON string plus the envelope.
 */
import {
  MAX_SIZE_MESSAGE,
  MAX_SPLIT_MESSAGE_PARTS,
} from '../../constants/constants';
import {
  type ChatDocNode,
  chatDocumentToHtml,
  splitChatDocument,
  utf8ByteLength,
} from '../../utils/chat/splitLongMessage';
import type { MessageSplitError } from './MessageSizeLimitLip';

// What a DM carries beyond its HTML (the message JSON fields, the encryption
// MAC), as the composer has always counted it.
const DIRECT_MESSAGE_ENVELOPE_BYTES = 200;

/** A DM's size as the composer counts it: its HTML as a JSON string + envelope. */
export const directMessageHtmlSize = (html: string): number =>
  utf8ByteLength(JSON.stringify(html)) + DIRECT_MESSAGE_ENVELOPE_BYTES;

/**
 * The bytes the name a DM is sent as (sentAsName.ts) adds to each of its
 * messages, beyond the envelope: its `"asName"` field and the comma before
 * it. A reply's first message has no room left in the envelope for it.
 */
export const sentAsNameBytes = (sentAs: { asName?: string }): number =>
  sentAs.asName ? utf8ByteLength(JSON.stringify(sentAs)) - 1 : 0;

/**
 * The most each message of a text sent as `sentAs` may take, as the send
 * plans it and the line under the composer counts it.
 */
export const directMessagePartMaximum = (sentAs: { asName?: string }): number =>
  MAX_SIZE_MESSAGE - sentAsNameBytes(sentAs);

/** One message of a composer send; `doc` is set on the parts of a split. */
export type DirectMessagePart = { doc?: ChatDocNode; html: string };

export type DirectMessagePlan =
  | { parts: DirectMessagePart[]; error?: undefined }
  | { parts?: undefined; error: MessageSplitError };

/**
 * The messages a DM composer text goes out as. A text that fits is one
 * message with its HTML untouched. One over the limit is split into
 * consecutive messages that each fit, measured like the composer measures a
 * DM, or the plan says why it cannot be sent: an edit replaces one message,
 * so it is never split.
 */
export const planDirectMessageParts = ({
  html,
  getDoc,
  toHtml,
  isEdit = false,
  maximum = MAX_SIZE_MESSAGE,
  maxParts = MAX_SPLIT_MESSAGE_PARTS,
}: {
  /** The composer's HTML, what `toHtml(getDoc())` gives. */
  html: string;
  getDoc: () => ChatDocNode;
  toHtml: (doc: ChatDocNode) => string;
  isEdit?: boolean;
  maximum?: number;
  maxParts?: number;
}): DirectMessagePlan => {
  if (directMessageHtmlSize(html) <= maximum) return { parts: [{ html }] };
  if (isEdit) return { error: 'edit' };
  try {
    const doc = getDoc();
    const htmlOf = (part: ChatDocNode) => (part === doc ? html : toHtml(part));
    const result = splitChatDocument(
      doc,
      (part) => directMessageHtmlSize(htmlOf(part)) <= maximum,
      { maxParts }
    );
    if (result.error) return { error: result.error };
    return {
      parts: result.parts.map((part) => ({ doc: part, html: htmlOf(part) })),
    };
  } catch (error) {
    console.error('Could not split the direct message', error);
    return { error: 'unsplittable' };
  }
};

export type DirectMessagePartPayload = {
  messageText: string;
  otherData: Record<string, unknown>;
};

/**
 * The sendChatDirect fields of each message of one composer send. The first
 * carries the reply, the images and file attachments (and an edit's original
 * data); the later parts of a split text are plain text. Each gets its own
 * specialId, so the queue shows it as a message of its own, and each carries
 * the name it is sent as (`sentAs`, sentAsName.ts).
 */
export const buildDirectMessagePartPayloads = ({
  texts,
  createSpecialId,
  editData,
  isEdit = false,
  repliedTo,
  images = [],
  attachments = [],
  sentAs = {},
}: {
  texts: string[];
  createSpecialId: () => string;
  editData?: Record<string, unknown> | null;
  isEdit?: boolean;
  repliedTo?: string;
  images?: unknown[];
  attachments?: unknown[];
  sentAs?: { asName?: string };
}): DirectMessagePartPayload[] =>
  texts.map((messageText, index) => {
    const first = index === 0;
    return {
      messageText,
      otherData: {
        ...((first && editData) || {}),
        specialId: createSpecialId(),
        repliedTo: first ? repliedTo : undefined,
        type: isEdit ? 'edit' : '',
        ...(first && images.length > 0 ? { images } : {}),
        ...(first && attachments.length > 0 ? { attachments } : {}),
        ...sentAs,
      },
    };
  });

/**
 * Sends the parts of one composer send one after another. Before each part
 * after the first it asks `canContinue`; when that says no, or a part fails,
 * it hands the index of the first unsent part to `keepUnsent` so the rest can
 * be sent again later, and resolves false or rejects with the failure.
 */
export const sendDirectMessagePartsInOrder = async ({
  sends,
  canContinue,
  keepUnsent,
}: {
  sends: Array<() => Promise<unknown>>;
  canContinue: () => boolean;
  keepUnsent: (fromIndex: number) => void;
}): Promise<boolean> => {
  let sent = 0;
  try {
    for (const send of sends) {
      if (sent > 0 && !canContinue()) {
        keepUnsent(sent);
        return false;
      }
      await send();
      sent += 1;
    }
    return true;
  } catch (error) {
    keepUnsent(sent);
    throw error;
  }
};

export type DirectComposerEditor = {
  getJSON: () => ChatDocNode;
  schema: Parameters<typeof chatDocumentToHtml>[1];
};

export const planDirectComposerMessages = (
  editor: DirectComposerEditor,
  html: string,
  isEdit = false,
  maximum = MAX_SIZE_MESSAGE
): DirectMessagePlan =>
  planDirectMessageParts({
    html,
    getDoc: () => editor.getJSON(),
    toHtml: (doc) => chatDocumentToHtml(doc, editor.schema),
    isEdit,
    maximum,
  });

/** How an over-limit composer text will go out, for the size lip. */
export type DirectMessageSplitState = {
  parts: number | null;
  error: MessageSplitError | null;
};

export const NO_MESSAGE_SPLIT: DirectMessageSplitState = {
  parts: null,
  error: null,
};

export const measureDirectComposerSplit = (
  editor: DirectComposerEditor | null,
  html: string,
  size: number,
  maximum = MAX_SIZE_MESSAGE
): DirectMessageSplitState => {
  if (!editor || size <= maximum) return NO_MESSAGE_SPLIT;
  const plan = planDirectComposerMessages(editor, html, false, maximum);
  return plan.error
    ? { parts: null, error: plan.error }
    : { parts: plan.parts.length, error: null };
};

// A state updater that keeps the previous state when nothing changed.
export const nextMessageSplit =
  (next: DirectMessageSplitState) => (previous: DirectMessageSplitState) =>
    previous.parts === next.parts && previous.error === next.error
      ? previous
      : next;
