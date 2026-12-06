import { useEffect, useMemo, useState } from 'react';
import { chosenNameFor, NAME_OWNER_TTL_MS } from '../../utils/chosenName';
import { getBaseApiReact } from '../../utils/globalApi';

/**
 * Q-Chat messages and reactions sent while the account uses another of its
 * names (chosen in the account panel) carry that name in their payload as
 * `asName`. Readers show it in place of the sender's primary name once Core
 * says the sender owns it, spelled as Core spells it. Older Hubs ignore the
 * field and keep showing the primary name.
 */

/** Payload fields for a new message or reaction: the sender's chosen name. */
export const sentAsNamePayload = (
  address: string | null | undefined,
  primaryName: string | null | undefined
): { asName?: string } => {
  const chosen = chosenNameFor(address);
  return chosen && chosen !== primaryName ? { asName: chosen } : {};
};

/** Registered names are 3 to 40 characters. */
const MAX_NAME_LENGTH = 40;

type SentAsClaim = { name: string; sender: string };

/** The name a message says it was sent as, and who sent it. */
export const sentAsNameClaim = (message: unknown): SentAsClaim | null => {
  const item = message as Record<string, unknown> | null | undefined;
  const name = item?.asName;
  const sender = item?.sender || item?.senderAddress;
  if (typeof name !== 'string' || typeof sender !== 'string' || !sender) {
    return null;
  }
  const trimmed = name.trim();
  if (
    !trimmed ||
    trimmed.length > MAX_NAME_LENGTH ||
    // eslint-disable-next-line no-control-regex
    /[\u0000-\u001f\u007f]/.test(trimmed)
  ) {
    return null;
  }
  return { name: trimmed, sender };
};

type NameOwner = { name: string; owner: string } | null;

// Core's answers by name: who owns it, or null for no such name, trusted as
// long as chosenName's (NAME_OWNER_TTL_MS). This one also keeps Core's
// spelling, which messages show. A read that failed is not kept, so the next
// message asks again.
const owners = new Map<string, { at: number; value: NameOwner }>();
const reads = new Map<string, Promise<NameOwner | undefined>>();

const nameKey = (name: string) => name.toLocaleLowerCase();

const cachedOwner = (name: string): NameOwner | undefined => {
  const cached = owners.get(nameKey(name));
  if (!cached || Date.now() - cached.at > NAME_OWNER_TTL_MS) return undefined;
  return cached.value;
};

/** Who owns `name`: null for no such name, undefined when Core couldn't say. */
const readOwner = (name: string): Promise<NameOwner | undefined> => {
  const key = nameKey(name);
  const cached = cachedOwner(name);
  if (cached !== undefined) return Promise.resolve(cached);
  const pending = reads.get(key);
  if (pending) return pending;
  const read = (async (): Promise<NameOwner | undefined> => {
    try {
      const response = await fetch(
        `${getBaseApiReact()}/names/${encodeURIComponent(name)}`
      );
      if (response.status === 404) {
        owners.set(key, { at: Date.now(), value: null });
        return null;
      }
      if (!response.ok) return undefined;
      const data = (await response.json()) as Record<string, unknown> | null;
      if (typeof data?.name !== 'string' || typeof data?.owner !== 'string') {
        return undefined;
      }
      const value = { name: data.name, owner: data.owner };
      owners.set(key, { at: Date.now(), value });
      return value;
    } catch {
      return undefined;
    } finally {
      reads.delete(key);
    }
  })();
  reads.set(key, read);
  return read;
};

const ownedName = (owner: NameOwner | undefined, claim: SentAsClaim) =>
  owner && owner.owner === claim.sender ? owner.name : null;

/** The name `claim` was sent as, when its sender owns it; otherwise null. */
export const verifySentAsName = async (
  claim: SentAsClaim
): Promise<string | null> => ownedName(await readOwner(claim.name), claim);

/**
 * As verifySentAsName, but undefined when Core couldn't say who owns the
 * name, so a caller can keep what it knew before.
 */
export const checkSentAsName = async (
  claim: SentAsClaim
): Promise<string | null | undefined> => {
  const owner = await readOwner(claim.name);
  return owner === undefined ? undefined : ownedName(owner, claim);
};

/**
 * How long a notification waits for Core to confirm the name its post or
 * reaction was sent as, before it names the sender by the primary name.
 */
export const SENT_AS_NAME_NOTIFY_WAIT_MS = 3_000;

/**
 * The name an event's payload says it was sent as, when Core confirms that
 * `sender` (the event's verified author, never a payload field) owns it;
 * otherwise null. With `waitMs`, also null when Core hasn't answered by then
 * (a late answer is still kept for the next event).
 */
export const confirmedSentAsName = async (
  payload: unknown,
  sender: unknown,
  { waitMs }: { waitMs?: number } = {}
): Promise<string | null> => {
  const asName =
    payload && typeof payload === 'object'
      ? (payload as Record<string, unknown>).asName
      : undefined;
  const claim = sentAsNameClaim({ asName, sender });
  if (!claim) return null;
  const check = verifySentAsName(claim);
  if (waitMs === undefined) return check;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), waitMs);
  });
  try {
    return await Promise.race([check, late]);
  } finally {
    clearTimeout(timer);
  }
};

/**
 * `message` with the name it was sent as in `senderName`, once Core confirms
 * the sender owns that name. Until then, and for any other name, the message
 * as it is.
 */
export const useMessageSentAs = <T>(message: T): T => {
  const claim = sentAsNameClaim(message);
  const claimKey = claim ? `${claim.sender}\u0000${claim.name}` : '';
  const [checked, setChecked] = useState<{ key: string; name: string | null }>(
    () => ({
      key: claimKey,
      name: claim ? ownedName(cachedOwner(claim.name), claim) : null,
    })
  );

  useEffect(() => {
    if (!claim) return;
    let current = true;
    void verifySentAsName(claim).then((name) => {
      if (current) setChecked({ key: claimKey, name });
    });
    return () => {
      current = false;
    };
    // `claim` is rebuilt at each render; `claimKey` says when it changed.
  }, [claimKey]);

  const name =
    checked.key === claimKey
      ? checked.name
      : claim
        ? ownedName(cachedOwner(claim.name), claim)
        : null;
  const senderName = (message as { senderName?: unknown } | null)?.senderName;

  return useMemo(
    () =>
      name && message && name !== senderName
        ? ({ ...message, senderName: name } as T)
        : message,
    [message, name, senderName]
  );
};

/** For tests: forgets Core's answers. */
export const resetSentAsNameCache = () => {
  owners.clear();
  reads.clear();
};
