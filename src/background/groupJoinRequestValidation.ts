/**
 * Whether Core lists an open join request from each address for a group.
 *
 * Used by the Reticulum chat engine before it shows an admin a "Notify the
 * admins" note from someone who asked to join. It reads only the selected
 * Core: a failed or unexpected answer throws, and the caller reports "can't
 * tell", never "no request" or "yes".
 */
export const GROUP_JOIN_REQUEST_VALIDATION_TIMEOUT_MS = 4_000;

export type GroupJoinRequestValidationRow = {
  address: string;
  isJoiner: boolean;
};

export async function fetchGroupJoinRequestValidationRows(
  apiUrl: string,
  groupId: number,
  addresses: readonly string[],
  fetchImpl: typeof fetch = fetch,
  timeoutMs = GROUP_JOIN_REQUEST_VALIDATION_TIMEOUT_MS
): Promise<GroupJoinRequestValidationRow[]> {
  const normalizedApiUrl = String(apiUrl || '').replace(/\/+$/u, '');
  if (!normalizedApiUrl) {
    throw new Error('Join request validation failed: missing API URL');
  }
  if (!Number.isSafeInteger(groupId) || groupId <= 0) {
    throw new Error('Join request validation failed: invalid group');
  }
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  let rows: unknown;
  try {
    const response = await fetchImpl(
      `${normalizedApiUrl}/groups/joinrequests/${groupId}?limit=0`,
      { signal: controller.signal }
    );
    if (!response.ok) {
      throw new Error(`Join request validation failed: ${response.status}`);
    }
    rows = await response.json();
  } finally {
    clearTimeout(timeout);
  }
  if (!Array.isArray(rows)) {
    throw new Error('Join request validation failed: unexpected answer');
  }
  const joiners = new Set<string>();
  for (const row of rows) {
    if (
      row &&
      typeof row === 'object' &&
      Number((row as { groupId?: unknown }).groupId) === groupId &&
      typeof (row as { joiner?: unknown }).joiner === 'string'
    ) {
      joiners.add((row as { joiner: string }).joiner);
    }
  }
  return addresses.map((address) => ({
    address,
    isJoiner: joiners.has(address),
  }));
}
