import { getBaseApiReact } from '../../App';

/** Core reads for the group access notifications (join requests, invites). */

const CORE_READ_TIMEOUT_MS = 10_000;

export const shortAddress = (address: string) =>
  address.length > 14 ? `${address.slice(0, 7)}…${address.slice(-5)}` : address;

/**
 * One Core read; throws on a failed answer, after 10 seconds, or once
 * `signal` aborts (the view that asked went away).
 */
export async function readCore(
  path: string,
  signal?: AbortSignal
): Promise<unknown> {
  const controller = new AbortController();
  const stop = () => controller.abort();
  const timeout = setTimeout(stop, CORE_READ_TIMEOUT_MS);
  if (signal?.aborted) stop();
  signal?.addEventListener('abort', stop);
  try {
    const response = await fetch(`${getBaseApiReact()}${path}`, {
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`Core answered ${response.status}`);
    return await response.json();
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener('abort', stop);
  }
}

/** The account's primary name, '' for none, null when Core couldn't say. */
export async function primaryName(address: string): Promise<string | null> {
  try {
    const data = (await readCore(
      `/names/primary/${encodeURIComponent(address)}`
    )) as { name?: unknown };
    return typeof data?.name === 'string' ? data.name : '';
  } catch {
    return null;
  }
}

/** The account's primary name, else its address shortened. */
export async function displayName(address: string): Promise<string> {
  return (await primaryName(address)) || shortAddress(address);
}

/** The group's name, else its number. */
export async function groupNameFromCore(groupId: number): Promise<string> {
  try {
    const data = (await readCore(`/groups/${groupId}`)) as {
      groupName?: unknown;
    };
    if (typeof data?.groupName === 'string' && data.groupName) {
      return data.groupName;
    }
  } catch {
    // Shown by number instead.
  }
  return String(groupId);
}
