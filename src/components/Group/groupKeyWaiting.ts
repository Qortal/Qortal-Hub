import type { GroupKeyStateInfo } from './groupE2eKeyLoader';

/**
 * Who waits for a private group's key, as its admins' Hubs see it.
 *
 * The same comparison as the admin's key prompt ("New members are waiting for
 * the group key", `groupKeyPromptFor`'s `members_waiting`; a test keeps the
 * two in step): the members Core lists against the addresses the newest
 * group key was sealed for. A key from an older Hub lists none: then the
 * members who joined after its file was published are the ones named, and any
 * further shortfall in its sealed-for count is counted without names. Only an
 * admin the newest key covers is asked (the prompt offers it the update), so
 * only such an admin is told.
 */

export type GroupMemberRow = { address: string; joined?: number };

export type GroupKeyWaiting = {
  /** Members known by address, in Core's order. */
  addresses: string[];
  /** Members waiting whose addresses can't be told (older key files). */
  unnamed: number;
};

/** Core's `/groups/members/<id>` answer as rows, or null when it isn't one. */
export function parseGroupMemberRows(data: unknown): GroupMemberRow[] | null {
  const members = (data as { members?: unknown })?.members;
  if (!Array.isArray(members)) return null;
  const rows: GroupMemberRow[] = [];
  const seen = new Set<string>();
  for (const item of members) {
    const address = (item as { member?: unknown })?.member;
    if (typeof address !== 'string' || !address || seen.has(address)) continue;
    seen.add(address);
    const joined = Number((item as { joined?: unknown })?.joined);
    rows.push(Number.isFinite(joined) ? { address, joined } : { address });
  }
  return rows;
}

/**
 * Who waits, or null when this admin isn't asked to update the group key for
 * waiting members (nobody waits, it can't update it, or nothing is known).
 * `me` is left out: an admin isn't told about itself.
 */
export function groupKeyWaitingFor(input: {
  group: GroupKeyStateInfo | undefined;
  members: GroupMemberRow[];
  me: string;
}): GroupKeyWaiting | null {
  const { group, members, me } = input;
  if (!group || group.state !== 'covered') return null;
  const addresses = members.map((row) => row.address);
  let named: string[];
  let unnamed = 0;
  if (group.recipients?.length) {
    const sealedFor = new Set(group.recipients);
    named = addresses.filter((address) => !sealedFor.has(address));
  } else {
    const publishedAt = group.newestPublishedAt;
    named =
      typeof publishedAt === 'number'
        ? members
            .filter(
              (row) =>
                typeof row.joined === 'number' && row.joined > publishedAt
            )
            .map((row) => row.address)
        : [];
    if (typeof group.memberCount === 'number') {
      unnamed = Math.max(
        0,
        addresses.length - group.memberCount - named.length
      );
    }
  }
  const others = named.filter((address) => address !== me);
  if (others.length === 0 && unnamed === 0) return null;
  return { addresses: others, unnamed };
}

/** The same waiting members, in a form that compares equal when unchanged. */
export function groupKeyWaitingKey(waiting: GroupKeyWaiting): string[] {
  return [
    ...[...waiting.addresses].sort(),
    ...(waiting.unnamed > 0 ? [`#${waiting.unnamed}`] : []),
  ];
}

export type GroupKeyWaitingText = {
  key: string;
  options: Record<string, string | number>;
};

/**
 * The i18n key and options of the sentence naming who waits: up to three
 * names, then "and N others". `names` are the display names of the first
 * addresses (as many as are shown).
 */
export function groupKeyWaitingText(
  waiting: GroupKeyWaiting,
  names: string[],
  group: string
): GroupKeyWaitingText {
  const named = waiting.addresses.length;
  const total = named + waiting.unnamed;
  const base = 'group:access_requests.';
  if (named === 0) {
    return {
      key: `${base}key_waiting_unnamed`,
      options: { count: total, group },
    };
  }
  if (total === 1) {
    return {
      key: `${base}key_waiting_one_name`,
      options: { name: names[0], group },
    };
  }
  if (total === named && named === 2) {
    return {
      key: `${base}key_waiting_two_names`,
      options: { first: names[0], second: names[1], group },
    };
  }
  if (total === named && named === 3) {
    return {
      key: `${base}key_waiting_three_names`,
      options: { first: names[0], second: names[1], third: names[2], group },
    };
  }
  if (named === 1) {
    return {
      key: `${base}key_waiting_name_and_others`,
      options: { name: names[0], count: total - 1, group },
    };
  }
  return {
    key: `${base}key_waiting_two_names_and_others`,
    options: { first: names[0], second: names[1], count: total - 2, group },
  };
}

/** How many names the sentence shows. */
export function groupKeyWaitingShownNames(waiting: GroupKeyWaiting): number {
  const named = waiting.addresses.length;
  const total = named + waiting.unnamed;
  if (named === 0) return 0;
  if (total === named && named <= 3) return named;
  return Math.min(named, 2);
}
