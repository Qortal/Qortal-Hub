/**
 * The messages a group composer text goes out as. A text over the size limit
 * (MAX_SIZE_MESSAGE) is split into consecutive messages that each fit
 * (utils/chat/splitLongMessage), measured by the rule of the group's
 * transport: TipTap JSON on Reticulum and public legacy groups, encrypted
 * HTML on legacy private groups.
 */
import type { Schema } from '@tiptap/pm/model';
import { MAX_SIZE_MESSAGE } from '../../constants/constants';
import {
  type ChatDocNode,
  type SplitChatDocumentError,
  chatDocumentToHtml,
  jsonPayloadFits,
  jsonPayloadSize,
  splitChatDocument,
  splitChatDocumentAsync,
} from '../../utils/chat/splitLongMessage';

/** One message of a composer text, as the group composer sends it. */
export type ChatGroupMessagePart = {
  /** The part as editor.getHTML() renders it; null for an empty text. */
  html: string | null;
  /** The payload body: TipTap JSON on plain payloads, HTML when encrypted. */
  message: unknown;
};

export type ChatGroupComposerMeasure =
  | { size: number; parts: ChatDocNode[]; error?: undefined }
  | { size: number; parts?: undefined; error: SplitChatDocumentError };

/**
 * Measures a group composer document by its transport's size rule and, when
 * it is over the limit, splits it into the parts it has to be sent as.
 *
 * Plain payloads (Reticulum and public legacy groups) count the UTF-8 bytes
 * of the TipTap JSON plus 300. Encrypted payloads (legacy private groups)
 * pass `encryptedSize`, which encrypts a part's HTML and returns its length
 * plus overhead. Either way `sentAsBytes` more are counted in each part (see
 * below). A document within the limit comes back as `parts: [doc]`, the same
 * object, without going through the splitter.
 */
export async function measureChatGroupComposer({
  doc,
  html,
  encryptedSize = null,
  maxBytes = MAX_SIZE_MESSAGE,
  schema,
  sentAsBytes = 0,
}: {
  doc: ChatDocNode;
  /** editor.getHTML() for `doc`; rendered from `doc` when missing. */
  html?: string | null;
  /** Encrypts `html` with `extraBytes` more beside it, and gives its size. */
  encryptedSize?:
    | ((html: string, extraBytes: number) => Promise<number>)
    | null;
  maxBytes?: number;
  schema: Schema;
  /**
   * The bytes the name the text is sent as adds to each part's payload
   * (sentAsNameBytes): Core's CHAT limit counts them on legacy groups.
   */
  sentAsBytes?: number;
}): Promise<ChatGroupComposerMeasure> {
  if (!encryptedSize) {
    const size = jsonPayloadSize(doc) + sentAsBytes;
    if (size <= maxBytes) return { size, parts: [doc] };
    const split = splitChatDocument(
      doc,
      jsonPayloadFits(maxBytes - sentAsBytes)
    );
    return split.error
      ? { size, error: split.error }
      : { size, parts: split.parts };
  }
  const htmlOf = (part: ChatDocNode) =>
    part === doc && typeof html === 'string'
      ? html
      : chatDocumentToHtml(part, schema);
  const size = await encryptedSize(htmlOf(doc), sentAsBytes);
  if (size <= maxBytes) return { size, parts: [doc] };
  // Every part is checked with the real encryption, so what is enqueued is
  // what was measured.
  const split = await splitChatDocumentAsync(doc, async (part) =>
    part === doc
      ? false
      : (await encryptedSize(htmlOf(part), sentAsBytes)) <= maxBytes
  );
  return split.error
    ? { size, error: split.error }
    : { size, parts: split.parts };
}

/**
 * The messages a composer text goes out as. The part that is the editor's own
 * document keeps the editor's HTML; the others are rendered from their JSON
 * with the editor schema, as editor.getHTML() would render them. A blank part
 * becomes what an empty composer sends.
 */
export function buildChatGroupMessageParts({
  doc,
  html,
  parts,
  plainPayload,
  schema,
}: {
  doc: ChatDocNode;
  html: string;
  parts: ChatDocNode[];
  plainPayload: boolean;
  schema: Schema;
}): ChatGroupMessagePart[] {
  return parts.map((part) => {
    const partHtml = part === doc ? html : chatDocumentToHtml(part, schema);
    if (!partHtml?.trim() || partHtml.trim() === '<p></p>') {
      return { html: null, message: plainPayload ? '<p></p>' : null };
    }
    return { html: partHtml, message: plainPayload ? part : partHtml };
  });
}

/**
 * The payload of one part of a group message. The first part carries the
 * reply and the images and file attachments; later parts are plain text.
 * Edit data, public flags, the name it is sent as (`sentAs`, sentAsName.ts)
 * and expiry go on every part. For a message sent as one part this is, key
 * for key, the payload a single message always had.
 */
export function buildChatGroupPartPayload({
  attachments,
  decryptedData,
  images,
  isEdit,
  mentionedAddresses,
  mentionTargets,
  message,
  messageExpiryPayload,
  partIndex,
  plainPayload,
  publicData,
  repliedTo,
  sentAs,
  specialId,
}: {
  attachments: unknown[];
  decryptedData?: Record<string, unknown> | null;
  images: unknown[];
  isEdit: boolean;
  mentionedAddresses: string[];
  mentionTargets: unknown[];
  message: unknown;
  messageExpiryPayload: Record<string, unknown>;
  partIndex: number;
  plainPayload: boolean;
  publicData: Record<string, unknown>;
  repliedTo?: string;
  sentAs?: { asName?: string };
  specialId: string;
}) {
  const isFirstPart = partIndex === 0;
  const partRepliedTo = isFirstPart ? repliedTo : undefined;
  const partAttachments =
    isFirstPart && Array.isArray(attachments) ? attachments : [];
  const otherData = {
    repliedTo: partRepliedTo,
    ...(decryptedData || {}),
    type: isEdit ? 'edit' : '',
    specialId,
    images: isFirstPart ? images : [],
    ...(partAttachments.length > 0 ? { attachments: partAttachments } : {}),
    mentionedAddresses,
    mentionTargets,
    ...(publicData || {}),
    ...(sentAs || {}),
  };
  const objectMessage = {
    ...otherData,
    [plainPayload ? 'messageText' : 'message']: message,
    ...(messageExpiryPayload || {}),
    version: 3,
  };
  return { objectMessage, otherData, repliedTo: partRepliedTo };
}

// Covers base64 rounding when a budget is lowered by an overshoot.
const CHAT_GROUP_WIRE_BUDGET_MARGIN = 16;

/**
 * Makes every part of a legacy group text fit Core's CHAT data limit.
 *
 * Legacy groups send each part as an on-chain CHAT transaction, and Core
 * refuses one whose data is over MAX_SIZE_MESSAGE bytes. The composer rule
 * counts only the text, not the reply, image and mentions a part also
 * carries. So the parts are built, what each would send is measured, and
 * while one is too big the text is split again with a budget lowered by the
 * largest overshoot. `built` holds the parts that fit, in order.
 */
export async function fitChatGroupPartsToWire<T>({
  build,
  maxAttempts = 4,
  maxBytes = MAX_SIZE_MESSAGE,
  parts,
  split,
  wireSize,
}: {
  build: (parts: ChatDocNode[]) => Promise<T[]>;
  maxAttempts?: number;
  maxBytes?: number;
  /** The parts the composer rule split the text into within maxBytes. */
  parts: ChatDocNode[];
  /** Splits the text again by the composer rule, within `budget`. */
  split: (budget: number) => Promise<ChatGroupComposerMeasure>;
  /** The bytes a built part takes in its transaction. */
  wireSize: (built: T) => number;
}): Promise<
  | { built: T[]; parts: ChatDocNode[]; error?: undefined }
  | { built?: undefined; parts?: undefined; error: SplitChatDocumentError }
> {
  let budget = maxBytes;
  let current = parts;
  for (let attempt = 1; ; attempt++) {
    const built = await build(current);
    const overshoot = built.reduce(
      (most, item) => Math.max(most, wireSize(item) - maxBytes),
      0
    );
    if (overshoot <= 0) return { built, parts: current };
    budget -= overshoot + CHAT_GROUP_WIRE_BUDGET_MARGIN;
    if (attempt >= maxAttempts || budget <= 0) return { error: 'unsplittable' };
    const measured = await split(budget);
    if (measured.error) return { error: measured.error };
    current = measured.parts;
  }
}
