import {
  Avatar,
  Box,
  Button,
  ButtonBase,
  CircularProgress,
  Dialog,
  DialogContent,
  DialogTitle,
  IconButton,
  Portal,
  TextField,
  Typography,
  useTheme,
} from '@mui/material';
import { alpha } from '@mui/material/styles';
import { AnimatePresence, motion, useAnimationControls } from 'framer-motion';
import { useAtom, useAtomValue, useStore } from 'jotai';
import {
  type DragEvent as ReactDragEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  memo,
  useContext,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { useVirtualizer } from '@tanstack/react-virtual';
import AutoAwesomeRoundedIcon from '@mui/icons-material/AutoAwesomeRounded';
import ChevronRightRoundedIcon from '@mui/icons-material/ChevronRightRounded';
import CloseRoundedIcon from '@mui/icons-material/CloseRounded';
import DriveFileRenameOutlineRoundedIcon from '@mui/icons-material/DriveFileRenameOutlineRounded';
import EditRoundedIcon from '@mui/icons-material/EditRounded';
import GraphicEqRoundedIcon from '@mui/icons-material/GraphicEqRounded';
import ForumRoundedIcon from '@mui/icons-material/ForumRounded';
import MailOutlineRoundedIcon from '@mui/icons-material/MailOutlineRounded';
import PlayArrowRoundedIcon from '@mui/icons-material/PlayArrowRounded';
import ShoppingBagRoundedIcon from '@mui/icons-material/ShoppingBagRounded';
import SpaRoundedIcon from '@mui/icons-material/SpaRounded';
import SupportAgentRoundedIcon from '@mui/icons-material/SupportAgentRounded';
import UploadRoundedIcon from '@mui/icons-material/UploadRounded';
import VideoLibraryRoundedIcon from '@mui/icons-material/VideoLibraryRounded';
import AddRoundedIcon from '@mui/icons-material/AddRounded';
import AppsRoundedIcon from '@mui/icons-material/AppsRounded';
import LibraryMusicRoundedIcon from '@mui/icons-material/LibraryMusicRounded';
import TuneRoundedIcon from '@mui/icons-material/TuneRounded';
import SchoolRoundedIcon from '@mui/icons-material/SchoolRounded';
import {
  balanceAtom,
  qortinoAgentOpenAtom,
  qortinoAgentParkedAtom,
  rawWalletAtom,
  resourceKeySelector,
  txListAtom,
  useGetResourceStatus,
  userInfoAtom,
} from '../../atoms/global';
import {
  getArbitraryEndpointReact,
  getBaseApiReact,
  QORTAL_APP_CONTEXT,
} from '../../App';
import LogoSelected from '../../assets/svgs/LogoSelected.svg';
import ErrorBoundary from '../../common/ErrorBoundary';
import {
  executeEvent,
  subscribeToEvent,
  unsubscribeFromEvent,
} from '../../utils/events';
import { canPlayResource } from '../../utils/canPlayResource';
import { openHttpUrlExternally } from '../../utils/openExternalHttp';
import {
  dashboardPanelSx,
  handleDashboardPanelPointerLeave,
  handleDashboardPanelPointerMove,
  useDashboardPanelMouseLight,
} from './dashboardPanelEffects';
import { QortalRequestBubbleIcon } from './GroupActivityEmptyStateGraphic';
import {
  GROUP_ACTIVITY_BLUE,
  APP_BLUE_SURFACE_TEXT,
  getBlueAmbientLineBackground,
  getBlueTier1ButtonSx,
  getBlueTier2BadgeSx,
} from './groupActivityColorSystem';
import { GETTING_STARTED_LS_KEY } from './gettingStartedStorage';
import {
  DEFAULT_QORTINO_COMPANION_DEBUG_SETTINGS,
  type QortinoCompanionDebugSettings,
} from './qortinoCompanionDebug';
import {
  DEFAULT_QORTINO_LOOK_DEBUG_SETTINGS,
  type QortinoLookDebugSettings,
} from './qortinoLookDebug';
import { isQortinoLlmInferenceAvailable } from '../../qortinoAgent/qortinoLlm';
import { releaseQortinoAfterHomeDraft } from '../../qortinoAgent/homeDraftWarmup';
import { askQortino } from '../../qortinoAgent/pendingQuestion';
import { QortinoHomeComposer } from './qortinoHome/QortinoHomeComposer';
import {
  QortinoSpeechPopup,
  type QortinoMouthOffset,
} from './qortinoHome/QortinoSpeechPopup';
import { isNightHour } from './qortinoHome/qortinoNight';
import {
  pickGiggleQuip,
  pickTickleQuip,
  type QortinoQuip,
} from './qortinoHome/qortinoQuips';
import {
  useQortinoGlances,
  type QortinoGaze,
} from './qortinoHome/useQortinoGlances';
import {
  readRecentQortinoQuips,
  useQortinoQuips,
  type ActiveQortinoQuip,
  type SayOptions,
} from './qortinoHome/useQortinoQuips';
import { useQortinoReady } from './qortinoHome/useQortinoReady';
import {
  DEFAULT_QORTINO_LAYOUT_DEBUG_SETTINGS,
  type QortinoLayoutDebugSettings,
} from './qortinoLayoutDebug';
import {
  fetchEarbumpRecentTracks,
  fetchEarbumpTrackById,
  searchEarbumpTracks,
  type EarbumpTrack,
} from './earbumpLibraryApi';
import {
  emitSharedEarbumpActivity,
  getSharedEarbumpAudio,
  getSharedEarbumpTrackSnapshot,
  setSharedEarbumpTrackSnapshot,
  stopSharedEarbumpPlayback,
} from './earbumpSharedAudio';
import {
  MusicCoverArt,
  QortinoMusicPlayer,
  type RepeatMode,
} from './QortinoMusicPlayer';
import { Confetti } from '../ui/confetti';
import { DotPattern } from '../ui/dot-pattern';
import {
  QORTINO_DONATION_BUBBLE_MESSAGE,
  QORTINO_DONATION_COMPLETED_EVENT,
  QORTINO_DONATION_DRAG_TYPE,
  QORTINO_DONATION_GRATEFUL_DURATION_MS,
  QORTINO_DONATION_OVERLAY_DURATION_MS,
  QORTINO_DONATION_PREFILL_NAME,
  QORTINO_DONATION_THANK_YOU_MESSAGE,
} from './qortinoDonationEasterEgg';
import { hasRequiredQortinoOnboardingBalance } from './qortinoOnboarding';
import {
  HOME_WORKSPACE_COPY_LIMIT,
  noteQortinoWorkspaceSettings,
  QORTINO_WORKSPACE_SETTINGS_KEY,
} from './HomeDesktop/homeLayout';
import { HotkeyAppAvatar, QortinoWorkspaceApps } from './QortinoWorkspaceApps';
import { QortinoFitBox } from './QortinoFitBox';
import { QortinoVideoPlayer } from './QortinoVideoPlayer';
import {
  type QortinoMediaItem,
  QortinoMediaLinkError,
  type QortinoMediaLinkProblem,
  qortinoMediaUrl,
  resolveQortinoMediaLink,
  sanitizeQortinoMediaItem,
  stepQortinoMediaItem,
} from './qortinoMediaLinks';
import { namesOwnResources } from '../Apps/libraryResources';

const LS_KEY = GETTING_STARTED_LS_KEY;
const AVATAR_SERVICE = 'THUMBNAIL';
const AVATAR_IDENTIFIER = 'qortal_avatar';
export { QORTINO_WORKSPACE_SETTINGS_KEY };
const ONBOARDING_URL = 'https://qortal.dev/onboarding';
const SUPPORT_CHAT_URL = 'https://link.qortal.dev/support';
const ONBOARDING_RECOGNITION_DURATION_MS = 2600;
/**
 * A press on Qortino's head shorter than this is a tap (he winks, and opens
 * Qortino where Qortino AI can run); held this long it becomes a tickle, and
 * from then on the finger may roam.
 */
const QORTINO_TAP_MAX_MS = 420;
/** Before the tickle begins, a finger that travels further is a swipe or a scroll. */
const QORTINO_TAP_SLOP_PX = 10;
/** Time between giggles while he is tickled; quicker while the finger moves. */
const QORTINO_GIGGLE_MS: readonly [number, number] = [1_500, 1_900];
const QORTINO_GIGGLE_RUBBED_MS: readonly [number, number] = [850, 1_150];
/** The finger moved this recently: it is rubbing, he laughs harder. */
const QORTINO_RUBBING_MS = 450;
const QORTINO_MASCOT_BASE_SIZE = 168;
const QORTINO_MASCOT_SCALE = 0.68;
const QORTINO_MASCOT_SIZE = Math.round(
  QORTINO_MASCOT_BASE_SIZE * QORTINO_MASCOT_SCALE
);
const QORTINO_MASCOT_STAGE_PADDING_X = 26;
const QORTINO_MASCOT_STAGE_PADDING_Y = 28;
const QORTINO_MASCOT_VERTICAL_LIFT_PX = 12;
/**
 * Qortino's size while Getting started shows over him: his window keeps the
 * rows the Workspace and he share, so he gets a little smaller.
 */
const QORTINO_COMPACT_MASCOT_ZOOM = 0.82;
const QORTINO_WORKSPACE_BAY_HEIGHT_PX = 251;
const HOTKEY_SLOT_COUNT = 6;
const HOTKEY_PICKER_SEARCH_DEBOUNCE_MS = 320;
const CURATED_HOTKEY_APP_NAMES = [
  'Q-Tube',
  'Torq',
  'Q-Mail',
  'Q-Blog',
  'Q-Trade',
  'Ear-Bump',
] as const;
type QortinoDonationOverlayState = {
  message: string;
  nonce: number;
};
type QortinoGratefulState = {
  message: string;
  nonce: number;
};
const QORTINO_STATUS_REFERENCE_LABEL = 'standby';
/**
 * The music player's look is made at this size: it shows as big as its
 * window lets it (QortinoFitBox), growing in a big one.
 */
const MUSIC_PLAYER_NATURAL_SIZE = { height: 280, width: 240 };
/** Less room than this, and it shows in one row instead. */
const MUSIC_PLAYER_COMPACT_BELOW_PX = 190;

/** A video fills the player's window. */
const VIDEO_PLAYER_SX = {
  display: 'flex',
  flexDirection: 'column',
  height: '100%',
  minHeight: 0,
} as const;
const HOTKEY_SLOT_VALUE_SEPARATOR = '::';
const EARBUMP_AUDIO_SERVICE = 'AUDIO';
const MUSIC_PLAYER_DOWNLOAD_SCOPE = 'music-player';
/**
 * Pictures too big for the saved state, by link: kept for the session, so
 * they're there when Home is shown again. Only the latest few.
 */
const linkPictureCache = new Map<string, string>();
const LINK_PICTURE_CACHE_LIMIT = 20;
const rememberLinkPicture = (link: string, picture: string) => {
  linkPictureCache.delete(link);
  linkPictureCache.set(link, picture);
  while (linkPictureCache.size > LINK_PICTURE_CACHE_LIMIT) {
    linkPictureCache.delete(linkPictureCache.keys().next().value);
  }
};
type WorkspaceMode = 'empty' | 'hotkeys' | 'music';
type StepKey = 'get_six_qorts' | 'register_name' | 'load_avatar';
type HotkeyActionId = string;
type HotkeySlotValue = string | null;
type HotkeyAppService = 'APP' | 'WEBSITE';

/**
 * A track the player plays: EarBump's, or one a link plays (audio or a file,
 * `service`, with its picture).
 */
type MusicTrack = EarbumpTrack & { coverImage?: string; service?: string };

/** What one Workspace window holds. */
type WorkspaceWindowState = {
  hotkeys: HotkeySlotValue[];
  mode: WorkspaceMode;
};

type WorkspaceState = {
  /** The first Workspace's apps. */
  hotkeys: HotkeySlotValue[];
  /** What the first Workspace shows. */
  mode: WorkspaceMode;
  musicPlaying: boolean;
  musicQuery: string;
  onboardingCelebrationSeen: boolean;
  repeatMode: RepeatMode;
  selectedTrackId: string;
  version: 1;
  /**
   * What the Workspace's copies hold, by their key (Home's layout lists the
   * copies). There's one music player: one window at the most shows it.
   */
  windows?: Record<string, WorkspaceWindowState>;
  /** What a link the player was given plays, until it goes back to music. */
  mediaLink?: QortinoMediaItem;
};

/** A Workspace window on Home: the first one ('' key) or a copy. */
export type QortinoWorkspacePlace = {
  key: string;
  /** Where its content goes, its slot on Home. Null while it's hidden. */
  node: HTMLElement | null;
  /** Its name, as Edit Home shows it. */
  title: string;
};

type HomeQortinoWorkspaceCardProps = {
  onGettingStartedComplete?: () => void;
  /**
   * Getting started shows, or stops showing: Home lets the Workspace make
   * way meanwhile, as Qortino's window grows with it. Told before the
   * screen updates, so both change at once.
   */
  onGettingStartedShownChange?: (shown: boolean) => void;
  /**
   * Where Qortino shows (with Getting started, for a new account): its
   * window's slot on Home. Null while it's hidden.
   */
  qortinoNode?: HTMLElement | null;
  /**
   * Every Workspace window on Home, hidden ones too. What a copy left out
   * held is let go of. Left out: no Workspace shows, and nothing is let go.
   */
  workspaces?: readonly QortinoWorkspacePlace[];
};

type QortinoSectionRuntimeFallbackProps = {
  body: string;
  theme: ReturnType<typeof useTheme>;
  title: string;
  variant: 'qortino' | 'workspace';
};

type WorkspaceModuleDefinition = {
  appName?: string;
  appPath?: string;
  description: string;
  icon: typeof AppsRoundedIcon;
  key: string;
  label: string;
  mode?: Exclude<WorkspaceMode, 'empty'>;
};

type HotkeyActionDefinition = {
  description: string;
  icon: typeof VideoLibraryRoundedIcon;
  id: HotkeyActionId;
  label: string;
  reaction?: string;
  run: () => void;
};

type HotkeyAppDefinition = {
  appName: string;
  description: string;
  label: string;
  service: HotkeyAppService;
};

type HotkeyPickerRow =
  | { kind: 'heading' }
  | { kind: 'divider' }
  | { kind: 'app'; app: HotkeyAppDefinition; curated: boolean };

type WorkspaceCompanionReactionPayload =
  | string
  | { kind: 'locked_track'; title: string }
  | { kind: 'track_rotation'; title: string };

type QAppResourceRecord = {
  metadata?: {
    description?: string;
    title?: string;
  };
  name?: string;
  service?: string;
  identifier?: string;
};

type TrackReadyState = 'downloading' | 'error' | 'idle' | 'ready';

const qortinoLookDebug: QortinoLookDebugSettings =
  DEFAULT_QORTINO_LOOK_DEBUG_SETTINGS;
const qortinoLayoutDebug: QortinoLayoutDebugSettings =
  DEFAULT_QORTINO_LAYOUT_DEBUG_SETTINGS;
const qortinoCompanionDebug: QortinoCompanionDebugSettings =
  DEFAULT_QORTINO_COMPANION_DEBUG_SETTINGS;

const DEFAULT_HOTKEYS: HotkeySlotValue[] = Array.from(
  { length: HOTKEY_SLOT_COUNT },
  () => null
);

const DEFAULT_WORKSPACE_STATE: WorkspaceState = {
  hotkeys: DEFAULT_HOTKEYS,
  mode: 'empty',
  musicPlaying: false,
  musicQuery: '',
  onboardingCelebrationSeen: false,
  repeatMode: 'all',
  selectedTrackId: '',
  version: 1,
};

/** The first Workspace's key; its copies have keys of their own. */
const FIRST_WORKSPACE_KEY = '';
const WORKSPACE_COPY_KEY_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;

const EMPTY_WORKSPACE_WINDOW: WorkspaceWindowState = {
  hotkeys: DEFAULT_HOTKEYS,
  mode: 'empty',
};

const workspaceWindowOf = (
  state: WorkspaceState,
  key: string
): WorkspaceWindowState =>
  key === FIRST_WORKSPACE_KEY
    ? { hotkeys: state.hotkeys, mode: state.mode }
    : (state.windows?.[key] ?? EMPTY_WORKSPACE_WINDOW);

const withWorkspaceWindow = (
  state: WorkspaceState,
  key: string,
  change: (current: WorkspaceWindowState) => WorkspaceWindowState
): WorkspaceState => {
  const next = change(workspaceWindowOf(state, key));
  return key === FIRST_WORKSPACE_KEY
    ? { ...state, hotkeys: next.hotkeys, mode: next.mode }
    : { ...state, windows: { ...state.windows, [key]: next } };
};

const workspaceWindowsOf = (state: WorkspaceState) => [
  workspaceWindowOf(state, FIRST_WORKSPACE_KEY),
  ...Object.values(state.windows ?? {}),
];

/** The Workspace showing the music player, or null when none does. */
const musicWorkspaceKeyOf = (state: WorkspaceState): string | null => {
  if (state.mode === 'music') return FIRST_WORKSPACE_KEY;
  const copy = Object.entries(state.windows ?? {}).find(
    ([, window]) => window.mode === 'music'
  );
  return copy ? copy[0] : null;
};

const LEGACY_HOTKEY_APP_NAME_MAP: Record<string, string> = {
  earbump: 'Ear-Bump',
  earbumpupdated: 'Ear-Bump',
  'ear-bump updated': 'Ear-Bump',
  'earbump updated': 'Ear-Bump',
  Earbump: 'Ear-Bump',
  'Ear-Bump Updated': 'Ear-Bump',
  'q-blog': 'Q-Blog',
  'q-mail': 'Q-Mail',
  'q-mintership': 'q-mintership',
  'q-trade': 'Q-Trade',
  'q-tube': 'Q-Tube',
  quitter: 'Quitter',
};

const normalizeHotkeyAppName = (value: string) =>
  LEGACY_HOTKEY_APP_NAME_MAP[value] ?? value;

const encodeHotkeySlotValue = (service: HotkeyAppService, appName: string) =>
  `${service}${HOTKEY_SLOT_VALUE_SEPARATOR}${appName}`;

const parseHotkeySlotValue = (
  value: string
): { appName: string; service: HotkeyAppService } => {
  const [serviceCandidate, ...rest] = value.split(HOTKEY_SLOT_VALUE_SEPARATOR);

  if (
    (serviceCandidate === 'APP' || serviceCandidate === 'WEBSITE') &&
    rest.length > 0
  ) {
    return {
      appName: rest.join(HOTKEY_SLOT_VALUE_SEPARATOR),
      service: serviceCandidate,
    };
  }

  return {
    appName: normalizeHotkeyAppName(value),
    service: 'APP',
  };
};

const formatHotkeyAppLabel = (appName: string) =>
  appName
    .replace(/[-_]+/g, ' ')
    .replace(/\b\w/g, (character) => character.toUpperCase());

const truncateQortinoBubbleMessage = (
  message: string | null,
  maxChars = 96
) => {
  const trimmed = message?.trim() ?? '';
  if (!trimmed) return null;
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, Math.max(0, maxChars - 5)).trimEnd()}(...)`;
};

const QortinoSectionRuntimeFallback = ({
  body,
  theme,
  title,
  variant,
}: QortinoSectionRuntimeFallbackProps) => {
  const isDarkMode = theme.palette.mode === 'dark';

  return (
    <Box
      sx={{
        alignItems: 'flex-start',
        background:
          variant === 'workspace'
            ? theme.palette.mode === 'dark'
              ? `linear-gradient(180deg, ${alpha('#20242D', 0.9)} 0%, ${alpha(
                  '#171B23',
                  0.96
                )} 100%)`
              : `linear-gradient(180deg, ${alpha('#FFFFFF', 0.72)} 0%, ${alpha(
                  '#F3F6FB',
                  0.9
                )} 100%)`
            : theme.palette.mode === 'dark'
              ? `radial-gradient(90% 90% at 50% 14%, ${alpha('#23324A', 0.44)} 0%, ${alpha(
                  '#18202C',
                  0.18
                )} 28%, ${alpha('#11161E', 0)} 72%), linear-gradient(180deg, ${alpha(
                  '#13171D',
                  0.98
                )} 0%, ${alpha('#0E1319', 1)} 100%)`
              : `radial-gradient(90% 90% at 50% 14%, ${alpha('#D8E8FF', 0.52)} 0%, ${alpha(
                  '#E6EEF8',
                  0.22
                )} 28%, ${alpha('#FFFFFF', 0)} 72%), linear-gradient(180deg, ${alpha(
                  '#F4F7FB',
                  0.98
                )} 0%, ${alpha('#EEF3F8', 1)} 100%)`,
        borderBottom:
          variant === 'workspace'
            ? `1px solid ${alpha(theme.palette.common.white, 0.05)}`
            : undefined,
        display: 'flex',
        flexDirection: 'column',
        gap: 1,
        height: '100%',
        justifyContent: 'center',
        minHeight: 0,
        overflow: 'hidden',
        position: 'relative',
        px: 2,
        py: variant === 'workspace' ? 1.55 : 1.5,
      }}
    >
      {variant === 'qortino' ? (
        <Box
          sx={{
            inset: 0,
            pointerEvents: 'none',
            position: 'absolute',
            '&::before': {
              background: getBlueAmbientLineBackground(theme, 'soft'),
              content: '""',
              height: '1px',
              left: '18px',
              position: 'absolute',
              right: '18px',
              top: 0,
            },
          }}
        />
      ) : null}
      <Typography
        sx={{
          color: theme.palette.text.primary,
          fontSize: '1rem',
          fontWeight: 700,
          letterSpacing: '-0.02em',
          position: 'relative',
          zIndex: 1,
        }}
      >
        {title}
      </Typography>
      <Typography
        sx={{
          color: alpha(theme.palette.text.secondary, isDarkMode ? 0.82 : 0.86),
          fontSize: '0.8rem',
          lineHeight: 1.5,
          maxWidth: '34ch',
          position: 'relative',
          zIndex: 1,
        }}
      >
        {body}
      </Typography>
    </Box>
  );
};

const sanitizeWorkspaceMode = (value: unknown): WorkspaceMode =>
  value === 'hotkeys' || value === 'music' ? value : 'empty';

const sanitizeHotkeys = (value: unknown): HotkeySlotValue[] => {
  const sanitizedHotkeys = Array.isArray(value)
    ? value
        .slice(0, HOTKEY_SLOT_COUNT)
        .map(
          (item): HotkeySlotValue =>
            typeof item === 'string' && item.trim().length > 0
              ? normalizeHotkeyAppName(item.trim())
              : null
        )
    : [];
  return Array.from(
    { length: HOTKEY_SLOT_COUNT },
    (_, index) => sanitizedHotkeys[index] ?? null
  );
};

/**
 * The copies' windows, cleaned. Only the first window showing the music
 * player keeps it (the first Workspace's counts as before any copy's).
 */
const sanitizeWorkspaceWindows = (
  value: unknown,
  musicTaken: boolean
): Record<string, WorkspaceWindowState> | undefined => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined;
  }
  const windows: Record<string, WorkspaceWindowState> = {};
  let hasMusic = musicTaken;
  for (const [key, raw] of Object.entries(value)) {
    if (Object.keys(windows).length >= HOME_WORKSPACE_COPY_LIMIT) break;
    if (!WORKSPACE_COPY_KEY_PATTERN.test(key)) continue;
    const entry = (
      raw && typeof raw === 'object' ? raw : {}
    ) as Partial<WorkspaceWindowState>;
    let mode = sanitizeWorkspaceMode(entry.mode);
    if (mode === 'music') {
      if (hasMusic) mode = 'empty';
      hasMusic = true;
    }
    windows[key] = { hotkeys: sanitizeHotkeys(entry.hotkeys), mode };
  }
  return Object.keys(windows).length > 0 ? windows : undefined;
};

const sanitizeWorkspaceState = (value: unknown): WorkspaceState => {
  if (!value || typeof value !== 'object') {
    return { ...DEFAULT_WORKSPACE_STATE };
  }

  const parsed = value as Partial<WorkspaceState>;
  const nextMode = sanitizeWorkspaceMode(parsed.mode);
  const windows = sanitizeWorkspaceWindows(
    parsed.windows,
    nextMode === 'music'
  );
  const mediaLink = sanitizeQortinoMediaItem(parsed.mediaLink);

  return {
    hotkeys: sanitizeHotkeys(parsed.hotkeys),
    mode: nextMode,
    musicPlaying: parsed.musicPlaying === true,
    musicQuery: typeof parsed.musicQuery === 'string' ? parsed.musicQuery : '',
    onboardingCelebrationSeen: parsed.onboardingCelebrationSeen === true,
    repeatMode: parsed.repeatMode === 'one' ? 'one' : 'all',
    selectedTrackId:
      typeof parsed.selectedTrackId === 'string'
        ? parsed.selectedTrackId.trim()
        : DEFAULT_WORKSPACE_STATE.selectedTrackId,
    version: 1,
    ...(windows ? { windows } : {}),
    ...(mediaLink ? { mediaLink } : {}),
  };
};

/**
 * The state without what the copies taken off Home held (`signature` has the
 * keys of the Workspace windows still there, one a line): the music stops if
 * the player was in one of them. The same state back when none is gone.
 */
const withoutWorkspaceWindowsGone = (
  state: WorkspaceState,
  signature: string
): WorkspaceState => {
  const kept = new Set(signature.split('\n'));
  const gone = Object.keys(state.windows ?? {}).filter((key) => !kept.has(key));
  if (gone.length === 0) return state;
  const musicKey = musicWorkspaceKeyOf(state);
  const windows = { ...state.windows };
  gone.forEach((key) => delete windows[key]);
  return sanitizeWorkspaceState({
    ...state,
    musicPlaying:
      musicKey !== null && gone.includes(musicKey) ? false : state.musicPlaying,
    windows,
  });
};

const openExternalUrl = (url: string) => {
  openHttpUrlExternally(url);
};

const dispatchAppTab = (name: string, path = '') => {
  executeEvent('addTab', { data: { service: 'APP', name, path } });
};

const getFallbackStorageKey = (userAddress: string | undefined) =>
  userAddress
    ? `${QORTINO_WORKSPACE_SETTINGS_KEY}_${userAddress}`
    : QORTINO_WORKSPACE_SETTINGS_KEY;

const loadWorkspaceStateFromFallbackStorage = (
  userAddress: string | undefined
): WorkspaceState => {
  if (typeof window === 'undefined') {
    return { ...DEFAULT_WORKSPACE_STATE };
  }

  const fallbackKey = getFallbackStorageKey(userAddress);

  try {
    const storedValue = localStorage.getItem(fallbackKey);
    return sanitizeWorkspaceState(storedValue ? JSON.parse(storedValue) : null);
  } catch {
    return { ...DEFAULT_WORKSPACE_STATE };
  }
};

const persistWorkspaceState = async (
  nextState: WorkspaceState,
  userAddress: string | undefined
) => {
  const fallbackKey = getFallbackStorageKey(userAddress);

  try {
    localStorage.setItem(fallbackKey, JSON.stringify(nextState));
  } catch {
    // Fallback-only persistence best effort.
  }

  try {
    if (typeof window.sendMessage !== 'function') return;
    noteQortinoWorkspaceSettings(userAddress, nextState);
    await window.sendMessage('addUserSettings', {
      keyValue: {
        key: QORTINO_WORKSPACE_SETTINGS_KEY,
        value: nextState,
      },
    });
  } catch {
    // Account-scoped save best effort; local fallback already written.
  }
};

const loadWorkspaceState = async (
  userAddress: string | undefined
): Promise<WorkspaceState> => {
  try {
    if (typeof window.sendMessage === 'function') {
      const stored = await window.sendMessage('getUserSettings', {
        key: QORTINO_WORKSPACE_SETTINGS_KEY,
      });
      const held =
        stored && !(stored as { error?: unknown }).error ? stored : null;
      noteQortinoWorkspaceSettings(userAddress, held);

      if (held) {
        return sanitizeWorkspaceState(held);
      }
    }
  } catch {
    // Fallback local storage below.
  }

  return loadWorkspaceStateFromFallbackStorage(userAddress);
};

const resetQortinoWorkspaceOnboardingCelebration = async (
  userAddress: string | undefined
) => {
  const currentState = await loadWorkspaceState(userAddress);
  await persistWorkspaceState(
    {
      ...currentState,
      onboardingCelebrationSeen: false,
    },
    userAddress
  );
};

const formatPlaybackTime = (seconds: number) => {
  const safeSeconds = Math.max(0, Math.floor(seconds));
  const minutes = Math.floor(safeSeconds / 60);
  const remainder = safeSeconds % 60;
  return `${minutes}:${String(remainder).padStart(2, '0')}`;
};

const isAbortError = (error: unknown) =>
  error instanceof DOMException && error.name === 'AbortError';

const trackService = (track: Pick<MusicTrack, 'service'>) =>
  track.service ?? EARBUMP_AUDIO_SERVICE;

const buildTrackResourceKey = (
  track: Pick<MusicTrack, 'id' | 'name' | 'service'>
) =>
  track.id && track.name
    ? `${trackService(track)}-${track.name}-${track.id}`
    : '';

const buildTrackPlaybackUrl = (
  track: Pick<MusicTrack, 'id' | 'name' | 'service'>
) =>
  track.id && track.name
    ? `${getBaseApiReact()}/arbitrary/${trackService(track)}/${encodeURIComponent(
        track.name
      )}/${encodeURIComponent(track.id)}`
    : '';

/** The colours of a link's vinyl, the same for the same resource. */
const LINK_COVER_COLORS: [string, string, string][] = [
  ['#6EA7FF', '#243B72', '#9CCBFF'],
  ['#B58BFF', '#3B2A72', '#D8C6FF'],
  ['#5FD3B5', '#1E5B4E', '#A6F0DD'],
  ['#FF9F6E', '#723A24', '#FFD2B8'],
];

/** The track an audio link plays, for the music player. */
const mediaLinkTrack = (item: QortinoMediaItem): MusicTrack => {
  const hash = Array.from(item.identifier).reduce(
    (sum, character) => (sum * 31 + character.charCodeAt(0)) >>> 0,
    7
  );
  return {
    artist: item.publisher,
    coverColors: LINK_COVER_COLORS[hash % LINK_COVER_COLORS.length],
    ...(item.thumbnail ? { coverImage: item.thumbnail } : {}),
    created: 0,
    id: item.identifier,
    length: item.durationSeconds
      ? formatPlaybackTime(item.durationSeconds)
      : '--:--',
    name: item.name,
    service: item.service,
    status: null,
    streamUrl: '',
    title: item.title,
    updated: null,
    uploaded: '',
  };
};

const getTrackReadyState = (
  rawStatus: string | null | undefined,
  hasTrack: boolean
): TrackReadyState => {
  if (!hasTrack) return 'idle';
  if (rawStatus === 'READY') return 'ready';
  if (
    rawStatus === 'FAILED_TO_DOWNLOAD' ||
    rawStatus === 'BUILD_FAILED' ||
    rawStatus === 'NOT_PUBLISHED' ||
    rawStatus === 'BLOCKED' ||
    rawStatus === 'UNSUPPORTED'
  ) {
    return 'error';
  }

  return 'downloading';
};

const getTrackReadyPercent = (
  rawStatus: string | null | undefined,
  percent: number
) => {
  if (rawStatus === 'READY') return 100;
  if (Number.isFinite(percent) && percent > 0) {
    return Math.min(Math.max(percent, 0), 100);
  }

  if (rawStatus === 'DOWNLOADED') return 94;
  if (rawStatus === 'BUILDING') return 97;
  if (rawStatus === 'REFETCHING') return 42;
  if (rawStatus === 'MISSING_DATA') return 34;
  if (rawStatus === 'DOWNLOADING') return 18;
  if (rawStatus === 'SEARCHING') return 10;
  if (rawStatus === 'PUBLISHED' || rawStatus === 'INITIAL') return 6;
  return 0;
};

const EMPTY_MUSIC_TRACK_BASE: MusicTrack = {
  artist: 'EarBump',
  coverColors: ['#6EA7FF', '#243B72', '#9CCBFF'],
  created: 0,
  id: '',
  length: '--:--',
  name: 'earbump',
  status: null,
  streamUrl: '',
  title: '',
  updated: null,
  uploaded: '',
};

export const QortinoMusicPlaybackController = memo(
  function QortinoMusicPlaybackController({
    workspaceKeys,
  }: {
    /**
     * The keys of every Workspace window on Home ('' for the first one). What
     * a copy left out held is let go of, as the card does. Left out: nothing
     * is let go.
     */
    workspaceKeys?: readonly string[];
  }) {
    const userInfo = useAtomValue(userInfoAtom);
    const userAddress = userInfo?.address;
    const { downloadResource } = useContext(QORTAL_APP_CONTEXT);
    const audioRef = useRef<HTMLAudioElement | null>(getSharedEarbumpAudio());
    const discoveryRequestRef = useRef<AbortController | null>(null);
    const selectedTrackRequestRef = useRef<AbortController | null>(null);
    const [workspaceState, setWorkspaceState] = useState<WorkspaceState>(() =>
      loadWorkspaceStateFromFallbackStorage(userAddress)
    );
    const [workspaceHydrated, setWorkspaceHydrated] = useState(false);
    // A Workspace shows the player: Home's hidden or isn't showing it.
    const isMusicOn = musicWorkspaceKeyOf(workspaceState) !== null;
    const [earbumpDiscoveryTracks, setEarbumpDiscoveryTracks] = useState<
      MusicTrack[]
    >([]);
    const [selectedTrackSnapshot, setSelectedTrackSnapshot] =
      useState<MusicTrack | null>(() => getSharedEarbumpTrackSnapshot());
    const [musicTrackDurations, setMusicTrackDurations] = useState<
      Record<string, number>
    >({});

    const applyWorkspaceState = useCallback(
      (updater: (current: WorkspaceState) => WorkspaceState) => {
        setWorkspaceState((current) =>
          sanitizeWorkspaceState(updater(current))
        );
      },
      []
    );

    useEffect(() => {
      audioRef.current = getSharedEarbumpAudio();
    }, []);

    useEffect(() => {
      let active = true;
      setWorkspaceState(loadWorkspaceStateFromFallbackStorage(userAddress));
      setWorkspaceHydrated(false);

      void loadWorkspaceState(userAddress).then((nextState) => {
        if (!active) return;
        setWorkspaceState(nextState);
        setWorkspaceHydrated(true);
      });

      return () => {
        active = false;
        discoveryRequestRef.current?.abort();
        selectedTrackRequestRef.current?.abort();
      };
    }, [userAddress]);

    useEffect(() => {
      if (!workspaceHydrated) return;
      void persistWorkspaceState(workspaceState, userAddress);
      emitSharedEarbumpActivity(isMusicOn && workspaceState.musicPlaying);
    }, [userAddress, workspaceHydrated, workspaceState]);

    // A copy of the Workspace taken off Home while its card doesn't show.
    const workspaceKeysSignature = workspaceKeys?.join('\n');
    useEffect(() => {
      if (!workspaceHydrated || workspaceKeysSignature === undefined) return;
      setWorkspaceState((current) =>
        withoutWorkspaceWindowsGone(current, workspaceKeysSignature)
      );
    }, [workspaceHydrated, workspaceKeysSignature]);

    // A video the player holds goes on getting ready while the card doesn't
    // show. It stops being got when its Workspace window is taken off Home or
    // the account changes, unless it's ready or the node couldn't get it.
    const heldVideo =
      isMusicOn && workspaceState.mediaLink?.kind === 'video'
        ? workspaceState.mediaLink
        : null;
    const heldVideoKey = heldVideo
      ? `${heldVideo.service}-${heldVideo.name}-${heldVideo.identifier}`
      : '';
    const heldVideoResource = useAtomValue(resourceKeySelector(heldVideoKey));
    const heldVideoReadyState = getTrackReadyState(
      heldVideoResource?.cancelledByScope !== MUSIC_PLAYER_DOWNLOAD_SCOPE &&
        typeof heldVideoResource?.status?.status === 'string'
        ? heldVideoResource.status.status
        : null,
      Boolean(heldVideo)
    );
    const heldVideoRef = useRef<{
      failed: boolean;
      identifier: string;
      key: string;
      name: string;
      ready: boolean;
      service: string;
    } | null>(null);
    useEffect(() => {
      if (!workspaceHydrated) return;
      const currentVideo = heldVideo
        ? {
            failed: heldVideoReadyState === 'error',
            identifier: heldVideo.identifier,
            key: heldVideoKey,
            name: heldVideo.name,
            ready: heldVideoReadyState === 'ready',
            service: heldVideo.service,
          }
        : null;
      const previousVideo = heldVideoRef.current;
      if (
        previousVideo &&
        !previousVideo.ready &&
        !previousVideo.failed &&
        previousVideo.key !== currentVideo?.key
      ) {
        downloadResource.cancelResourceDownload({
          downloadScope: MUSIC_PLAYER_DOWNLOAD_SCOPE,
          identifier: previousVideo.identifier,
          name: previousVideo.name,
          service: previousVideo.service,
        });
      }
      heldVideoRef.current = currentVideo;
    }, [
      downloadResource,
      heldVideo,
      heldVideoKey,
      heldVideoReadyState,
      workspaceHydrated,
    ]);

    useEffect(() => {
      if (!selectedTrackSnapshot?.id) return;
      setSharedEarbumpTrackSnapshot(selectedTrackSnapshot);
    }, [selectedTrackSnapshot]);

    useEffect(() => {
      if (!workspaceHydrated || !isMusicOn) {
        return undefined;
      }

      discoveryRequestRef.current?.abort();
      const controller = new AbortController();
      discoveryRequestRef.current = controller;

      void fetchEarbumpRecentTracks({
        limit: 12,
        signal: controller.signal,
      })
        .then((tracks) => {
          setEarbumpDiscoveryTracks(tracks);
          if (tracks.length === 0) return;

          setSelectedTrackSnapshot((current) => current ?? tracks[0]);
          applyWorkspaceState((current) =>
            current.selectedTrackId
              ? current
              : {
                  ...current,
                  selectedTrackId: tracks[0].id,
                }
          );
        })
        .catch((error: unknown) => {
          if (!isAbortError(error)) {
            console.error('Failed to load EarBump discovery tracks', error);
          }
        });

      return () => {
        controller.abort();
      };
    }, [applyWorkspaceState, isMusicOn, workspaceHydrated]);

    const knownMusicTracksById = useMemo(() => {
      const nextMap = new Map<string, MusicTrack>();
      for (const track of earbumpDiscoveryTracks) {
        nextMap.set(track.id, track);
      }
      if (selectedTrackSnapshot) {
        nextMap.set(selectedTrackSnapshot.id, selectedTrackSnapshot);
      }
      return nextMap;
    }, [earbumpDiscoveryTracks, selectedTrackSnapshot]);

    const resolveMusicTrack = useCallback(
      (track: MusicTrack) => {
        const knownDuration = musicTrackDurations[track.id];
        if (!Number.isFinite(knownDuration) || knownDuration <= 0) {
          return track;
        }

        const durationLabel = formatPlaybackTime(knownDuration);
        return track.length === durationLabel
          ? track
          : {
              ...track,
              length: durationLabel,
            };
      },
      [musicTrackDurations]
    );

    useEffect(() => {
      if (!workspaceHydrated || !isMusicOn || !workspaceState.selectedTrackId) {
        return undefined;
      }

      const matchedTrack = knownMusicTracksById.get(
        workspaceState.selectedTrackId
      );
      if (matchedTrack) {
        setSelectedTrackSnapshot(matchedTrack);
        return undefined;
      }

      selectedTrackRequestRef.current?.abort();
      const controller = new AbortController();
      selectedTrackRequestRef.current = controller;

      void fetchEarbumpTrackById(workspaceState.selectedTrackId, {
        signal: controller.signal,
      })
        .then((track) => {
          if (track) {
            setSelectedTrackSnapshot(track);
          }
        })
        .catch((error: unknown) => {
          if (!isAbortError(error)) {
            console.error('Failed to restore selected EarBump track', error);
          }
        });

      return () => {
        controller.abort();
      };
    }, [
      knownMusicTracksById,
      workspaceHydrated,
      isMusicOn,
      workspaceState.selectedTrackId,
    ]);

    const selectedTrackCandidate = workspaceState.selectedTrackId
      ? (knownMusicTracksById.get(workspaceState.selectedTrackId) ??
        (selectedTrackSnapshot?.id === workspaceState.selectedTrackId
          ? selectedTrackSnapshot
          : null))
      : null;
    // An audio link plays in the background too; a video doesn't.
    const linkItem = workspaceState.mediaLink;
    const linkTrack = useMemo(
      () => (linkItem?.kind === 'audio' ? mediaLinkTrack(linkItem) : null),
      [linkItem]
    );
    const activeTrackSource =
      linkTrack ??
      selectedTrackCandidate ??
      earbumpDiscoveryTracks[0] ??
      selectedTrackSnapshot ??
      null;
    const activeTrack = useMemo(
      () =>
        activeTrackSource
          ? resolveMusicTrack(activeTrackSource)
          : EMPTY_MUSIC_TRACK_BASE,
      [activeTrackSource, resolveMusicTrack]
    );
    const activeTrackResourceKey = useMemo(
      () => buildTrackResourceKey(activeTrack),
      [activeTrack]
    );
    const activeTrackResource = useAtomValue(
      resourceKeySelector(activeTrackResourceKey)
    );
    const activeTrackResourceStatus =
      typeof activeTrackResource?.status?.status === 'string'
        ? activeTrackResource.status.status
        : null;
    const wasActiveTrackCancelledByMusicPlayer =
      activeTrackResource?.cancelledByScope === MUSIC_PLAYER_DOWNLOAD_SCOPE;
    const activeTrackReadyState = getTrackReadyState(
      wasActiveTrackCancelledByMusicPlayer ? null : activeTrackResourceStatus,
      Boolean(activeTrack.id)
    );
    const activeTrackPlaybackUrl =
      activeTrackReadyState === 'ready'
        ? buildTrackPlaybackUrl(activeTrack)
        : '';
    const activeTrackDurationSeconds = useMemo(() => {
      if (!activeTrack.id) return 0;
      const audio = audioRef.current;
      if (audio && Number.isFinite(audio.duration) && audio.duration > 0) {
        return audio.duration;
      }
      const storedDuration = musicTrackDurations[activeTrack.id];
      return Number.isFinite(storedDuration) && storedDuration > 0
        ? storedDuration
        : 0;
    }, [activeTrack.id, musicTrackDurations]);
    const hasTrackPlaybackMetadata = activeTrackDurationSeconds > 0;
    const playbackQueue = useMemo(() => {
      const resolvedTracks = earbumpDiscoveryTracks.map(resolveMusicTrack);
      if (!activeTrack.id) return resolvedTracks;
      return [
        activeTrack,
        ...resolvedTracks.filter((track) => track.id !== activeTrack.id),
      ];
    }, [activeTrack, earbumpDiscoveryTracks, resolveMusicTrack]);
    const isResolvingSelectedTrack =
      workspaceHydrated &&
      isMusicOn &&
      !linkTrack &&
      Boolean(workspaceState.selectedTrackId) &&
      activeTrack.id !== workspaceState.selectedTrackId;

    const handleCycleTrack = useCallback(
      (direction: 'next' | 'previous') => {
        // An EarBump playlist or artist link plays its own songs in turn.
        const linkStep = stepQortinoMediaItem(
          workspaceState.mediaLink,
          direction
        );
        if (linkStep) {
          applyWorkspaceState((current) => ({
            ...current,
            mediaLink: linkStep,
            musicPlaying: true,
          }));
          return;
        }
        if (playbackQueue.length === 0) return;

        const activeIndex = playbackQueue.findIndex(
          (track) => track.id === workspaceState.selectedTrackId
        );
        const currentIndex = activeIndex >= 0 ? activeIndex : 0;
        const stepFrom = (index: number) =>
          direction === 'next'
            ? (index + 1) % playbackQueue.length
            : (index - 1 + playbackQueue.length) % playbackQueue.length;
        let nextIndex = stepFrom(currentIndex);
        // A link's own song isn't one of EarBump's tracks to go to.
        if (linkTrack && playbackQueue[nextIndex]?.id === linkTrack.id) {
          nextIndex = stepFrom(nextIndex);
        }
        const nextTrack = playbackQueue[nextIndex];
        if (!nextTrack || nextTrack.id === linkTrack?.id) return;

        setSelectedTrackSnapshot(nextTrack);
        applyWorkspaceState((current) => ({
          ...current,
          // The next track is EarBump's: the link's done.
          mediaLink: undefined,
          musicPlaying: true,
          selectedTrackId: nextTrack.id,
        }));
      },
      [
        applyWorkspaceState,
        linkTrack,
        playbackQueue,
        workspaceState.mediaLink,
        workspaceState.selectedTrackId,
      ]
    );

    useEffect(() => {
      if (!isMusicOn) return;
      if (!activeTrack.id || !activeTrack.name) return;
      if (activeTrackReadyState === 'ready' || hasTrackPlaybackMetadata) return;
      if (
        activeTrackReadyState === 'error' &&
        !wasActiveTrackCancelledByMusicPlayer
      ) {
        return;
      }

      void downloadResource({
        downloadScope: MUSIC_PLAYER_DOWNLOAD_SCOPE,
        identifier: activeTrack.id,
        name: activeTrack.name,
        service: trackService(activeTrack),
      });
    }, [
      activeTrack.id,
      activeTrack.name,
      activeTrackReadyState,
      downloadResource,
      hasTrackPlaybackMetadata,
      wasActiveTrackCancelledByMusicPlayer,
      isMusicOn,
    ]);

    useEffect(() => {
      const audio = audioRef.current;
      if (!audio) return undefined;

      const handleLoadedMetadata = () => {
        if (
          !activeTrack.id ||
          !Number.isFinite(audio.duration) ||
          audio.duration <= 0
        ) {
          return;
        }

        setMusicTrackDurations((current) =>
          current[activeTrack.id] === audio.duration
            ? current
            : {
                ...current,
                [activeTrack.id]: audio.duration,
              }
        );
      };

      const handleEnded = () => {
        if (workspaceState.repeatMode === 'one') {
          audio.currentTime = 0;
          void audio.play().catch((error) => {
            console.error('Failed to replay EarBump track', error);
            applyWorkspaceState((current) => ({
              ...current,
              musicPlaying: false,
            }));
          });
          return;
        }

        handleCycleTrack('next');
      };

      const handleError = () => {
        console.error('Failed to stream EarBump audio track', activeTrack);
        audio.pause();
        audio.removeAttribute('src');
        audio.load();
        applyWorkspaceState((current) => ({
          ...current,
          musicPlaying: false,
        }));
      };

      const handleStalled = () => {
        if (!activeTrack.id || !isMusicOn) return;
        void downloadResource({
          downloadScope: MUSIC_PLAYER_DOWNLOAD_SCOPE,
          identifier: activeTrack.id,
          name: activeTrack.name,
          service: trackService(activeTrack),
        });
      };

      audio.addEventListener('loadedmetadata', handleLoadedMetadata);
      audio.addEventListener('ended', handleEnded);
      audio.addEventListener('error', handleError);
      audio.addEventListener('stalled', handleStalled);
      handleLoadedMetadata();

      return () => {
        audio.removeEventListener('loadedmetadata', handleLoadedMetadata);
        audio.removeEventListener('ended', handleEnded);
        audio.removeEventListener('error', handleError);
        audio.removeEventListener('stalled', handleStalled);
      };
    }, [
      activeTrack,
      activeTrack.id,
      activeTrack.name,
      applyWorkspaceState,
      downloadResource,
      handleCycleTrack,
      isMusicOn,
      workspaceState.repeatMode,
    ]);

    useEffect(() => {
      const audio = audioRef.current;
      if (!audio || !workspaceHydrated || isResolvingSelectedTrack) return;

      if (!activeTrack.id || !activeTrackPlaybackUrl) {
        audio.pause();
        audio.removeAttribute('src');
        audio.load();
        return;
      }

      if (audio.src !== activeTrackPlaybackUrl) {
        audio.pause();
        audio.src = activeTrackPlaybackUrl;
        audio.load();
      }

      if (!isMusicOn || !workspaceState.musicPlaying) {
        audio.pause();
        return;
      }

      void audio.play().catch((error) => {
        console.error('Failed to play EarBump stream', error);
        applyWorkspaceState((current) => ({
          ...current,
          musicPlaying: false,
        }));
      });
    }, [
      activeTrack.id,
      activeTrackPlaybackUrl,
      applyWorkspaceState,
      isResolvingSelectedTrack,
      workspaceHydrated,
      isMusicOn,
      workspaceState.musicPlaying,
    ]);

    return null;
  }
);

/** How Qortino's eyes look on top of his mood. */
type QortinoEyes = 'open' | 'wink' | 'happy' | 'sleepy';

const QORTINO_EYE_SHAPE: Record<QortinoEyes, { left: string; right: string }> =
  {
    open: { left: 'scaleY(1)', right: 'scaleY(1)' },
    wink: { left: 'scaleY(1)', right: 'translateY(2px) scaleY(0.14)' },
    happy: {
      left: 'translateY(-1px) scaleY(0.4)',
      right: 'translateY(-1px) scaleY(0.4)',
    },
    sleepy: {
      left: 'translateY(2px) scaleY(0.42)',
      right: 'translateY(2px) scaleY(0.42)',
    },
  };

/** Qortino's moves on top of his mood (see QortinoMascot's props). */
type QortinoMascotMotion = {
  antennaGlow?: boolean;
  chattering?: boolean;
  dozing?: boolean;
  eyes?: QortinoEyes;
  gaze?: QortinoGaze;
  glancing?: boolean;
  hopKey?: number;
};

const QortinoMascot = ({
  antennaGlow = false,
  chattering = false,
  dozing = false,
  eyes = 'open',
  gaze,
  glancing = false,
  hopKey = 0,
  isDarkMode,
  isTickled,
  isListening,
  isTalking,
  lookDebug,
  mood,
  showAntenna = true,
}: {
  /** The antenna lights up while Qortino talks or listens. */
  antennaGlow?: boolean;
  /** Words are coming out right now: the mouth moves quickly. */
  chattering?: boolean;
  /** Night time: Zzz rise from his head. */
  dozing?: boolean;
  eyes?: QortinoEyes;
  /** Where he looks, in px (eyes move, the mouth follows half way). */
  gaze?: QortinoGaze;
  /** With no gaze given, he looks around now and then by himself. */
  glancing?: boolean;
  /** Changing it makes him hop once. */
  hopKey?: number;
  isDarkMode: boolean;
  isTickled: boolean;
  isListening: boolean;
  isTalking: boolean;
  lookDebug: QortinoLookDebugSettings;
  mood:
    | 'celebrate'
    | 'empty'
    | 'grateful'
    | 'guide'
    | 'hotkeys'
    | 'music'
    | 'notes';
  showAntenna?: boolean;
}) => {
  const expression = isTickled
    ? 'ticklish'
    : mood === 'music'
      ? 'music'
      : mood === 'guide'
        ? 'guide'
        : mood === 'hotkeys'
          ? 'focused'
          : mood === 'notes'
            ? 'attentive'
            : mood === 'celebrate'
              ? 'delighted'
              : mood === 'grateful'
                ? 'delighted'
                : 'calm';
  const eyeStyle = {
    attentive: { height: 8, top: 79, width: 9 },
    calm: { height: 9, top: 80, width: 9 },
    delighted: { height: 8, top: 79, width: 10 },
    focused: { height: 7, top: 81, width: 10 },
    guide: { height: 10, top: 78, width: 9 },
    music: { height: 10, top: 79, width: 10 },
    ticklish: { height: 2, top: 82, width: 14 },
  }[expression];
  const mouthStyle = {
    attentive: { left: 69, top: 98, width: 28 },
    calm: { left: 70, top: 97, width: 26 },
    delighted: { left: 66, top: 94, width: 34 },
    focused: { left: 71, top: 98, width: 24 },
    guide: { left: 68, top: 96, width: 30 },
    music: { left: 67, top: 94, width: 32 },
    ticklish: { left: 66, top: 93, width: 34 },
  }[expression];
  const mascotAnimation = isTickled
    ? 'qortinoTicklishBounce 0.58s ease-in-out infinite'
    : isListening
      ? 'qortinoMusicBounce 3s ease-in-out infinite'
      : 'qortinoBob 5.8s ease-in-out infinite';
  const tickleRotateDeg = isTickled ? 1.35 : 0;
  const tickleTransform = isTickled
    ? 'translateY(-4px) scale(1.055)'
    : 'translateY(0px) scale(1)';
  const leftEyeTransform = isTickled
    ? `rotate(${(-tickleRotateDeg * 0.85).toFixed(2)}deg) scaleX(1.06)`
    : 'rotate(0deg) scaleX(1)';
  const rightEyeTransform = isTickled
    ? `rotate(${(tickleRotateDeg * 0.85).toFixed(2)}deg) scaleX(1.06)`
    : 'rotate(0deg) scaleX(1)';
  const faceRootLeft = 44;
  const faceRootTop = 58;
  const faceRootWidth = 80;
  const faceRootHeight = 58;
  const faceLeftEyeLeft = 20;
  const faceRightEyeLeft = 50;
  const faceEyeTop = eyeStyle.top - faceRootTop;
  // Happy eyes come with his widest smile.
  const mouthShape =
    eyes === 'happy' && !isTickled
      ? { left: 66, top: 94, width: 34 }
      : mouthStyle;
  const faceMouthLeft = mouthShape.left - faceRootLeft;
  const faceMouthTop = mouthShape.top - faceRootTop;
  const antennaBubbleSize = 20;
  const antennaBubbleOverlap = 9;
  const antennaStemHeight = Math.max(
    11,
    Math.round(20 * lookDebug.antennaLength)
  );
  const antennaContainerHeight =
    antennaBubbleSize - antennaBubbleOverlap + antennaStemHeight;
  const ownGaze = useQortinoGlances(glancing && !gaze && !isTickled);
  const look = gaze ?? ownGaze;
  const hopControls = useAnimationControls();
  useEffect(() => {
    if (!hopKey) return;
    void hopControls.start({
      y: [0, -11, 0, -4, 0],
      transition: {
        duration: 0.62,
        ease: 'easeOut',
        times: [0, 0.3, 0.55, 0.75, 1],
      },
    });
  }, [hopControls, hopKey]);
  const eyeShape = QORTINO_EYE_SHAPE[isTickled ? 'open' : eyes];
  const eyeShapeTransition = 'transform 160ms cubic-bezier(0.4, 0, 0.2, 1)';
  const gazeTransition = 'transform 420ms cubic-bezier(0.34, 1.56, 0.64, 1)';

  return (
    <Box
      sx={{
        '@keyframes qortinoBob': {
          '0%, 100%': { transform: 'translateY(4px)' },
          '50%': { transform: 'translateY(0px)' },
        },
        '@keyframes qortinoMusicBounce': {
          '0%, 100%': { transform: 'translateY(4px)' },
          '25%': { transform: 'translateY(2px)' },
          '50%': { transform: 'translateY(-1px)' },
          '75%': { transform: 'translateY(3px)' },
        },
        '@keyframes qortinoTicklishBounce': {
          '0%, 100%': { transform: 'translateY(2px) rotate(0deg)' },
          '18%': { transform: 'translateY(-7px) rotate(-0.85deg)' },
          '38%': { transform: 'translateY(-2px) rotate(0.55deg)' },
          '60%': { transform: 'translateY(-10px) rotate(0.95deg)' },
          '82%': { transform: 'translateY(-3px) rotate(-0.45deg)' },
        },
        '@keyframes qortinoBlink': {
          '0%, 45%, 100%': { transform: 'scaleY(1)' },
          '48%, 52%': { transform: 'scaleY(0.16)' },
        },
        '@keyframes qortinoTalk': {
          '0%, 100%': { transform: 'scaleY(1) scaleX(1)' },
          '25%': { transform: 'scaleY(0.72) scaleX(1.06)' },
          '50%': { transform: 'scaleY(1.18) scaleX(0.96)' },
          '75%': { transform: 'scaleY(0.82) scaleX(1.04)' },
        },
        '@keyframes qortinoAntennaPulse': {
          '0%, 100%': { opacity: 0.55, transform: 'scale(0.9)' },
          '50%': { opacity: 1, transform: 'scale(1.18)' },
        },
        '@keyframes qortinoZzz': {
          '0%': { opacity: 0, transform: 'translate(0, 0) scale(0.6)' },
          '20%': { opacity: 0.9 },
          '100%': {
            opacity: 0,
            transform: 'translate(14px, -26px) scale(1.15)',
          },
        },
        height: `${QORTINO_MASCOT_SIZE}px`,
        overflow: 'visible',
        position: 'relative',
        width: `${QORTINO_MASCOT_SIZE}px`,
      }}
    >
      <Box
        sx={{
          bottom: 0,
          height: `${QORTINO_MASCOT_BASE_SIZE}px`,
          left: 0,
          position: 'absolute',
          transform: `scale(${QORTINO_MASCOT_SCALE})`,
          transformOrigin: 'bottom left',
          width: `${QORTINO_MASCOT_BASE_SIZE}px`,
        }}
      >
        <Box
          sx={{
            height: `${QORTINO_MASCOT_BASE_SIZE}px`,
            position: 'relative',
            transform: tickleTransform,
            transformOrigin: 'center bottom',
            transition:
              'transform 0.6s cubic-bezier(0.34, 1.56, 0.64, 1), opacity 0.3s ease',
            width: `${QORTINO_MASCOT_BASE_SIZE}px`,
          }}
        >
          <motion.div
            animate={hopControls}
            style={{
              height: QORTINO_MASCOT_BASE_SIZE,
              position: 'relative',
              width: QORTINO_MASCOT_BASE_SIZE,
            }}
          >
            <Box
              sx={{
                animation: mascotAnimation,
                height: `${QORTINO_MASCOT_BASE_SIZE}px`,
                position: 'relative',
                transformOrigin: 'center bottom',
                width: `${QORTINO_MASCOT_BASE_SIZE}px`,
              }}
            >
              <Box
                sx={{
                  height: '152px',
                  left: '8px',
                  position: 'absolute',
                  top: '6px',
                  transform: `scale(${lookDebug.bodyScale}) scaleX(${lookDebug.bodyWidthScale})`,
                  transformOrigin: 'center',
                  width: '152px',
                }}
              >
                <Box
                  sx={{
                    background: isDarkMode
                      ? `radial-gradient(ellipse at center, ${alpha('#02050B', 0.56)} 0%, ${alpha('#02050B', 0.3)} 48%, ${alpha('#02050B', 0)} 78%)`
                      : `radial-gradient(ellipse at center, ${alpha('#2A3F5C', 0.42)} 0%, ${alpha('#2A3F5C', 0.14)} 52%, ${alpha('#2A3F5C', 0)} 78%)`,
                    bottom: '4px',
                    filter: 'blur(9px)',
                    height: '20px',
                    left: '16px',
                    opacity: isListening ? 0.98 : 0.9,
                    position: 'absolute',
                    width: '120px',
                  }}
                />
                <Box
                  sx={{
                    background: isDarkMode
                      ? `radial-gradient(ellipse at center, ${alpha('#010307', 0.5)} 0%, ${alpha('#010307', 0)} 72%)`
                      : `radial-gradient(ellipse at center, ${alpha('#344B6B', 0.34)} 0%, ${alpha('#344B6B', 0)} 72%)`,
                    bottom: '7px',
                    filter: 'blur(4px)',
                    height: '10px',
                    left: '27px',
                    opacity: isListening ? 0.86 : 0.78,
                    position: 'absolute',
                    width: '88px',
                  }}
                />
                <Box
                  sx={{
                    background: `radial-gradient(circle, ${alpha(
                      '#0A1220',
                      isDarkMode ? 0.22 : 0.09
                    )} 0%, ${alpha('#0A1220', 0)} 72%)`,
                    filter: 'blur(10px)',
                    inset: 0,
                    opacity: isDarkMode ? 0.44 : 0.28,
                    position: 'absolute',
                  }}
                />
                <Box
                  sx={{
                    background: isDarkMode
                      ? `radial-gradient(circle at 34% 22%, ${alpha('#A0B8DD', 0.14)} 0%, ${alpha('#6B88B5', 0.08)} 18%, ${alpha('#0D1524', 0)} 42%), linear-gradient(180deg, ${alpha('#232C3A', 0.98)} 0%, ${alpha('#161B24', 0.98)} 58%, ${alpha('#10141C', 1)} 100%)`
                      : `radial-gradient(circle at 32% 20%, ${alpha('#E8F0FF', 0.7)} 0%, ${alpha('#B8CDE8', 0.35)} 18%, ${alpha('#7E93B3', 0)} 44%), linear-gradient(180deg, ${alpha('#5E7390', 0.98)} 0%, ${alpha('#4B5F7A', 0.99)} 52%, ${alpha('#3F526B', 1)} 100%)`,
                    border: isDarkMode
                      ? `1px solid ${alpha('#B3D0FF', 0.16)}`
                      : `1px solid ${alpha('#8FA9CC', 0.45)}`,
                    borderRadius: '46% 46% 42% 42%',
                    boxShadow: isDarkMode
                      ? `0 18px 32px ${alpha('#000', 0.3)}, inset 0 1px 0 ${alpha('#fff', 0.03)}, inset 0 -1px 0 ${alpha('#000', 0.22)}`
                      : `0 16px 28px ${alpha('#1E3248', 0.2)}, inset 0 1px 0 ${alpha('#fff', 0.22)}, inset 0 -1px 0 ${alpha('#1E2A3D', 0.14)}`,
                    inset: 0,
                    position: 'absolute',
                  }}
                />
              </Box>
              <Box
                sx={{
                  height: `${faceRootHeight}px`,
                  left: `${faceRootLeft}px`,
                  position: 'absolute',
                  top: `${faceRootTop}px`,
                  transform: `scale(${lookDebug.faceScale})`,
                  transformOrigin: 'center',
                  width: `${faceRootWidth}px`,
                }}
              >
                <Box
                  sx={{
                    backdropFilter: 'blur(10px)',
                    background: isDarkMode
                      ? `linear-gradient(180deg, ${alpha('#121A26', 0.7)} 0%, ${alpha('#0B1119', 0.84)} 100%)`
                      : `linear-gradient(180deg, ${alpha('#2F3F56', 0.9)} 0%, ${alpha('#1E2B3F', 0.94)} 100%)`,
                    border: isDarkMode
                      ? `1px solid ${alpha('#B3D0FF', 0.12)}`
                      : `1px solid ${alpha('#C8DCF8', 0.42)}`,
                    borderRadius: '28px',
                    boxShadow: isDarkMode
                      ? `inset 0 1px 0 ${alpha('#fff', 0.06)}`
                      : `inset 0 1px 0 ${alpha('#fff', 0.14)}`,
                    inset: 0,
                    position: 'absolute',
                  }}
                />
                <Box
                  sx={{
                    inset: 0,
                    position: 'absolute',
                    transform: `translate(${look.x}px, ${look.y}px)`,
                    transition: gazeTransition,
                  }}
                >
                  {(['left', 'right'] as const).map((side) => (
                    <Box
                      key={side}
                      sx={{
                        height: eyeStyle.height,
                        left:
                          side === 'left' ? faceLeftEyeLeft : faceRightEyeLeft,
                        position: 'absolute',
                        top: faceEyeTop,
                        transform: eyeShape[side],
                        transformOrigin: 'center',
                        transition: eyeShapeTransition,
                        width: eyeStyle.width,
                      }}
                    >
                      <Box
                        sx={{
                          animation:
                            isTickled || eyes === 'wink' || eyes === 'happy'
                              ? 'none'
                              : `qortinoBlink ${eyes === 'sleepy' ? '9.4s' : '6.2s'} ease-in-out infinite${side === 'right' ? ' 120ms' : ''}`,
                          bgcolor: '#DDEBFF',
                          borderRadius: '999px',
                          boxShadow: `0 0 12px ${alpha('#7FB5FF', isDarkMode ? 0.2 : 0.34)}`,
                          inset: 0,
                          position: 'absolute',
                          transform:
                            side === 'left'
                              ? leftEyeTransform
                              : rightEyeTransform,
                          transformOrigin: 'center',
                          transition:
                            'transform 0.6s cubic-bezier(0.34, 1.56, 0.64, 1), opacity 0.3s ease',
                        }}
                      />
                    </Box>
                  ))}
                </Box>
                <Box
                  sx={{
                    inset: 0,
                    position: 'absolute',
                    transform: `translate(${look.x * 0.5}px, ${look.y * 0.3}px)`,
                    transition: gazeTransition,
                  }}
                >
                  <Box
                    sx={{
                      borderBottom: `2px solid ${alpha('#DDEBFF', isDarkMode ? 0.78 : 0.9)}`,
                      borderRadius: '0 0 999px 999px',
                      height: '8px',
                      left: faceMouthLeft,
                      position: 'absolute',
                      top: faceMouthTop,
                      transformOrigin: 'center',
                      transition:
                        'left 0.3s ease, top 0.3s ease, width 0.3s ease',
                      width: mouthShape.width,
                      ...(chattering
                        ? {
                            animation: 'qortinoTalk 0.42s ease-in-out infinite',
                          }
                        : isTalking || isListening
                          ? {
                              animation:
                                'qortinoTalk 1.25s ease-in-out infinite',
                            }
                          : null),
                    }}
                  />
                </Box>
              </Box>
              {showAntenna ? (
                <Box
                  sx={{
                    bottom: '130px',
                    height: `${antennaContainerHeight}px`,
                    left: '72px',
                    position: 'absolute',
                    transform: `scale(${lookDebug.antennaScale})`,
                    transformOrigin: 'bottom center',
                    width: '24px',
                  }}
                >
                  <Box
                    sx={{
                      background: `linear-gradient(180deg, ${alpha('#D2E3FF', isDarkMode ? 0.38 : 0.52)} 0%, ${alpha(
                        '#D2E3FF',
                        0
                      )} 100%)`,
                      borderRadius: '999px',
                      height: `${antennaStemHeight}px`,
                      left: '8px',
                      position: 'absolute',
                      top: `${antennaBubbleSize - antennaBubbleOverlap}px`,
                      width: '8px',
                    }}
                  />
                  {antennaGlow ? (
                    <Box
                      aria-hidden
                      sx={{
                        animation:
                          'qortinoAntennaPulse 1.1s ease-in-out infinite',
                        background: `radial-gradient(circle, ${alpha('#8DB8FF', 0.85)} 0%, ${alpha('#8DB8FF', 0)} 70%)`,
                        borderRadius: '50%',
                        height: `${antennaBubbleSize + 18}px`,
                        left: '-7px',
                        position: 'absolute',
                        top: '-9px',
                        width: `${antennaBubbleSize + 18}px`,
                      }}
                    />
                  ) : null}
                  <QortalRequestBubbleIcon
                    size={antennaBubbleSize}
                    logoScale={lookDebug.logoScale}
                    sx={{
                      filter: isDarkMode
                        ? 'drop-shadow(0 4px 10px rgba(0, 0, 0, 0.18))'
                        : 'drop-shadow(0 3px 10px rgba(46, 74, 108, 0.32))',
                      left: '2px',
                      position: 'absolute',
                      top: 0,
                    }}
                  />
                </Box>
              ) : null}
              {mood === 'guide' && <GuideBeacon isDarkMode={isDarkMode} />}
              {mood === 'hotkeys' && (
                <>
                  <RouteDecoration
                    delay={0}
                    isDarkMode={isDarkMode}
                    left="18px"
                    top="38px"
                  />
                  <RouteDecoration
                    delay={0.25}
                    isDarkMode={isDarkMode}
                    left="132px"
                    top="114px"
                  />
                </>
              )}
              {mood === 'notes' && (
                <>
                  <NoteCardDecoration
                    delay={0}
                    isDarkMode={isDarkMode}
                    left="18px"
                    top="42px"
                  />
                  <NoteCardDecoration
                    delay={0.2}
                    isDarkMode={isDarkMode}
                    left="132px"
                    top="112px"
                  />
                </>
              )}
              {isListening && (
                <>
                  <MusicNoteDecoration
                    delay={0}
                    isDarkMode={isDarkMode}
                    left="76px"
                    top="8px"
                  />
                  <MusicNoteDecoration
                    delay={0.18}
                    isDarkMode={isDarkMode}
                    left="90px"
                    top="0px"
                    size={18}
                  />
                  <MusicNoteDecoration
                    delay={0.36}
                    isDarkMode={isDarkMode}
                    left="104px"
                    top="10px"
                    size={14}
                  />
                </>
              )}
              {mood === 'celebrate' && (
                <>
                  <SparkDecoration left="26px" top="18px" />
                  <SparkDecoration left="136px" top="26px" />
                  <SparkDecoration left="134px" top="126px" />
                </>
              )}
              {dozing ? (
                <Box
                  aria-hidden
                  sx={{ left: '118px', position: 'absolute', top: '34px' }}
                >
                  {[0, 1, 2].map((index) => (
                    <Box
                      component="span"
                      key={index}
                      sx={{
                        animation: `qortinoZzz 3.6s ease-in ${index * 1.2}s infinite`,
                        color: alpha('#DDEBFF', isDarkMode ? 0.85 : 0.95),
                        fontSize: `${13 + index * 3}px`,
                        fontWeight: 800,
                        left: `${index * 8}px`,
                        opacity: 0,
                        position: 'absolute',
                        textShadow: `0 0 8px ${alpha('#7FB5FF', 0.6)}`,
                        top: `${-index * 7}px`,
                      }}
                    >
                      z
                    </Box>
                  ))}
                </Box>
              ) : null}
            </Box>
          </motion.div>
        </Box>
      </Box>
    </Box>
  );
};

const MusicNoteDecoration = ({
  delay,
  isDarkMode,
  left,
  size = 16,
  top,
}: {
  delay: number;
  isDarkMode: boolean;
  left: string;
  size?: number;
  top: string;
}) => (
  <Box
    sx={{
      '@keyframes qortinoNoteFloat': {
        '0%, 100%': { opacity: 0.18, transform: 'translateY(0px) scale(0.94)' },
        '50%': { opacity: 0.82, transform: 'translateY(-12px) scale(1.02)' },
      },
      animation: `qortinoNoteFloat 3.4s ease-in-out ${delay}s infinite`,
      color: alpha('#95BEFF', isDarkMode ? 0.92 : 0.76),
      left,
      position: 'absolute',
      top,
    }}
  >
    <GraphicEqRoundedIcon sx={{ fontSize: `${size}px` }} />
  </Box>
);

const GuideBeacon = ({ isDarkMode }: { isDarkMode: boolean }) => (
  <Box
    sx={{
      '@keyframes qortinoGuidePulse': {
        '0%, 100%': { opacity: 0.1, transform: 'scale(0.88)' },
        '50%': { opacity: 0.44, transform: 'scale(1.06)' },
      },
      border: `1px solid ${alpha('#97C0FF', isDarkMode ? 0.32 : 0.24)}`,
      borderRadius: '999px',
      boxShadow: `0 0 16px ${alpha('#8DB8FF', isDarkMode ? 0.16 : 0.1)}`,
      height: '28px',
      left: '70px',
      pointerEvents: 'none',
      position: 'absolute',
      top: '2px',
      width: '28px',
      animation: 'qortinoGuidePulse 2.8s ease-in-out infinite',
    }}
  />
);

const RouteDecoration = ({
  delay,
  isDarkMode,
  left,
  top,
}: {
  delay: number;
  isDarkMode: boolean;
  left: string;
  top: string;
}) => (
  <Box
    sx={{
      '@keyframes qortinoRouteFlow': {
        '0%, 100%': { opacity: 0.18, transform: 'translateX(0px)' },
        '50%': { opacity: 0.74, transform: 'translateX(4px)' },
      },
      alignItems: 'center',
      animation: `qortinoRouteFlow 2.9s ease-in-out ${delay}s infinite`,
      color: alpha('#98C0FF', isDarkMode ? 0.9 : 0.72),
      display: 'inline-flex',
      gap: '2px',
      left,
      pointerEvents: 'none',
      position: 'absolute',
      top,
    }}
  >
    <ChevronRightRoundedIcon sx={{ fontSize: '12px' }} />
    <ChevronRightRoundedIcon sx={{ fontSize: '10px', opacity: 0.7 }} />
  </Box>
);

const NoteCardDecoration = ({
  delay,
  isDarkMode,
  left,
  top,
}: {
  delay: number;
  isDarkMode: boolean;
  left: string;
  top: string;
}) => (
  <Box
    sx={{
      '@keyframes qortinoNoteCardFloat': {
        '0%, 100%': { opacity: 0.18, transform: 'translateY(0px)' },
        '50%': { opacity: 0.68, transform: 'translateY(-3px)' },
      },
      animation: `qortinoNoteCardFloat 3.1s ease-in-out ${delay}s infinite`,
      background: `linear-gradient(180deg, ${alpha('#202A3B', isDarkMode ? 0.72 : 0.28)} 0%, ${alpha(
        '#131A25',
        isDarkMode ? 0.82 : 0.18
      )} 100%)`,
      border: `1px solid ${alpha('#9CC3FF', isDarkMode ? 0.18 : 0.12)}`,
      borderRadius: '8px',
      boxShadow: `0 6px 14px ${alpha('#000', isDarkMode ? 0.16 : 0.08)}`,
      height: '20px',
      left,
      pointerEvents: 'none',
      position: 'absolute',
      top,
      width: '16px',
      '&::before': {
        background: alpha('#9CC3FF', isDarkMode ? 0.46 : 0.24),
        borderRadius: '2px',
        content: '""',
        height: '2px',
        left: '4px',
        position: 'absolute',
        top: '6px',
        width: '8px',
      },
      '&::after': {
        background: alpha('#9CC3FF', isDarkMode ? 0.32 : 0.18),
        borderRadius: '2px',
        content: '""',
        height: '2px',
        left: '4px',
        position: 'absolute',
        top: '10px',
        width: '6px',
      },
    }}
  />
);

const SparkDecoration = ({ left, top }: { left: string; top: string }) => (
  <Box
    sx={{
      '@keyframes qortinoSparkPulse': {
        '0%, 100%': { opacity: 0.18, transform: 'scale(0.9)' },
        '50%': { opacity: 0.76, transform: 'scale(1)' },
      },
      animation: 'qortinoSparkPulse 2.4s ease-in-out infinite',
      color: alpha('#A7CAFF', 0.9),
      left,
      position: 'absolute',
      top,
    }}
  >
    <AutoAwesomeRoundedIcon sx={{ fontSize: '14px' }} />
  </Box>
);

const HOTKEY_PICKER_VIRTUAL_GAP_PX = 7;

const HotkeyPickerVirtualScroll = memo(function HotkeyPickerVirtualScroll({
  rows,
  renderRow,
}: {
  rows: HotkeyPickerRow[];
  renderRow: (row: HotkeyPickerRow) => ReactNode;
}) {
  const scrollRef = useRef<HTMLDivElement | null>(null);

  const estimateSize = useCallback(
    (index: number) => {
      const row = rows[index];
      if (!row) return 80;
      if (row.kind === 'heading') return 26;
      if (row.kind === 'divider') return 12;
      return 88;
    },
    [rows]
  );

  const getItemKey = useCallback(
    (index: number) => {
      const row = rows[index];
      if (!row) return `hotkey-picker-empty-${index}`;
      // Index is required for unique keys per row slot (TanStack measures by key).
      if (row.kind === 'heading') return `hotkey-picker-heading-${index}`;
      if (row.kind === 'divider') return `hotkey-picker-divider-${index}`;
      return `hotkey-picker-app-${index}-${row.app.service}::${row.app.appName}`;
    },
    [rows]
  );

  const virtualizer = useVirtualizer({
    count: rows.length,
    gap: HOTKEY_PICKER_VIRTUAL_GAP_PX,
    getScrollElement: () => scrollRef.current,
    estimateSize,
    getItemKey,
    overscan: 8,
    useAnimationFrameWithResizeObserver: true,
  });

  useLayoutEffect(() => {
    if (rows.length === 0) return;
    const el = scrollRef.current;
    if (el) {
      el.scrollTop = 0;
    }
    virtualizer.measure();
    virtualizer.scrollToOffset(0, { behavior: 'auto' });
    let raf2 = 0;
    const raf1 = requestAnimationFrame(() => {
      raf2 = requestAnimationFrame(() => {
        virtualizer.measure();
        virtualizer.scrollToOffset(0, { behavior: 'auto' });
      });
    });
    return () => {
      cancelAnimationFrame(raf1);
      cancelAnimationFrame(raf2);
    };
  }, [rows, virtualizer]);

  return (
    <Box
      ref={scrollRef}
      sx={{
        display: 'flex',
        flex: 1,
        flexDirection: 'column',
        gap: 0,
        minHeight: 'clamp(220px, 40vh, 520px)',
        minWidth: 0,
        overflowY: 'auto',
        pr: 0.2,
      }}
    >
      {rows.length > 0 ? (
        <Box
          sx={{
            height: `${virtualizer.getTotalSize()}px`,
            position: 'relative',
            width: '100%',
          }}
        >
          <Box
            sx={{
              left: 0,
              position: 'absolute',
              top: 0,
              width: '100%',
            }}
          >
            {virtualizer.getVirtualItems().map((virtualRow) => {
              const row = rows[virtualRow.index];
              if (!row) return null;
              return (
                <Box
                  key={virtualRow.key}
                  data-index={virtualRow.index}
                  ref={virtualizer.measureElement}
                  sx={{
                    alignItems: 'stretch',
                    boxSizing: 'border-box',
                    display: 'flex',
                    flexDirection: 'column',
                    left: 0,
                    maxWidth: '100%',
                    position: 'absolute',
                    top: 0,
                    transform: `translate3d(0, ${virtualRow.start}px, 0)`,
                    width: '100%',
                  }}
                >
                  {renderRow(row)}
                </Box>
              );
            })}
          </Box>
        </Box>
      ) : null}
    </Box>
  );
});

export const HomeQortinoWorkspaceCard = ({
  onGettingStartedComplete,
  onGettingStartedShownChange,
  qortinoNode = null,
  workspaces,
}: HomeQortinoWorkspaceCardProps) => {
  const { t } = useTranslation(['group', 'core']);
  const qw = useCallback(
    (
      suffix: string,
      fallback: string,
      options?: Record<string, string | number>
    ) => {
      const key = `core:qortino_workspace.${suffix}` as const;
      if (options) {
        return String(t(key, { ...options, defaultValue: fallback }));
      }
      return String(t(key, fallback));
    },
    [t]
  );
  const theme = useTheme();

  const isDarkMode = theme.palette.mode === 'dark';
  const panelRef = useDashboardPanelMouseLight<HTMLDivElement>();
  const userInfo = useAtomValue(userInfoAtom);
  const balance = useAtomValue(balanceAtom);
  const txList = useAtomValue(txListAtom);
  const userAddress = userInfo?.address;
  const name = userInfo?.name;
  // The app gets a tab of its own: a launcher tab opened on the way would be
  // left behind it.
  const openApp = useCallback((appName: string, path = '') => {
    dispatchAppTab(appName, path);
    executeEvent('open-apps-mode', {});
  }, []);

  const workspaceModules = useMemo<WorkspaceModuleDefinition[]>(
    () => [
      {
        description: qw(
          'modules_hotkeys_description',
          'Curated shortcuts for your most-used routes.'
        ),
        icon: AppsRoundedIcon,
        key: 'hotkeys',
        label: qw('modules_hotkeys_label', 'Hotkeys'),
        mode: 'hotkeys',
      },
      {
        description: qw(
          'modules_music_description',
          'EarBump’s music, and music or videos from Q-Share, Q-Tube or Subscreen links.'
        ),
        icon: LibraryMusicRoundedIcon,
        key: 'music',
        label: qw('modules_music_label', 'Player'),
        mode: 'music',
      },
      {
        appName: 'q-mail',
        appPath: 'to/Qortino',
        description: qw(
          'modules_suggest_description',
          'Compose > Add Subject + Message & Send it our way!'
        ),
        icon: MailOutlineRoundedIcon,
        key: 'suggest-module',
        label: qw('modules_suggest_label', 'Suggest a module'),
      },
    ],
    [qw]
  );

  const emptyMusicTrack = useMemo(
    (): MusicTrack => ({
      ...EMPTY_MUSIC_TRACK_BASE,
      title: qw('music_empty_title', 'EarBump library'),
      uploaded: qw('music_empty_uploaded', 'Waiting for library'),
    }),
    [qw]
  );

  const [dismissed, setDismissed] = useState<boolean | null>(null);
  const [paymentsFallbackTotal, setPaymentsFallbackTotal] = useState<
    number | null
  >(null);
  const [hasAvatar, setHasAvatar] = useState(false);
  const [avatarStepCompleted, setAvatarStepCompleted] = useState(false);
  const [checkingAvatar, setCheckingAvatar] = useState(false);
  const [qortsAcquiredAcknowledged, setQortsAcquiredAcknowledged] =
    useState(false);
  const [showRegisterNameDelayHint, setShowRegisterNameDelayHint] =
    useState(false);
  const [openQortsDialog, setOpenQortsDialog] = useState(false);
  const [openMusicSearchDialog, setOpenMusicSearchDialog] = useState(false);
  // Playing a link: what's typed, why it can't play, and what's being read.
  const [openLinkDialog, setOpenLinkDialog] = useState(false);
  const [linkDraft, setLinkDraft] = useState('');
  const [linkProblem, setLinkProblem] =
    useState<QortinoMediaLinkProblem | null>(null);
  const [isResolvingLink, setIsResolvingLink] = useState(false);
  const linkRequestRef = useRef<AbortController | null>(null);
  // Pictures too big for the saved state, kept for this session.
  const [linkPictures, setLinkPictures] = useState<Record<string, string>>(() =>
    Object.fromEntries(linkPictureCache)
  );
  // A video starts by itself only right after its link was played.
  const [videoAutoPlay, setVideoAutoPlay] = useState(false);
  // Counts each time a video link is played: a new count gives the video a
  // new player, so one that failed is tried afresh.
  const [videoPlayCount, setVideoPlayCount] = useState(0);
  const [openModulePickerDialog, setOpenModulePickerDialog] = useState(false);
  const [openHotkeyPickerDialog, setOpenHotkeyPickerDialog] = useState(false);
  const [availableHotkeyApps, setAvailableHotkeyApps] = useState<
    HotkeyAppDefinition[]
  >([]);
  const [hotkeyAppsError, setHotkeyAppsError] = useState<string | null>(null);
  const [isHotkeyAppsLoading, setIsHotkeyAppsLoading] = useState(false);
  const [workspaceState, setWorkspaceState] = useState<WorkspaceState>(() =>
    loadWorkspaceStateFromFallbackStorage(userAddress)
  );

  const [workspaceHydrated, setWorkspaceHydrated] = useState(false);
  // The music player is on while a Workspace shows it, shown or hidden.
  const musicWorkspaceKey = musicWorkspaceKeyOf(workspaceState);
  const isMusicOn = musicWorkspaceKey !== null;
  const hasHotkeysWorkspace = workspaceWindowsOf(workspaceState).some(
    (window) => window.mode === 'hotkeys'
  );
  // The Workspace whose module or hotkey picker is open.
  const [pickerWorkspaceKey, setPickerWorkspaceKey] =
    useState(FIRST_WORKSPACE_KEY);
  const [selectedHotkeySlot, setSelectedHotkeySlot] = useState(0);
  const [hotkeySearchQuery, setHotkeySearchQuery] = useState('');
  const [debouncedHotkeySearchQuery, setDebouncedHotkeySearchQuery] =
    useState('');
  const [earbumpDiscoveryTracks, setEarbumpDiscoveryTracks] = useState<
    MusicTrack[]
  >([]);
  const [earbumpSearchTracks, setEarbumpSearchTracks] = useState<MusicTrack[]>(
    []
  );
  const [selectedTrackSnapshot, setSelectedTrackSnapshot] =
    useState<MusicTrack | null>(() => getSharedEarbumpTrackSnapshot());
  const [musicTrackDurations, setMusicTrackDurations] = useState<
    Record<string, number>
  >({});
  const [isEarbumpDiscoveryLoading, setIsEarbumpDiscoveryLoading] =
    useState(false);
  const [isEarbumpSearchLoading, setIsEarbumpSearchLoading] = useState(false);
  const [earbumpDiscoveryError, setEarbumpDiscoveryError] = useState<
    string | null
  >(null);
  const [earbumpSearchError, setEarbumpSearchError] = useState<string | null>(
    null
  );
  const [musicStreamError, setMusicStreamError] = useState<string | null>(null);
  const [ephemeralReaction, setEphemeralReaction] = useState<string | null>(
    null
  );
  const [onboardingTransitionMessage, setOnboardingTransitionMessage] =
    useState<string | null>(null);
  const [postOnboardingMessage, setPostOnboardingMessage] = useState<
    string | null
  >(null);
  const [
    showOnboardingCompletionConfetti,
    setShowOnboardingCompletionConfetti,
  ] = useState(false);
  const [isQortinoTickled, setIsQortinoTickled] = useState(false);
  const [qortinoSheetOpen, setQortinoAgentOpen] = useAtom(qortinoAgentOpenAtom);
  const [, setQortinoAgentParked] = useAtom(qortinoAgentParkedAtom);
  const jotaiStore = useStore();
  // Qortino AI on Home: now and then a line from his mouth and, once Qortino
  // AI has a model on this computer, a box next to him to ask it something.
  // Only while Qortino's window shows on Home.
  const showQortino = qortinoNode != null;
  const qortinoAiPossible = isQortinoLlmInferenceAvailable();
  const qortinoAiReady = useQortinoReady();
  const qortinoStageRef = useRef<HTMLDivElement | null>(null);
  const [qortinoComposerFocused, setQortinoComposerFocused] = useState(false);
  const [qortinoQuipTyping, setQortinoQuipTyping] = useState(false);
  // Qortino's faces, as in GO: his eyes for a moment (a wink for a tap,
  // happy after a tickle), and a hop.
  const [qortinoHopKey, setQortinoHopKey] = useState(0);
  const [qortinoEyesFlash, setQortinoEyesFlash] = useState<QortinoEyes | null>(
    null
  );
  const qortinoEyesTimerRef = useRef<number | null>(null);
  const flashQortinoEyes = useCallback((eyes: QortinoEyes, ms: number) => {
    if (qortinoEyesTimerRef.current != null) {
      window.clearTimeout(qortinoEyesTimerRef.current);
    }
    setQortinoEyesFlash(eyes);
    qortinoEyesTimerRef.current = window.setTimeout(() => {
      qortinoEyesTimerRef.current = null;
      setQortinoEyesFlash(null);
    }, ms);
  }, []);
  useEffect(
    () => () => {
      if (qortinoEyesTimerRef.current != null) {
        window.clearTimeout(qortinoEyesTimerRef.current);
      }
    },
    []
  );
  // Whether it's night, looked at every minute: with Home left open he
  // dozes off and wakes on time, not at the card's next change.
  const [isQortinoNight, setIsQortinoNight] = useState(() =>
    isNightHour(new Date().getHours())
  );
  useEffect(() => {
    const timer = window.setInterval(
      () => setIsQortinoNight(isNightHour(new Date().getHours())),
      60_000
    );
    return () => window.clearInterval(timer);
  }, []);
  /**
   * The press on Qortino's head: when and where it began, whether the
   * finger wandered off before the tickle began (then it is a swipe or a
   * scroll: no tap, no tickle), whether he is being tickled, and since
   * then, when the finger last moved.
   */
  const qortinoPressRef = useRef<{
    at: number;
    x: number;
    y: number;
    moved: boolean;
    tickling: boolean;
    lastMoveAt: number;
  } | null>(null);
  const qortinoTickleTimerRef = useRef<number | null>(null);
  const qortinoGiggleTimerRef = useRef<number | null>(null);
  const qortinoNextGiggleAtRef = useRef(0);
  const qortinoLastGiggleRef = useRef<string | null>(null);
  /** Qortino's speech (set once the line picker below exists). */
  const sayQortinoQuipRef = useRef<
    (quip: QortinoQuip, options?: SayOptions) => void
  >(() => {});
  const [qortinoGratefulState, setQortinoGratefulState] =
    useState<QortinoGratefulState | null>(null);
  const [qortinoDonationOverlayState, setQortinoDonationOverlayState] =
    useState<QortinoDonationOverlayState | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(getSharedEarbumpAudio());
  const discoveryRequestRef = useRef<AbortController | null>(null);
  const searchRequestRef = useRef<AbortController | null>(null);
  const qortinoGratefulTimeoutRef = useRef<number | null>(null);
  const qortinoDonationOverlayTimeoutRef = useRef<number | null>(null);
  const selectedTrackRequestRef = useRef<AbortController | null>(null);
  const reactionTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const onboardingMessageTimeoutRef = useRef<ReturnType<
    typeof setTimeout
  > | null>(null);
  const onboardingConfettiTimeoutRef = useRef<ReturnType<
    typeof setTimeout
  > | null>(null);
  const lastReactionRef = useRef<string | null>(null);
  const lastReactionAtRef = useRef(0);
  const onboardingBubbleLockRef = useRef(false);
  const onboardingBubbleHoldRef = useRef(false);
  const previousOnboardingStepRef = useRef<StepKey | null>(null);
  const onboardingJustCompletedRef = useRef(false);
  const wasOnboardingVisibleRef = useRef(false);
  const avatarCompletionAfterPanelCloseRef = useRef(false);
  const activeEarbumpDownloadRef = useRef<Pick<
    MusicTrack,
    'id' | 'name' | 'service'
  > | null>(null);
  const { downloadResource } = useContext(QORTAL_APP_CONTEXT);
  const clearMusicStreamError = useCallback(
    () => setMusicStreamError(null),
    []
  );
  const cancelEarbumpTrackDownload = useCallback(
    (track: Pick<MusicTrack, 'id' | 'name' | 'service'> | null) => {
      if (!track?.id || !track?.name) {
        return;
      }

      downloadResource.cancelResourceDownload({
        downloadScope: MUSIC_PLAYER_DOWNLOAD_SCOPE,
        identifier: track.id,
        name: track.name,
        service: trackService(track),
      });

      if (
        activeEarbumpDownloadRef.current?.id === track.id &&
        activeEarbumpDownloadRef.current?.name === track.name
      ) {
        activeEarbumpDownloadRef.current = null;
      }
    },
    [downloadResource]
  );

  const runtimeReactionFingerprints = useMemo(
    () =>
      new Set([
        String(t('core:quick_tools_pad.hint_notifications_desktop_only')),
        String(t('core:quick_tools_pad.hint_minting_panel')),
        qw('reaction_hotkeys_ready', 'Hotkeys panel ready.'),
        qw('reaction_music_panel_ready', 'Music panel ready.'),
        qw('reaction_music_player_ready', 'Music player ready.'),
        qw('reaction_panel_cleared', 'Panel cleared.'),
      ]),
    [t, qw]
  );

  const resolveCompanionReaction = useCallback(
    (
      payload: WorkspaceCompanionReactionPayload
    ): { allowStructuredBypass: boolean; text: string } => {
      if (typeof payload === 'string') {
        return {
          allowStructuredBypass: false,
          text: payload.trim(),
        };
      }

      if (payload.kind === 'locked_track') {
        return {
          allowStructuredBypass: true,
          text: qw('reaction_locked_track', 'Locked on {{title}}.', {
            title: payload.title,
          }).trim(),
        };
      }

      return {
        allowStructuredBypass: true,
        text: qw('reaction_track_rotation', '{{title}} is in rotation.', {
          title: payload.title,
        }).trim(),
      };
    },
    [qw]
  );

  const pushReaction = useCallback(
    (
      payload: WorkspaceCompanionReactionPayload,
      options?: { allowDuringOnboarding?: boolean }
    ) => {
      const { allowStructuredBypass, text: trimmedMessage } =
        resolveCompanionReaction(payload);
      if (!trimmedMessage) return;

      if (
        (onboardingBubbleLockRef.current || onboardingBubbleHoldRef.current) &&
        options?.allowDuringOnboarding !== true
      ) {
        return;
      }

      const isAllowedRuntimeReaction =
        allowStructuredBypass ||
        runtimeReactionFingerprints.has(trimmedMessage);

      if (
        onboardingBubbleLockRef.current !== true &&
        options?.allowDuringOnboarding !== true &&
        !isAllowedRuntimeReaction
      ) {
        return;
      }

      const now = Date.now();
      if (
        lastReactionRef.current === trimmedMessage &&
        now - lastReactionAtRef.current < 1400
      ) {
        return;
      }

      lastReactionRef.current = trimmedMessage;
      lastReactionAtRef.current = now;

      if (reactionTimeoutRef.current) {
        window.clearTimeout(reactionTimeoutRef.current);
      }
      setEphemeralReaction(trimmedMessage);
      reactionTimeoutRef.current = window.setTimeout(() => {
        setEphemeralReaction(null);
      }, 6800);
    },
    [resolveCompanionReaction, runtimeReactionFingerprints]
  );

  useEffect(() => {
    audioRef.current = getSharedEarbumpAudio();

    return () => {
      if (reactionTimeoutRef.current) {
        window.clearTimeout(reactionTimeoutRef.current);
      }

      if (onboardingMessageTimeoutRef.current) {
        window.clearTimeout(onboardingMessageTimeoutRef.current);
      }

      if (onboardingConfettiTimeoutRef.current) {
        window.clearTimeout(onboardingConfettiTimeoutRef.current);
      }

      if (qortinoGratefulTimeoutRef.current) {
        window.clearTimeout(qortinoGratefulTimeoutRef.current);
      }

      discoveryRequestRef.current?.abort();
      searchRequestRef.current?.abort();
      selectedTrackRequestRef.current?.abort();
    };
  }, []);

  const applyWorkspaceState = useCallback(
    (updater: (current: WorkspaceState) => WorkspaceState) => {
      setWorkspaceState((current) => sanitizeWorkspaceState(updater(current)));
    },
    []
  );

  useEffect(() => {
    const handleLogout = () => {
      cancelEarbumpTrackDownload(activeEarbumpDownloadRef.current);
      stopSharedEarbumpPlayback();
      setMusicStreamError(null);
      applyWorkspaceState((current) =>
        current.musicPlaying
          ? {
              ...current,
              musicPlaying: false,
            }
          : current
      );
    };

    subscribeToEvent('logout-event', handleLogout);

    return () => {
      unsubscribeFromEvent('logout-event', handleLogout);
    };
  }, [applyWorkspaceState, cancelEarbumpTrackDownload]);

  useEffect(() => {
    if (userAddress != null) {
      return;
    }

    cancelEarbumpTrackDownload(activeEarbumpDownloadRef.current);
    stopSharedEarbumpPlayback();
    setIsQortinoTickled(false);
    setQortinoGratefulState(null);
    setMusicStreamError(null);
    setSelectedTrackSnapshot(null);
  }, [cancelEarbumpTrackDownload, userAddress]);

  const clearQortinoPressTimers = () => {
    for (const ref of [qortinoTickleTimerRef, qortinoGiggleTimerRef]) {
      if (ref.current != null) {
        window.clearTimeout(ref.current);
        ref.current = null;
      }
    }
  };

  const endQortinoPress = useCallback(() => {
    qortinoPressRef.current = null;
    clearQortinoPressTimers();
    setIsQortinoTickled(false);
  }, []);

  useEffect(() => () => clearQortinoPressTimers(), []);

  // On a touch screen, no scrolling of Home under a finger that tickles him
  // (React's touch listeners are passive, so this one is native).
  useEffect(() => {
    const stage = qortinoStageRef.current;
    if (!stage) return;
    const onTouchMove = (event: TouchEvent) => {
      if (qortinoPressRef.current?.tickling && event.cancelable) {
        event.preventDefault();
      }
    };
    stage.addEventListener('touchmove', onTouchMove, { passive: false });
    return () => {
      stage.removeEventListener('touchmove', onTouchMove);
    };
  }, [qortinoNode]);

  // While he is tickled he giggles, a new giggle every second or two, and
  // quicker while the finger rubs him.
  const giggleQortino = useCallback(() => {
    const press = qortinoPressRef.current;
    if (!press?.tickling) return;
    const giggle = pickGiggleQuip({ last: qortinoLastGiggleRef.current });
    qortinoLastGiggleRef.current = giggle.key;
    sayQortinoQuipRef.current(giggle, {
      holdMs: 4_000,
      keepBubble: true,
      remember: false,
    });
    const [low, high] =
      Date.now() - press.lastMoveAt < QORTINO_RUBBING_MS
        ? QORTINO_GIGGLE_RUBBED_MS
        : QORTINO_GIGGLE_MS;
    const delay = low + Math.random() * (high - low);
    qortinoNextGiggleAtRef.current = Date.now() + delay;
    qortinoGiggleTimerRef.current = window.setTimeout(giggleQortino, delay);
  }, []);

  const handleQortinoPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      // The main button only: a right click is for a menu, not for Qortino.
      // (A finger or a pen presses with button 0.)
      if (event.button > 0) return;
      event.currentTarget.setPointerCapture?.(event.pointerId);
      clearQortinoPressTimers();
      qortinoPressRef.current = {
        at: Date.now(),
        lastMoveAt: 0,
        moved: false,
        tickling: false,
        x: event.clientX,
        y: event.clientY,
      };
      // Held still this long: the tickle begins.
      qortinoTickleTimerRef.current = window.setTimeout(() => {
        qortinoTickleTimerRef.current = null;
        const press = qortinoPressRef.current;
        if (!press || press.moved) return;
        press.tickling = true;
        setIsQortinoTickled(true);
        giggleQortino();
      }, QORTINO_TAP_MAX_MS);
    },
    [giggleQortino]
  );

  const handleQortinoPointerMove = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const press = qortinoPressRef.current;
      if (!press || press.moved) return;
      // Being tickled: the finger may go wherever it likes, and rubbing
      // makes him laugh sooner.
      if (press.tickling) {
        const now = Date.now();
        press.lastMoveAt = now;
        const [low, high] = QORTINO_GIGGLE_RUBBED_MS;
        if (qortinoNextGiggleAtRef.current - now > high) {
          if (qortinoGiggleTimerRef.current != null) {
            window.clearTimeout(qortinoGiggleTimerRef.current);
          }
          const delay = low + Math.random() * (high - low);
          qortinoNextGiggleAtRef.current = now + delay;
          qortinoGiggleTimerRef.current = window.setTimeout(
            giggleQortino,
            delay
          );
        }
        return;
      }
      const travel = Math.hypot(
        event.clientX - press.x,
        event.clientY - press.y
      );
      if (travel <= QORTINO_TAP_SLOP_PX) return;
      // Moved on before the tickle began: a swipe to the next screen or a
      // scroll of Home, which carries on as if Qortino were not there.
      endQortinoPress();
      event.currentTarget.releasePointerCapture?.(event.pointerId);
    },
    [endQortinoPress, giggleQortino]
  );

  // Lifted: a tap gets a wink, and opens Qortino AI (in the desktop app);
  // after a tickle he answers it, in the bubble his giggles were in, and
  // hops, happy.
  const handleQortinoPointerRelease = useCallback(() => {
    const press = qortinoPressRef.current;
    endQortinoPress();
    if (!press || press.moved) return;
    if (!press.tickling) {
      flashQortinoEyes('wink', 750);
      if (!qortinoAiPossible) return;
      setQortinoAgentParked(false);
      setQortinoAgentOpen(true);
      return;
    }
    sayQortinoQuipRef.current(
      pickTickleQuip({
        heldMs: Date.now() - press.at,
        recent: readRecentQortinoQuips(),
      }),
      { keepBubble: true }
    );
    setQortinoHopKey((key) => key + 1);
    flashQortinoEyes('happy', 1_600);
  }, [
    endQortinoPress,
    flashQortinoEyes,
    qortinoAiPossible,
    setQortinoAgentOpen,
    setQortinoAgentParked,
  ]);

  const showQortinoDonationOverlay = useCallback(
    ({
      durationMs,
      message,
      mood,
      statusLabel,
    }: {
      durationMs: number;
      message: string;
    }) => {
      if (qortinoDonationOverlayTimeoutRef.current != null) {
        window.clearTimeout(qortinoDonationOverlayTimeoutRef.current);
      }
      setQortinoDonationOverlayState({
        message,
        nonce: Date.now(),
      });
      qortinoDonationOverlayTimeoutRef.current = window.setTimeout(() => {
        setQortinoDonationOverlayState(null);
        qortinoDonationOverlayTimeoutRef.current = null;
      }, durationMs);
    },
    []
  );

  const handleQortinoDonationDragOver = useCallback(
    (event: ReactDragEvent<HTMLDivElement>) => {
      if (!event.dataTransfer.types.includes(QORTINO_DONATION_DRAG_TYPE)) {
        return;
      }
      event.preventDefault();
      event.dataTransfer.dropEffect = 'move';
    },
    []
  );

  const handleQortinoDonationDrop = useCallback(
    (event: ReactDragEvent<HTMLDivElement>) => {
      if (!event.dataTransfer.types.includes(QORTINO_DONATION_DRAG_TYPE)) {
        return;
      }
      event.preventDefault();
      executeEvent('openPaymentInternal', {
        name: QORTINO_DONATION_PREFILL_NAME,
      });
      showQortinoDonationOverlay({
        durationMs: QORTINO_DONATION_OVERLAY_DURATION_MS,
        message: QORTINO_DONATION_BUBBLE_MESSAGE,
      });
    },
    [showQortinoDonationOverlay]
  );

  useEffect(
    () => () => {
      if (qortinoGratefulTimeoutRef.current != null) {
        window.clearTimeout(qortinoGratefulTimeoutRef.current);
      }
      if (qortinoDonationOverlayTimeoutRef.current != null) {
        window.clearTimeout(qortinoDonationOverlayTimeoutRef.current);
      }
    },
    []
  );

  useEffect(() => {
    const handleQortinoDonationCompleted = (event: Event) => {
      const recipient =
        (
          event as CustomEvent<{
            recipient?: string;
          }>
        )?.detail?.recipient ?? '';

      if (
        recipient.trim().toLowerCase() !==
        QORTINO_DONATION_PREFILL_NAME.toLowerCase()
      ) {
        return;
      }

      if (qortinoGratefulTimeoutRef.current != null) {
        window.clearTimeout(qortinoGratefulTimeoutRef.current);
      }

      setQortinoGratefulState({
        message: QORTINO_DONATION_THANK_YOU_MESSAGE,
        nonce: Date.now(),
      });

      qortinoGratefulTimeoutRef.current = window.setTimeout(() => {
        setQortinoGratefulState(null);
        qortinoGratefulTimeoutRef.current = null;
      }, QORTINO_DONATION_GRATEFUL_DURATION_MS);
    };

    subscribeToEvent(
      QORTINO_DONATION_COMPLETED_EVENT,
      handleQortinoDonationCompleted
    );

    return () => {
      unsubscribeFromEvent(
        QORTINO_DONATION_COMPLETED_EVENT,
        handleQortinoDonationCompleted
      );
    };
  }, []);

  useEffect(() => {
    if (userAddress == null) {
      setDismissed(null);
      setAvatarStepCompleted(false);
      setQortsAcquiredAcknowledged(false);
      setShowRegisterNameDelayHint(false);
      setShowOnboardingCompletionConfetti(false);
      avatarCompletionAfterPanelCloseRef.current = false;
      return;
    }

    setDismissed(
      localStorage.getItem(`${LS_KEY}_${userAddress}`) === 'completed'
    );
    setAvatarStepCompleted(false);
    setQortsAcquiredAcknowledged(false);
    setShowRegisterNameDelayHint(false);
    setShowOnboardingCompletionConfetti(false);
    avatarCompletionAfterPanelCloseRef.current = false;
  }, [userAddress]);

  useEffect(() => {
    let active = true;
    setWorkspaceState(loadWorkspaceStateFromFallbackStorage(userAddress));
    setWorkspaceHydrated(false);

    void loadWorkspaceState(userAddress).then((nextState) => {
      if (!active) return;
      setWorkspaceState(nextState);
      setWorkspaceHydrated(true);
    });

    return () => {
      active = false;
    };
  }, [userAddress]);

  useEffect(() => {
    if (!workspaceHydrated) return;
    void persistWorkspaceState(workspaceState, userAddress);
  }, [userAddress, workspaceHydrated, workspaceState]);

  // A copy of the Workspace taken off Home: what it held goes with it, and
  // the music stops if the player was in it.
  const workspaceKeysSignature = workspaces
    ?.map((place) => place.key)
    .join('\n');
  useEffect(() => {
    if (!workspaceHydrated || workspaceKeysSignature === undefined) return;
    setWorkspaceState((current) =>
      withoutWorkspaceWindowsGone(current, workspaceKeysSignature)
    );
  }, [workspaceHydrated, workspaceKeysSignature]);

  // The player gone (its copy taken off Home too): picked again later, a
  // video doesn't start by itself.
  useEffect(() => {
    if (!isMusicOn) setVideoAutoPlay(false);
  }, [isMusicOn]);

  useEffect(() => {
    emitSharedEarbumpActivity(isMusicOn && workspaceState.musicPlaying);
  }, [isMusicOn, workspaceState.musicPlaying]);

  useEffect(() => {
    if (!selectedTrackSnapshot?.id) {
      return;
    }

    setSharedEarbumpTrackSnapshot(selectedTrackSnapshot);
  }, [selectedTrackSnapshot]);

  const checkAvatar = useCallback(async () => {
    if (!name) return;

    try {
      setCheckingAvatar(true);
      const url = `${getBaseApiReact()}${getArbitraryEndpointReact()}?mode=ALL&service=${AVATAR_SERVICE}&identifier=${AVATAR_IDENTIFIER}&limit=1&name=${name}&includemetadata=false&prefix=true`;
      const response = await fetch(url);
      const data = await response.json();
      setHasAvatar(Array.isArray(data) && data.length > 0);
    } catch {
      setHasAvatar(false);
    } finally {
      setCheckingAvatar(false);
    }
  }, [name]);

  useEffect(() => {
    void checkAvatar();
  }, [checkAvatar]);

  useEffect(() => {
    if (dismissed !== false || !userAddress) return;

    if (hasRequiredQortinoOnboardingBalance(balance)) return;

    const url = `${getBaseApiReact()}/transactions/payments/between?recipientAddress=${encodeURIComponent(userAddress)}&confirmationStatus=CONFIRMED&limit=20`;
    let cancelled = false;

    fetch(url)
      .then((res) => res.json())
      .then((data: Array<{ amount?: string }>) => {
        if (cancelled || !Array.isArray(data)) return;
        const total = data.reduce(
          (sum, tx) => sum + (parseFloat(tx?.amount ?? '0') || 0),
          0
        );
        setPaymentsFallbackTotal(total);
      })
      .catch(() => {
        if (!cancelled) setPaymentsFallbackTotal(0);
      });

    return () => {
      cancelled = true;
    };
  }, [balance, dismissed, userAddress]);

  const realHasQorts = hasRequiredQortinoOnboardingBalance(
    balance,
    paymentsFallbackTotal
  );
  const hasQorts = realHasQorts;
  const hasName = Boolean(name);
  const hasPendingRegisterName =
    (txList?.some((tx) => tx?.type === 'register-name' && !tx?.done) ??
      false) &&
    !hasName;
  const resolvedHasAvatar = hasAvatar || avatarStepCompleted;
  const hasCompletionChecksPending = checkingAvatar;

  useEffect(() => {
    if (
      !hasCompletionChecksPending &&
      hasQorts &&
      hasName &&
      resolvedHasAvatar &&
      dismissed === false &&
      userAddress
    ) {
      localStorage.setItem(`${LS_KEY}_${userAddress}`, 'completed');
      onboardingJustCompletedRef.current = true;
      setDismissed(true);
      applyWorkspaceState((current) => ({
        ...current,
        onboardingCelebrationSeen: true,
      }));
      onGettingStartedComplete?.();
    }
  }, [
    applyWorkspaceState,
    dismissed,
    hasCompletionChecksPending,
    hasName,
    hasQorts,
    onGettingStartedComplete,
    pushReaction,
    resolvedHasAvatar,
    userAddress,
  ]);

  const isWorkspaceFreshlyUnlocked =
    showOnboardingCompletionConfetti && Boolean(postOnboardingMessage);

  const hotkeyActions = useMemo<Record<HotkeyActionId, HotkeyActionDefinition>>(
    () => ({
      earbump: {
        description: qw('hotkeys_launch_description', 'Launch {{appName}}', {
          appName: 'Ear-Bump',
        }),
        icon: LibraryMusicRoundedIcon,
        id: 'earbump',
        label: 'Ear-Bump',
        run: () => openApp('Ear-Bump'),
      },
      'q-blog': {
        description: qw('hotkeys_launch_description', 'Launch {{appName}}', {
          appName: 'Q-Blog',
        }),
        icon: EditRoundedIcon,
        id: 'q-blog',
        label: 'Q-Blog',
        run: () => openApp('Q-Blog'),
      },
      'q-mail': {
        description: qw('hotkeys_launch_description', 'Launch {{appName}}', {
          appName: 'Q-Mail',
        }),
        icon: MailOutlineRoundedIcon,
        id: 'q-mail',
        label: 'Q-Mail',
        run: () => openApp('q-mail'),
      },
      'q-trade': {
        description: qw('hotkeys_launch_description', 'Launch {{appName}}', {
          appName: 'Q-Trade',
        }),
        icon: ShoppingBagRoundedIcon,
        id: 'q-trade',
        label: 'Q-Trade',
        run: () => openApp('Q-Trade'),
      },
      'q-mintership': {
        description: qw('hotkeys_launch_description', 'Launch {{appName}}', {
          appName: 'Q-Mintership',
        }),
        icon: SpaRoundedIcon,
        id: 'q-mintership',
        label: 'Q-Mintership',
        run: () => openApp('q-mintership'),
      },
      'q-tube': {
        description: qw('hotkeys_launch_description', 'Launch {{appName}}', {
          appName: 'Q-Tube',
        }),
        icon: VideoLibraryRoundedIcon,
        id: 'q-tube',
        label: 'Q-Tube',
        run: () => openApp('Q-Tube'),
      },
      torq: {
        description: qw('hotkeys_launch_description', 'Launch {{appName}}', {
          appName: 'Torq',
        }),
        icon: ForumRoundedIcon,
        id: 'torq',
        label: 'Torq',
        run: () => openApp('Torq'),
      },
    }),
    [openApp, qw]
  );

  const hotkeyCatalog = useMemo(
    () =>
      availableHotkeyApps.length > 0
        ? availableHotkeyApps
        : (Object.keys(hotkeyActions) as HotkeyActionId[]).map((id) => ({
            appName: hotkeyActions[id].label,
            description: hotkeyActions[id].description,
            label: hotkeyActions[id].label,
            service: 'APP' as const,
          })),
    [availableHotkeyApps.length, availableHotkeyApps, hotkeyActions]
  );

  const loadHotkeyApps = useCallback(async () => {
    if (isHotkeyAppsLoading) {
      return;
    }

    setIsHotkeyAppsLoading(true);
    setHotkeyAppsError(null);

    try {
      const urls = [
        `${getBaseApiReact()}/arbitrary/resources/search?service=APP&mode=ALL&default=true&limit=0&includestatus=true&includemetadata=true`,
        `${getBaseApiReact()}/arbitrary/resources/search?service=WEBSITE&mode=ALL&default=true&limit=0&includestatus=true&includemetadata=true`,
      ];
      const responses = await Promise.all(
        urls.map((url) =>
          fetch(url, {
            headers: {
              'Content-Type': 'application/json',
            },
            method: 'GET',
          })
        )
      );

      if (responses.some((response) => !response.ok)) {
        throw new Error('Unable to load Q-Apps.');
      }

      const responseData = (
        await Promise.all(responses.map((response) => response.json()))
      ).flat() as QAppResourceRecord[];
      const nextCatalog = Array.from(
        new Map(
          namesOwnResources(responseData)
            .map((resource) => {
              const appName =
                typeof resource?.name === 'string' ? resource.name.trim() : '';
              const service =
                resource?.service === 'WEBSITE' ? 'WEBSITE' : 'APP';
              if (!appName) {
                return null;
              }

              const label =
                typeof resource.metadata?.title === 'string' &&
                resource.metadata.title.trim().length > 0
                  ? resource.metadata.title.trim()
                  : appName;
              const description =
                typeof resource.metadata?.description === 'string'
                  ? resource.metadata.description.trim()
                  : '';

              return [
                `${service.toLowerCase()}::${appName.toLowerCase()}`,
                {
                  appName,
                  description,
                  label,
                  service,
                } satisfies HotkeyAppDefinition,
              ] as const;
            })
            .filter(
              (item): item is readonly [string, HotkeyAppDefinition] =>
                item != null
            )
        ).values()
      ).sort((left, right) =>
        left.label.localeCompare(right.label, undefined, {
          sensitivity: 'base',
        })
      );

      setAvailableHotkeyApps(nextCatalog);
    } catch (error) {
      console.error(error);
      setHotkeyAppsError(
        qw('error_hotkey_catalog', 'Unable to load Q-Apps right now.')
      );
    } finally {
      setIsHotkeyAppsLoading(false);
    }
  }, [isHotkeyAppsLoading, qw]);

  useEffect(() => {
    if (
      !hasHotkeysWorkspace &&
      !openHotkeyPickerDialog &&
      availableHotkeyApps.length > 0
    ) {
      return;
    }

    if (
      (hasHotkeysWorkspace || openHotkeyPickerDialog) &&
      availableHotkeyApps.length === 0 &&
      !isHotkeyAppsLoading
    ) {
      void loadHotkeyApps();
    }
  }, [
    availableHotkeyApps.length,
    hasHotkeysWorkspace,
    isHotkeyAppsLoading,
    loadHotkeyApps,
    openHotkeyPickerDialog,
  ]);

  const hotkeyAppsByName = useMemo(() => {
    const nextMap = new Map<string, HotkeyAppDefinition>();
    availableHotkeyApps.forEach((app) => {
      nextMap.set(
        `${app.service.toLowerCase()}${HOTKEY_SLOT_VALUE_SEPARATOR}${app.appName.toLowerCase()}`,
        app
      );
      if (!nextMap.has(app.appName.toLowerCase())) {
        nextMap.set(app.appName.toLowerCase(), app);
      }
    });
    return nextMap;
  }, [availableHotkeyApps]);

  const resolveHotkeyApp = useCallback(
    (slotValue: string): HotkeyAppDefinition => {
      const parsedSlot = parseHotkeySlotValue(slotValue);
      const knownApp =
        hotkeyAppsByName.get(
          `${parsedSlot.service.toLowerCase()}${HOTKEY_SLOT_VALUE_SEPARATOR}${parsedSlot.appName.toLowerCase()}`
        ) ?? hotkeyAppsByName.get(parsedSlot.appName.toLowerCase());

      if (knownApp) {
        return knownApp;
      }

      return {
        appName: parsedSlot.appName,
        description: qw('hotkeys_fallback_launch', 'Launch Q-App'),
        label: formatHotkeyAppLabel(parsedSlot.appName),
        service: parsedSlot.service,
      };
    },
    [hotkeyAppsByName, qw]
  );

  const steps = useMemo(
    () => [
      {
        accent: '#92B8FF',
        actionLabel: t('group:home.get_six_qorts_way3_action', 'Open Q-Trade'),
        ctaLabel: t('group:home.get_six_qorts', 'Get 2 QORT'),
        done: hasQorts,
        helper: t(
          'group:home.get_qorts_workspace_hint',
          'Unlock your first 2 QORT to activate the rest of the setup.'
        ),
        icon: ShoppingBagRoundedIcon,
        key: 'get_six_qorts' as const,
        label: t('group:home.get_six_qorts', 'Get 2 QORT'),
        onAction: () => setOpenQortsDialog(true),
      },
      {
        accent: '#8DBEFF',
        actionLabel: t('group:home.open', 'Open'),
        ctaLabel: t('group:home.register_name', 'Register your name'),
        done: hasName,
        helper: t(
          'group:home.register_name_workspace_hint',
          'A registered name turns this account into a recognizable identity.'
        ),
        icon: DriveFileRenameOutlineRoundedIcon,
        key: 'register_name' as const,
        label: hasPendingRegisterName
          ? t('group:home.confirming', 'Confirming')
          : t('group:home.register_name', 'Register your name'),
        loading: hasPendingRegisterName,
        onAction: () => executeEvent('openRegisterName', {}),
      },
      {
        accent: '#8DBEFF',
        actionLabel: t('group:home.open', 'Open'),
        ctaLabel: t('group:home.load_avatar', 'Load your avatar'),
        done: resolvedHasAvatar,
        helper: t(
          'group:home.load_avatar_workspace_hint',
          'Give the dashboard a face so the whole space starts to feel like yours.'
        ),
        icon: UploadRoundedIcon,
        key: 'load_avatar' as const,
        label: t('group:home.load_avatar', 'Load your avatar'),
        loading: checkingAvatar,
        onAction: () => executeEvent('openAvatarUpload', {}),
      },
    ],
    [
      checkingAvatar,
      hasName,
      hasPendingRegisterName,
      hasQorts,
      resolvedHasAvatar,
      t,
    ]
  );

  const completedCount = useMemo(
    () => steps.filter((step) => step.done).length,
    [steps]
  );
  const currentProgressStep = useMemo(
    () => Math.min(completedCount + 1, steps.length),
    [completedCount, steps.length]
  );
  const isOnboardingVisible = dismissed === false;
  useLayoutEffect(() => {
    onGettingStartedShownChange?.(isOnboardingVisible);
  }, [isOnboardingVisible, onGettingStartedShownChange]);
  const isQortsAcquiredAwaitingNext =
    isOnboardingVisible &&
    hasQorts &&
    !hasName &&
    !hasPendingRegisterName &&
    !qortsAcquiredAcknowledged;
  const currentProgressStepDisplay = isQortsAcquiredAwaitingNext
    ? 1
    : currentProgressStep;
  const baseCurrentStep =
    steps.find((step) => !step.done) ?? steps[steps.length - 1];
  const currentStep = isQortsAcquiredAwaitingNext
    ? {
        ...steps[0],
        ctaLabel: t('group:home.next', 'Next'),
        done: true,
        helper: t(
          'group:home.qorts_acquired_hint',
          'The hardest part is over. Press Next when you are ready to register your name.'
        ),
        label: t('group:home.qorts_acquired', 'QORT acquired'),
        loading: false,
      }
    : baseCurrentStep;
  const CurrentStepIcon = currentStep.icon;

  useEffect(() => {
    onboardingBubbleLockRef.current = isOnboardingVisible;
  }, [isOnboardingVisible]);

  useEffect(() => {
    onboardingBubbleHoldRef.current =
      onboardingTransitionMessage != null || postOnboardingMessage != null;
  }, [onboardingTransitionMessage, postOnboardingMessage]);

  useEffect(() => {
    if (!isOnboardingVisible) {
      previousOnboardingStepRef.current = null;
      return;
    }

    const previousStepKey = previousOnboardingStepRef.current;
    previousOnboardingStepRef.current = currentStep.key;

    if (previousStepKey == null || previousStepKey === currentStep.key) {
      return;
    }

    const nextRecognitionMessage =
      previousStepKey === 'get_six_qorts' && currentStep.key === 'register_name'
        ? t(
            'group:home.onboarding_transition_hard_part_done',
            'Nice work. The hardest part is done.'
          )
        : previousStepKey === 'register_name' &&
            currentStep.key === 'load_avatar'
          ? t(
              'group:home.onboarding_transition_one_more',
              'Great. One more to go.'
            )
          : null;

    if (!nextRecognitionMessage) {
      setOnboardingTransitionMessage(null);
      return;
    }

    if (onboardingMessageTimeoutRef.current) {
      window.clearTimeout(onboardingMessageTimeoutRef.current);
      onboardingMessageTimeoutRef.current = null;
    }

    setOnboardingTransitionMessage(nextRecognitionMessage);
    onboardingMessageTimeoutRef.current = window.setTimeout(() => {
      onboardingMessageTimeoutRef.current = null;
      setOnboardingTransitionMessage(null);
    }, ONBOARDING_RECOGNITION_DURATION_MS);
  }, [currentStep.key, isOnboardingVisible, t]);

  useEffect(() => {
    if (
      !isOnboardingVisible ||
      currentStep.key !== 'register_name' ||
      !hasPendingRegisterName
    ) {
      setShowRegisterNameDelayHint(false);
      return;
    }

    setShowRegisterNameDelayHint(false);
    const hintTimer = window.setTimeout(() => {
      setShowRegisterNameDelayHint(true);
    }, 5000);

    return () => {
      window.clearTimeout(hintTimer);
    };
  }, [currentStep.key, hasPendingRegisterName, isOnboardingVisible]);

  useEffect(() => {
    const handleAvatarUploaded = () => {
      if (isOnboardingVisible && currentStep.key === 'load_avatar') {
        avatarCompletionAfterPanelCloseRef.current = true;
        return;
      }

      setHasAvatar(true);
      void checkAvatar();
    };

    const handleAvatarUploadClosed = () => {
      if (!avatarCompletionAfterPanelCloseRef.current) {
        return;
      }

      avatarCompletionAfterPanelCloseRef.current = false;
      setAvatarStepCompleted(true);
      setHasAvatar(true);
      void checkAvatar();
    };

    subscribeToEvent('avatarUploaded', handleAvatarUploaded);
    subscribeToEvent('avatarUploadClosed', handleAvatarUploadClosed);

    return () => {
      unsubscribeFromEvent('avatarUploaded', handleAvatarUploaded);
      unsubscribeFromEvent('avatarUploadClosed', handleAvatarUploadClosed);
    };
  }, [checkAvatar, currentStep.key, isOnboardingVisible]);

  useEffect(() => {
    const wasOnboardingVisible = wasOnboardingVisibleRef.current;
    wasOnboardingVisibleRef.current = isOnboardingVisible;

    if (!wasOnboardingVisible && isOnboardingVisible) {
      onboardingJustCompletedRef.current = false;
      setPostOnboardingMessage(null);
      setOnboardingTransitionMessage(null);
      return;
    }

    if (!wasOnboardingVisible || isOnboardingVisible) {
      return;
    }

    if (!onboardingJustCompletedRef.current) {
      return;
    }

    onboardingJustCompletedRef.current = false;

    if (reactionTimeoutRef.current) {
      window.clearTimeout(reactionTimeoutRef.current);
      reactionTimeoutRef.current = null;
    }

    if (onboardingMessageTimeoutRef.current) {
      window.clearTimeout(onboardingMessageTimeoutRef.current);
    }

    setEphemeralReaction(null);
    setOnboardingTransitionMessage(null);
    setPostOnboardingMessage(
      t(
        'group:home.post_onboarding_workspace_ready',
        'All set. You can start building your workspace now.'
      )
    );
    setShowOnboardingCompletionConfetti(true);

    if (onboardingConfettiTimeoutRef.current) {
      window.clearTimeout(onboardingConfettiTimeoutRef.current);
    }

    onboardingConfettiTimeoutRef.current = window.setTimeout(() => {
      onboardingConfettiTimeoutRef.current = null;
      setShowOnboardingCompletionConfetti(false);
    }, 4200);
  }, [isOnboardingVisible, t]);

  // The "all set" message stays until a Workspace has something in it. A
  // Workspace can be filled during Getting started too: then the message
  // goes with the confetti.
  const hasFilledWorkspace = hasHotkeysWorkspace || isMusicOn;
  useEffect(() => {
    if (
      !hasFilledWorkspace ||
      postOnboardingMessage == null ||
      showOnboardingCompletionConfetti
    ) {
      return;
    }

    setPostOnboardingMessage(null);
  }, [
    hasFilledWorkspace,
    postOnboardingMessage,
    showOnboardingCompletionConfetti,
  ]);

  const musicSearchQuery = workspaceState.musicQuery.trim();
  const knownMusicTracksById = useMemo(() => {
    const nextMap = new Map<string, MusicTrack>();

    for (const track of earbumpDiscoveryTracks) {
      nextMap.set(track.id, track);
    }

    for (const track of earbumpSearchTracks) {
      nextMap.set(track.id, track);
    }

    if (selectedTrackSnapshot) {
      nextMap.set(selectedTrackSnapshot.id, selectedTrackSnapshot);
    }

    return nextMap;
  }, [earbumpDiscoveryTracks, earbumpSearchTracks, selectedTrackSnapshot]);

  const resolveMusicTrack = useCallback(
    (track: MusicTrack) => {
      const knownDuration = musicTrackDurations[track.id];

      if (!Number.isFinite(knownDuration) || knownDuration <= 0) {
        return track;
      }

      const durationLabel = formatPlaybackTime(knownDuration);
      return track.length === durationLabel
        ? track
        : {
            ...track,
            length: durationLabel,
          };
    },
    [musicTrackDurations]
  );

  useEffect(() => {
    if (!workspaceHydrated || !isMusicOn) {
      return undefined;
    }

    discoveryRequestRef.current?.abort();
    const controller = new AbortController();
    discoveryRequestRef.current = controller;
    setIsEarbumpDiscoveryLoading(true);

    void fetchEarbumpRecentTracks({
      limit: 12,
      signal: controller.signal,
    })
      .then((tracks) => {
        setEarbumpDiscoveryTracks(tracks);
        setEarbumpDiscoveryError(null);

        if (tracks.length === 0) {
          return;
        }

        setSelectedTrackSnapshot((current) => current ?? tracks[0]);

        applyWorkspaceState((current) =>
          current.selectedTrackId
            ? current
            : {
                ...current,
                selectedTrackId: tracks[0].id,
              }
        );
      })
      .catch((error: unknown) => {
        if (isAbortError(error)) {
          return;
        }

        console.error('Failed to load EarBump discovery tracks', error);
        setEarbumpDiscoveryTracks([]);
        setEarbumpDiscoveryError(
          qw('error_earbump_discovery', 'Unable to load EarBump right now.')
        );
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setIsEarbumpDiscoveryLoading(false);
        }
      });

    return () => {
      controller.abort();
      setIsEarbumpDiscoveryLoading(false);
    };
  }, [applyWorkspaceState, qw, workspaceHydrated, isMusicOn]);

  useEffect(() => {
    searchRequestRef.current?.abort();

    if (!isMusicOn || !musicSearchQuery) {
      setEarbumpSearchTracks([]);
      setEarbumpSearchError(null);
      setIsEarbumpSearchLoading(false);
      return undefined;
    }

    const controller = new AbortController();
    searchRequestRef.current = controller;
    const timeoutId = window.setTimeout(() => {
      setIsEarbumpSearchLoading(true);

      void searchEarbumpTracks(musicSearchQuery, {
        limit: 8,
        signal: controller.signal,
      })
        .then((tracks) => {
          setEarbumpSearchTracks(tracks);
          setEarbumpSearchError(null);
        })
        .catch((error: unknown) => {
          if (isAbortError(error)) {
            return;
          }

          console.error('Failed to search EarBump tracks', error);
          setEarbumpSearchTracks([]);
          setEarbumpSearchError(
            qw('error_earbump_search', 'Unable to search EarBump right now.')
          );
        })
        .finally(() => {
          if (!controller.signal.aborted) {
            setIsEarbumpSearchLoading(false);
          }
        });
    }, 220);

    return () => {
      window.clearTimeout(timeoutId);
      controller.abort();
    };
  }, [musicSearchQuery, qw, isMusicOn]);

  useEffect(() => {
    if (!workspaceHydrated || !isMusicOn || !workspaceState.selectedTrackId) {
      return undefined;
    }

    const matchedTrack = knownMusicTracksById.get(
      workspaceState.selectedTrackId
    );
    if (matchedTrack) {
      setSelectedTrackSnapshot(matchedTrack);
      return undefined;
    }

    selectedTrackRequestRef.current?.abort();
    const controller = new AbortController();
    selectedTrackRequestRef.current = controller;

    void fetchEarbumpTrackById(workspaceState.selectedTrackId, {
      signal: controller.signal,
    })
      .then((track) => {
        if (track) {
          setSelectedTrackSnapshot(track);
        }
      })
      .catch((error: unknown) => {
        if (!isAbortError(error)) {
          console.error('Failed to restore selected EarBump track', error);
        }
      });

    return () => {
      controller.abort();
    };
  }, [
    knownMusicTracksById,
    workspaceHydrated,
    isMusicOn,
    workspaceState.selectedTrackId,
  ]);

  const selectedTrackCandidate = workspaceState.selectedTrackId
    ? (knownMusicTracksById.get(workspaceState.selectedTrackId) ??
      (selectedTrackSnapshot?.id === workspaceState.selectedTrackId
        ? selectedTrackSnapshot
        : null))
    : null;
  // A link the player was given: audio plays as the track, a video shows
  // in the player instead.
  const mediaLink = workspaceState.mediaLink;
  const linkTrack = useMemo(
    () =>
      mediaLink?.kind === 'audio'
        ? mediaLinkTrack({
            ...mediaLink,
            // A picture too big for the saved state comes from the session.
            thumbnail: linkPictures[mediaLink.link] ?? mediaLink.thumbnail,
          })
        : null,
    [linkPictures, mediaLink]
  );
  const activeTrackSource =
    linkTrack ??
    selectedTrackCandidate ??
    earbumpDiscoveryTracks[0] ??
    selectedTrackSnapshot ??
    null;
  const activeTrack = useMemo(
    () =>
      activeTrackSource
        ? resolveMusicTrack(activeTrackSource)
        : emptyMusicTrack,
    [activeTrackSource, emptyMusicTrack, resolveMusicTrack]
  );
  const activeTrackResourceKey = useMemo(
    () => buildTrackResourceKey(activeTrack),
    [activeTrack]
  );
  const activeTrackResource = useAtomValue(
    resourceKeySelector(activeTrackResourceKey)
  );
  const activeTrackResourceStatus =
    typeof activeTrackResource?.status?.status === 'string'
      ? activeTrackResource.status.status
      : null;
  const wasActiveTrackCancelledByMusicPlayer =
    activeTrackResource?.cancelledByScope === MUSIC_PLAYER_DOWNLOAD_SCOPE;
  const activeTrackPeerCount =
    typeof activeTrackResource?.status?.numberOfPeers === 'number'
      ? activeTrackResource.status.numberOfPeers
      : null;
  const activeTrackReadyPercent = getTrackReadyPercent(
    activeTrackResourceStatus,
    Number(activeTrackResource?.status?.percentLoaded ?? 0)
  );
  const activeTrackReadyState = getTrackReadyState(
    wasActiveTrackCancelledByMusicPlayer ? null : activeTrackResourceStatus,
    Boolean(activeTrack.id)
  );
  const activeTrackPlaybackUrl =
    activeTrackReadyState === 'ready' ? buildTrackPlaybackUrl(activeTrack) : '';
  const isTrackPreparing = activeTrackReadyState === 'downloading';
  const isTrackReady = activeTrackReadyState === 'ready';
  const isTrackLoadError = activeTrackReadyState === 'error';
  const isResolvingSelectedTrack =
    workspaceHydrated &&
    isMusicOn &&
    !linkTrack &&
    Boolean(workspaceState.selectedTrackId) &&
    activeTrack.id !== workspaceState.selectedTrackId;
  const activeTrackDurationSeconds = useMemo(() => {
    if (!activeTrack.id) return 0;

    const audio = audioRef.current;
    if (audio && Number.isFinite(audio.duration) && audio.duration > 0) {
      return audio.duration;
    }

    const storedDuration = musicTrackDurations[activeTrack.id];
    return Number.isFinite(storedDuration) && storedDuration > 0
      ? storedDuration
      : 0;
  }, [activeTrack.id, musicTrackDurations]);
  const hasTrackPlaybackMetadata = activeTrackDurationSeconds > 0;
  const isTrackPlayable = isTrackReady || hasTrackPlaybackMetadata;
  const isTrackPeerStarved =
    isTrackPreparing &&
    !hasTrackPlaybackMetadata &&
    activeTrackReadyPercent > 0 &&
    (activeTrackPeerCount ?? 0) === 0;
  const discoveryTracks = useMemo(
    () =>
      earbumpDiscoveryTracks
        .filter((track) => track.id !== activeTrack.id)
        .slice(0, 3)
        .map(resolveMusicTrack),
    [activeTrack.id, earbumpDiscoveryTracks, resolveMusicTrack]
  );
  const browserTracks = useMemo(() => {
    if (musicSearchQuery) {
      return earbumpSearchTracks.map(resolveMusicTrack);
    }

    return discoveryTracks;
  }, [
    discoveryTracks,
    earbumpSearchTracks,
    musicSearchQuery,
    resolveMusicTrack,
  ]);
  const playbackQueue = useMemo(() => {
    const sourceTracks = musicSearchQuery
      ? earbumpSearchTracks
      : earbumpDiscoveryTracks;
    const resolvedTracks = sourceTracks.map(resolveMusicTrack);

    if (!activeTrack.id) {
      return resolvedTracks;
    }

    return [
      activeTrack,
      ...resolvedTracks.filter((track) => track.id !== activeTrack.id),
    ];
  }, [
    activeTrack,
    earbumpDiscoveryTracks,
    earbumpSearchTracks,
    musicSearchQuery,
    resolveMusicTrack,
  ]);
  const isMusicBrowserLoading = musicSearchQuery
    ? isEarbumpSearchLoading
    : isEarbumpDiscoveryLoading;
  const musicBrowserError = musicSearchQuery
    ? earbumpSearchError
    : earbumpDiscoveryError;
  const musicLoadingHint = useMemo(() => {
    if (!activeTrack.id) return null;
    if (musicStreamError) return musicStreamError;
    if (isTrackLoadError) {
      return qw(
        'music_track_load_failed',
        'This track could not finish loading on your node.'
      );
    }
    if (hasTrackPlaybackMetadata) return null;
    if (!isTrackPreparing || isTrackPlayable) return null;

    if (isTrackPeerStarved) {
      return qw('music_no_peers_data', 'No peers for remaining data');
    }

    const roundedPercent = Math.round(activeTrackReadyPercent);
    const peerCount = activeTrackPeerCount ?? 0;

    if (activeTrackReadyPercent > 0) {
      if (peerCount > 0) {
        return peerCount === 1
          ? qw(
              'music_preparing_peers_one',
              'Preparing on your node... {{percent}}% ({{count}} peer)',
              {
                percent: roundedPercent,
                count: peerCount,
              }
            )
          : qw(
              'music_preparing_peers_other',
              'Preparing on your node... {{percent}}% ({{count}} peers)',
              {
                percent: roundedPercent,
                count: peerCount,
              }
            );
      }

      return qw(
        'music_preparing_percent_only',
        'Preparing on your node... {{percent}}%',
        {
          percent: roundedPercent,
        }
      );
    }

    if (activeTrackResourceStatus === 'SEARCHING') {
      return qw('music_searching_peers', 'Looking for peers...');
    }

    if (activeTrackResourceStatus === 'BUILDING') {
      return qw(
        'music_finalizing_track',
        'Finalizing the track on your node...'
      );
    }

    return qw('music_preparing_base', 'Preparing on your node...');
  }, [
    activeTrack.id,
    activeTrackPeerCount,
    activeTrackReadyPercent,
    activeTrackResource,
    activeTrackResourceStatus,
    hasTrackPlaybackMetadata,
    isTrackLoadError,
    isTrackPeerStarved,
    isTrackPreparing,
    isTrackPlayable,
    isTrackReady,
    musicStreamError,
    qw,
  ]);
  const musicStatusSlotMessage = useMemo(
    () =>
      musicLoadingHint ??
      (isEarbumpDiscoveryLoading
        ? qw('music_syncing_library', 'Syncing with EarBump library...')
        : earbumpDiscoveryError),
    [earbumpDiscoveryError, isEarbumpDiscoveryLoading, musicLoadingHint, qw]
  );

  useEffect(() => {
    const currentTrack =
      isMusicOn && activeTrack.id && activeTrack.name
        ? {
            id: activeTrack.id,
            name: activeTrack.name,
            service: trackService(activeTrack),
          }
        : null;
    const previousTrack = activeEarbumpDownloadRef.current;

    if (
      previousTrack &&
      (!currentTrack ||
        previousTrack.id !== currentTrack.id ||
        previousTrack.name !== currentTrack.name ||
        trackService(previousTrack) !== currentTrack.service)
    ) {
      cancelEarbumpTrackDownload(previousTrack);
    }

    activeEarbumpDownloadRef.current = currentTrack;
  }, [
    activeTrack,
    activeTrack.id,
    activeTrack.name,
    cancelEarbumpTrackDownload,
    isMusicOn,
  ]);

  useEffect(() => {
    if (!isMusicOn) {
      return;
    }

    if (!activeTrack.id || !activeTrack.name) {
      setMusicStreamError(null);
      return;
    }

    if (activeTrackReadyState === 'ready' || hasTrackPlaybackMetadata) {
      setMusicStreamError(null);
      return;
    }

    if (
      activeTrackReadyState === 'error' &&
      !wasActiveTrackCancelledByMusicPlayer
    ) {
      return;
    }

    void downloadResource({
      downloadScope: MUSIC_PLAYER_DOWNLOAD_SCOPE,
      identifier: activeTrack.id,
      name: activeTrack.name,
      service: trackService(activeTrack),
    });
  }, [
    activeTrack.id,
    activeTrack.name,
    activeTrackReadyState,
    downloadResource,
    hasTrackPlaybackMetadata,
    wasActiveTrackCancelledByMusicPlayer,
    isMusicOn,
  ]);

  useEffect(() => {
    if (!isTrackLoadError || !workspaceState.musicPlaying) {
      return;
    }

    applyWorkspaceState((current) =>
      current.musicPlaying
        ? {
            ...current,
            musicPlaying: false,
          }
        : current
    );
  }, [applyWorkspaceState, isTrackLoadError, workspaceState.musicPlaying]);

  useEffect(() => {
    const id = window.setTimeout(() => {
      setDebouncedHotkeySearchQuery(hotkeySearchQuery);
    }, HOTKEY_PICKER_SEARCH_DEBOUNCE_MS);
    return () => window.clearTimeout(id);
  }, [hotkeySearchQuery]);

  const filteredHotkeyCatalog = useMemo(() => {
    const normalized = debouncedHotkeySearchQuery.trim().toLowerCase();
    if (!normalized) return hotkeyCatalog;

    return hotkeyCatalog.filter((app) =>
      [app.appName, app.label, app.description].some((value) =>
        value.toLowerCase().includes(normalized)
      )
    );
  }, [hotkeyCatalog, debouncedHotkeySearchQuery]);

  const featuredHotkeyCatalog = useMemo(() => {
    const featuredOrder = new Map(
      CURATED_HOTKEY_APP_NAMES.map((appName, index) => [
        appName.toLowerCase(),
        index,
      ])
    );

    return filteredHotkeyCatalog
      .filter((app) => featuredOrder.has(app.appName.toLowerCase()))
      .sort(
        (left, right) =>
          (featuredOrder.get(left.appName.toLowerCase()) ?? 999) -
          (featuredOrder.get(right.appName.toLowerCase()) ?? 999)
      )
      .slice(0, HOTKEY_SLOT_COUNT);
  }, [filteredHotkeyCatalog]);

  const featuredHotkeyCatalogKeys = useMemo(
    () =>
      new Set(featuredHotkeyCatalog.map((app) => app.appName.toLowerCase())),
    [featuredHotkeyCatalog]
  );

  const libraryHotkeyCatalog = useMemo(
    () =>
      filteredHotkeyCatalog.filter(
        (app) => !featuredHotkeyCatalogKeys.has(app.appName.toLowerCase())
      ),
    [featuredHotkeyCatalogKeys, filteredHotkeyCatalog]
  );

  const hotkeyPickerRows = useMemo((): HotkeyPickerRow[] => {
    const rows: HotkeyPickerRow[] = [];
    if (featuredHotkeyCatalog.length > 0) {
      rows.push({ kind: 'heading' });
      featuredHotkeyCatalog.forEach((app) =>
        rows.push({ kind: 'app', app, curated: true })
      );
    }
    if (featuredHotkeyCatalog.length > 0 && libraryHotkeyCatalog.length > 0) {
      rows.push({ kind: 'divider' });
    }
    libraryHotkeyCatalog.forEach((app) =>
      rows.push({ kind: 'app', app, curated: false })
    );
    return rows;
  }, [featuredHotkeyCatalog, libraryHotkeyCatalog]);

  const isBayPickerOpen = openModulePickerDialog || openHotkeyPickerDialog;

  const qortinoMood = useMemo(() => {
    if (qortinoGratefulState) return 'grateful' as const;
    if (isBayPickerOpen) return 'guide' as const;
    if (isOnboardingVisible) return 'guide' as const;
    if (isWorkspaceFreshlyUnlocked) return 'celebrate' as const;
    if (isMusicOn && workspaceState.musicPlaying) {
      return 'music' as const;
    }
    if (hasHotkeysWorkspace) return 'hotkeys' as const;
    return 'empty' as const;
  }, [
    qortinoGratefulState,
    hasHotkeysWorkspace,
    isOnboardingVisible,
    isMusicOn,
    isWorkspaceFreshlyUnlocked,
    isBayPickerOpen,
    workspaceState.musicPlaying,
  ]);

  const persistentOnboardingMessage = useMemo(() => {
    if (!isOnboardingVisible) {
      return null;
    }

    if (isQortsAcquiredAwaitingNext) {
      return t(
        'group:home.onboarding_press_next_when_ready',
        'Nice work. The hardest part is done. Press Next when you are ready.'
      );
    }

    if (
      currentStep.key === 'register_name' &&
      hasPendingRegisterName &&
      showRegisterNameDelayHint
    ) {
      return t(
        'group:home.register_name_pending_hint',
        'Saving name on-chain. This can take a moment.'
      );
    }

    if (currentStep.key === 'get_six_qorts') {
      return t(
        'group:home.persistent_guide_get_qorts',
        "Let's start with 2 QORT. Pick any option above."
      );
    }

    if (currentStep.key === 'register_name') {
      return t(
        'group:home.persistent_guide_register_name',
        'Next, register your name.'
      );
    }

    return t(
      'group:home.persistent_guide_load_avatar',
      'Finally, add your avatar.'
    );
  }, [
    currentStep.key,
    hasPendingRegisterName,
    isOnboardingVisible,
    isQortsAcquiredAwaitingNext,
    showRegisterNameDelayHint,
    t,
  ]);
  const qortinoDisplayedMessage = truncateQortinoBubbleMessage(
    qortinoGratefulState?.message?.trim() ||
      postOnboardingMessage?.trim() ||
      onboardingTransitionMessage?.trim() ||
      persistentOnboardingMessage?.trim() ||
      ephemeralReaction?.trim() ||
      null
  );
  /*
    if (isOnboardingVisible) {
      if (currentStep.key === 'get_six_qorts') {
        return 'We start with 2 QORT. Pick any route above and IÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ll queue the next step.';
      }
      if (currentStep.key === 'register_name') {
        return 'Name next. That unlocks your identity across the hub.';
      }
      return 'One last move. Give your profile a face and this bay becomes yours.';
    }

    if (isWorkspaceFreshlyUnlocked) {
      return 'This bay is unlocked now. Choose the first module and I will start living around it.';
    }

    if (workspaceState.mode === 'hotkeys') {
      return 'Quick routes armed. Tap a tile and IÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ll keep pace.';
    }

    if (workspaceState.mode === 'music') {
      if (workspaceState.musicPlaying) {
        return `${activeTrack.title} is setting the tone. IÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ll keep the bay calm while it plays.`;
      }
      return 'Drop into music mode when you want a little company.';
    }

    return 'The bay is free now. Add a widget or a hotkey deck and IÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ll build around it.';
  }, [
    activeTrack.title,
    currentStep.key,
    ephemeralReaction,
    isOnboardingVisible,
    isWorkspaceFreshlyUnlocked,
    isBayPickerOpen,
    workspaceState.mode,
    workspaceState.musicPlaying,
  ]);
  */

  /** A Workspace's first slot without an app: where a new one goes. */
  const firstEmptyHotkeySlotOf = (key: string) =>
    Math.max(
      0,
      workspaceWindowOf(workspaceState, key).hotkeys.findIndex(
        (slot) => slot == null
      )
    );
  const pickerHotkeys = workspaceWindowOf(
    workspaceState,
    pickerWorkspaceKey
  ).hotkeys;
  // The player is in one Workspace at a time (its name, for the picker).
  const musicWorkspaceTitle =
    musicWorkspaceKey === null
      ? null
      : (workspaces?.find((place) => place.key === musicWorkspaceKey)?.title ??
        null);
  const qortinoIsTalking = Boolean(qortinoDisplayedMessage);
  const qortinoQuipsEnabled =
    qortinoAiPossible &&
    showQortino &&
    hasName &&
    resolvedHasAvatar &&
    !isOnboardingVisible;
  const resolveQortinoQuip = useCallback(
    (quip: QortinoQuip) =>
      String(t(`core:qortino_workspace.${quip.key}`, { name: name ?? '' })),
    [name, t]
  );
  const {
    quip: qortinoQuip,
    dismiss: dismissQortinoQuip,
    say: sayQortinoQuip,
  } = useQortinoQuips({
    aiReady: qortinoAiReady,
    blocked:
      Boolean(qortinoDisplayedMessage) ||
      qortinoComposerFocused ||
      Boolean(qortinoDonationOverlayState) ||
      qortinoSheetOpen ||
      isBayPickerOpen,
    enabled: qortinoQuipsEnabled,
    resolveText: resolveQortinoQuip,
    targetRef: qortinoStageRef,
  });
  sayQortinoQuipRef.current = sayQortinoQuip;
  // Jokes end in a wink, once the words are out.
  const qortinoQuipId = qortinoQuip?.id;
  const qortinoQuipWinks = qortinoQuip?.wink === true;
  const qortinoQuipTypingMs = qortinoQuip?.typingMs ?? 0;
  useEffect(() => {
    if (!qortinoQuipId || !qortinoQuipWinks) return;
    const timer = window.setTimeout(
      () => flashQortinoEyes('wink', 750),
      450 + qortinoQuipTypingMs
    );
    return () => window.clearTimeout(timer);
  }, [flashQortinoEyes, qortinoQuipId, qortinoQuipTypingMs, qortinoQuipWinks]);
  const showQortinoComposer =
    qortinoAiPossible && qortinoAiReady && showQortino && !isOnboardingVisible;
  const handleQortinoQuipTap = useCallback(() => {
    dismissQortinoQuip();
    setQortinoAgentParked(false);
    setQortinoAgentOpen(true);
  }, [dismissQortinoQuip, setQortinoAgentOpen, setQortinoAgentParked]);
  const handleQortinoAsk = useCallback(
    (question: string) => {
      setQortinoComposerFocused(false);
      setQortinoHopKey((key) => key + 1);
      flashQortinoEyes('happy', 1_400);
      const account = () =>
        jotaiStore.get(rawWalletAtom)?.address0 ||
        jotaiStore.get(userInfoAtom)?.address;
      const asker = account();
      // A moment to see him hop before his window opens.
      window.setTimeout(() => {
        // Signed out meanwhile: the question is not left for the next
        // account, and the model loaded for it is let go.
        if (!asker || account() !== asker) {
          releaseQortinoAfterHomeDraft();
          return;
        }
        askQortino(question);
      }, 380);
    },
    [flashQortinoEyes, jotaiStore]
  );
  // Late at night, with nothing to do, Qortino dozes off. The hour is looked
  // at every minute (isQortinoNight), and a tickle wakes him fully.
  const qortinoSleepy =
    hasName &&
    resolvedHasAvatar &&
    !isOnboardingVisible &&
    isQortinoNight &&
    !qortinoIsTalking &&
    !isQortinoTickled &&
    !qortinoQuip &&
    !qortinoComposerFocused &&
    (qortinoMood === 'empty' || qortinoMood === 'hotkeys');
  const qortinoBodyStageScale = Math.max(1, qortinoLookDebug.bodyScale);
  const qortinoBodyStageWidthScale = Math.max(
    1,
    qortinoLookDebug.bodyScale * qortinoLookDebug.bodyWidthScale
  );
  const qortinoAntennaStageBump = Math.max(
    0,
    (qortinoLookDebug.antennaScale * qortinoLookDebug.antennaLength - 1) * 22
  );
  const qortinoMascotStageWidth = Math.round(
    QORTINO_MASCOT_SIZE * qortinoBodyStageWidthScale +
      QORTINO_MASCOT_STAGE_PADDING_X
  );
  const qortinoMascotStageHeight = Math.round(
    QORTINO_MASCOT_SIZE * qortinoBodyStageScale +
      QORTINO_MASCOT_STAGE_PADDING_Y +
      qortinoAntennaStageBump
  );
  const handleCycleTrack = useCallback(
    (direction: 'next' | 'previous') => {
      // An EarBump playlist or artist link plays its own songs in turn.
      const linkStep = stepQortinoMediaItem(
        workspaceState.mediaLink,
        direction
      );
      if (linkStep) {
        setMusicStreamError(null);
        applyWorkspaceState((current) => ({
          ...current,
          mediaLink: linkStep,
          musicPlaying: true,
        }));
        pushReaction({ kind: 'track_rotation', title: linkStep.title });
        return;
      }
      if (playbackQueue.length === 0) {
        return;
      }

      const activeIndex = playbackQueue.findIndex(
        (track) => track.id === workspaceState.selectedTrackId
      );
      const currentIndex = activeIndex >= 0 ? activeIndex : 0;
      const stepFrom = (index: number) =>
        direction === 'next'
          ? (index + 1) % playbackQueue.length
          : (index - 1 + playbackQueue.length) % playbackQueue.length;
      let nextIndex = stepFrom(currentIndex);
      // A link's own song isn't one of EarBump's tracks to go to.
      if (linkTrack && playbackQueue[nextIndex]?.id === linkTrack.id) {
        nextIndex = stepFrom(nextIndex);
      }
      const nextTrack = playbackQueue[nextIndex];

      if (!nextTrack || nextTrack.id === linkTrack?.id) {
        return;
      }

      setMusicStreamError(null);
      setSelectedTrackSnapshot(nextTrack);
      applyWorkspaceState((current) => ({
        ...current,
        // The next track is EarBump's: the link's done.
        mediaLink: undefined,
        musicPlaying: true,
        selectedTrackId: nextTrack.id,
      }));
      pushReaction({ kind: 'track_rotation', title: nextTrack.title });
    },
    [
      applyWorkspaceState,
      linkTrack,
      playbackQueue,
      pushReaction,
      workspaceState.mediaLink,
      workspaceState.selectedTrackId,
    ]
  );

  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) {
      return undefined;
    }

    const handleLoadedMetadata = () => {
      if (
        !activeTrack.id ||
        !Number.isFinite(audio.duration) ||
        audio.duration <= 0
      ) {
        return;
      }

      setMusicStreamError(null);

      setMusicTrackDurations((current) => {
        if (current[activeTrack.id] === audio.duration) {
          return current;
        }

        return {
          ...current,
          [activeTrack.id]: audio.duration,
        };
      });
    };

    const handleEnded = () => {
      if (workspaceState.repeatMode === 'one') {
        audio.currentTime = 0;
        void audio.play().catch((error) => {
          console.error('Failed to replay EarBump track', error);
          applyWorkspaceState((current) => ({
            ...current,
            musicPlaying: false,
          }));
        });
        return;
      }

      handleCycleTrack('next');
    };

    const handleCanPlay = () => {
      setMusicStreamError(null);
    };

    const handleError = () => {
      console.error('Failed to stream EarBump audio track', activeTrack);
      setMusicStreamError(
        qw('music_playback_stalled', 'Playback stalled. Press play to retry.')
      );
      audio.pause();
      audio.removeAttribute('src');
      audio.load();
      applyWorkspaceState((current) => ({
        ...current,
        musicPlaying: false,
      }));
    };

    const handleStalled = () => {
      if (!activeTrack.id || !isMusicOn) {
        return;
      }

      setMusicStreamError(
        qw('music_stream_stalled', 'Track stalled. Rebuilding the stream...')
      );
      void downloadResource({
        downloadScope: MUSIC_PLAYER_DOWNLOAD_SCOPE,
        identifier: activeTrack.id,
        name: activeTrack.name,
        service: trackService(activeTrack),
      });
    };

    audio.addEventListener('loadedmetadata', handleLoadedMetadata);
    audio.addEventListener('canplay', handleCanPlay);
    audio.addEventListener('ended', handleEnded);
    audio.addEventListener('error', handleError);
    audio.addEventListener('stalled', handleStalled);
    handleLoadedMetadata();

    return () => {
      audio.removeEventListener('loadedmetadata', handleLoadedMetadata);
      audio.removeEventListener('canplay', handleCanPlay);
      audio.removeEventListener('ended', handleEnded);
      audio.removeEventListener('error', handleError);
      audio.removeEventListener('stalled', handleStalled);
    };
  }, [
    activeTrack,
    activeTrack.id,
    activeTrack.name,
    applyWorkspaceState,
    downloadResource,
    handleCycleTrack,
    qw,
    isMusicOn,
    workspaceState.repeatMode,
  ]);

  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) {
      return;
    }

    if (!workspaceHydrated || isResolvingSelectedTrack) {
      return;
    }

    if (!activeTrack.id || !activeTrackPlaybackUrl) {
      audio.pause();
      audio.removeAttribute('src');
      audio.load();
      return;
    }

    if (audio.src !== activeTrackPlaybackUrl) {
      audio.pause();
      audio.src = activeTrackPlaybackUrl;
      audio.load();
    }

    if (!isMusicOn || !workspaceState.musicPlaying) {
      audio.pause();
      return;
    }

    void audio.play().catch((error) => {
      console.error('Failed to play EarBump stream', error);
      applyWorkspaceState((current) => ({
        ...current,
        musicPlaying: false,
      }));
    });
  }, [
    activeTrack.id,
    activeTrackPlaybackUrl,
    applyWorkspaceState,
    isResolvingSelectedTrack,
    workspaceHydrated,
    isMusicOn,
    workspaceState.musicPlaying,
  ]);

  const handleSelectWorkspaceMode = useCallback(
    (key: string, mode: WorkspaceMode) => {
      // There's one music player: picked here, it leaves the Workspace that
      // showed it.
      const playerLeaves = musicWorkspaceKey === key && mode !== 'music';
      // Picked again later, a video doesn't start by itself.
      if (playerLeaves) setVideoAutoPlay(false);
      applyWorkspaceState((current) => {
        const musicKey = musicWorkspaceKeyOf(current);
        let next =
          mode === 'music' && musicKey !== null && musicKey !== key
            ? withWorkspaceWindow(current, musicKey, (window) => ({
                ...window,
                mode: 'empty',
              }))
            : current;
        next = withWorkspaceWindow(next, key, (window) => ({
          ...window,
          mode,
        }));
        return {
          ...next,
          musicPlaying:
            musicWorkspaceKeyOf(next) !== null ? current.musicPlaying : false,
          onboardingCelebrationSeen:
            current.onboardingCelebrationSeen || dismissed === true,
        };
      });

      if (mode === 'hotkeys') {
        setOpenModulePickerDialog(false);
        setOpenHotkeyPickerDialog(true);
        pushReaction(qw('reaction_hotkeys_ready', 'Hotkeys panel ready.'));
      } else if (mode === 'music') {
        setOpenModulePickerDialog(false);
        setOpenHotkeyPickerDialog(false);
        pushReaction(qw('reaction_music_panel_ready', 'Music panel ready.'));
      } else {
        if (playerLeaves) {
          cancelEarbumpTrackDownload(activeEarbumpDownloadRef.current);
        }
        setOpenModulePickerDialog(false);
        setOpenHotkeyPickerDialog(false);
        pushReaction(qw('reaction_panel_cleared', 'Panel cleared.'));
      }
    },
    [
      applyWorkspaceState,
      cancelEarbumpTrackDownload,
      dismissed,
      musicWorkspaceKey,
      pushReaction,
      qw,
    ]
  );

  const handleSetHotkey = useCallback(
    (appName: string) => {
      const parsedSlot = parseHotkeySlotValue(appName);
      const knownApp =
        hotkeyAppsByName.get(
          `${parsedSlot.service.toLowerCase()}${HOTKEY_SLOT_VALUE_SEPARATOR}${parsedSlot.appName.toLowerCase()}`
        ) ?? hotkeyAppsByName.get(parsedSlot.appName.toLowerCase());
      const nextSlotValue = encodeHotkeySlotValue(
        knownApp?.service ?? parsedSlot.service,
        knownApp?.appName ?? parsedSlot.appName
      );
      applyWorkspaceState((current) => ({
        ...withWorkspaceWindow(current, pickerWorkspaceKey, (window) => {
          const nextHotkeys = [...window.hotkeys];
          nextHotkeys[selectedHotkeySlot] = nextSlotValue;
          return { hotkeys: nextHotkeys, mode: 'hotkeys' };
        }),
        onboardingCelebrationSeen:
          current.onboardingCelebrationSeen || dismissed === true,
      }));
      setOpenModulePickerDialog(false);
      setOpenHotkeyPickerDialog(true);
      setSelectedHotkeySlot((current) =>
        Math.min(current + 1, HOTKEY_SLOT_COUNT - 1)
      );
    },
    [
      applyWorkspaceState,
      dismissed,
      hotkeyAppsByName,
      pickerWorkspaceKey,
      selectedHotkeySlot,
    ]
  );

  const handleClearHotkey = useCallback(
    (slotIndex: number) => {
      applyWorkspaceState((current) => ({
        ...withWorkspaceWindow(current, pickerWorkspaceKey, (window) => {
          const nextHotkeys = [...window.hotkeys];
          nextHotkeys[slotIndex] = null;
          return { hotkeys: nextHotkeys, mode: 'hotkeys' };
        }),
        onboardingCelebrationSeen:
          current.onboardingCelebrationSeen || dismissed === true,
      }));
      setSelectedHotkeySlot(slotIndex);
      setOpenModulePickerDialog(false);
      setOpenHotkeyPickerDialog(true);
    },
    [applyWorkspaceState, dismissed, pickerWorkspaceKey]
  );

  const handleRunHotkey = useCallback(
    (slotValue: string) => {
      if (!slotValue) {
        return;
      }

      const parsedSlot = parseHotkeySlotValue(slotValue);
      const knownApp =
        hotkeyAppsByName.get(
          `${parsedSlot.service.toLowerCase()}${HOTKEY_SLOT_VALUE_SEPARATOR}${parsedSlot.appName.toLowerCase()}`
        ) ?? hotkeyAppsByName.get(parsedSlot.appName.toLowerCase());

      executeEvent('addTab', {
        data: {
          name: knownApp?.appName ?? parsedSlot.appName,
          path: '',
          service: knownApp?.service ?? parsedSlot.service,
        },
      });
      executeEvent('open-apps-mode', {});
    },
    [hotkeyAppsByName]
  );

  const handleToggleTrack = useCallback(
    (trackId: string) => {
      if (!trackId) {
        return;
      }

      const audio = audioRef.current;
      // A link's track plays or pauses; an EarBump track picked meanwhile
      // takes over from it.
      const isLinkTrack = !!linkTrack && trackId === linkTrack.id;
      const isSameTrack = linkTrack
        ? isLinkTrack
        : workspaceState.selectedTrackId === trackId;
      const wasPlaying = workspaceState.musicPlaying;
      const track = isLinkTrack
        ? linkTrack
        : (knownMusicTracksById.get(trackId) ?? null);
      const hadPlaybackFailure =
        isTrackLoadError || musicStreamError != null || audio?.error != null;

      if (isSameTrack && !wasPlaying && hadPlaybackFailure) {
        if (audio) {
          audio.pause();
          audio.removeAttribute('src');
          audio.load();
        }
        setMusicStreamError(null);
        if (track) {
          void downloadResource({
            downloadScope: MUSIC_PLAYER_DOWNLOAD_SCOPE,
            identifier: track.id,
            name: track.name,
            service: trackService(track),
          });
        }
      }

      applyWorkspaceState((current) => {
        return {
          ...current,
          ...(isLinkTrack
            ? {}
            : { mediaLink: undefined, selectedTrackId: trackId }),
          musicPlaying: isSameTrack ? !current.musicPlaying : true,
          onboardingCelebrationSeen:
            current.onboardingCelebrationSeen || dismissed === true,
        };
      });
      if (track && !isLinkTrack) {
        setSelectedTrackSnapshot(track);
      }

      if (!isSameTrack) {
        setMusicStreamError(null);
      }

      if (track && !isSameTrack) {
        pushReaction({ kind: 'locked_track', title: track.title });
        return;
      }
      if (!wasPlaying && isTrackPlayable) {
        pushReaction(qw('reaction_music_player_ready', 'Music player ready.'));
        return;
      }
      return;
    },
    [
      applyWorkspaceState,
      dismissed,
      downloadResource,
      isTrackLoadError,
      isTrackPlayable,
      knownMusicTracksById,
      linkTrack,
      musicStreamError,
      pushReaction,
      qw,
      workspaceState.musicPlaying,
      workspaceState.selectedTrackId,
    ]
  );

  // A video a link plays: the node gets it, and it plays in the player's
  // window as soon as there's enough of it.
  const videoLink = mediaLink?.kind === 'video' ? mediaLink : null;
  const videoResourceKey = videoLink
    ? `${videoLink.service}-${videoLink.name}-${videoLink.identifier}`
    : '';
  const videoResource = useAtomValue(resourceKeySelector(videoResourceKey));
  const videoResourceStatus =
    typeof videoResource?.status?.status === 'string'
      ? videoResource.status.status
      : null;
  // A download the player stopped itself (back to the music) starts again.
  const wasVideoCancelledByMusicPlayer =
    videoResource?.cancelledByScope === MUSIC_PLAYER_DOWNLOAD_SCOPE;
  const videoReadyState = getTrackReadyState(
    wasVideoCancelledByMusicPlayer ? null : videoResourceStatus,
    Boolean(videoLink)
  );
  const videoReadyPercent = getTrackReadyPercent(
    videoResourceStatus,
    Number(videoResource?.status?.percentLoaded ?? 0)
  );
  useEffect(() => {
    if (
      !videoLink ||
      !isMusicOn ||
      videoReadyState === 'ready' ||
      videoReadyState === 'error'
    ) {
      return;
    }
    void downloadResource({
      downloadScope: MUSIC_PLAYER_DOWNLOAD_SCOPE,
      identifier: videoLink.identifier,
      name: videoLink.name,
      service: videoLink.service,
    });
  }, [downloadResource, isMusicOn, videoLink, videoReadyState]);

  // A video the player leaves (another link, a track, Back, the player
  // closed) stops being got, unless it's ready or the node couldn't get it,
  // as EarBump's tracks do. Leaving Home doesn't stop it.
  const activeVideoDownloadRef = useRef<{
    failed: boolean;
    identifier: string;
    key: string;
    name: string;
    ready: boolean;
    service: string;
  } | null>(null);
  useEffect(() => {
    const currentVideo =
      isMusicOn && videoLink
        ? {
            failed: videoReadyState === 'error',
            identifier: videoLink.identifier,
            key: videoResourceKey,
            name: videoLink.name,
            ready: videoReadyState === 'ready',
            service: videoLink.service,
          }
        : null;
    const previousVideo = activeVideoDownloadRef.current;
    if (
      previousVideo &&
      !previousVideo.ready &&
      !previousVideo.failed &&
      previousVideo.key !== currentVideo?.key
    ) {
      downloadResource.cancelResourceDownload({
        downloadScope: MUSIC_PLAYER_DOWNLOAD_SCOPE,
        identifier: previousVideo.identifier,
        name: previousVideo.name,
        service: previousVideo.service,
      });
    }
    activeVideoDownloadRef.current = currentVideo;
  }, [
    downloadResource,
    isMusicOn,
    videoLink,
    videoReadyState,
    videoResourceKey,
  ]);

  const handleBackToMusic = useCallback(() => {
    setVideoAutoPlay(false);
    // What went wrong with the link's song isn't EarBump's track's.
    setMusicStreamError(null);
    applyWorkspaceState((current) => ({
      ...current,
      mediaLink: undefined,
      musicPlaying: false,
    }));
  }, [applyWorkspaceState]);

  const videoPicture = videoLink
    ? (linkPictures[videoLink.link] ?? videoLink.thumbnail)
    : undefined;
  const videoNode = videoLink ? (
    <QortinoVideoPlayer
      autoPlay={videoAutoPlay}
      key={`${videoLink.link}#${videoPlayCount}`}
      labels={{
        back: qw('player_video_back', 'Back 10 seconds'),
        exitFullScreen: qw('player_video_exit_full_screen', 'Exit full screen'),
        failed: qw(
          'player_video_load_failed',
          'This video could not finish loading on your node.'
        ),
        forward: qw('player_video_forward', 'Forward 10 seconds'),
        fullScreen: t('core:action.full_screen', {
          defaultValue: 'full screen',
          postProcess: 'capitalizeFirstChar',
        }),
        mute: qw('player_video_mute', 'Mute'),
        pause: qw('player_video_pause', 'Pause'),
        play: qw('player_video_play', 'Play'),
        unmute: qw('player_video_unmute', 'Unmute'),
      }}
      onPlay={() => {
        // Once started, it doesn't start by itself again.
        setVideoAutoPlay(false);
        // The video and the music don't play over each other.
        applyWorkspaceState((current) =>
          current.musicPlaying ? { ...current, musicPlaying: false } : current
        );
      }}
      poster={videoPicture}
      // It may play before it's ready, while the node gets the rest of it.
      src={
        canPlayResource(videoResource?.status)
          ? qortinoMediaUrl(videoLink)
          : null
      }
      status={
        videoReadyState === 'ready'
          ? null
          : {
              error: videoReadyState === 'error',
              message:
                videoReadyState === 'error'
                  ? qw(
                      'player_video_load_failed',
                      'This video could not finish loading on your node.'
                    )
                  : qw(
                      'player_video_preparing',
                      'Preparing the video on your node... {{percent}}%',
                      { percent: Math.round(videoReadyPercent) }
                    ),
            }
      }
    />
  ) : null;

  const handleOpenLinkDialog = useCallback(() => {
    setLinkDraft('');
    setLinkProblem(null);
    setOpenLinkDialog(true);
  }, []);

  // Closing the dialog stops reading the link, however it's closed.
  const handleCloseLinkDialog = useCallback(() => {
    linkRequestRef.current?.abort();
    setIsResolvingLink(false);
    setOpenLinkDialog(false);
  }, []);

  const getResourceStatus = useGetResourceStatus();
  const handlePlayLink = useCallback(async () => {
    const link = linkDraft.trim();
    if (!link) return;
    linkRequestRef.current?.abort();
    const controller = new AbortController();
    linkRequestRef.current = controller;
    setIsResolvingLink(true);
    setLinkProblem(null);
    try {
      const item = await resolveQortinoMediaLink(link, {
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      if (item.kind === 'video') {
        // A video the node couldn't get is asked for again when its link
        // is played again.
        const resource = await getResourceStatus(
          `${item.service}-${item.name}-${item.identifier}`
        );
        if (controller.signal.aborted) return;
        if (
          resource?.cancelledByScope !== MUSIC_PLAYER_DOWNLOAD_SCOPE &&
          getTrackReadyState(resource?.status?.status, true) === 'error'
        ) {
          void downloadResource({
            downloadScope: MUSIC_PLAYER_DOWNLOAD_SCOPE,
            identifier: item.identifier,
            name: item.name,
            service: item.service,
          });
        }
      }
      if (item.thumbnail) {
        rememberLinkPicture(item.link, item.thumbnail);
        setLinkPictures(Object.fromEntries(linkPictureCache));
      }
      setMusicStreamError(null);
      setVideoAutoPlay(item.kind === 'video');
      if (item.kind === 'video') setVideoPlayCount((count) => count + 1);
      applyWorkspaceState((current) => ({
        ...current,
        mediaLink: item,
        // Music plays; a video pauses the music.
        musicPlaying: item.kind === 'audio',
      }));
      setOpenLinkDialog(false);
      pushReaction({ kind: 'locked_track', title: item.title });
    } catch (error) {
      if (controller.signal.aborted) return;
      setLinkProblem(
        error instanceof QortinoMediaLinkError ? error.problem : 'not_found'
      );
    } finally {
      if (!controller.signal.aborted) setIsResolvingLink(false);
    }
  }, [
    applyWorkspaceState,
    downloadResource,
    getResourceStatus,
    linkDraft,
    pushReaction,
  ]);

  // A link still being read is let go of when the account changes, or the
  // card goes.
  useEffect(
    () => () => {
      linkRequestRef.current?.abort();
      setIsResolvingLink(false);
    },
    [userAddress]
  );

  const handleToggleRepeatMode = useCallback(() => {
    applyWorkspaceState((current) => ({
      ...current,
      repeatMode: current.repeatMode === 'all' ? 'one' : 'all',
    }));
  }, [applyWorkspaceState]);

  const handleSelectTrackFromBrowser = useCallback(
    (trackId: string) => {
      setOpenMusicSearchDialog(false);
      handleToggleTrack(trackId);
    },
    [handleToggleTrack]
  );

  const handleOpenModulePicker = useCallback(
    (key: string) => {
      applyWorkspaceState((current) => ({
        ...current,
        onboardingCelebrationSeen: true,
      }));
      setPickerWorkspaceKey(key);
      setOpenHotkeyPickerDialog(false);
      setOpenModulePickerDialog(true);
    },
    [applyWorkspaceState]
  );

  const handleOpenHotkeyPicker = useCallback(
    (key: string, slotIndex = 0) => {
      applyWorkspaceState((current) => ({
        ...withWorkspaceWindow(current, key, (window) => ({
          ...window,
          mode: 'hotkeys',
        })),
        onboardingCelebrationSeen:
          current.onboardingCelebrationSeen || dismissed === true,
      }));
      setPickerWorkspaceKey(key);
      setSelectedHotkeySlot(slotIndex);
      setHotkeySearchQuery('');
      setDebouncedHotkeySearchQuery('');
      setOpenModulePickerDialog(false);
      setOpenHotkeyPickerDialog(true);
    },
    [applyWorkspaceState, dismissed]
  );
  const handleSelectWorkspaceModule = (module: WorkspaceModuleDefinition) => {
    if (module.appName) {
      setOpenModulePickerDialog(false);
      window.requestAnimationFrame(() => {
        openApp(module.appName as string, module.appPath ?? '');
      });
      return;
    }

    if (module.mode === 'hotkeys') {
      handleOpenHotkeyPicker(
        pickerWorkspaceKey,
        firstEmptyHotkeySlotOf(pickerWorkspaceKey)
      );
      return;
    }

    if (module.mode) {
      handleSelectWorkspaceMode(pickerWorkspaceKey, module.mode);
    }
  };

  const workspaceLabelColor = alpha(theme.palette.text.secondary, 0.78);
  const subtleLine = getBlueAmbientLineBackground(theme, 'soft');
  const curatedAccentBlue = isDarkMode
    ? alpha(GROUP_ACTIVITY_BLUE.gradientTop, 0.96)
    : alpha(GROUP_ACTIVITY_BLUE.gradientBottom, 0.92);

  const renderHotkeyPickerRow = useCallback(
    (row: HotkeyPickerRow): ReactNode => {
      if (row.kind === 'heading') {
        return (
          <Typography
            sx={{
              color: alpha(theme.palette.text.secondary, 0.74),
              display: 'block',
              fontSize: '0.64rem',
              fontWeight: 700,
              letterSpacing: '0.08em',
              textTransform: 'uppercase',
              width: '100%',
            }}
          >
            {t('core:qortino_workspace.section_recommended', 'Recommended')}
          </Typography>
        );
      }
      if (row.kind === 'divider') {
        return (
          <Box
            sx={{
              background: alpha(
                theme.palette.common.white,
                isDarkMode ? 0.06 : 0.12
              ),
              height: '1px',
              my: 0.1,
              width: '100%',
            }}
          />
        );
      }
      const app = row.app;
      const curated = row.curated;
      return (
        <ButtonBase
          onClick={() =>
            handleSetHotkey(encodeHotkeySlotValue(app.service, app.appName))
          }
          sx={{
            alignItems: 'center',
            background: curated
              ? `linear-gradient(180deg, ${alpha('#8DB8FF', 0.18)} 0%, ${alpha(
                  '#6EA7FF',
                  0.08
                )} 100%)`
              : theme.palette.mode === 'dark'
                ? 'rgba(255,255,255,0.03)'
                : 'rgba(20,24,32,0.03)',
            border: curated
              ? `1px solid ${alpha('#8DB8FF', 0.16)}`
              : `1px solid ${alpha(theme.palette.common.white, isDarkMode ? 0.06 : 0.12)}`,
            borderRadius: '14px',
            boxSizing: 'border-box',
            display: 'grid',
            gap: '12px',
            gridTemplateColumns: '40px minmax(0, 1fr) auto',
            justifyItems: 'stretch',
            px: 0.95,
            py: 0.82,
            position: 'relative',
            textAlign: 'left',
            width: '100%',
            ...(curated
              ? {
                  '&:hover': {
                    background: `linear-gradient(180deg, ${alpha('#8DB8FF', 0.26)} 0%, ${alpha(
                      '#6EA7FF',
                      0.12
                    )} 100%)`,
                  },
                }
              : {}),
          }}
        >
          {curated ? (
            <Typography
              sx={{
                color: curatedAccentBlue,
                fontSize: '0.44rem',
                fontWeight: 700,
                letterSpacing: '0.035em',
                lineHeight: 1,
                position: 'absolute',
                right: '10px',
                textTransform: 'uppercase',
                top: '9px',
              }}
            >
              {qw('curated_badge', '[ CURATED ]')}
            </Typography>
          ) : null}
          <Box
            sx={{
              alignItems: 'center',
              background: alpha('#8DB8FF', 0.12),
              borderRadius: '12px',
              color: alpha('#A8CAFF', 0.96),
              display: 'flex',
              height: '40px',
              justifyContent: 'center',
              width: '40px',
            }}
          >
            <HotkeyAppAvatar appName={app.appName} radius={12} size={40} />
          </Box>
          <Box sx={{ minWidth: 0, ...(curated ? { pr: 9 } : {}) }}>
            <Typography
              sx={{
                fontSize: '0.78rem',
                fontWeight: 700,
              }}
            >
              {app.label}
            </Typography>
            <Typography
              sx={{
                color: alpha(theme.palette.text.secondary, 0.68),
                fontSize: '0.64rem',
                mt: 0.18,
              }}
            >
              {app.description || app.appName}
            </Typography>
          </Box>
          <ChevronRightRoundedIcon
            sx={{
              color: alpha('#8DB8FF', 0.84),
              fontSize: '18px',
            }}
          />
        </ButtonBase>
      );
    },
    [curatedAccentBlue, handleSetHotkey, isDarkMode, qw, t, theme]
  );
  /*
  useEffect(() => {
    const handleAvatar = () => {
      pushReaction('Avatar tools open. LetÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢s give this place a face.');
    };

    const handleRegisterName = () => {
      pushReaction('Name flow open. This is where the hub starts recognizing you.');
    };

    const handleReceive = () => {
      pushReaction('Receive panel open. Hold steady and let the address do the work.');
    };

    const handleSend = () => {
      pushReaction('Send panel open. We can move carefully from here.');
    };

    const handleAppsLibrarySearch = (
      event: Event
    ) => {
      const query =
        (
          event as CustomEvent<{
            data?: {
              query?: string;
            };
          }>
        )?.detail?.data?.query ?? '';

      if (typeof query === 'string' && query.trim().length > 0) {
        pushReaction(`App search is tuned to ${query.trim()}.`);
        return;
      }

      pushReaction('App library open. We can wire the next lane from here.');
    };

    const handleContextHint = (event: Event) => {
      const message =
        (
          event as CustomEvent<{
            data?: { message?: string };
          }>
        )?.detail?.data?.message ?? '';

      if (typeof message === 'string' && message.trim().length > 0) {
        pushReaction(message.trim());
      }
    };

    const handleAddTab = (event: Event) => {
      const data =
        (
          event as CustomEvent<{
            data?: {
              identifier?: string;
              name?: string;
              path?: string;
              service?: string;
            };
          }>
        )?.detail?.data ?? {};
      const rawName = data.name?.toLowerCase?.() ?? '';

      if (rawName === 'q-tube') {
        pushReaction('Q-Tube launched. Feed the signal.');
        return;
      }

      if (rawName === 'quitter') {
        pushReaction('Quitter is live. LetÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢s read the pulse.');
        return;
      }

      if (rawName === 'q-mail') {
        pushReaction('Q-Mail opened. Quiet channel, clear signal.');
        return;
      }

      if (rawName === 'q-blog') {
        pushReaction('Q-Blog is up. This lane is for making a mark.');
        return;
      }

      if (rawName === 'q-trade') {
        pushReaction('Q-Trade is open. IÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ll keep the board steady.');
        return;
      }

      if (rawName === 'q-mintership') {
        pushReaction('Q-Mintership opened. This is the path toward joining the minters.');
        return;
      }

      if (rawName === 'earbump') {
        pushReaction('Earbump tab open. If you play something, IÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ll vibe with you.');
      }
    };

    subscribeToEvent('openAvatarUpload', handleAvatar);
    subscribeToEvent('openRegisterName', handleRegisterName);
    subscribeToEvent('openSendQortInternal', handleSend);
    subscribeToEvent('openReceiveQortInternal', handleReceive);
    subscribeToEvent('openAppsLibrarySearch', handleAppsLibrarySearch);
    subscribeToEvent('qortinoContextHint', handleContextHint);
    subscribeToEvent('addTab', handleAddTab);

    return () => {
      unsubscribeFromEvent('openAvatarUpload', handleAvatar);
      unsubscribeFromEvent('openRegisterName', handleRegisterName);
      unsubscribeFromEvent('openSendQortInternal', handleSend);
      unsubscribeFromEvent('openReceiveQortInternal', handleReceive);
      unsubscribeFromEvent('openAppsLibrarySearch', handleAppsLibrarySearch);
      unsubscribeFromEvent('qortinoContextHint', handleContextHint);
      unsubscribeFromEvent('addTab', handleAddTab);
    };
  }, [pushReaction]);
  */

  useEffect(() => {
    const handleContextHint = (event: Event) => {
      const message =
        (
          event as CustomEvent<{
            data?: { message?: string };
          }>
        )?.detail?.data?.message ?? '';

      if (typeof message === 'string' && message.trim().length > 0) {
        pushReaction(message.trim());
      }
    };

    subscribeToEvent('qortinoContextHint', handleContextHint);

    return () => {
      unsubscribeFromEvent('qortinoContextHint', handleContextHint);
    };
  }, [pushReaction]);

  /*
  useEffect(() => {
    if (dismissed !== true) return;

    const interval = window.setInterval(() => {
      const recentlySpoke = Date.now() - lastReactionAtRef.current < 240000;
      if (
        recentlySpoke ||
        openModulePickerDialog ||
        openHotkeyPickerDialog ||
        openMusicSearchDialog ||
        workspaceState.musicPlaying
      ) {
        return;
      }

      const nextFact = QORTINO_IDLE_FACTS[idleFactIndexRef.current];
      idleFactIndexRef.current =
        (idleFactIndexRef.current + 1) % QORTINO_IDLE_FACTS.length;
      pushReaction(nextFact);
    }, 300000);

    return () => {
      window.clearInterval(interval);
    };
  }, [
    dismissed,
    openHotkeyPickerDialog,
    openModulePickerDialog,
    openMusicSearchDialog,
    pushReaction,
    workspaceState.musicPlaying,
  ]);
  */

  const handleRunCurrentStepAction = useCallback(() => {
    if (currentStep.key === 'register_name') {
      pushReaction(
        qw(
          'reaction_name_flow',
          'Name flow open. This is where the hub starts recognizing you.'
        )
      );
    } else if (currentStep.key === 'load_avatar') {
      pushReaction(
        qw(
          'reaction_avatar_flow',
          "Avatar flow ready. Let's give this place a face."
        )
      );
    }

    currentStep.onAction();
  }, [currentStep, pushReaction, qw]);

  const currentStepPrimaryAction = useMemo(() => {
    if (isQortsAcquiredAwaitingNext) {
      return {
        label: t('group:home.next', 'Next'),
        onClick: () => {
          setQortsAcquiredAcknowledged(true);
          if (onboardingMessageTimeoutRef.current) {
            window.clearTimeout(onboardingMessageTimeoutRef.current);
          }
          setOnboardingTransitionMessage(
            t(
              'group:home.onboarding_transition_hard_part_done',
              'Nice work. The hardest part is done.'
            )
          );
          onboardingMessageTimeoutRef.current = window.setTimeout(() => {
            onboardingMessageTimeoutRef.current = null;
            setOnboardingTransitionMessage(null);
          }, ONBOARDING_RECOGNITION_DURATION_MS);
        },
      };
    }

    if (currentStep.key === 'get_six_qorts') {
      return {
        label: t('group:home.get_six_qorts_way1_action', 'Go to onboarding'),
        onClick: () => {
          pushReaction(
            qw(
              'reaction_onboarding_route',
              "Onboarding route open. I'll keep the next step warm."
            )
          );
          openExternalUrl(ONBOARDING_URL);
        },
      };
    }

    return {
      label: currentStep.ctaLabel,
      loading: currentStep.loading === true,
      onClick: handleRunCurrentStepAction,
    };
  }, [
    currentStep.ctaLabel,
    currentStep.key,
    currentStep.loading,
    handleRunCurrentStepAction,
    isQortsAcquiredAwaitingNext,
    pushReaction,
    qw,
    t,
  ]);

  const currentStepSecondaryActions = useMemo(() => {
    if (currentStep.key !== 'get_six_qorts' || isQortsAcquiredAwaitingNext) {
      return [];
    }

    return [
      {
        label: t('group:home.get_six_qorts_way2_action', 'Open support chat'),
        onClick: () => {
          pushReaction(
            qw(
              'reaction_support_chat',
              "Support chat is open. Ask for the 2 QORT and I'll queue step two."
            )
          );
          openExternalUrl(SUPPORT_CHAT_URL);
        },
      },
      {
        label: t('group:home.get_six_qorts_way3_action', 'Open Q-Trade'),
        onClick: () => {
          pushReaction(
            qw(
              'reaction_q_trade_open',
              "Q-Trade is up. If you grab QORT there, I'll take you forward."
            )
          );
          openApp('Q-Trade');
        },
      },
    ];
  }, [
    currentStep.key,
    isQortsAcquiredAwaitingNext,
    openApp,
    pushReaction,
    qw,
    t,
  ]);

  const currentStepGetQortMethods = useMemo(() => {
    if (currentStep.key !== 'get_six_qorts' || isQortsAcquiredAwaitingNext) {
      return [];
    }

    return [
      {
        description: t(
          'group:home.get_six_qorts_way1',
          'Finish the onboarding instruction on qortal.dev'
        ),
        icon: SchoolRoundedIcon,
        key: 'onboarding',
        label: currentStepPrimaryAction.label,
        onClick: currentStepPrimaryAction.onClick,
        recommended: true,
      },
      {
        description: t(
          'group:home.get_six_qorts_way2',
          'Ask in the Nextcloud support chat for 2 QORT.'
        ),
        icon: SupportAgentRoundedIcon,
        key: 'support',
        label: t('group:home.get_six_qorts_way2_action', 'Open support chat'),
        onClick: () => {
          pushReaction(
            qw(
              'reaction_support_chat',
              "Support chat is open. Ask for the 2 QORT and I'll queue step two."
            )
          );
          openExternalUrl(SUPPORT_CHAT_URL);
        },
        recommended: false,
      },
      {
        description: t(
          'group:home.get_six_qorts_way3',
          'Buy QORT using Q-Trade'
        ),
        icon: ShoppingBagRoundedIcon,
        key: 'q-trade',
        label: t('group:home.get_six_qorts_way3_action', 'Open Q-Trade'),
        onClick: () => {
          pushReaction(
            qw(
              'reaction_q_trade_open',
              "Q-Trade is up. If you grab QORT there, I'll take you forward."
            )
          );
          openApp('Q-Trade');
        },
        recommended: false,
      },
    ];
  }, [
    currentStep.key,
    currentStepPrimaryAction.label,
    currentStepPrimaryAction.onClick,
    isQortsAcquiredAwaitingNext,
    openApp,
    pushReaction,
    qw,
    t,
  ]);

  const workspaceBayBackground =
    theme.palette.mode === 'dark'
      ? `linear-gradient(180deg, ${alpha('#20242D', 0.9)} 0%, ${alpha(
          '#171B23',
          0.96
        )} 100%)`
      : `linear-gradient(180deg, ${alpha('#FFFFFF', 0.72)} 0%, ${alpha(
          '#F3F6FB',
          0.9
        )} 100%)`;
  const workspaceBaySeparatorExtension = Math.max(
    qortinoLayoutDebug.separatorOffsetY,
    0
  );
  const workspaceBayHeightPx =
    QORTINO_WORKSPACE_BAY_HEIGHT_PX + workspaceBaySeparatorExtension;
  // Under Getting started, Qortino's content tucks under its edge, as it
  // did under the Workspace; alone in its window it doesn't.
  const qortinoCompanionLift = isOnboardingVisible
    ? qortinoLayoutDebug.separatorOffsetY + 8
    : 0;

  // Getting started, for a new account: in Qortino's window, over Qortino.
  const gettingStartedSection = isOnboardingVisible ? (
    <Box
      sx={{
        background: workspaceBayBackground,
        display: 'flex',
        flexDirection: 'column',
        flexShrink: 0,
        height: `${workspaceBayHeightPx}px`,
        minHeight: 0,
        px: 2.15,
        py: 1.72,
        position: 'relative',
        zIndex: 1,
        '&::after': {
          background: alpha(theme.palette.common.white, 0.05),
          content: '""',
          // The line over Qortino; nothing under it without him.
          display: showQortino ? undefined : 'none',
          height: '1px',
          left: '18px',
          position: 'absolute',
          right: '18px',
          bottom: 0,
        },
      }}
    >
      <Box
        sx={{
          display: 'flex',
          flexDirection: 'column',
          gap: 1.02,
          height: '100%',
          '@container qortino-card (max-width: 390px)': {
            gap: 0.9,
          },
        }}
      >
        <Box
          sx={{
            alignItems: 'baseline',
            display: 'flex',
            justifyContent: 'space-between',
            '@container qortino-card (max-width: 390px)': {
              gap: 0.8,
            },
          }}
        >
          <Typography
            sx={{
              color: workspaceLabelColor,
              fontSize: '0.66rem',
              fontWeight: 700,
              letterSpacing: '0.16em',
              textTransform: 'uppercase',
            }}
          >
            {t('group:home.getting_started', 'Getting started')}
          </Typography>
          <Typography
            sx={{
              color: alpha(theme.palette.text.secondary, 0.52),
              fontSize: '0.64rem',
              fontWeight: 600,
              letterSpacing: '0.04em',
            }}
          >
            {qw('onboarding_step_progress', 'Step {{current}} / {{total}}', {
              current: currentProgressStepDisplay,
              total: steps.length,
            })}
          </Typography>
        </Box>
        {currentStep.key === 'get_six_qorts' && !isQortsAcquiredAwaitingNext ? (
          <Box
            sx={{
              display: 'flex',
              flex: 1,
              flexDirection: 'column',
              gap: 1,
              minHeight: 0,
              transform: 'translateY(10px)',
            }}
          >
            <Box
              sx={{
                alignItems: 'flex-start',
                display: 'grid',
                gap: '12px',
                gridTemplateColumns: '40px minmax(0, 1fr)',
                minWidth: 0,
                pb: 1.22,
                pt: 0.2,
                position: 'relative',
                '@container qortino-card (max-width: 390px)': {
                  gap: '10px',
                  gridTemplateColumns: '34px minmax(0, 1fr)',
                },
                '&::after': {
                  background: alpha(
                    theme.palette.common.white,
                    isDarkMode ? 0.06 : 0.12
                  ),
                  bottom: 0,
                  content: '""',
                  height: '1px',
                  left: 0,
                  position: 'absolute',
                  right: 0,
                },
              }}
            >
              <CurrentStepIcon
                sx={{
                  color: alpha(currentStep.accent, 0.92),
                  fontSize: '32px',
                  mt: '2px',
                  '@container qortino-card (max-width: 390px)': {
                    fontSize: '28px',
                  },
                }}
              />
              <Box
                sx={{
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 0.48,
                  minWidth: 0,
                }}
              >
                <Typography
                  sx={{
                    color: alpha(theme.palette.text.primary, 0.96),
                    fontSize: '0.98rem',
                    fontWeight: 700,
                    letterSpacing: '-0.02em',
                    lineHeight: 1.08,
                    '@container qortino-card (max-width: 390px)': {
                      fontSize: '0.9rem',
                    },
                  }}
                >
                  {currentStep.label}
                </Typography>
                <Typography
                  sx={{
                    color: alpha(theme.palette.text.secondary, 0.76),
                    fontSize: '0.71rem',
                    letterSpacing: '-0.01em',
                    lineHeight: 1.3,
                    maxWidth: '30ch',
                    '@container qortino-card (max-width: 390px)': {
                      fontSize: '0.67rem',
                      lineHeight: 1.24,
                    },
                  }}
                >
                  {t(
                    'group:home.get_qorts_workspace_hint',
                    'Unlock your first 2 QORT to activate the rest of the setup.'
                  )}
                </Typography>
              </Box>
            </Box>

            <Box
              sx={{
                display: 'flex',
                flexDirection: 'column',
                minHeight: 0,
                mt: 0.42,
              }}
            >
              {currentStepGetQortMethods.map((method, index) => (
                <GettingStartedMethodRow
                  accent={currentStep.accent}
                  description={method.description}
                  emphasized={method.recommended}
                  icon={method.icon}
                  key={method.key}
                  label={method.label}
                  onClick={method.onClick}
                  showChevron={method.recommended}
                  showDivider={index < currentStepGetQortMethods.length - 1}
                />
              ))}
            </Box>
          </Box>
        ) : (
          <Box
            sx={{
              display: 'flex',
              flex: 1,
              flexDirection: 'column',
              gap: 1,
              minHeight: 0,
              transform: 'translateY(10px)',
            }}
          >
            <Box
              sx={{
                alignItems: 'flex-start',
                display: 'grid',
                gap: '12px',
                gridTemplateColumns: '40px minmax(0, 1fr)',
                minWidth: 0,
                pb: 1.16,
                pt: 0.2,
                position: 'relative',
                '@container qortino-card (max-width: 390px)': {
                  gap: '10px',
                  gridTemplateColumns: '34px minmax(0, 1fr)',
                },
                '&::after': {
                  background: alpha(
                    theme.palette.common.white,
                    isDarkMode ? 0.06 : 0.12
                  ),
                  bottom: 0,
                  content: '""',
                  height: '1px',
                  left: 0,
                  position: 'absolute',
                  right: 0,
                },
              }}
            >
              <CurrentStepIcon
                sx={{
                  color: alpha(currentStep.accent, 0.92),
                  fontSize: '32px',
                  mt: '2px',
                  '@container qortino-card (max-width: 390px)': {
                    fontSize: '28px',
                  },
                }}
              />
              <Box
                sx={{
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 0.48,
                  minWidth: 0,
                }}
              >
                <Typography
                  sx={{
                    color: alpha(theme.palette.text.primary, 0.96),
                    fontSize: '0.98rem',
                    fontWeight: 700,
                    letterSpacing: '-0.008em',
                    lineHeight: 1.08,
                    maxWidth: '19ch',
                    '@container qortino-card (max-width: 390px)': {
                      fontSize: '0.92rem',
                    },
                  }}
                >
                  {currentStep.label}
                </Typography>
                <Typography
                  sx={{
                    color: alpha(theme.palette.text.secondary, 0.76),
                    fontSize: '0.71rem',
                    letterSpacing: '0.01em',
                    lineHeight: 1.3,
                    maxWidth: '31ch',
                    '@container qortino-card (max-width: 390px)': {
                      fontSize: '0.67rem',
                      lineHeight: 1.24,
                    },
                  }}
                >
                  {currentStep.helper}
                </Typography>
              </Box>
            </Box>
            <Box
              sx={{
                display: 'flex',
                flexDirection: 'column',
                gap: 0.48,
                mt: 0.42,
              }}
            >
              <GettingStartedPrimaryAction
                accent={currentStep.accent}
                label={currentStepPrimaryAction.label}
                loading={currentStepPrimaryAction.loading}
                onClick={currentStepPrimaryAction.onClick}
              />
              {currentStepSecondaryActions.length > 0 ? (
                <Box
                  sx={{
                    alignItems: 'flex-start',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 0.08,
                    ml: -0.1,
                  }}
                >
                  {currentStepSecondaryActions.map((action, index) => (
                    <GettingStartedSecondaryAction
                      accent={currentStep.accent}
                      key={`${currentStep.key}-secondary-${index}`}
                      label={action.label}
                      onClick={action.onClick}
                    />
                  ))}
                </Box>
              ) : null}
            </Box>
          </Box>
        )}
      </Box>
    </Box>
  ) : null;

  /** The music player, in the Workspace `key`; compact for a short one. */
  const renderMusicPlayer = (key: string, compact = false) => (
    <QortinoMusicPlayer
      compact={compact}
      activeTrack={activeTrack}
      activeTrackDurationSeconds={activeTrackDurationSeconds}
      activeTrackPlaybackUrl={activeTrackPlaybackUrl}
      activeTrackReadyPercent={activeTrackReadyPercent}
      audioRef={audioRef}
      isTrackLoadError={isTrackLoadError}
      isTrackPeerStarved={isTrackPeerStarved}
      isTrackPlayable={isTrackPlayable}
      isTrackPreparing={isTrackPreparing}
      isTrackReady={isTrackReady}
      musicPlaying={workspaceState.musicPlaying}
      musicStatusSlotMessage={musicStatusSlotMessage}
      onClearStreamError={clearMusicStreamError}
      onClose={() => handleSelectWorkspaceMode(key, 'empty')}
      onCycleTrack={handleCycleTrack}
      onOpenSearch={() => setOpenMusicSearchDialog(true)}
      onToggleRepeatMode={handleToggleRepeatMode}
      onToggleTrack={handleToggleTrack}
      qortinoLayoutDebug={qortinoLayoutDebug}
      repeatMode={workspaceState.repeatMode}
      title={qw('workspace_header_music', 'Player')}
      labels={{
        backToMusic: qw('player_back_to_music', 'Back to EarBump'),
        openLink: qw('player_open_link', 'Play a link'),
      }}
      onBackToMusic={mediaLink ? handleBackToMusic : undefined}
      onOpenLink={handleOpenLinkDialog}
      video={
        videoLink
          ? {
              node: videoNode,
              publisher: videoLink.publisher,
              title: videoLink.title,
            }
          : undefined
      }
    />
  );

  /** One Workspace window's module: its first app slot is where a new app goes. */
  const renderWorkspace = (key: string) => {
    const { hotkeys, mode } = workspaceWindowOf(workspaceState, key);
    return (
      <Box
        sx={{
          background: workspaceBayBackground,
          display: 'flex',
          flexDirection: 'column',
          height: '100%',
          justifyContent: 'center',
          minHeight: 0,
          px: 2,
          py: 1.25,
          position: 'relative',
          zIndex: 1,
        }}
      >
        {mode === 'empty' ? (
          <Box
            sx={{
              alignItems: 'center',
              display: 'flex',
              flex: 1,
              flexDirection: 'column',
              gap: 1,
              justifyContent: 'center',
              textAlign: 'center',
            }}
          >
            <ButtonBase
              onClick={() => handleOpenModulePicker(key)}
              sx={{
                alignItems: 'center',
                background:
                  theme.palette.mode === 'dark'
                    ? 'linear-gradient(180deg, rgba(140,184,255,0.9) 0%, rgba(109,166,255,0.88) 100%)'
                    : 'linear-gradient(180deg, rgba(148,190,255,0.92) 0%, rgba(118,171,255,0.88) 100%)',
                border: `1px solid ${alpha('#8DB8FF', 0.22)}`,
                borderRadius: '14px',
                boxShadow: `0 10px 24px ${alpha('#000', 0.18)}, 0 0 0 1px ${alpha(
                  '#fff',
                  0.05
                )} inset, 0 0 18px ${alpha('#8DB8FF', 0.16)}`,
                display: 'inline-flex',
                height: '42px',
                justifyContent: 'center',
                transition:
                  'transform 120ms ease, box-shadow 140ms ease, filter 140ms ease',
                width: '42px',
                '&:hover': {
                  boxShadow: `0 12px 26px ${alpha('#000', 0.22)}, 0 0 0 1px ${alpha(
                    '#fff',
                    0.06
                  )} inset, 0 0 22px ${alpha('#8DB8FF', 0.2)}`,
                  filter: 'brightness(1.03)',
                  transform: 'translateY(-1px)',
                },
              }}
            >
              <AddRoundedIcon
                sx={{ color: APP_BLUE_SURFACE_TEXT, fontSize: '21px' }}
              />
            </ButtonBase>
            <Typography
              sx={{
                color: alpha(theme.palette.text.primary, 0.92),
                fontSize: '0.78rem',
                lineHeight: 1.45,
                maxWidth: '24ch',
              }}
            >
              {qw(
                'workspace_empty_prompt',
                'Choose what this workspace shows.'
              )}
            </Typography>
          </Box>
        ) : mode === 'hotkeys' ? (
          <QortinoWorkspaceApps
            apps={hotkeys.map((slotValue) =>
              slotValue ? resolveHotkeyApp(slotValue) : null
            )}
            labels={{
              add: qw('workspace_add_app', 'Add app'),
              close: qw('close_module', 'Close {{module}}', {
                module: qw('modules_hotkeys_label', 'Hotkeys'),
              }),
              edit: qw('edit_apps', 'Choose the apps'),
              title: qw('workspace_header_hotkeys', 'Hotkeys'),
            }}
            onAdd={(slot) => handleOpenHotkeyPicker(key, slot)}
            onClose={() => handleSelectWorkspaceMode(key, 'empty')}
            onEdit={() =>
              handleOpenHotkeyPicker(key, firstEmptyHotkeySlotOf(key))
            }
            onOpen={(slot) => {
              const slotValue = hotkeys[slot];
              if (slotValue) handleRunHotkey(slotValue);
            }}
          />
        ) : videoLink ? (
          <Box sx={VIDEO_PLAYER_SX}>{renderMusicPlayer(key)}</Box>
        ) : (
          <QortinoFitBox
            compact={renderMusicPlayer(key, true)}
            compactBelow={MUSIC_PLAYER_COMPACT_BELOW_PX}
            max={1.5}
            min={0.45}
            natural={MUSIC_PLAYER_NATURAL_SIZE}
          >
            {renderMusicPlayer(key)}
          </QortinoFitBox>
        )}
      </Box>
    );
  };

  const qortinoStatusKey = isQortinoTickled
    ? 'ticklish'
    : qortinoGratefulState
      ? 'grateful'
      : isOnboardingVisible
        ? 'helpful'
        : isWorkspaceFreshlyUnlocked || qortinoEyesFlash === 'happy'
          ? 'happy'
          : qortinoComposerFocused || (isMusicOn && workspaceState.musicPlaying)
            ? 'listening'
            : qortinoQuip
              ? 'chatty'
              : qortinoSleepy
                ? 'sleepy'
                : 'idle';
  const qortinoStatusLabel = qw(`status.${qortinoStatusKey}`, qortinoStatusKey);
  // Qortino's mouth, from the bottom-left corner of his speech bubble: the
  // bubble sits next to him, lower when the ask box is under it.
  const qortinoMouthOffset: QortinoMouthOffset = {
    x: -Math.round(qortinoMascotStageWidth * 0.56),
    y: showQortinoComposer ? 2 : -18,
  };
  const qortinoMascotGaze: QortinoGaze | undefined = qortinoComposerFocused
    ? { x: 4.5, y: 2.5 }
    : qortinoQuip
      ? { x: 3, y: -1 }
      : undefined;
  const qortinoMascotCenteredOffsetY = Math.round(
    (QORTINO_MASCOT_SIZE - qortinoMascotStageHeight) / 2
  );
  const qortinoCelebrationConfettiOptions = useMemo(
    () => ({
      colors: ['#8DB8FF', '#A7CAFF', '#D7E6FF', '#FFFFFF'],
      drift: 0,
      gravity: 0.72,
      origin: { x: 0.48, y: 0.9 },
      particleCount: 68,
      scalar: 0.82,
      spread: 84,
      startVelocity: 24,
      ticks: 180,
    }),
    []
  );
  const renderQortinoCompanionPreviewSection = useCallback(
    ({
      compact = false,
      composer = null,
      displayedMessage,
      isTickled,
      isListening,
      isTalking,
      mascotMotion,
      messageKey,
      mood,
      mouthOffset,
      onMascotDragOver,
      onMascotDrop,
      onMascotPointerCancel,
      onMascotPointerDown,
      onMascotPointerMove,
      onMascotPointerRelease,
      onQuipTap,
      onQuipTypingChange,
      quip = null,
      showConfetti = false,
      statusLabel,
    }: {
      /**
       * Under Getting started: Qortino in the room it leaves, a little
       * smaller, with his name over his bubble.
       */
      compact?: boolean;
      /** The ask box next to him, once Qortino AI has a model. */
      composer?: ReactNode;
      displayedMessage: string | null;
      isTickled: boolean;
      isListening: boolean;
      isTalking: boolean;
      mascotMotion?: QortinoMascotMotion;
      messageKey: string;
      mood: 'celebrate' | 'empty' | 'grateful' | 'guide' | 'hotkeys' | 'music';
      mouthOffset: QortinoMouthOffset;
      /** Null where Qortino AI can't run: the bubble opens nothing. */
      onQuipTap: (() => void) | null;
      onQuipTypingChange: (typing: boolean) => void;
      /** A line from his mouth, when no other message is up. */
      quip?: ActiveQortinoQuip | null;
      onMascotDragOver?: (event: ReactDragEvent<HTMLDivElement>) => void;
      onMascotDrop?: (event: ReactDragEvent<HTMLDivElement>) => void;
      onMascotPointerCancel?: () => void;
      onMascotPointerDown?: (event: ReactPointerEvent<HTMLDivElement>) => void;
      onMascotPointerMove?: (event: ReactPointerEvent<HTMLDivElement>) => void;
      onMascotPointerRelease?: () => void;
      showConfetti?: boolean;
      statusLabel: string;
    }) => {
      const shouldShowQortinoConfetti = showConfetti;
      // Qortino's name and status.
      const nameAndStatus = (
        <Box
          sx={{
            alignItems: 'flex-start',
            display: 'flex',
            justifyContent: 'flex-end',
            mb: compact ? 0 : 1.05,
            mt: compact ? 0 : '10px',
            ...(compact ? { alignSelf: 'stretch' } : {}),
            position: 'relative',
            zIndex: 1,
          }}
        >
          <Box
            sx={{
              alignItems: compact ? 'center' : 'flex-start',
              display: 'flex',
              // Compact: the status before the name, on one line.
              flexDirection: compact ? 'row-reverse' : 'column',
              gap: compact ? '6px' : '3px',
              minWidth: '78px',
            }}
          >
            <Typography
              sx={{
                color: workspaceLabelColor,
                fontSize: '0.68rem',
                fontWeight: 700,
                letterSpacing: '0.14em',
                transform: compact
                  ? 'none'
                  : `translate(${qortinoCompanionDebug.nameOffsetX}px, ${qortinoCompanionDebug.nameOffsetY + 1}px)`,
                textTransform: 'uppercase',
              }}
            >
              QORTINO
            </Typography>
            <Box
              sx={{
                alignSelf: compact ? 'center' : 'flex-start',
                overflow: 'visible',
                position: 'relative',
                transform: compact
                  ? 'none'
                  : `translate(${qortinoCompanionDebug.statusOffsetX}px, ${qortinoCompanionDebug.statusOffsetY + 5}px)`,
              }}
            >
              <Box
                sx={{
                  border: '1px solid transparent',
                  borderRadius: '4px',
                  px: '3px',
                  py: '1px',
                  visibility: 'hidden',
                }}
              >
                <Typography
                  sx={{
                    color: 'transparent',
                    fontSize: '0.58rem',
                    fontWeight: 700,
                    letterSpacing: '0.02em',
                  }}
                >
                  {QORTINO_STATUS_REFERENCE_LABEL}
                </Typography>
              </Box>
              <Box
                sx={{
                  background: alpha('#8DB8FF', isDarkMode ? 0.1 : 0.18),
                  border: `1px solid ${alpha('#8DB8FF', isDarkMode ? 0.32 : 0.4)}`,
                  borderRadius: '4px',
                  boxShadow: `inset 0 1px 0 ${alpha(
                    theme.palette.common.white,
                    isDarkMode ? 0.08 : 0.22
                  )}`,
                  position: 'absolute',
                  px: '3px',
                  py: '1px',
                  right: 0,
                  top: 0,
                }}
              >
                <Typography
                  sx={{
                    color: isDarkMode
                      ? alpha('#FFFFFF', 0.98)
                      : alpha('#2A4F86', 0.95),
                    fontSize: '0.58rem',
                    fontWeight: 700,
                    letterSpacing: '0.02em',
                    // A status of two words stays on one line.
                    whiteSpace: 'nowrap',
                  }}
                >
                  {statusLabel}
                </Typography>
              </Box>
            </Box>
          </Box>
        </Box>
      );

      return (
        <Box
          sx={{
            background:
              theme.palette.mode === 'dark'
                ? `linear-gradient(90deg, ${alpha('#23324A', 0.08)} 0%, ${alpha(
                    '#1D2A3C',
                    0.06
                  )} 20%, ${alpha('#141B25', 0.03)} 38%, ${alpha('#11161E', 0)} 62%), radial-gradient(88% 78% at 8% 96%, ${alpha(
                    '#23324A',
                    0.16
                  )} 0%, ${alpha('#1A2534', 0.08)} 24%, ${alpha('#11161E', 0)} 68%), linear-gradient(180deg, ${alpha(
                    '#13171D',
                    0.98
                  )} 0%, ${alpha('#0E1319', 1)} 100%)`
                : `linear-gradient(90deg, ${alpha('#D8E8FF', 0.08)} 0%, ${alpha(
                    '#E7F0FB',
                    0.06
                  )} 22%, ${alpha('#F4F7FB', 0.03)} 40%, ${alpha('#FFFFFF', 0)} 64%), radial-gradient(88% 78% at 8% 96%, ${alpha(
                    '#D8E8FF',
                    0.18
                  )} 0%, ${alpha('#E7F0FB', 0.08)} 24%, ${alpha('#FFFFFF', 0)} 68%), linear-gradient(180deg, ${alpha(
                    '#F4F7FB',
                    0.98
                  )} 0%, ${alpha('#EEF3F8', 1)} 100%)`,
            minHeight: 0,
            mt: 0,
            overflow: 'hidden',
            position: 'relative',
            px: 2,
            // A little under the 23 rows Qortino's window starts with
            // (HOME_GRID_QORTINO_H), whatever the fonts, so the left column
            // ends level with the others.
            pb: compact ? 0.5 : 1,
            pt: 0,
            ...(compact
              ? {
                  display: 'flex',
                  flex: '1 1 auto',
                  flexDirection: 'column',
                  justifyContent: 'center',
                }
              : {}),
          }}
        >
          <DotPattern
            color={isDarkMode ? '#8DB8FF' : '#6EA5FF'}
            cr={1.15}
            cx={1}
            cy={1}
            height={17}
            width={17}
            sx={{
              opacity: isDarkMode ? 0.5 : 0.34,
              pointerEvents: 'none',
              transform: 'translate(-4px, 6px)',
              zIndex: 0,
              maskImage:
                'radial-gradient(70% 76% at 18% 76%, rgba(255,255,255,0.98) 0%, rgba(255,255,255,0.86) 26%, rgba(255,255,255,0.44) 52%, rgba(255,255,255,0.14) 69%, transparent 84%), linear-gradient(to right, rgba(255,255,255,0.92) 0%, rgba(255,255,255,0.38) 34%, transparent 62%)',
              WebkitMaskImage:
                'radial-gradient(70% 76% at 18% 76%, rgba(255,255,255,0.98) 0%, rgba(255,255,255,0.86) 26%, rgba(255,255,255,0.44) 52%, rgba(255,255,255,0.14) 69%, transparent 84%), linear-gradient(to right, rgba(255,255,255,0.92) 0%, rgba(255,255,255,0.38) 34%, transparent 62%)',
            }}
          />
          {shouldShowQortinoConfetti ? (
            <Confetti
              key={`qortino-confetti-${messageKey}`}
              aria-hidden="true"
              manualstart={false}
              options={qortinoCelebrationConfettiOptions}
              style={{
                inset: 0,
                pointerEvents: 'none',
                position: 'absolute',
                width: '100%',
                height: '100%',
                zIndex: 0,
              }}
            />
          ) : null}
          <Box
            sx={{
              inset: 0,
              pointerEvents: 'none',
              position: 'absolute',
              '&::before': {
                background: subtleLine,
                content: '""',
                height: '1px',
                left: '18px',
                position: 'absolute',
                right: '18px',
                top: 0,
              },
            }}
          />
          <Box
            sx={{
              display: 'flex',
              flexDirection: 'column',
              height: compact ? 'auto' : '100%',
              transform: compact
                ? 'none'
                : `translateY(${-qortinoCompanionLift}px)`,
            }}
          >
            {compact ? null : nameAndStatus}
            <Box
              sx={{
                alignItems: compact ? 'center' : 'end',
                columnGap: 1,
                display: 'grid',
                gridTemplateColumns: `${
                  compact
                    ? Math.round(
                        qortinoMascotStageWidth * QORTINO_COMPACT_MASCOT_ZOOM
                      )
                    : qortinoMascotStageWidth
                }px minmax(0, 1fr)`,
                mt: compact ? 0 : '-11px',
                minHeight: compact
                  ? 0
                  : `${Math.max(qortinoMascotStageHeight, 96)}px`,
                position: 'relative',
                zIndex: 1,
              }}
            >
              <Box
                sx={{
                  alignItems: 'flex-end',
                  cursor: 'pointer',
                  display: 'flex',
                  justifyContent: 'center',
                  height: `${qortinoMascotStageHeight}px`,
                  overflow: 'visible',
                  touchAction: 'none',
                  transform: `translateY(${qortinoMascotCenteredOffsetY}px)`,
                  // Holding him to tickle would select him (a blue frame).
                  userSelect: 'none',
                  WebkitTouchCallout: 'none',
                  WebkitUserSelect: 'none',
                  width: `${qortinoMascotStageWidth}px`,
                  ...(compact ? { zoom: QORTINO_COMPACT_MASCOT_ZOOM } : {}),
                }}
                ref={qortinoStageRef}
                data-qortino-eyes={mascotMotion?.eyes ?? 'open'}
                data-testid="qortino-mascot-stage"
                onDragOver={onMascotDragOver}
                onDrop={onMascotDrop}
                onPointerCancel={onMascotPointerCancel}
                onPointerDown={onMascotPointerDown}
                onPointerMove={onMascotPointerMove}
                onPointerUp={onMascotPointerRelease}
                onLostPointerCapture={onMascotPointerCancel}
              >
                <QortinoMascot
                  {...mascotMotion}
                  isDarkMode={isDarkMode}
                  isTickled={isTickled}
                  isListening={isListening}
                  isTalking={isTalking}
                  lookDebug={qortinoLookDebug}
                  mood={mood}
                />
              </Box>
              <Box
                sx={{
                  alignItems: 'start',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: compact ? 0.75 : 1.02,
                  // With the ask box, it sits at his chin and what he says
                  // pops up above it, so the box never moves.
                  justifyContent: composer ? 'flex-end' : 'center',
                  minHeight: compact ? 0 : `${qortinoMascotStageHeight}px`,
                  minWidth: 0,
                  pb: composer ? '14px' : 0,
                  width: '100%',
                }}
              >
                {compact ? nameAndStatus : null}
                {displayedMessage ? (
                  <motion.div
                    initial={{ opacity: 0, y: 6 }}
                    animate={{ opacity: 1, y: 0 }}
                    transition={{ duration: 0.22, ease: 'easeOut' }}
                    style={{ minWidth: 0 }}
                  >
                    <Box
                      sx={{
                        alignSelf: 'flex-start',
                        background:
                          theme.palette.mode === 'dark'
                            ? 'linear-gradient(180deg, rgba(31,36,45,0.88) 0%, rgba(19,23,29,0.96) 100%)'
                            : 'linear-gradient(180deg, rgba(255,255,255,0.86) 0%, rgba(243,247,252,0.94) 100%)',
                        border: `1px solid ${alpha(theme.palette.common.white, isDarkMode ? 0.065 : 0.14)}`,
                        borderRadius: '15px',
                        boxShadow: `0 14px 24px ${alpha('#000', isDarkMode ? 0.18 : 0.08)}`,
                        display: 'flex',
                        maxWidth: { xs: 'calc(100% - 4px)', sm: '204px' },
                        minHeight: '76px',
                        minWidth: 0,
                        overflow: 'hidden',
                        p: 0.9,
                        position: 'relative',
                        transform: `translate(${qortinoCompanionDebug.bubbleOffsetX}px, ${
                          qortinoCompanionDebug.bubbleOffsetY + 5
                        }px)`,
                        '&::before': {
                          background: alpha(
                            theme.palette.common.white,
                            isDarkMode ? 0.07 : 0.15
                          ),
                          bottom: '14px',
                          clipPath: 'polygon(0 50%, 100% 0, 100% 100%)',
                          content: '""',
                          height: '18px',
                          left: '-12px',
                          position: 'absolute',
                          width: '12px',
                        },
                        '&::after': {
                          background:
                            theme.palette.mode === 'dark'
                              ? 'linear-gradient(180deg, rgba(31,36,45,0.88) 0%, rgba(19,23,29,0.96) 100%)'
                              : 'linear-gradient(180deg, rgba(255,255,255,0.86) 0%, rgba(243,247,252,0.94) 100%)',
                          bottom: '15px',
                          clipPath: 'polygon(0 50%, 100% 0, 100% 100%)',
                          content: '""',
                          filter: `drop-shadow(0 6px 10px ${alpha('#000', isDarkMode ? 0.12 : 0.05)})`,
                          height: '16px',
                          left: '-10px',
                          position: 'absolute',
                          width: '10px',
                        },
                      }}
                    >
                      <motion.div
                        key={messageKey}
                        initial={{ opacity: 0.35, y: 4 }}
                        animate={{ opacity: 1, y: 0 }}
                        transition={{ duration: 0.22, ease: 'easeOut' }}
                        style={{ width: '100%' }}
                      >
                        <Typography
                          sx={{
                            color: alpha(theme.palette.text.primary, 0.94),
                            display: '-webkit-box',
                            fontSize: '0.73rem',
                            fontWeight: 600,
                            letterSpacing: '-0.015em',
                            lineHeight: 1.4,
                            overflow: 'hidden',
                            overflowWrap: 'anywhere',
                            textOverflow: 'ellipsis',
                            WebkitBoxOrient: 'vertical',
                            WebkitLineClamp: 3,
                            wordBreak: 'break-word',
                          }}
                        >
                          {displayedMessage}
                        </Typography>
                      </motion.div>
                    </Box>
                  </motion.div>
                ) : (
                  <QortinoSpeechPopup
                    mouth={mouthOffset}
                    onTap={onQuipTap ?? undefined}
                    onTypingChange={onQuipTypingChange}
                    quip={quip}
                  />
                )}
                {composer}
              </Box>
            </Box>
          </Box>
        </Box>
      );
    },
    [
      isDarkMode,
      qortinoCompanionLift,
      qortinoCompanionDebug.bubbleOffsetX,
      qortinoCompanionDebug.bubbleOffsetY,
      qortinoCompanionDebug.nameOffsetX,
      qortinoCompanionDebug.nameOffsetY,
      qortinoCompanionDebug.statusOffsetX,
      qortinoCompanionDebug.statusOffsetY,
      qortinoLookDebug,
      qortinoMascotCenteredOffsetY,
      qortinoMascotStageHeight,
      qortinoMascotStageWidth,
      qortinoCelebrationConfettiOptions,
      subtleLine,
      theme,
      workspaceLabelColor,
    ]
  );

  const qortinoCompanionSection = renderQortinoCompanionPreviewSection({
    compact: isOnboardingVisible,
    composer: showQortinoComposer ? (
      <QortinoHomeComposer
        onFocusChange={setQortinoComposerFocused}
        onSend={handleQortinoAsk}
      />
    ) : null,
    displayedMessage: qortinoDisplayedMessage,
    isTickled: isQortinoTickled,
    isListening: isMusicOn && workspaceState.musicPlaying,
    isTalking: qortinoIsTalking,
    mascotMotion: {
      // The antenna lights up while he listens: to the ask box, to his own
      // words, or to the music.
      antennaGlow:
        qortinoComposerFocused ||
        qortinoQuipTyping ||
        (isMusicOn && workspaceState.musicPlaying),
      chattering: qortinoQuipTyping,
      dozing: qortinoSleepy && qortinoEyesFlash == null,
      eyes: qortinoEyesFlash ?? (qortinoSleepy ? 'sleepy' : 'open'),
      gaze: qortinoMascotGaze,
      // Once the account is set up, he looks around now and then.
      glancing: hasName && resolvedHasAvatar && !isOnboardingVisible,
      hopKey: qortinoHopKey,
    },
    mouthOffset: qortinoMouthOffset,
    onQuipTap: qortinoAiPossible ? handleQortinoQuipTap : null,
    onQuipTypingChange: setQortinoQuipTyping,
    quip: qortinoQuip,
    messageKey: qortinoGratefulState
      ? `grateful-${qortinoGratefulState.nonce}`
      : (qortinoDisplayedMessage ?? 'empty'),
    mood: qortinoMood,
    onMascotDragOver: handleQortinoDonationDragOver,
    onMascotDrop: handleQortinoDonationDrop,
    onMascotPointerCancel: endQortinoPress,
    onMascotPointerDown: handleQortinoPointerDown,
    onMascotPointerMove: handleQortinoPointerMove,
    onMascotPointerRelease: handleQortinoPointerRelease,
    showConfetti:
      showOnboardingCompletionConfetti && Boolean(postOnboardingMessage),
    statusLabel: qortinoStatusLabel,
  });
  const qortinoDonationOverlayMessage = truncateQortinoBubbleMessage(
    qortinoDonationOverlayState?.message ?? null,
    84
  );
  const qortinoDonationOverlay = (
    <AnimatePresence initial={false} mode="wait">
      {qortinoDonationOverlayState ? (
        <Portal>
          <Box
            sx={{
              bottom: 26,
              display: 'flex',
              left: 26,
              pointerEvents: 'none',
              position: 'fixed',
              zIndex: 1505,
            }}
          >
            <motion.div
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{ opacity: 0, y: 10, scale: 0.995 }}
              initial={{ opacity: 0, y: 12, scale: 0.985 }}
              key={qortinoDonationOverlayState.nonce}
              transition={{ duration: 0.3, ease: 'easeOut' }}
            >
              <Box
                sx={{
                  alignItems: 'flex-end',
                  display: 'flex',
                  gap: 1.7,
                }}
              >
                <Box
                  sx={{
                    alignItems: 'flex-end',
                    display: 'flex',
                    height: `${QORTINO_MASCOT_SIZE + 34}px`,
                    justifyContent: 'center',
                    position: 'relative',
                    width: `${QORTINO_MASCOT_SIZE + 18}px`,
                  }}
                >
                  <Box
                    sx={{
                      background: `radial-gradient(ellipse at center, ${alpha(
                        '#05070C',
                        isDarkMode ? 0.28 : 0.12
                      )} 0%, ${alpha('#05070C', 0)} 72%)`,
                      bottom: 8,
                      filter: 'blur(12px)',
                      height: '16px',
                      left: '50%',
                      position: 'absolute',
                      transform: 'translateX(-50%)',
                      width: `${Math.round(QORTINO_MASCOT_SIZE * 0.62)}px`,
                      zIndex: 0,
                    }}
                  />
                  <Box
                    sx={{
                      transform: 'translateY(-3px) scale(1.02)',
                      transformOrigin: 'center bottom',
                      zIndex: 1,
                    }}
                  >
                    <QortinoMascot
                      isDarkMode={isDarkMode}
                      isListening={false}
                      isTalking
                      isTickled={false}
                      lookDebug={qortinoLookDebug}
                      mood="celebrate"
                    />
                  </Box>
                </Box>
                <Box
                  sx={{
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 0.7,
                    maxWidth: 'min(340px, calc(100vw - 170px))',
                    minWidth: 0,
                    pb: 0.35,
                  }}
                >
                  <Box
                    sx={{
                      alignItems: 'center',
                      display: 'flex',
                      gap: 0.8,
                      minWidth: 0,
                      pl: 0.15,
                    }}
                  >
                    <Typography
                      sx={{
                        color: alpha('#EEF5FF', 0.7),
                        fontSize: '0.72rem',
                        fontWeight: 700,
                        letterSpacing: '0.18em',
                        textTransform: 'uppercase',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      QORTINO
                    </Typography>
                    <Box
                      sx={{
                        background: alpha('#8DB8FF', isDarkMode ? 0.1 : 0.18),
                        border: `1px solid ${alpha('#8DB8FF', isDarkMode ? 0.32 : 0.4)}`,
                        borderRadius: '6px',
                        boxShadow: `inset 0 1px 0 ${alpha(
                          theme.palette.common.white,
                          isDarkMode ? 0.08 : 0.22
                        )}`,
                        flexShrink: 0,
                        px: '4px',
                        py: '2px',
                      }}
                    >
                      <Typography
                        sx={{
                          color: alpha('#FFFFFF', 0.98),
                          fontSize: '0.58rem',
                          fontWeight: 700,
                          letterSpacing: '0.02em',
                        }}
                      >
                        happy
                      </Typography>
                    </Box>
                  </Box>
                  <Box
                    sx={{
                      background:
                        theme.palette.mode === 'dark'
                          ? `linear-gradient(180deg, ${alpha('#1D232C', 0.98)} 0%, ${alpha(
                              '#161B23',
                              0.995
                            )} 100%)`
                          : `linear-gradient(180deg, ${alpha('#FFFFFF', 0.95)} 0%, ${alpha(
                              '#F2F6FB',
                              0.98
                            )} 100%)`,
                      border: `1px solid ${alpha(
                        theme.palette.common.white,
                        isDarkMode ? 0.09 : 0.18
                      )}`,
                      borderRadius: '16px',
                      boxShadow: `0 12px 28px ${alpha(
                        '#000000',
                        isDarkMode ? 0.26 : 0.1
                      )}, inset 0 1px 0 ${alpha('#FFFFFF', isDarkMode ? 0.05 : 0.6)}`,
                      minHeight: '74px',
                      px: 2,
                      py: 1.45,
                      position: 'relative',
                      '&::before': {
                        background:
                          theme.palette.mode === 'dark'
                            ? `linear-gradient(135deg, ${alpha('#FFFFFF', 0.028)} 0%, ${alpha(
                                '#FFFFFF',
                                0
                              )} 60%)`
                            : `linear-gradient(135deg, ${alpha('#FFFFFF', 0.42)} 0%, ${alpha(
                                '#FFFFFF',
                                0
                              )} 58%)`,
                        borderRadius: 'inherit',
                        content: '""',
                        inset: '1px',
                        pointerEvents: 'none',
                        position: 'absolute',
                      },
                    }}
                  >
                    <Typography
                      sx={{
                        color: alpha('#F6F8FF', 0.98),
                        display: '-webkit-box',
                        fontSize: '0.95rem',
                        fontWeight: 700,
                        letterSpacing: '-0.014em',
                        lineHeight: 1.34,
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        WebkitBoxOrient: 'vertical',
                        WebkitLineClamp: 3,
                        wordBreak: 'break-word',
                      }}
                    >
                      {qortinoDonationOverlayMessage}
                    </Typography>
                  </Box>
                </Box>
              </Box>
            </motion.div>
          </Box>
        </Portal>
      ) : null}
    </AnimatePresence>
  );

  const windowPanelSx = {
    ...dashboardPanelSx(theme, 'base'),
    borderRadius: '18px',
    containerName: 'qortino-card',
    containerType: 'inline-size',
    display: 'flex',
    flexDirection: 'column',
    overflow: 'hidden',
    position: 'relative',
    width: '100%',
  } as const;

  // Qortino's window takes the height of what it shows.
  const qortinoWindow = (
    <Box
      ref={panelRef}
      data-qortino-part="qortino"
      sx={
        // Under Getting started Home gives the window a height of its own
        // (homeGridForGettingStarted): it fills it.
        isOnboardingVisible
          ? { ...windowPanelSx, height: '100%' }
          : windowPanelSx
      }
      onMouseMove={handleDashboardPanelPointerMove}
      onMouseLeave={handleDashboardPanelPointerLeave}
    >
      <ErrorBoundary
        fallback={
          <QortinoSectionRuntimeFallback
            body={qw(
              'runtime_qortino_body',
              'The rest of Home is still safe. Refresh the Hub and if this keeps happening we will trace the exact crash from here.'
            )}
            theme={theme}
            title={qw('runtime_qortino_title', 'QORTINO hit a runtime snag.')}
            variant="qortino"
          />
        }
      >
        {gettingStartedSection}
        {qortinoCompanionSection}
      </ErrorBoundary>
    </Box>
  );

  const workspaceWindow = (key: string) => (
    <Box
      data-qortino-part="workspace"
      sx={{ ...windowPanelSx, height: '100%' }}
      onMouseMove={handleDashboardPanelPointerMove}
      onMouseLeave={handleDashboardPanelPointerLeave}
    >
      <ErrorBoundary
        fallback={
          <QortinoSectionRuntimeFallback
            body={qw(
              'runtime_workspace_bay_body',
              'The rest of Home is still safe. Refresh the Hub and if this keeps happening we will trace the exact crash from here.'
            )}
            theme={theme}
            title={qw(
              'runtime_workspace_bay_title',
              'This workspace hit a runtime snag.'
            )}
            variant="workspace"
          />
        }
      >
        {renderWorkspace(key)}
      </ErrorBoundary>
    </Box>
  );

  return (
    <>
      {qortinoNode ? createPortal(qortinoWindow, qortinoNode) : null}
      {(workspaces ?? []).map((place) =>
        place.node
          ? createPortal(
              workspaceWindow(place.key),
              place.node,
              `workspace:${place.key}`
            )
          : null
      )}
      {qortinoDonationOverlay}
      {openModulePickerDialog ? (
        <Dialog
          open
          onClose={() => setOpenModulePickerDialog(false)}
          BackdropProps={{
            sx: {
              backdropFilter: 'blur(10px)',
              background: alpha('#04070C', 0.42),
            },
          }}
          PaperProps={{
            sx: {
              background:
                theme.palette.mode === 'dark'
                  ? 'linear-gradient(180deg, rgba(26,30,37,0.96) 0%, rgba(18,21,27,0.98) 100%)'
                  : 'linear-gradient(180deg, rgba(255,255,255,0.94) 0%, rgba(246,248,251,0.98) 100%)',
              border: `1px solid ${alpha(theme.palette.common.white, isDarkMode ? 0.08 : 0.16)}`,
              borderRadius: '18px',
              boxShadow: `0 26px 60px ${alpha('#000', 0.34)}`,
              maxWidth: '420px',
              width: 'calc(100% - 32px)',
            },
          }}
        >
          <DialogTitle
            sx={{
              alignItems: 'center',
              display: 'flex',
              justifyContent: 'space-between',
              pb: 1,
            }}
          >
            <Box>
              <Typography sx={{ fontSize: '1rem', fontWeight: 700 }}>
                {qw('dialog_module_title', 'Choose a module')}
              </Typography>
              <Typography
                sx={{
                  color: alpha(theme.palette.text.secondary, 0.78),
                  fontSize: '0.76rem',
                  mt: 0.3,
                }}
              >
                {qw(
                  'dialog_module_subtitle',
                  'Pick what this workspace shows.'
                )}
              </Typography>
            </Box>
            <IconButton
              onClick={() => setOpenModulePickerDialog(false)}
              size="small"
            >
              <CloseRoundedIcon />
            </IconButton>
          </DialogTitle>
          <DialogContent
            sx={{
              display: 'flex',
              flexDirection: 'column',
              gap: 0.8,
              pb: 2.1,
            }}
          >
            {workspaceModules.map((module) => (
              <ButtonBase
                key={module.key}
                onClick={() => handleSelectWorkspaceModule(module)}
                sx={{
                  alignItems: 'center',
                  background:
                    theme.palette.mode === 'dark'
                      ? 'rgba(255,255,255,0.03)'
                      : 'rgba(20,24,32,0.03)',
                  border: `1px solid ${alpha(theme.palette.common.white, isDarkMode ? 0.06 : 0.12)}`,
                  borderRadius: '14px',
                  display: 'grid',
                  gap: '12px',
                  gridTemplateColumns: '40px minmax(0, 1fr)',
                  px: 1,
                  py: 0.95,
                  textAlign: 'left',
                  transition:
                    'transform 120ms ease, border-color 140ms ease, box-shadow 140ms ease',
                  '&:hover': {
                    borderColor: alpha('#8DB8FF', 0.24),
                    boxShadow: `0 8px 20px ${alpha('#000', 0.16)}`,
                    transform: 'translateY(-1px)',
                  },
                }}
              >
                <Box
                  sx={{
                    alignItems: 'center',
                    background: alpha('#8DB8FF', 0.12),
                    borderRadius: '12px',
                    color: alpha('#A8CAFF', 0.96),
                    display: 'flex',
                    height: '40px',
                    justifyContent: 'center',
                    width: '40px',
                  }}
                >
                  <module.icon sx={{ fontSize: '19px' }} />
                </Box>
                <Box sx={{ minWidth: 0 }}>
                  <Typography sx={{ fontSize: '0.82rem', fontWeight: 700 }}>
                    {module.label}
                  </Typography>
                  <Typography
                    sx={{
                      color: alpha(theme.palette.text.secondary, 0.7),
                      fontSize: '0.68rem',
                      lineHeight: 1.4,
                      mt: 0.2,
                    }}
                  >
                    {module.description}
                  </Typography>
                  {module.mode === 'music' &&
                  musicWorkspaceTitle &&
                  musicWorkspaceKey !== pickerWorkspaceKey ? (
                    <Typography
                      sx={{
                        color: curatedAccentBlue,
                        fontSize: '0.66rem',
                        fontWeight: 600,
                        lineHeight: 1.4,
                        mt: 0.3,
                      }}
                    >
                      {qw(
                        'modules_music_elsewhere',
                        'In {{window}} now. Picked here, it moves here.',
                        { window: musicWorkspaceTitle }
                      )}
                    </Typography>
                  ) : null}
                </Box>
              </ButtonBase>
            ))}
          </DialogContent>
        </Dialog>
      ) : null}

      <Dialog
        open={openHotkeyPickerDialog}
        onClose={() => setOpenHotkeyPickerDialog(false)}
        BackdropProps={{
          sx: {
            backdropFilter: 'blur(10px)',
            background: alpha('#04070C', 0.42),
          },
        }}
        PaperProps={{
          sx: {
            background:
              theme.palette.mode === 'dark'
                ? 'linear-gradient(180deg, rgba(26,30,37,0.96) 0%, rgba(18,21,27,0.98) 100%)'
                : 'linear-gradient(180deg, rgba(255,255,255,0.94) 0%, rgba(246,248,251,0.98) 100%)',
            border: `1px solid ${alpha(theme.palette.common.white, isDarkMode ? 0.08 : 0.16)}`,
            borderRadius: '18px',
            boxShadow: `0 26px 60px ${alpha('#000', 0.34)}`,
            display: 'flex',
            flexDirection: 'column',
            maxHeight: 'min(90vh, 946px)',
            maxWidth: '568px',
            width: 'calc(100% - 32px)',
          },
        }}
      >
        <DialogTitle
          sx={{
            alignItems: 'center',
            display: 'flex',
            justifyContent: 'space-between',
            pb: 1,
          }}
        >
          <Box>
            <Typography sx={{ fontSize: '1rem', fontWeight: 700 }}>
              {qw('dialog_hotkeys_title', 'Select hotkeys')}
            </Typography>
            <Typography
              sx={{
                color: alpha(theme.palette.text.secondary, 0.78),
                fontSize: '0.76rem',
                mt: 0.3,
              }}
            >
              {qw(
                'dialog_hotkeys_subtitle',
                'Saved automatically for this account.'
              )}
            </Typography>
          </Box>
          <IconButton
            onClick={() => setOpenHotkeyPickerDialog(false)}
            size="small"
          >
            <CloseRoundedIcon />
          </IconButton>
        </DialogTitle>
        <DialogContent
          sx={{
            display: 'flex',
            flex: '1 1 auto',
            flexDirection: 'column',
            gap: 1.1,
            minHeight: 0,
            overflow: 'hidden',
            pb: 2.1,
          }}
        >
          <Box
            sx={{
              alignSelf: 'center',
              display: 'grid',
              gap: '8px',
              gridTemplateColumns: 'repeat(3, minmax(0, 1fr))',
              maxWidth: '348px',
              px: '8px',
              width: '100%',
            }}
          >
            {pickerHotkeys.map((appName, index) => {
              const app = appName ? resolveHotkeyApp(appName) : null;
              const isActive = selectedHotkeySlot === index;

              return (
                <ButtonBase
                  key={`picker-slot-${index}`}
                  onClick={() => setSelectedHotkeySlot(index)}
                  sx={{
                    alignItems: 'center',
                    background:
                      theme.palette.mode === 'dark'
                        ? alpha('#1D222A', isActive ? 0.96 : 0.76)
                        : alpha('#F4F7FB', isActive ? 0.98 : 0.88),
                    border: `1px solid ${alpha(
                      isActive ? '#8DB8FF' : theme.palette.common.white,
                      isDarkMode ? (isActive ? 0.26 : 0.06) : 0.14
                    )}`,
                    borderRadius: '14px',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 0.5,
                    minHeight: 0,
                    px: 0.55,
                    py: 0.55,
                    aspectRatio: '1 / 1',
                    position: 'relative',
                  }}
                >
                  {app ? (
                    <ButtonBase
                      aria-label={qw(
                        'a11y_clear_hotkey_slot',
                        'Clear slot {{n}}',
                        {
                          n: index + 1,
                        }
                      )}
                      onClick={(event) => {
                        event.preventDefault();
                        event.stopPropagation();
                        handleClearHotkey(index);
                      }}
                      sx={{
                        alignItems: 'center',
                        color: alpha(theme.palette.text.secondary, 0.68),
                        display: 'inline-flex',
                        height: '16px',
                        justifyContent: 'center',
                        position: 'absolute',
                        right: '6px',
                        top: '6px',
                        transition: 'color 140ms ease, text-shadow 140ms ease',
                        width: '16px',
                        '&:hover': {
                          color: curatedAccentBlue,
                          textShadow: `0 0 8px ${alpha(
                            GROUP_ACTIVITY_BLUE.primary,
                            isDarkMode ? 0.18 : 0.1
                          )}`,
                        },
                      }}
                    >
                      <CloseRoundedIcon sx={{ fontSize: '12px' }} />
                    </ButtonBase>
                  ) : null}
                  {app ? (
                    <>
                      <HotkeyAppAvatar
                        appName={app.appName}
                        radius={11}
                        size={28}
                      />
                      <Typography
                        sx={{
                          display: '-webkit-box',
                          fontSize: '0.56rem',
                          fontWeight: 700,
                          lineHeight: 1.12,
                          overflow: 'hidden',
                          textAlign: 'center',
                          WebkitBoxOrient: 'vertical',
                          WebkitLineClamp: 2,
                        }}
                      >
                        {app.label}
                      </Typography>
                    </>
                  ) : (
                    <>
                      <AddRoundedIcon
                        sx={{
                          color: alpha(theme.palette.text.secondary, 0.58),
                          fontSize: '17px',
                        }}
                      />
                      <Typography
                        sx={{
                          color: alpha(theme.palette.text.secondary, 0.72),
                          fontSize: '0.54rem',
                          fontWeight: 600,
                        }}
                      >
                        {qw('hotkey_slot_number', 'Slot {{n}}', {
                          n: index + 1,
                        })}
                      </Typography>
                    </>
                  )}
                </ButtonBase>
              );
            })}
          </Box>

          <Box
            component="input"
            onChange={(event: React.ChangeEvent<HTMLInputElement>) =>
              setHotkeySearchQuery(event.target.value)
            }
            placeholder={qw('search_placeholder_qapps', 'Search Q-Apps')}
            sx={{
              appearance: 'none',
              background:
                theme.palette.mode === 'dark'
                  ? 'rgba(255,255,255,0.035)'
                  : 'rgba(12,20,32,0.045)',
              border: `1px solid ${alpha(theme.palette.common.white, isDarkMode ? 0.06 : 0.12)}`,
              borderRadius: '12px',
              color: theme.palette.text.primary,
              font: 'inherit',
              fontSize: '0.82rem',
              outline: 'none',
              px: 1.25,
              py: 0.9,
              '&::placeholder': {
                color: alpha(theme.palette.text.secondary, 0.64),
              },
            }}
            value={hotkeySearchQuery}
          />

          <Box
            sx={{
              display: 'flex',
              flex: 1,
              flexDirection: 'column',
              gap: 0.9,
              minHeight: 0,
            }}
          >
            <HotkeyPickerVirtualScroll
              key={`${debouncedHotkeySearchQuery}:${hotkeyPickerRows.length}`}
              renderRow={renderHotkeyPickerRow}
              rows={hotkeyPickerRows}
            />

            {filteredHotkeyCatalog.length === 0 && (
              <Box
                sx={{
                  alignItems: 'center',
                  border: `1px solid ${alpha(theme.palette.common.white, isDarkMode ? 0.06 : 0.12)}`,
                  borderRadius: '14px',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 0.35,
                  justifyContent: 'center',
                  minHeight: '84px',
                  px: 1.2,
                  py: 1,
                  textAlign: 'center',
                }}
              >
                {isHotkeyAppsLoading ? (
                  <>
                    <CircularProgress size={18} thickness={4} />
                    <Typography
                      sx={{
                        color: alpha(theme.palette.text.secondary, 0.68),
                        fontSize: '0.64rem',
                        lineHeight: 1.4,
                      }}
                    >
                      {qw(
                        'hotkeys_loading_library',
                        'Loading Q-Apps library...'
                      )}
                    </Typography>
                  </>
                ) : (
                  <>
                    <Typography
                      sx={{
                        color: alpha(theme.palette.text.primary, 0.88),
                        fontSize: '0.76rem',
                        fontWeight: 700,
                      }}
                    >
                      {hotkeyAppsError
                        ? qw('hotkeys_unavailable_title', 'Q-Apps unavailable')
                        : qw('hotkeys_no_match_title', 'No Q-Apps match yet')}
                    </Typography>
                    <Typography
                      sx={{
                        color: alpha(theme.palette.text.secondary, 0.68),
                        fontSize: '0.64rem',
                        lineHeight: 1.4,
                        maxWidth: '28ch',
                      }}
                    >
                      {hotkeyAppsError ||
                        qw(
                          'hotkeys_no_match_hint',
                          'Try another app name to wire a shortcut into the selected slot.'
                        )}
                    </Typography>
                  </>
                )}
              </Box>
            )}
          </Box>
        </DialogContent>
      </Dialog>

      <Dialog
        open={openMusicSearchDialog}
        onClose={() => setOpenMusicSearchDialog(false)}
        BackdropProps={{
          sx: {
            backdropFilter: 'blur(10px)',
            background: alpha('#04070C', 0.42),
          },
        }}
        PaperProps={{
          sx: {
            background:
              theme.palette.mode === 'dark'
                ? 'linear-gradient(180deg, rgba(26,30,37,0.96) 0%, rgba(18,21,27,0.98) 100%)'
                : 'linear-gradient(180deg, rgba(255,255,255,0.94) 0%, rgba(246,248,251,0.98) 100%)',
            border: `1px solid ${alpha(theme.palette.common.white, isDarkMode ? 0.08 : 0.16)}`,
            borderRadius: '18px',
            boxShadow: `0 26px 60px ${alpha('#000', 0.34)}`,
            maxWidth: '480px',
            width: 'calc(100% - 32px)',
          },
        }}
      >
        <DialogTitle
          sx={{
            alignItems: 'center',
            display: 'flex',
            justifyContent: 'space-between',
            pb: 1,
          }}
        >
          <Box>
            <Typography sx={{ fontSize: '1rem', fontWeight: 700 }}>
              {qw('dialog_music_search_title', 'Search Earbump')}
            </Typography>
            <Typography
              sx={{
                color: alpha(theme.palette.text.secondary, 0.78),
                fontSize: '0.76rem',
                mt: 0.3,
              }}
            >
              {qw(
                'dialog_music_search_subtitle',
                'Find a track and press play to put it in the player.'
              )}
            </Typography>
          </Box>
          <IconButton
            onClick={() => setOpenMusicSearchDialog(false)}
            size="small"
          >
            <CloseRoundedIcon />
          </IconButton>
        </DialogTitle>
        <DialogContent
          sx={{ display: 'flex', flexDirection: 'column', gap: 1.1, pb: 2.1 }}
        >
          <Box
            component="input"
            onChange={(event: React.ChangeEvent<HTMLInputElement>) =>
              applyWorkspaceState((current) => ({
                ...current,
                musicQuery: event.target.value,
              }))
            }
            placeholder={qw(
              'search_placeholder_tracks',
              'Search tracks or artists'
            )}
            sx={{
              appearance: 'none',
              background:
                theme.palette.mode === 'dark'
                  ? 'rgba(255,255,255,0.035)'
                  : 'rgba(12,20,32,0.045)',
              border: `1px solid ${alpha(theme.palette.common.white, isDarkMode ? 0.06 : 0.12)}`,
              borderRadius: '12px',
              color: theme.palette.text.primary,
              font: 'inherit',
              fontSize: '0.82rem',
              outline: 'none',
              px: 1.25,
              py: 0.9,
              '&::placeholder': {
                color: alpha(theme.palette.text.secondary, 0.64),
              },
            }}
            value={workspaceState.musicQuery}
          />

          <Box sx={{ display: 'flex', flexDirection: 'column', gap: 0.75 }}>
            <Typography
              sx={{
                color: alpha(theme.palette.text.secondary, 0.68),
                fontSize: '0.66rem',
                fontWeight: 700,
                letterSpacing: '0.08em',
                textTransform: 'uppercase',
              }}
            >
              {workspaceState.musicQuery.trim()
                ? qw('music_section_results', 'Results')
                : qw('music_section_discovery', 'Discovery')}
            </Typography>
            <Box sx={{ display: 'flex', flexDirection: 'column', gap: 0.55 }}>
              {isMusicBrowserLoading ? (
                <Box
                  sx={{
                    alignItems: 'center',
                    border: `1px solid ${alpha(theme.palette.common.white, isDarkMode ? 0.06 : 0.12)}`,
                    borderRadius: '14px',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 0.8,
                    justifyContent: 'center',
                    minHeight: '96px',
                    px: 1.2,
                    py: 1,
                    textAlign: 'center',
                  }}
                >
                  <CircularProgress size={20} thickness={4.2} />
                  <Typography
                    sx={{
                      color: alpha(theme.palette.text.secondary, 0.74),
                      fontSize: '0.68rem',
                      fontWeight: 600,
                    }}
                  >
                    {musicSearchQuery
                      ? qw(
                          'music_loading_search',
                          'Searching the EarBump library...'
                        )
                      : qw(
                          'music_loading_discovery',
                          'Loading EarBump discovery...'
                        )}
                  </Typography>
                </Box>
              ) : null}
              {!isMusicBrowserLoading && musicBrowserError ? (
                <Box
                  sx={{
                    alignItems: 'center',
                    border: `1px solid ${alpha(theme.palette.common.white, isDarkMode ? 0.06 : 0.12)}`,
                    borderRadius: '14px',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 0.35,
                    justifyContent: 'center',
                    minHeight: '88px',
                    px: 1.2,
                    py: 1,
                    textAlign: 'center',
                  }}
                >
                  <Typography
                    sx={{
                      color: alpha(theme.palette.text.primary, 0.88),
                      fontSize: '0.78rem',
                      fontWeight: 700,
                    }}
                  >
                    {qw('music_quiet_title', 'EarBump is quiet right now')}
                  </Typography>
                  <Typography
                    sx={{
                      color: alpha(theme.palette.text.secondary, 0.68),
                      fontSize: '0.64rem',
                      lineHeight: 1.4,
                      maxWidth: '30ch',
                    }}
                  >
                    {musicBrowserError}
                  </Typography>
                </Box>
              ) : null}
              {!isMusicBrowserLoading && !musicBrowserError
                ? browserTracks.map((track) => (
                    <ButtonBase
                      key={track.id}
                      onClick={() => handleSelectTrackFromBrowser(track.id)}
                      sx={{
                        alignItems: 'center',
                        background:
                          theme.palette.mode === 'dark'
                            ? 'rgba(255,255,255,0.03)'
                            : 'rgba(20,24,32,0.03)',
                        border: `1px solid ${alpha(theme.palette.common.white, isDarkMode ? 0.06 : 0.12)}`,
                        borderRadius: '14px',
                        display: 'grid',
                        gap: '12px',
                        gridTemplateColumns: '42px minmax(0, 1fr) auto auto',
                        px: 0.85,
                        py: 0.75,
                        textAlign: 'left',
                      }}
                    >
                      <MusicCoverArt size={42} track={track} />
                      <Box sx={{ minWidth: 0 }}>
                        <Typography
                          sx={{
                            color: alpha(theme.palette.text.primary, 0.9),
                            fontSize: '0.78rem',
                            fontWeight: 700,
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                          }}
                        >
                          {track.title}
                        </Typography>
                        <Typography
                          sx={{
                            color: alpha(theme.palette.text.secondary, 0.72),
                            fontSize: '0.64rem',
                            mt: 0.2,
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                          }}
                        >
                          {`${track.artist} ${qw(
                            'track_meta_separator',
                            '\u00b7'
                          )} ${track.uploaded}`}
                        </Typography>
                      </Box>
                      <Typography
                        sx={{
                          color: alpha(theme.palette.text.secondary, 0.68),
                          fontSize: '0.62rem',
                          fontWeight: 600,
                          whiteSpace: 'nowrap',
                        }}
                      >
                        {track.length}
                      </Typography>
                      <Box
                        sx={{
                          alignItems: 'center',
                          background: alpha('#8DB8FF', 0.12),
                          borderRadius: '10px',
                          color: alpha('#A9C9FF', 0.95),
                          display: 'flex',
                          height: '30px',
                          justifyContent: 'center',
                          width: '30px',
                        }}
                      >
                        <PlayArrowRoundedIcon sx={{ fontSize: '18px' }} />
                      </Box>
                    </ButtonBase>
                  ))
                : null}
              {!isMusicBrowserLoading &&
              !musicBrowserError &&
              browserTracks.length === 0 ? (
                <Box
                  sx={{
                    alignItems: 'center',
                    border: `1px solid ${alpha(theme.palette.common.white, isDarkMode ? 0.06 : 0.12)}`,
                    borderRadius: '14px',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 0.35,
                    justifyContent: 'center',
                    minHeight: '88px',
                    px: 1.2,
                    py: 1,
                    textAlign: 'center',
                  }}
                >
                  <Typography
                    sx={{
                      color: alpha(theme.palette.text.primary, 0.88),
                      fontSize: '0.78rem',
                      fontWeight: 700,
                    }}
                  >
                    {qw('music_no_tracks_title', 'No tracks surfaced')}
                  </Typography>
                  <Typography
                    sx={{
                      color: alpha(theme.palette.text.secondary, 0.68),
                      fontSize: '0.64rem',
                      lineHeight: 1.4,
                      maxWidth: '28ch',
                    }}
                  >
                    {qw(
                      'music_no_tracks_hint',
                      'Try another title or artist to pull something into the player.'
                    )}
                  </Typography>
                </Box>
              ) : null}
            </Box>
          </Box>
        </DialogContent>
      </Dialog>

      <Dialog
        open={openLinkDialog}
        onClose={handleCloseLinkDialog}
        BackdropProps={{
          sx: {
            backdropFilter: 'blur(10px)',
            background: alpha('#04070C', 0.42),
          },
        }}
        PaperProps={{
          sx: {
            background:
              theme.palette.mode === 'dark'
                ? 'linear-gradient(180deg, rgba(26,30,37,0.96) 0%, rgba(18,21,27,0.98) 100%)'
                : 'linear-gradient(180deg, rgba(255,255,255,0.94) 0%, rgba(246,248,251,0.98) 100%)',
            border: `1px solid ${alpha(theme.palette.common.white, isDarkMode ? 0.08 : 0.16)}`,
            borderRadius: '18px',
            boxShadow: `0 26px 60px ${alpha('#000', 0.34)}`,
            maxWidth: '480px',
            width: 'calc(100% - 32px)',
          },
        }}
      >
        <DialogTitle
          sx={{
            alignItems: 'center',
            display: 'flex',
            justifyContent: 'space-between',
            pb: 1,
          }}
        >
          <Box>
            <Typography sx={{ fontSize: '1rem', fontWeight: 700 }}>
              {qw('player_open_link', 'Play a link')}
            </Typography>
            <Typography
              sx={{
                color: alpha(theme.palette.text.secondary, 0.78),
                fontSize: '0.76rem',
                mt: 0.3,
              }}
            >
              {qw(
                'player_link_subtitle',
                'Paste a link to music or a video from Q-Share, Q-Tube or Subscreen.'
              )}
            </Typography>
          </Box>
          <IconButton
            aria-label={t('core:action.close', {
              postProcess: 'capitalizeFirstChar',
            })}
            onClick={handleCloseLinkDialog}
            size="small"
          >
            <CloseRoundedIcon />
          </IconButton>
        </DialogTitle>
        <DialogContent sx={{ pb: 2.1 }}>
          <Box
            component="form"
            onSubmit={(event: React.FormEvent) => {
              event.preventDefault();
              void handlePlayLink();
            }}
            sx={{ alignItems: 'flex-start', display: 'flex', gap: 1, pt: 0.5 }}
          >
            <TextField
              autoFocus
              error={linkProblem != null}
              fullWidth
              helperText={
                linkProblem === 'unsupported'
                  ? qw(
                      'player_link_unsupported',
                      'That isn’t a link the player can play.'
                    )
                  : linkProblem === 'not_playable'
                    ? qw(
                        'player_link_not_playable',
                        'There’s no music or video in it.'
                      )
                    : linkProblem === 'not_found'
                      ? qw(
                          'player_link_not_found',
                          'Couldn’t find it on QDN. Try again in a moment.'
                        )
                      : ' '
              }
              inputProps={{
                'aria-label': qw('player_open_link', 'Play a link'),
                spellCheck: false,
              }}
              onChange={(event) => {
                setLinkDraft(event.target.value);
                setLinkProblem(null);
              }}
              placeholder={qw('player_link_placeholder', 'Paste a link')}
              size="small"
              value={linkDraft}
            />
            <Button
              disabled={!linkDraft.trim() || isResolvingLink}
              startIcon={
                isResolvingLink ? (
                  <CircularProgress color="inherit" size={14} />
                ) : (
                  <PlayArrowRoundedIcon />
                )
              }
              sx={{ flexShrink: 0, height: '40px', textTransform: 'none' }}
              type="submit"
              variant="contained"
            >
              {qw('player_link_play', 'Play')}
            </Button>
          </Box>
        </DialogContent>
      </Dialog>

      <Dialog
        open={openQortsDialog}
        onClose={() => setOpenQortsDialog(false)}
        PaperProps={{
          sx: {
            background:
              theme.palette.mode === 'dark'
                ? 'linear-gradient(180deg, rgba(26,30,37,0.96) 0%, rgba(18,21,27,0.98) 100%)'
                : 'linear-gradient(180deg, rgba(255,255,255,0.94) 0%, rgba(246,248,251,0.98) 100%)',
            border: `1px solid ${alpha(theme.palette.common.white, isDarkMode ? 0.08 : 0.16)}`,
            borderRadius: '18px',
            boxShadow: `0 26px 60px ${alpha('#000', 0.34)}`,
            maxWidth: '460px',
            width: 'calc(100% - 32px)',
          },
        }}
      >
        <DialogTitle
          sx={{
            alignItems: 'center',
            display: 'flex',
            justifyContent: 'space-between',
            pb: 1,
          }}
        >
          <Box>
            <Typography sx={{ fontSize: '1rem', fontWeight: 700 }}>
              {t('group:home.get_six_qorts', 'Get 2 QORT')}
            </Typography>
            <Typography
              sx={{
                color: alpha(theme.palette.text.secondary, 0.78),
                fontSize: '0.76rem',
                mt: 0.3,
              }}
            >
              {t(
                'group:home.get_six_qorts_intro',
                'There are 3 ways to get your first 2 QORT:'
              )}
            </Typography>
          </Box>
          <IconButton onClick={() => setOpenQortsDialog(false)} size="small">
            <CloseRoundedIcon />
          </IconButton>
        </DialogTitle>
        <DialogContent
          sx={{ display: 'flex', flexDirection: 'column', gap: 1.1, pb: 2.1 }}
        >
          <QortOptionRow
            icon={SchoolRoundedIcon}
            label={t(
              'group:home.get_six_qorts_way1',
              'Finish the onboarding instruction on qortal.dev'
            )}
            onClick={() => openExternalUrl(ONBOARDING_URL)}
            actionLabel={t(
              'group:home.get_six_qorts_way1_action',
              'Go to onboarding'
            )}
            theme={theme}
          />
          <QortOptionRow
            icon={SupportAgentRoundedIcon}
            label={t(
              'group:home.get_six_qorts_way2',
              'Ask in the Nextcloud support chat for 2 QORT.'
            )}
            onClick={() => openExternalUrl(SUPPORT_CHAT_URL)}
            actionLabel={t(
              'group:home.get_six_qorts_way2_action',
              'Open support chat'
            )}
            theme={theme}
          />
          <QortOptionRow
            icon={ShoppingBagRoundedIcon}
            label={t('group:home.get_six_qorts_way3', 'Buy QORT using Q-Trade')}
            onClick={() => {
              openApp('Q-Trade');
              setOpenQortsDialog(false);
            }}
            actionLabel={t(
              'group:home.get_six_qorts_way3_action',
              'Open Q-Trade'
            )}
            theme={theme}
          />
        </DialogContent>
      </Dialog>
    </>
  );
};

const GettingStartedMethodRow = ({
  accent = '#8DB8FF',
  description,
  emphasized = false,
  icon: Icon,
  label,
  onClick,
  showChevron = false,
  showDivider = false,
}: {
  accent?: string;
  description: string;
  emphasized?: boolean;
  icon: typeof SchoolRoundedIcon;
  label: string;
  onClick: () => void;
  showChevron?: boolean;
  showDivider?: boolean;
}) => {
  const theme = useTheme();
  const { t } = useTranslation(['core']);
  const isDarkMode = theme.palette.mode === 'dark';

  return (
    <ButtonBase
      onClick={onClick}
      sx={{
        alignItems: 'center',
        borderRadius: 0,
        display: 'grid',
        gap: '10px',
        gridTemplateColumns: '22px minmax(0, 1fr) auto',
        minHeight: '56px',
        px: 0,
        py: 0.9,
        position: 'relative',
        textAlign: 'left',
        transition: 'color 140ms ease',
        width: '100%',
        '@container qortino-card (max-width: 390px)': {
          gap: '9px',
          gridTemplateColumns: '20px minmax(0, 1fr) auto',
          minHeight: '52px',
          py: 0.82,
        },
        '&::before': {
          background: `linear-gradient(90deg, ${alpha(
            accent,
            0
          )} 0%, ${alpha(accent, isDarkMode ? 0.032 : 0.028)} 16%, ${alpha(
            accent,
            isDarkMode ? 0.082 : 0.07
          )} 50%, ${alpha(accent, isDarkMode ? 0.032 : 0.028)} 84%, ${alpha(
            accent,
            0
          )} 100%)`,
          borderRadius: '6px',
          content: '""',
          inset: '6px -8px',
          opacity: 0,
          pointerEvents: 'none',
          position: 'absolute',
          transition: 'opacity 150ms ease',
        },
        '&:hover::before, &:focus-visible::before': {
          opacity: 1,
        },
        '&::after': showDivider
          ? {
              background: alpha(
                theme.palette.common.white,
                isDarkMode ? 0.07 : 0.14
              ),
              bottom: 0,
              content: '""',
              height: '1px',
              left: 0,
              position: 'absolute',
              right: 0,
            }
          : undefined,
      }}
    >
      <Box
        sx={{
          alignItems: 'center',
          color: alpha(accent, emphasized ? 0.94 : 0.82),
          display: 'flex',
          justifyContent: 'center',
          width: '22px',
          '@container qortino-card (max-width: 390px)': {
            width: '20px',
          },
        }}
      >
        <Icon
          sx={{
            fontSize: emphasized ? '18px' : '17px',
            '@container qortino-card (max-width: 390px)': {
              fontSize: emphasized ? '17px' : '16px',
            },
          }}
        />
      </Box>
      <Box sx={{ minWidth: 0 }}>
        {emphasized ? (
          <Typography
            sx={{
              color: alpha(accent, 0.8),
              fontSize: '0.54rem',
              fontWeight: 700,
              letterSpacing: '0.06em',
              lineHeight: 1,
              mb: 0.22,
              textTransform: 'uppercase',
            }}
          >
            {t('core:qortino_workspace.section_recommended', 'Recommended')}
          </Typography>
        ) : null}
        <Typography
          sx={{
            color: alpha(theme.palette.text.primary, 0.94),
            fontSize: emphasized ? '0.84rem' : '0.8rem',
            fontWeight: emphasized ? 700 : 600,
            letterSpacing: '-0.015em',
            lineHeight: 1.08,
            '@container qortino-card (max-width: 390px)': {
              fontSize: emphasized ? '0.79rem' : '0.75rem',
            },
          }}
        >
          {label}
        </Typography>
        <Typography
          sx={{
            color: alpha(theme.palette.text.secondary, 0.74),
            fontSize: '0.67rem',
            lineHeight: 1.3,
            mt: 0.14,
            '@container qortino-card (max-width: 390px)': {
              fontSize: '0.63rem',
            },
          }}
        >
          {description}
        </Typography>
      </Box>
      {showChevron ? (
        <ChevronRightRoundedIcon
          sx={{
            color: alpha(accent, 0.82),
            fontSize: '18px',
            mr: 0.1,
          }}
        />
      ) : (
        <Box sx={{ width: '18px' }} />
      )}
    </ButtonBase>
  );
};

const GettingStartedPrimaryAction = ({
  accent = '#8DB8FF',
  disabled = false,
  label,
  loading = false,
  onClick,
}: {
  accent?: string;
  disabled?: boolean;
  label: string;
  loading?: boolean;
  onClick: () => void;
}) => {
  const theme = useTheme();

  return (
    <ButtonBase
      disabled={disabled || loading}
      onClick={onClick}
      sx={{
        alignItems: 'center',
        background:
          theme.palette.mode === 'dark'
            ? `linear-gradient(180deg, ${alpha(accent, 0.18)} 0%, ${alpha(
                accent,
                0.11
              )} 100%)`
            : `linear-gradient(180deg, ${alpha(accent, 0.16)} 0%, ${alpha(
                accent,
                0.1
              )} 100%)`,
        border: `1px solid ${alpha(accent, theme.palette.mode === 'dark' ? 0.22 : 0.18)}`,
        borderRadius: '8px',
        boxShadow: `inset 0 1px 0 ${alpha(
          theme.palette.common.white,
          theme.palette.mode === 'dark' ? 0.08 : 0.22
        )}`,
        color: alpha('#FFFFFF', 0.98),
        justifyContent: 'flex-start',
        minHeight: '32px',
        px: 1.1,
        py: 0.5,
        textAlign: 'left',
        transition:
          'transform 120ms ease, filter 140ms ease, background 160ms ease, border-color 160ms ease',
        width: '100%',
        '@container qortino-card (max-width: 390px)': {
          minHeight: '30px',
          px: 0.95,
          py: 0.48,
        },
        '&:hover': {
          borderColor: alpha(
            accent,
            theme.palette.mode === 'dark' ? 0.3 : 0.22
          ),
          filter: 'brightness(1.02)',
          transform: 'translateY(-1px)',
        },
        '&.Mui-disabled': {
          opacity: 0.78,
        },
      }}
    >
      <Typography
        sx={{
          color: alpha('#FFFFFF', 0.98),
          fontSize: '0.7rem',
          fontWeight: 600,
          letterSpacing: '0.01em',
          lineHeight: 1.16,
          '@container qortino-card (max-width: 390px)': {
            fontSize: '0.67rem',
          },
        }}
      >
        {loading ? 'Confirming...' : label}
      </Typography>
    </ButtonBase>
  );
};

const GettingStartedSecondaryAction = ({
  accent = '#8DB8FF',
  label,
  onClick,
}: {
  accent?: string;
  label: string;
  onClick: () => void;
}) => {
  return (
    <ButtonBase
      onClick={onClick}
      sx={{
        alignItems: 'center',
        color: alpha('#C3D8FF', 0.84),
        columnGap: 0.42,
        display: 'inline-flex',
        fontSize: '0.65rem',
        fontWeight: 600,
        justifyContent: 'flex-start',
        minHeight: '20px',
        px: 0.1,
        py: 0.05,
        textAlign: 'left',
        transition: 'color 140ms ease, opacity 120ms ease',
        '@container qortino-card (max-width: 390px)': {
          fontSize: '0.62rem',
        },
        '&:hover': {
          color: alpha('#E0EBFF', 0.98),
        },
      }}
    >
      <Box
        sx={{
          background: alpha(accent, 0.7),
          borderRadius: '999px',
          flexShrink: 0,
          height: '4px',
          width: '4px',
        }}
      />
      <Typography
        sx={{
          color: 'inherit',
          fontSize: 'inherit',
          fontWeight: 'inherit',
          lineHeight: 1.16,
        }}
      >
        {label}
      </Typography>
    </ButtonBase>
  );
};

const QortOptionRow = ({
  actionLabel,
  icon: Icon,
  label,
  onClick,
  theme,
}: {
  actionLabel: string;
  icon: typeof SchoolRoundedIcon;
  label: string;
  onClick: () => void;
  theme: ReturnType<typeof useTheme>;
}) => (
  <Box
    sx={{
      alignItems: 'center',
      display: 'grid',
      gap: 1,
      gridTemplateColumns: 'auto minmax(0, 1fr) auto',
      py: 0.7,
    }}
  >
    <Box
      sx={{
        alignItems: 'center',
        background: alpha('#8DB8FF', 0.14),
        border: `1px solid ${alpha('#8DB8FF', 0.2)}`,
        borderRadius: '12px',
        color: alpha('#B9D3FF', 0.96),
        display: 'flex',
        height: '38px',
        justifyContent: 'center',
        width: '38px',
      }}
    >
      <Icon sx={{ fontSize: '20px' }} />
    </Box>
    <Typography
      sx={{
        color: alpha(theme.palette.text.primary, 0.9),
        fontSize: '0.78rem',
        lineHeight: 1.4,
      }}
    >
      {label}
    </Typography>
    <Button
      onClick={onClick}
      sx={{
        ...getBlueTier1ButtonSx(),
        borderRadius: '10px',
        fontSize: '0.7rem',
        fontWeight: 700,
        px: 1.15,
        py: 0.7,
        textTransform: 'none',
      }}
    >
      {actionLabel}
    </Button>
  </Box>
);
