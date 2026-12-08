import { useEffect, useMemo, useRef } from 'react';
import { atom, useAtomValue, useStore } from 'jotai';
import { getBaseApiReact } from '../../App';
import { allQappsAtom } from '../../atoms/appsAtoms';
import { selectedNodeInfoAtom } from '../../atoms/global';
import {
  answersFromNode,
  appStatusKey,
  checkedAppStatusesAtom,
  fetchAppStatus,
  isAppOnNode,
  isListedKindOfApp,
  withAnswer,
} from './appNodeStatus';

/** What the list shows of an app that isn't on the node: version, status. */
type Listed = { signature: string | null; status: string | null };

/**
 * When a page of a tab's app is up, asks Core for the app's status if the
 * app list says it isn't on the node, so the library shows Open for it
 * rather than Download. Core's list has a copy of each status, which opening
 * an app doesn't change (appNodeStatus.ts). Asked once per page: the first
 * one can be Core's loading page, which reloads into the app once Core has
 * it. Only an answer that the app is on the node is kept.
 */
export const useAppStatusCheck = (
  app: any,
  /** The page that is up (the guest's document id), '' while none is. */
  pageDocument: string,
  isDevMode: boolean
) => {
  const store = useStore();
  const selectedNode = useAtomValue(selectedNodeInfoAtom)?.url;
  const key =
    !isDevMode && isListedKindOfApp(app)
      ? appStatusKey(app.service, app.name)
      : '';
  // The listed version and status, as one string so the hook renders again
  // only when they change, while the list says the app isn't on the node;
  // '' when it is, or isn't listed.
  const listedAtom = useMemo(
    () =>
      atom((get) => {
        if (!key) return '';
        const listed = (get(allQappsAtom) ?? []).find(
          (item) =>
            appStatusKey(item?.service, item?.name) === key &&
            isListedKindOfApp(item)
        );
        if (!listed || isAppOnNode(listed)) return '';
        const shown: Listed = {
          signature:
            typeof listed.latestSignature === 'string'
              ? listed.latestSignature
              : null,
          status:
            typeof listed.status?.status === 'string'
              ? listed.status.status
              : null,
        };
        return JSON.stringify(shown);
      }),
    [key]
  );
  const listedNow = useAtomValue(listedAtom);
  const askedRef = useRef('');
  const service = app?.service;
  const name = app?.name;

  useEffect(() => {
    if (!pageDocument || !key || !listedNow) return;
    const node = getBaseApiReact();
    const asked = `${pageDocument}|${node}|${key}|${listedNow}`;
    if (askedRef.current === asked) return;
    askedRef.current = asked;
    const listed: Listed = JSON.parse(listedNow);
    void fetchAppStatus({
      node,
      service,
      name,
      signature: listed.signature,
      listedStatus: listed.status,
    }).then((answer) => {
      // A failed check is never kept; the next page asks again. An answer
      // that the app isn't on the node changes nothing the list shows.
      if (!answer || !isAppOnNode(answer)) return;
      // Hub changed node while Core was asked.
      if (getBaseApiReact() !== node) return;
      store.set(checkedAppStatusesAtom, (checked) =>
        withAnswer(checked, key, answer)
      );
    });
    // selectedNode: on another node, the app is asked about again.
  }, [pageDocument, key, listedNow, service, name, store, selectedNode]);
};

/** Drops Core's answers about apps when Hub changes node. */
export const useCheckedStatusesFollowNode = () => {
  const store = useStore();
  const selectedUrl = useAtomValue(selectedNodeInfoAtom)?.url;
  useEffect(() => {
    const node = getBaseApiReact();
    store.set(checkedAppStatusesAtom, (checked) =>
      answersFromNode(checked, node)
    );
  }, [selectedUrl, store]);
};
