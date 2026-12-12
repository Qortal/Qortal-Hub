/**
 * The Reticulum DM conversation ID, exactly as main computes it
 * (`reticulumDmConversationId` in electron/src/reticulum-chat-db.ts) and as
 * signed DM events carry it: hex SHA-256 of `rchat-dm-v1:<a>:<b>` with the two
 * trimmed addresses sorted. '' when either address is empty.
 */
export async function reticulumDmConversationIdFor(
  addressA: string,
  addressB: string
): Promise<string> {
  const first = String(addressA || '').trim();
  const second = String(addressB || '').trim();
  if (!first || !second) return '';
  const [a, b] = [first, second].sort();
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(`rchat-dm-v1:${a}:${b}`)
  );
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
}
