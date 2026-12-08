import { useEffect, useMemo, useState } from 'react';
import { utf8ByteLength } from '../../utils/chat/splitLongMessage';
import {
  cachedNameOwner,
  chosenNameFor,
  readNameOwner,
  resetChosenNameMemory,
} from '../../utils/chosenName';
import { getBaseApiReact } from '../../utils/globalApi';
import { nodePathSegment } from '../../utils/nodeEndpointPath';

/**
 * Q-Chat messages and reactions sent while the account uses another of its
 * names (chosen in the account panel) carry that name in their payload as
 * `asName`. Readers show it in place of the sender's primary name once Core
 * says the sender owns it, spelled as Core spells it. Older Hubs ignore the
 * field and keep showing the primary name.
 */

/**
 * Payload fields for a new message or reaction: the sender's chosen name. An
 * edit carries none: it keeps the name its message was sent as.
 */
export const sentAsNamePayload = (
  address: string | null | undefined,
  primaryName: string | null | undefined,
  { isEdit = false }: { isEdit?: boolean } = {}
): { asName?: string } => {
  if (isEdit) return {};
  const chosen = chosenNameFor(address);
  return chosen && chosen !== primaryName ? { asName: chosen } : {};
};

/**
 * The bytes the name a message is sent as adds to its payload: its
 * `"asName"` field and the comma before it.
 */
export const sentAsNameBytes = (sentAs: { asName?: string }): number =>
  sentAs.asName ? utf8ByteLength(JSON.stringify(sentAs)) - 1 : 0;

/**
 * Core registers names of 3 to 40 UTF-8 bytes, so a claim longer than 40
 * characters is longer than any of them. A shorter claim is left to Core:
 * one character can be three bytes.
 */
const MAX_NAME_LENGTH = 40;

type SentAsClaim = { name: string; sender: string };

/**
 * The name a message says it was sent as, and who sent it. A legacy message's
 * fields must already sit under its transaction's own (sender included,
 * mergeChatPayloadUnderTransaction), so its content can't name its sender.
 */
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

// Who owns a name is chosenName's answer (readNameOwner), shared with the
// account panel, so a name that changes hands is asked about again here too.
// Kept here: Core's spelling of each name asked about, which messages show.
const spellings = new Map<string, string>();

const nameKey = (name: string) => name.toLocaleLowerCase();

/** Asks Core who owns `name` (NameOwnerOf) and keeps its spelling. */
const askCore = async (name: string): Promise<string | null | undefined> => {
  let segment: string;
  try {
    segment = nodePathSegment(name);
  } catch {
    // Not asked about, and no answer kept for it: the account panel, which
    // reads the same answers, asks Core in its own way.
    return undefined;
  }
  const response = await fetch(`${getBaseApiReact()}/names/${segment}`);
  if (response.status === 404) return null;
  if (!response.ok) return undefined;
  const data = (await response.json()) as Record<string, unknown> | null;
  if (
    typeof data?.name !== 'string' ||
    typeof data?.owner !== 'string' ||
    !data.owner
  ) {
    return undefined;
  }
  spellings.set(nameKey(name), data.name);
  return data.owner;
};

const withSpelling = (
  name: string,
  owner: string | null | undefined
): NameOwner | undefined => {
  if (owner === undefined) return undefined;
  if (owner === null) return null;
  return { name: spellings.get(nameKey(name)) ?? name, owner };
};

const cachedOwner = (name: string): NameOwner | undefined =>
  withSpelling(name, cachedNameOwner(name));

/** Who owns `name`: null for no such name, undefined when Core couldn't say. */
const readOwner = async (name: string): Promise<NameOwner | undefined> =>
  withSpelling(name, await readNameOwner(name, askCore));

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

/** For tests: forgets Core's answers, here and in chosenName. */
export const resetSentAsNameCache = () => {
  spellings.clear();
  resetChosenNameMemory();
};
