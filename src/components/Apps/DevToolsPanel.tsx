import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
} from 'react';
import { Box, IconButton, Tooltip, Typography } from '@mui/material';
import CloseIcon from '@mui/icons-material/Close';
import { useAtomValue } from 'jotai';
import { useTranslation } from 'react-i18next';
import { appLockedAtom } from '../../atoms/presence';
import type { DevToolsRect } from '../../../electron/src/devtools-dock-types';

/** A webview element, with the one method of it the panel needs. */
export type DevToolsWebview = HTMLElement & { getWebContentsId?: () => number };

/** Where the panel's width is kept: one width for every app, as browsers do. */
export const DEVTOOLS_WIDTH_KEY = 'hub-devtools-width';
export const DEVTOOLS_MIN_WIDTH = 280;
export const DEVTOOLS_DEFAULT_WIDTH = 480;
/** The app keeps at least this much of the tab. */
export const DEVTOOLS_APP_MIN_WIDTH = 200;
const KEY_STEP = 16;

const savedWidth = (): number => {
  try {
    const width = Number(localStorage.getItem(DEVTOOLS_WIDTH_KEY));
    return Number.isFinite(width) && width >= DEVTOOLS_MIN_WIDTH
      ? width
      : DEVTOOLS_DEFAULT_WIDTH;
  } catch {
    return DEVTOOLS_DEFAULT_WIDTH;
  }
};

const saveWidth = (width: number) => {
  try {
    localStorage.setItem(DEVTOOLS_WIDTH_KEY, String(Math.round(width)));
  } catch {
    // Storage full or blocked: the width holds until the panel closes.
  }
};

/** A webview's webContents id, once it's attached: else null. */
const webContentsIdOf = (view: DevToolsWebview | null): number | null => {
  try {
    const id = view?.getWebContentsId?.();
    return Number.isInteger(id) ? id : null;
  } catch {
    return null;
  }
};

type Edges = { left: number; top: number; right: number; bottom: number };

/** The part of `box` in the window, or null: a hidden tab is far off it. */
const inWindow = (box: DOMRect): Edges | null => {
  const left = Math.max(0, box.left);
  const top = Math.max(0, box.top);
  const right = Math.min(window.innerWidth, box.right);
  const bottom = Math.min(window.innerHeight, box.bottom);
  return right - left >= 1 && bottom - top >= 1
    ? { left, top, right, bottom }
    : null;
};

/** Where in the DevTools' area to look for something over it. */
const PROBES = [0.02, 0.25, 0.5, 0.75, 0.98];

/**
 * Whether something of Hub's is over `area` (its `edges` in the window): a
 * dialog, menu, card or tooltip, which show in portals beside the page's
 * root, or a toast of the page itself. The DevTools' view is drawn above
 * the page, so it would hide them.
 */
export const hubLayerOver = (area: Element, edges: Edges): boolean => {
  const root = document.getElementById('root');
  for (const layer of Array.from(document.body.children)) {
    if (layer === root) continue;
    const box = layer.getBoundingClientRect();
    if (box.width < 1 || box.height < 1) continue;
    if (
      box.left >= edges.right ||
      box.right <= edges.left ||
      box.top >= edges.bottom ||
      box.bottom <= edges.top
    ) {
      continue;
    }
    // A closed dialog kept in the page.
    if (getComputedStyle(layer).visibility === 'hidden') continue;
    return true;
  }
  if (typeof document.elementFromPoint !== 'function') return false;
  for (const across of PROBES) {
    for (const down of PROBES) {
      const top = document.elementFromPoint(
        edges.left + (edges.right - edges.left) * across,
        edges.top + (edges.bottom - edges.top) * down
      );
      if (!area.contains(top)) return true;
    }
  }
  return false;
};

const twoPlaces = (value: number) => Math.round(value * 100) / 100;

/** Where the DevTools show now, or null when they can't. */
const shownRect = (area: HTMLElement | null): DevToolsRect | null => {
  if (!area) return null;
  const edges = inWindow(area.getBoundingClientRect());
  if (!edges || hubLayerOver(area, edges)) return null;
  return {
    x: twoPlaces(edges.left),
    y: twoPlaces(edges.top),
    width: twoPlaces(edges.right - edges.left),
    height: twoPlaces(edges.bottom - edges.top),
  };
};

type DevToolsPanelProps = {
  /** The app's webview, whose DevTools the panel shows. */
  guest: DevToolsWebview;
  onClose: () => void;
};

/**
 * An app's DevTools, docked at the right of its tab as Hub's own DevTools
 * dock (electron/src/devtools-dock.ts): main shows them in a view over the
 * panel's empty area, under a bar with a close button, beside a line to
 * drag for the width. The view hides while the DevTools can't show: the tab
 * hidden, Hub locked, the line dragged, or a Hub dialog, menu, card or
 * toast over them.
 */
export function DevToolsPanel({ guest, onClose }: DevToolsPanelProps) {
  const { t } = useTranslation(['core']);
  const locked = useAtomValue(appLockedAtom);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const areaRef = useRef<HTMLDivElement | null>(null);
  const [width, setWidth] = useState(savedWidth);
  const widthRef = useRef(width);
  const resize = (next: number) => {
    widthRef.current = next;
    setWidth(next);
  };
  const [dragging, setDragging] = useState(false);
  // The view is drawn above the page: hidden, the drag's cover gets the
  // pointer over it, and the lock screen shows whole.
  const hiddenRef = useRef(false);
  const onCloseRef = useRef(onClose);
  // Written after each render, before the next frame reads them.
  useLayoutEffect(() => {
    hiddenRef.current = dragging || locked;
    onCloseRef.current = onClose;
  });
  // The app whose DevTools main shows, once it said so.
  const dockedRef = useRef<number | null>(null);

  // Main shows the DevTools once the app's webview is attached (at once, or
  // at its first dom-ready). One ask per panel; the view goes with it.
  useEffect(() => {
    const api = window.hubDevTools;
    let gone = false;
    let asked: number | null = null;
    const refused = () => {
      if (!gone) onCloseRef.current();
    };
    const dock = () => {
      if (gone || asked !== null) return;
      const guestId = webContentsIdOf(guest);
      if (guestId === null) return;
      asked = guestId;
      if (!api) {
        refused();
        return;
      }
      api.dock(guestId).then((docked) => {
        if (docked !== true) refused();
        else if (!gone) dockedRef.current = guestId;
      }, refused);
    };
    guest.addEventListener('dom-ready', dock);
    dock();
    return () => {
      gone = true;
      guest.removeEventListener('dom-ready', dock);
      dockedRef.current = null;
      // Asks reach main in order: this one comes after the dock.
      if (asked !== null) void api?.undock(asked).catch(() => undefined);
    };
  }, [guest]);

  // Each frame, the view follows the panel: its size, the window's, the
  // tab's place, Hub's layers. Main hears only a change.
  useEffect(() => {
    const api = window.hubDevTools;
    if (!api) return;
    let frame = 0;
    let sent = '';
    const follow = () => {
      frame = requestAnimationFrame(follow);
      const guestId = dockedRef.current;
      if (guestId === null) {
        sent = '';
        return;
      }
      const rect = hiddenRef.current ? null : shownRect(areaRef.current);
      // The page's zoom changes the view's place in the window too.
      const key = rect
        ? `${guestId}:${rect.x},${rect.y},${rect.width},${rect.height}@${window.devicePixelRatio}`
        : `${guestId}:hidden`;
      if (key === sent) return;
      sent = key;
      void api.place(guestId, rect).catch(() => undefined);
    };
    frame = requestAnimationFrame(follow);
    return () => cancelAnimationFrame(frame);
  }, []);

  // The widest it can be now: the app keeps some of the tab.
  const clamp = useCallback((value: number) => {
    const room = panelRef.current?.parentElement?.clientWidth;
    const widest =
      room && room > 0
        ? Math.max(DEVTOOLS_MIN_WIDTH, room - DEVTOOLS_APP_MIN_WIDTH)
        : Infinity;
    return Math.round(Math.min(widest, Math.max(DEVTOOLS_MIN_WIDTH, value)));
  }, []);

  const startDrag = (event: PointerEvent) => {
    if (event.button !== 0) return;
    event.preventDefault();
    setDragging(true);
  };

  // The cover takes the pointer while dragging, also over the app's webview.
  const drag = (event: PointerEvent) => {
    if ((event.buttons & 1) === 0) {
      endDrag();
      return;
    }
    const right = panelRef.current?.getBoundingClientRect().right;
    if (right === undefined) return;
    resize(clamp(right - event.clientX));
  };

  const endDrag = () => {
    setDragging(false);
    saveWidth(widthRef.current);
  };

  // The line moves with the arrow keys too: left widens the DevTools.
  const resizeByKey = (event: KeyboardEvent) => {
    const step =
      event.key === 'ArrowLeft'
        ? KEY_STEP
        : event.key === 'ArrowRight'
          ? -KEY_STEP
          : 0;
    if (!step) return;
    event.preventDefault();
    const next = clamp(widthRef.current + step);
    resize(next);
    saveWidth(next);
  };

  return (
    <Box
      ref={panelRef}
      data-testid="devtools-panel"
      sx={{
        display: 'flex',
        flex: 'none',
        height: '100%',
        maxWidth: `calc(100% - ${DEVTOOLS_APP_MIN_WIDTH}px)`,
        minHeight: 0,
        minWidth: DEVTOOLS_MIN_WIDTH,
        width,
      }}
    >
      <Box
        role="separator"
        tabIndex={0}
        aria-orientation="vertical"
        aria-label={t('core:devtools.resize', {
          postProcess: 'capitalizeFirstChar',
        })}
        aria-valuemin={DEVTOOLS_MIN_WIDTH}
        aria-valuenow={width}
        onPointerDown={startDrag}
        onKeyDown={resizeByKey}
        sx={{
          bgcolor: 'divider',
          cursor: 'col-resize',
          flex: 'none',
          width: 5,
          '&:hover, &:focus-visible': {
            bgcolor: 'primary.main',
            outline: 'none',
          },
        }}
      />
      <Box
        sx={{
          display: 'flex',
          flex: '1 1 auto',
          flexDirection: 'column',
          minWidth: 0,
        }}
      >
        <Box
          sx={{
            alignItems: 'center',
            bgcolor: 'background.paper',
            borderBottom: 1,
            borderColor: 'divider',
            display: 'flex',
            flex: 'none',
            gap: 1,
            height: 28,
            pl: 1,
          }}
        >
          <Typography
            variant="caption"
            noWrap
            sx={{ color: 'text.secondary', flex: '1 1 auto' }}
          >
            {t('core:devtools.title', { postProcess: 'capitalizeFirstChar' })}
          </Typography>
          <Tooltip
            // Beside the button: below it, it would hide the DevTools.
            placement="left"
            title={t('core:devtools.close', {
              postProcess: 'capitalizeFirstChar',
            })}
          >
            <IconButton
              size="small"
              aria-label={t('core:devtools.close', {
                postProcess: 'capitalizeFirstChar',
              })}
              onClick={() => onCloseRef.current()}
            >
              <CloseIcon sx={{ fontSize: 16 }} />
            </IconButton>
          </Tooltip>
        </Box>
        <Box
          ref={areaRef}
          data-testid="devtools-area"
          sx={{ bgcolor: 'background.default', flex: '1 1 auto', minHeight: 0 }}
        />
      </Box>
      {dragging ? (
        <Box
          data-testid="devtools-drag-cover"
          onPointerMove={drag}
          onPointerUp={endDrag}
          onPointerCancel={endDrag}
          sx={{
            cursor: 'col-resize',
            inset: 0,
            position: 'fixed',
            zIndex: (theme) => theme.zIndex.modal + 1,
          }}
        />
      ) : null}
    </Box>
  );
}
