// Fields that come from the signed chat transaction. A decrypted or parsed
// message payload must never change them: they decide who sent the message,
// who it is for and where it sits in the conversation.
export const CHAT_TRANSACTION_OWNED_FIELDS = [
  'sender',
  'senderName',
  'senderPublicKey',
  'senderAddress',
  'recipient',
  'recipientName',
  'recipientPublicKey',
  'signature',
  'timestamp',
  'reference',
  'chatReference',
  'txGroupId',
  'groupId',
  'creatorAddress',
  'creatorPublicKey',
  'isEncrypted',
] as const;

// Returns the transaction with the payload's content on top, except that the
// transaction's own identity and ordering fields always win.
export const mergeChatPayloadUnderTransaction = (
  transaction: any,
  payload: any
) => {
  const tx = transaction && typeof transaction === 'object' ? transaction : {};
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { ...tx };
  }
  const content: Record<string, unknown> = { ...payload };
  for (const field of CHAT_TRANSACTION_OWNED_FIELDS) delete content[field];
  return { ...tx, ...content };
};
