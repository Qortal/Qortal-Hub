import { useEffect, useRef, useState } from 'react';
import { getBaseApiReact } from '../App';
import { base64ToUint8Array } from '../qdn/encryption/group-encryption';
import {
  adminSearchNames,
  keepAdminKeyFiles,
} from '../components/Group/adminKeyFiles';
import {
  buildSubscriptionIdentifiers,
  getSubscriptionIdForGroup,
  type SubscriptionGroupItem,
} from './useSubscriptionsFromGroups';

export type ManagedSubscriptionActions = {
  groupId: number;
  pendingJoinRequests: number;
  needsReEncryption: boolean;
  totalActions: number;
};

export type ManagedSubscriptionEntry = {
  group: SubscriptionGroupItem;
  groupId: number;
  actions: ManagedSubscriptionActions;
  url: string;
};

const MANAGED_SUBSCRIPTIONS_CACHE_MS = 5 * 60 * 1000;
const managedSubscriptionsCache = new Map<
  string,
  { expiresAt: number; value: ManagedSubscriptionEntry[] }
>();
const managedSubscriptionsInFlight = new Map<
  string,
  Promise<ManagedSubscriptionEntry[]>
>();

export async function getGroupMembers(groupNumber: number) {
  const response = await fetch(
    `${getBaseApiReact()}/groups/members/${groupNumber}?limit=0`
  );
  return response.json();
}

export async function getGroupAdmins(groupNumber: number) {
  const response = await fetch(
    `${getBaseApiReact()}/groups/members/${groupNumber}?limit=0&onlyAdmins=true`
  );
  const groupData = await response.json();
  const names: string[] = [];

  for (const member of groupData?.members ?? []) {
    if (member?.member && member?.primaryName) {
      names.push(member.primaryName);
    }
  }

  return { names };
}

/**
 * Whether the group's newest key file from one of its admins was made for
 * another member count than the group has now, or there is none. Only files
 * published under an admin's exact name count; with no admin name there is
 * nothing to check.
 */
export async function groupKeyNeedsReEncryption(
  groupId: number
): Promise<boolean> {
  const memberData = await getGroupMembers(groupId);
  const { names } = await getGroupAdmins(groupId);
  const adminNames = adminSearchNames(names);
  if (adminNames.length === 0) return false;

  const identifier = `symmetric-qchat-group-${groupId}`;
  const queryString = adminNames
    .map((adminName) => `name=${encodeURIComponent(adminName)}`)
    .join('&');
  const resourcesResponse = await fetch(
    `${getBaseApiReact()}/arbitrary/resources/searchsimple?mode=ALL&service=DOCUMENT_PRIVATE&identifier=${identifier}&exactmatchnames=true&limit=0&reverse=true&${queryString}`
  );
  if (!resourcesResponse.ok) return true;

  const resources = await resourcesResponse.json();
  const latestResource = keepAdminKeyFiles(
    resources,
    adminNames,
    identifier
  )[0];
  if (!latestResource) return true;

  const encryptedResponse = await fetch(
    `${getBaseApiReact()}/arbitrary/DOCUMENT_PRIVATE/${encodeURIComponent(latestResource.name as string)}/${encodeURIComponent(identifier)}?encoding=base64`
  );
  const encryptedData = await encryptedResponse.text();
  const combined = base64ToUint8Array(encryptedData);
  const countStart = combined.length - 4;
  const countArray = combined.slice(countStart, countStart + 4);
  const count = new Uint32Array(countArray.buffer)[0];

  return count !== memberData?.memberCount;
}

export function useManagedSubscriptionsFromGroups(
  address: string | undefined,
  name: string | undefined,
  groups: SubscriptionGroupItem[]
) {
  const [managedSubscriptions, setManagedSubscriptions] = useState<
    ManagedSubscriptionEntry[]
  >([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const hasLoadedOnce = useRef(false);

  useEffect(() => {
    let cancelled = false;

    async function run() {
      if (!address || !name || !Array.isArray(groups) || groups.length === 0) {
        setManagedSubscriptions([]);
        setLoading(false);
        return;
      }

      if (!hasLoadedOnce.current) setLoading(true);
      setError(null);

      const cacheKey = JSON.stringify({
        address,
        name,
        groups: groups
          .filter((group) => group.owner === address)
          .map((group) => group.groupId)
          .sort((left, right) => left - right),
      });
      const cached = managedSubscriptionsCache.get(cacheKey);
      if (cached && cached.expiresAt > Date.now()) {
        setManagedSubscriptions(cached.value);
        hasLoadedOnce.current = true;
        setLoading(false);
        return;
      }

      try {
        let request = managedSubscriptionsInFlight.get(cacheKey);
        if (!request) {
          request = Promise.all(
            groups
              .filter((group) => group.owner === address)
              .map(async (group): Promise<ManagedSubscriptionEntry | null> => {
                try {
                  const subscriptionId = getSubscriptionIdForGroup(
                    group.groupId
                  );
                  const { detailsIdentifier, indexIdentifier } =
                    await buildSubscriptionIdentifiers(subscriptionId);
                  const baseIdentifierPrefix = indexIdentifier.replace(
                    /-v\d+$/,
                    ''
                  );

                  const matchesResponse = await fetch(
                    `${getBaseApiReact()}/arbitrary/resources/search?mode=ALL&service=DOCUMENT&identifier=${baseIdentifierPrefix}&exactmatchnames=true&limit=1&prefix=true&reverse=true&name=${name}`
                  );
                  if (!matchesResponse.ok) return null;
                  const matches = await matchesResponse.json();
                  const latestIdentifier = matches?.[0]?.identifier;
                  if (!latestIdentifier || !/-v\d+$/.test(latestIdentifier)) {
                    return null;
                  }

                  let validJoinRequestCount = 0;
                  const joinResponse = await fetch(
                    `${getBaseApiReact()}/groups/joinrequests/${group.groupId}`
                  );
                  if (joinResponse.ok) {
                    const joinRequests = await joinResponse.json();
                    const validations = await Promise.all(
                      (Array.isArray(joinRequests) ? joinRequests : []).map(
                        async (request) => {
                          try {
                            const nameResponse = await fetch(
                              `${getBaseApiReact()}/names/primary/${request.joiner}`
                            );
                            if (!nameResponse.ok) return false;
                            const primaryName = (await nameResponse.json())
                              ?.name;
                            if (!primaryName) return false;

                            const resourceResponse = await fetch(
                              `${getBaseApiReact()}/arbitrary/resources/search?mode=ALL&service=PRODUCT&identifier=${detailsIdentifier}&exactmatchnames=true&limit=1&prefix=true&reverse=true&name=${primaryName}`
                            );
                            const resources = await resourceResponse.json();
                            return resourceResponse.ok && resources.length > 0;
                          } catch {
                            return false;
                          }
                        }
                      )
                    );
                    validJoinRequestCount = validations.filter(Boolean).length;
                  }

                  let needsReEncryption = false;
                  try {
                    needsReEncryption = await groupKeyNeedsReEncryption(
                      group.groupId
                    );
                  } catch {
                    // Network failures should not create false positive actions.
                  }

                  const actions = {
                    groupId: group.groupId,
                    pendingJoinRequests: validJoinRequestCount,
                    needsReEncryption,
                    totalActions:
                      validJoinRequestCount + (needsReEncryption ? 1 : 0),
                  };

                  return {
                    group,
                    groupId: group.groupId,
                    actions,
                    url: `manage/${group.groupId}`,
                  };
                } catch {
                  return null;
                }
              })
          ).then(
            (results) => results.filter(Boolean) as ManagedSubscriptionEntry[]
          );
          managedSubscriptionsInFlight.set(cacheKey, request);
        }
        let results: ManagedSubscriptionEntry[];
        try {
          results = await request;
        } finally {
          if (managedSubscriptionsInFlight.get(cacheKey) === request) {
            managedSubscriptionsInFlight.delete(cacheKey);
          }
        }
        managedSubscriptionsCache.set(cacheKey, {
          expiresAt: Date.now() + MANAGED_SUBSCRIPTIONS_CACHE_MS,
          value: results,
        });
        if (!cancelled) {
          setManagedSubscriptions(results);
          hasLoadedOnce.current = true;
        }
      } catch (event: any) {
        if (!cancelled) {
          setError(event?.message ?? 'Failed to load managed subscriptions');
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    }

    void run();

    return () => {
      cancelled = true;
    };
  }, [address, name, groups]);

  return { managedSubscriptions, loading, error };
}
