import { createElement, forwardRef, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Box, Button } from '@mui/material';
import { getBaseApiReact } from '../../App';
import { subscribeToEvent, unsubscribeFromEvent } from '../../utils/events';
import { useQortalMessageListener } from '../../hooks/useQortalMessageListener';
import { useThemeContext } from '../Theme/ThemeContext';
import { useTranslation } from 'react-i18next';
import { QORTAL_PROTOCOL } from '../../constants/constants';
import { buildPreviewUrl } from './appPreviewUrl';
import { useAppStatusCheck } from './useAppStatusCheck';
import {
  buildAppRenderRoot,
  isAppRenderSegment,
  withHubQuery,
} from './appRenderUrl';
import {
  endpointPathPart,
  hasControlCharacter,
  hasDotSegment,
} from '../../utils/nodeEndpointPath';
import { noteTabPageGone } from './tabActivity';
import { DevToolsPanel, type DevToolsWebview } from './DevToolsPanel';

// True for a tab path with "." or ".." segments (also encoded, or split by
// characters the URL parser drops), which could take it out of the app's
// folder: such a path is not used.
const pathLeavesApp = (path: unknown): boolean => {
  if (typeof path !== 'string') return true;
  const part = endpointPathPart(path);
  return hasControlCharacter(part) || hasDotSegment(part);
};

// What main ties a tab's guest to (electron/src/qapp-guest-policy.ts): the
// node its pages come from, and for an address under /render/hash/ (a private
// app, a preview) that build's own folder too. '' when it isn't a URL.
const guestScope = (value: string): string => {
  try {
    const url = new URL(value);
    if (url.pathname.startsWith('/render/hash/'))
      return `${url.origin}${url.pathname.split('/').slice(0, 4).join('/')}`;
    return url.origin;
  } catch {
    return '';
  }
};

type AppViewerProps = {
  app: any;
  isDevMode: boolean;
};

export const AppViewer = forwardRef<HTMLIFrameElement, AppViewerProps>(
  ({ app, isDevMode }, forwardedRef) => {
    const nativeViewRef = useRef<any>(null);
    // `scope`: what main prepared this guest for (guestScope).
    const [nativeConfig, setNativeConfig] = useState<null | {
      partition: string;
      preload: string;
      scope: string;
    }>(null);
    const [nativeGuestActive, setNativeGuestActive] = useState(false);
    const [nativeGuestFailed, setNativeGuestFailed] = useState(false);
    const [guestPreloadDocument, setGuestPreloadDocument] = useState('');
    const [guestAttempt, setGuestAttempt] = useState(0);
    const [prepareRound, setPrepareRound] = useState(0);
    const guestHelloRef = useRef(false);
    const preparingRef = useRef(false);
    const preparedScopeRef = useRef<string | null>(null);
    // The app's webview, numbered: a new one (Retry, another node, a new
    // build) gets its DevTools anew.
    const [shownGuest, setShownGuest] = useState<{
      view: DevToolsWebview;
      round: number;
    } | null>(null);
    const guestRoundRef = useRef(0);
    const setNativeView = useCallback((view: DevToolsWebview | null) => {
      nativeViewRef.current = view;
      if (!view) {
        setShownGuest(null);
        return;
      }
      guestRoundRef.current += 1;
      const round = guestRoundRef.current;
      setShownGuest((current) =>
        current?.view === view ? current : { view, round }
      );
    }, []);
    const [devToolsOpen, setDevToolsOpen] = useState(false);
    // Toggle Developer Tools with this tab on screen, or Inspect element in
    // its app (electron/src/devtools-dock.ts).
    useEffect(() => {
      const tabId = app?.tabId;
      const api = window.hubDevTools;
      if (!tabId || !api) return;
      return api.onRequest((request) => {
        if (request.tabId !== tabId) return;
        setDevToolsOpen((open) => request.action === 'open' || !open);
      });
    }, [app?.tabId]);
    useImperativeHandle(forwardedRef, () => nativeViewRef.current);
    const { path, history, changeCurrentIndex, resetHistory } =
      useQortalMessageListener(
        app?.tabId,
        isDevMode,
        isDevMode ? 'devapp' : app?.name,
        isDevMode ? 'APP' : app?.service,
        app?.identifier,
        nativeViewRef,
        nativeGuestActive,
        guestPreloadDocument,
        {
          isPrivate: !!(app?.isPrivate || app?.privateAppProperties),
          isPreview: !!app?.isPreview,
        }
      );

    const [url, setUrl] = useState('');
    const { themeMode } = useThemeContext();
    const { i18n, t } = useTranslation(['auth', 'core', 'group', 'question']);
    const currentLang = i18n.language;

    useEffect(() => {
      if (app?.isPreview) return;
      if (isDevMode) {
        setUrl(app?.url + `?theme=${themeMode}&lang=${currentLang}`);
        return;
      }
      // A path with "." or ".." segments is dropped, so the tab only loads
      // pages from this app's own folder.
      const appPath =
        app?.path != null && !pathLeavesApp(app.path) ? app.path : null;
      setUrl(
        withHubQuery(
          `${buildAppRenderRoot(getBaseApiReact(), app?.service, app?.name)}${appPath != null ? `/${appPath}` : ''}`,
          `theme=${themeMode}&lang=${currentLang}&identifier=${app?.identifier != null && app?.identifier != 'null' ? app?.identifier : ''}`
        )
      );
    }, [app?.service, app?.name, app?.identifier, app?.path, app?.isPreview]);

    useEffect(() => {
      if (app?.isPreview && app?.url) {
        resetHistory();
        setUrl(
          buildPreviewUrl(app.url, {
            language: currentLang,
            theme: themeMode,
          })
        );
      }
    }, [app?.url, app?.isPreview, currentLang, resetHistory, themeMode]);

    const defaultUrl = useMemo(() => {
      return url;
    }, [url, isDevMode]);

    // A private app's own resource, so main keeps its zoom apart from the
    // publisher's other private apps (electron/src/app-zoom.ts). A string,
    // so the owner below keeps its identity: a new owner releases the guest.
    const privateIdentifier =
      !isDevMode &&
      (app?.isPrivate || app?.privateAppProperties) &&
      typeof app?.identifier === 'string'
        ? app.identifier
        : '';
    const guestOwner = useMemo(
      () => ({
        tabId: String(app?.tabId ?? ''),
        name: isDevMode ? 'devapp' : String(app?.name ?? ''),
        service: isDevMode ? 'APP' : String(app?.service ?? ''),
        ...(privateIdentifier ? { identifier: privateIdentifier } : {}),
      }),
      [app?.tabId, app?.name, app?.service, privateIdentifier, isDevMode]
    );

    useEffect(() => {
      // A service or name such as ".." would not stay inside
      // /render/<service>/<name>: such a tab loads nothing, from its start
      // URL, a refresh or a page change.
      if (!defaultUrl || !guestOwner.tabId ||
          !isAppRenderSegment(guestOwner.name) ||
          !isAppRenderSegment(guestOwner.service)) return;
      // Main lets a guest load pages only from what its tab was prepared for.
      // A page from another node (Hub changed nodes since, and the tab
      // reloads) or a private app's new build needs the tab prepared again,
      // in a new webview.
      const scope = guestScope(defaultUrl);
      if (preparingRef.current || preparedScopeRef.current === scope) return;
      if (!window.electronAPI?.qappGuestPrepare) {
        setNativeGuestFailed(true);
        return;
      }
      preparingRef.current = true;
      preparedScopeRef.current = scope;
      guestHelloRef.current = false;
      setNativeGuestActive(false);
      setNativeGuestFailed(false);
      setGuestPreloadDocument('');
      setNativeConfig(null);
      void window.electronAPI
        .qappGuestPrepare(guestOwner, defaultUrl, isDevMode)
        .then((config) => setNativeConfig(config ? { ...config, scope } : null))
        .catch(() => setNativeGuestFailed(true))
        .finally(() => {
          preparingRef.current = false;
          // The tab may have moved to another node meanwhile.
          setPrepareRound((value) => value + 1);
        });
    }, [defaultUrl, guestOwner, isDevMode, guestAttempt, prepareRound]);

    const retryNativeGuest = () => {
      guestHelloRef.current = false;
      setNativeGuestActive(false);
      setNativeGuestFailed(false);
      setGuestPreloadDocument('');
      if (!nativeConfig) {
        preparingRef.current = false;
        preparedScopeRef.current = null;
        setGuestAttempt((value) => value + 1);
      }
    };

    useEffect(() => () => {
      void window.electronAPI.qappGuestRelease(guestOwner).catch(() => undefined);
    }, [guestOwner]);

    // Failure removes the webview; Retry mounts a new element with the same
    // config and URL, and a new prepare (another node, a private app's new
    // build) a new element with a new config, so reinstall the listeners and
    // src after any of these.
    useLayoutEffect(() => {
      const view = nativeViewRef.current;
      if (nativeGuestFailed || !nativeConfig || !view) return;
      const preloadHello = (event) => {
        if (event.target !== view) return;
        if (event.channel === 'qapp:error') {
          setNativeGuestFailed(true);
          return;
        }
        if (event.channel !== 'qapp:hello') return;
        const documentId = event.args?.[0]?.documentId;
        if (typeof documentId === 'string' && /^[a-f0-9]{32}$/.test(documentId)) {
          guestHelloRef.current = true;
          setGuestPreloadDocument(documentId);
          setNativeGuestActive(true);
        }
      };
      const guestGone = () => setNativeGuestFailed(true);
      const loadFailed = (event) => {
        if (event.isMainFrame && event.errorCode !== -3)
          setNativeGuestFailed(true);
      };
      // A new page starts with no file being saved (tabActivity.ts).
      const newPage = (event) => {
        if (event.target === view) noteTabPageGone(guestOwner.tabId);
      };
      view.addEventListener('ipc-message', preloadHello);
      view.addEventListener('render-process-gone', guestGone);
      view.addEventListener('did-fail-load', loadFailed);
      view.addEventListener('did-navigate', newPage);
      const attachTimer = setTimeout(() => {
        if (!guestHelloRef.current) setNativeGuestFailed(true);
      }, 10_000);
      // The guest is attached only after these listeners are registered.
      if (defaultUrl && view.getAttribute('src') !== defaultUrl)
        view.setAttribute('src', defaultUrl);
      return () => {
        clearTimeout(attachTimer);
        view.removeEventListener('ipc-message', preloadHello);
        view.removeEventListener('render-process-gone', guestGone);
        view.removeEventListener('did-fail-load', loadFailed);
        view.removeEventListener('did-navigate', newPage);
      };
    }, [nativeConfig, guestOwner, defaultUrl, nativeGuestFailed]);

    // The app's saves go with its webview: when it fails, sleeps or closes.
    useEffect(() => {
      if (nativeGuestFailed) noteTabPageGone(guestOwner.tabId);
    }, [guestOwner.tabId, nativeGuestFailed]);
    useEffect(
      () => () => noteTabPageGone(guestOwner.tabId),
      [guestOwner.tabId]
    );

    useEffect(() => {
      if (nativeGuestActive && guestPreloadDocument)
        nativeViewRef.current?.send('qapp:ready', guestPreloadDocument);
    }, [nativeGuestActive, guestPreloadDocument]);

    useAppStatusCheck(
      app,
      nativeGuestActive ? guestPreloadDocument : '',
      isDevMode
    );

    const postToApp = useCallback((message) => {
      if (nativeGuestActive) nativeViewRef.current?.send('qapp:event', message);
    }, [nativeGuestActive]);

    const refreshAppFunc = (e) => {
      const { tabId } = e.detail;
      if (tabId === app?.tabId) {
        if (app?.isPreview && app?.url) {
          resetHistory();
          setUrl(
            buildPreviewUrl(app.url, {
              cacheBuster: Date.now(),
              language: currentLang,
              theme: themeMode,
            })
          );
          return;
        }
        if (isDevMode) {
          resetHistory();
          setUrl(
            buildPreviewUrl(app?.url, {
              cacheBuster: Date.now(),
              language: currentLang,
              theme: themeMode,
            })
          );
          return;
        }
        // A page path with "." or ".." segments reloads the app's root page
        // instead, so the tab stays inside the app's own folder.
        const pagePath = path != null && !pathLeavesApp(path) ? path : '';
        // Core reports the page with its fragment (`/page#top`, or a hash
        // router's `/#/search?q=a`), so Hub's parameters go before it.
        const constructUrl = withHubQuery(
          `${buildAppRenderRoot(getBaseApiReact(), app?.service, app?.name)}${pagePath}`,
          `theme=${themeMode}&lang=${currentLang}&identifier=${app?.identifier != null ? app?.identifier : ''}&time=${Date.now()}`
        );
        setUrl(constructUrl);
      }
    };

    useEffect(() => {
      subscribeToEvent('refreshApp', refreshAppFunc);

      return () => {
        unsubscribeFromEvent('refreshApp', refreshAppFunc);
      };
    }, [app, path, isDevMode, themeMode, currentLang]);

    useEffect(() => {
      try {
        postToApp({ action: 'THEME_CHANGED', theme: themeMode, requestedHandler: 'UI' });
      } catch (err) {
        console.error('Failed to send theme change to Q-App:', err);
      }
    }, [themeMode, postToApp]);

    useEffect(() => {
      try {
        postToApp({
          action: 'LANGUAGE_CHANGED',
          language: currentLang,
          requestedHandler: 'UI',
        });
      } catch (err) {
        console.error('Failed to send language change to Q-App:', err);
      }
    }, [currentLang, postToApp]);

    const removeTrailingSlash = (str) => str.replace(/\/$/, '');

    const copyLinkFunc = (e) => {
      const { tabId } = e.detail;
      if (tabId === app?.tabId) {
        let link =
          QORTAL_PROTOCOL + app?.service + '/' + encodeURIComponent(app?.name ?? '');
        if (path && path.startsWith('/')) {
          link = link + removeTrailingSlash(path);
        }
        if (path && !path.startsWith('/')) {
          link = link + '/' + removeTrailingSlash(path);
        }
        navigator.clipboard
          .writeText(link)
          .then(() => undefined)
          .catch((error) => {
            console.error('Failed to copy path:', error);
          });
      }
    };

    useEffect(() => {
      subscribeToEvent('copyLink', copyLinkFunc);

      return () => {
        unsubscribeFromEvent('copyLink', copyLinkFunc);
      };
    }, [app, path]);

    const receiveChunksFunc = useCallback(
      (e) => {
        if (app?.tabId !== e.detail?.tabId) return;
        const publishLocation = e.detail?.publishLocation;
        const chunksSubmitted = e.detail?.chunksSubmitted;
        const totalChunks = e.detail?.totalChunks;
        const retry = e.detail?.retry;
        const filename = e.detail?.filename;
        try {
          if (publishLocation === undefined || publishLocation === null) return;
          const dataToBeSent: Record<string, unknown> = {};
          if (chunksSubmitted !== undefined && chunksSubmitted !== null) {
            dataToBeSent.chunks = chunksSubmitted;
          }
          if (totalChunks !== undefined && totalChunks !== null) {
            dataToBeSent.totalChunks = totalChunks;
          }
          if (retry !== undefined && retry !== null) {
            dataToBeSent.retry = retry;
          }
          if (filename !== undefined && filename !== null) {
            dataToBeSent.filename = filename;
          }
          postToApp({
            action: 'PUBLISH_STATUS',
            publishLocation,
            ...dataToBeSent,
            requestedHandler: 'UI',
            processed: e.detail?.processed || false,
          });
        } catch (err) {
          console.error('Failed to send status to Q-App:', err);
        }
      },
      [postToApp, app?.tabId]
    );

    useEffect(() => {
      subscribeToEvent('receiveChunks', receiveChunksFunc);

      return () => {
        unsubscribeFromEvent('receiveChunks', receiveChunksFunc);
      };
    }, [receiveChunksFunc]);

    const waitForNativeNavigation = (targetPath: string, timeoutMs: number) =>
      new Promise<void>((resolve, reject) => {
        const view = nativeViewRef.current;
        if (!view || !nativeGuestActive) return reject(new Error('navigation_timeout'));
        const onMessage = (event) => {
          const data = event.args?.[0]?.data;
          if (event.channel !== 'qapp:request' ||
              data?.action !== 'NAVIGATION_SUCCESS' ||
              data.path !== targetPath) return;
          clearTimeout(timer);
          view.removeEventListener('ipc-message', onMessage);
          resolve();
        };
        view.addEventListener('ipc-message', onMessage);
        const timer = setTimeout(() => {
          view.removeEventListener('ipc-message', onMessage);
          reject(new Error('navigation_timeout'));
        }, timeoutMs);
        postToApp({ action: 'NAVIGATE_TO_PATH', path: targetPath, requestedHandler: 'UI' });
      });

    const navigateBackInApp = async () => {
      if (!nativeGuestActive || history?.currentIndex <= 0) return;
      const previousPageIndex = history.currentIndex - 1;
      const previousPath = history.customQDNHistoryPaths[previousPageIndex];
      postToApp({ action: 'PERFORMING_NON_MANUAL', currentIndex: previousPageIndex });
      changeCurrentIndex(previousPageIndex);
      try {
        await waitForNativeNavigation(previousPath, 1000);
      } catch {
        // A page path with "." or ".." segments is not loaded: the tab stays
        // on the page it shows.
        if (pathLeavesApp(previousPath ?? '')) return;
        setUrl(
          withHubQuery(
            `${buildAppRenderRoot(getBaseApiReact(), app?.service, app?.name)}${previousPath ?? ''}`,
            `theme=${themeMode}&lang=${currentLang}&identifier=${app?.identifier ?? ''}&time=${Date.now()}&isManualNavigation=false`
          )
        );
      }
    };

    const navigateBackAppFunc = (e) => {
      navigateBackInApp();
    };

    useEffect(() => {
      if (!app?.tabId) return;
      subscribeToEvent(`navigateBackApp-${app?.tabId}`, navigateBackAppFunc);

      return () => {
        unsubscribeFromEvent(
          `navigateBackApp-${app?.tabId}`,
          navigateBackAppFunc
        );
      };
    }, [app, history, themeMode, currentLang]);

    const navigateToPathFunc = useCallback(
      async (e) => {
        const { path: targetPath = '' } = e.detail;
        // A path with "." or ".." segments is ignored: the tab stays on the
        // page it shows.
        if (pathLeavesApp(targetPath)) return;
        try {
          await waitForNativeNavigation(targetPath, 1000);
        } catch {
          // Hub's parameters go after the page's own query, before its
          // fragment: `search?q=hello` keeps q as it was asked for.
          setUrl(
            withHubQuery(
              `${buildAppRenderRoot(getBaseApiReact(), app?.service, app?.name)}/${targetPath}`,
              `theme=${themeMode}&lang=${currentLang}&identifier=${app?.identifier != null && app?.identifier != 'null' ? app?.identifier : ''}&time=${Date.now()}&isManualNavigation=false`
            )
          );
        }
      },
      [app, themeMode, currentLang, postToApp, nativeGuestActive]
    );

    useEffect(() => {
      if (!app?.tabId) return;
      subscribeToEvent(`navigateToPath-${app?.tabId}`, navigateToPathFunc);

      return () => {
        unsubscribeFromEvent(
          `navigateToPath-${app?.tabId}`,
          navigateToPathFunc
        );
      };
    }, [app?.tabId, navigateToPathFunc]);

    return (
      <Box
        sx={{
          display: 'flex',
          // The app, and its DevTools at its right when they show.
          flexDirection: 'row',
          height: '100%',
          minHeight: 0,
          overflow: 'hidden',
          overflowAnchor: 'none',
          overscrollBehavior: 'none',
          width: '100%',
        }}
      >
        {nativeConfig &&
        nativeConfig.scope === guestScope(defaultUrl) &&
        !nativeGuestFailed ? createElement('webview' as any, {
            ref: setNativeView,
            partition: nativeConfig.partition,
            preload: nativeConfig.preload,
            webpreferences: 'contextIsolation=yes,nodeIntegration=no,sandbox=yes,webviewTag=no',
            style: {
              border: 'none',
              // A webview needs flex sizing; otherwise its internal document
              // falls back to the browser's default 150px viewport height.
              display: 'flex',
              flex: '1 1 auto',
              height: '100%',
              minHeight: 0,
              minWidth: 0,
              width: '100%',
            },
          }) : nativeGuestFailed ? (
            <Box sx={{ p: 2 }} role="alert">
              {t('core:message.error.generic', { postProcess: 'capitalizeFirstChar' })}
              <Button onClick={retryNativeGuest}>
                {t('core:retry', { postProcess: 'capitalizeFirstChar' })}
              </Button>
            </Box>
          ) : null}
        {devToolsOpen && shownGuest ? (
          <DevToolsPanel
            key={shownGuest.round}
            guest={shownGuest.view}
            onClose={() => setDevToolsOpen(false)}
          />
        ) : null}
      </Box>
    );
  }
);
