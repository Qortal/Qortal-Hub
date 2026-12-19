import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { useAtomValue } from 'jotai';
import { userInfoAtom } from '../atoms/global';
import { getBaseApiReact } from '../utils/globalApi';
import {
  CHOSEN_NAME_CHANGE_EVENT,
  chosenNameFor,
  rememberAccountNames,
} from '../utils/chosenName';

export type AccountNamesStatus = 'loading' | 'ready' | 'failed';

export type AccountNames = {
  /** The account's registered names, as Core lists them. */
  names: string[];
  status: AccountNamesStatus;
  reload: () => void;
};

type Loaded = {
  address: string | null;
  names: string[];
  status: AccountNamesStatus;
};

/**
 * The account's registered names. A read that fails keeps the names read
 * before for the same account and says so, so a choice can be retried
 * rather than taken as "no names".
 */
export const useAccountNames = (
  address: string | null | undefined
): AccountNames => {
  const [loaded, setLoaded] = useState<Loaded>({
    address: null,
    names: [],
    status: 'loading',
  });
  const requestRef = useRef(0);

  const load = useCallback(() => {
    const requestId = ++requestRef.current;
    if (!address) {
      setLoaded({ address: null, names: [], status: 'ready' });
      return;
    }
    setLoaded((previous) => ({
      address,
      names: previous.address === address ? previous.names : [],
      status: 'loading',
    }));
    (async () => {
      try {
        const response = await fetch(
          `${getBaseApiReact()}/names/address/${encodeURIComponent(address)}?limit=0`
        );
        if (!response.ok) throw new Error(`names: ${response.status}`);
        const data: unknown = await response.json();
        if (!Array.isArray(data)) throw new Error('names: not a list');
        const names = data
          .map((item) => (item as { name?: unknown } | null)?.name)
          .filter(
            (name): name is string =>
              typeof name === 'string' && name.trim().length > 0
          );
        // Another account, or a newer read, took over meanwhile.
        if (requestRef.current !== requestId) return;
        rememberAccountNames(address, names);
        setLoaded({ address, names, status: 'ready' });
      } catch {
        if (requestRef.current !== requestId) return;
        setLoaded((previous) => ({
          address,
          names: previous.address === address ? previous.names : [],
          status: 'failed',
        }));
      }
    })();
  }, [address]);

  useEffect(() => {
    load();
    return () => {
      // A read still under way belongs to this account only.
      requestRef.current += 1;
    };
  }, [load]);

  return {
    names: loaded.address === (address ?? null) ? loaded.names : [],
    status: loaded.address === (address ?? null) ? loaded.status : 'loading',
    reload: load,
  };
};

const subscribe = (onChange: () => void) => {
  document.addEventListener(CHOSEN_NAME_CHANGE_EVENT, onChange);
  return () => document.removeEventListener(CHOSEN_NAME_CHANGE_EVENT, onChange);
};

/** The name `address` chose in the account panel, or null for its primary. */
export const useChosenName = (address: string | null | undefined) =>
  useSyncExternalStore(
    subscribe,
    () => chosenNameFor(address),
    () => null
  );

/**
 * The name Hub uses for the signed-in account: the name chosen in the account
 * panel, or the account's primary name. '' without a name.
 */
export const useAccountShownName = (): string => {
  const userInfo = useAtomValue(userInfoAtom);
  const chosenName = useChosenName(userInfo?.address);
  const primaryName =
    typeof userInfo?.name === 'string' ? userInfo.name.trim() : '';
  return chosenName || primaryName;
};
