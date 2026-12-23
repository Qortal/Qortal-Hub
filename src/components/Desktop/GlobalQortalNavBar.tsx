import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  Avatar,
  Box,
  ButtonBase,
  CircularProgress,
  IconButton,
  InputBase,
  Popover,
  Tooltip,
  Typography,
  useTheme,
} from '@mui/material';
import { alpha } from '@mui/material/styles';
import useAutocomplete from '@mui/material/useAutocomplete';
import SearchIcon from '@mui/icons-material/Search';
import ArrowOutwardIcon from '@mui/icons-material/ArrowOutward';
import RefreshIcon from '@mui/icons-material/Refresh';
import ContentCopyRoundedIcon from '@mui/icons-material/ContentCopyRounded';
import PushPinRoundedIcon from '@mui/icons-material/PushPinRounded';
import ArrowBackIosNewRoundedIcon from '@mui/icons-material/ArrowBackIosNewRounded';
import HomeRoundedIcon from '@mui/icons-material/HomeRounded';
import LogoutRoundedIcon from '@mui/icons-material/LogoutRounded';
import LockRoundedIcon from '@mui/icons-material/LockRounded';
import PersonRoundedIcon from '@mui/icons-material/PersonRounded';
import SendRoundedIcon from '@mui/icons-material/SendRounded';
import SettingsRoundedIcon from '@mui/icons-material/SettingsRounded';
import { useAtomValue, useSetAtom } from 'jotai';
import { useTranslation } from 'react-i18next';
import { motion } from 'framer-motion';
import { extractComponents } from '../../utils/qortalLink/parseQortalLink';
import {
  appsSubPageCanGoBackAtom,
  balanceAtom,
  infoSnackGlobalAtom,
  navigationControllerAtom,
  openSnackGlobalAtom,
  qortBalanceLoadingAtom,
  sortablePinnedAppsAtom,
  txListAtom,
  userInfoAtom,
} from '../../atoms/global';
import {
  executeEvent,
  subscribeToEvent,
  unsubscribeFromEvent,
} from '../../utils/events';
import { QORTAL_PROTOCOL } from '../../constants/constants';
import { useNameSearch } from '../../hooks/useNameSearch';
import type { PinnedApp } from '../../utils/pinnedAppsSettings';
import {
  isPinnedApp,
  pinnedAppOfTab,
  useTogglePinnedApp,
} from '../../hooks/usePinnedApps';
import { appPageLinkFor } from '../Apps/AppPage/appPageLink';
import { openQortalLink } from '../../utils/qortalLink/openQortalLink';
import { getBaseApiReactForAvatar } from '../../utils/globalApi';
import { formatQortAmount } from '../../utils/numberFunctions';
import {
  useAccountStatusDisplay,
  useAccountStatusOptions,
} from '../common/accountStatus';
import {
  APP_NAV_BAR_HEIGHT,
  type CustomTitleBarRightNavProps,
} from './CustomTitleBar';
import { QMailStatus } from '../QMailStatus';
import { GeneralNotifications } from '../GeneralNotifications';
import { TaskManager } from '../TaskManager/TaskManager';
import { taskWindowOpenAtom } from '../TaskManager/taskWindowState';
import { useSentTransactions } from '../TaskManager/useSentTransactions';
import { GlobalActions } from '../GlobalActions/GlobalActions';
import { SubscriptionsStatus } from './SubscriptionsStatus';
import { AccountNamesSection } from './AccountNamesSection';
import { useAccountNames, useChosenName } from '../../hooks/useAccountNames';
import { AppBookmarksButton } from '../Apps/AppBookmarks';
import { AppBudgetsButton } from '../AppBudgets/AppBudgetsButton';
import { budgetAppFrom } from '../../qortal/appBudgets';
import { useOpenLauncherPin } from '../Apps/AppsLauncher/LauncherPinTile';
import { useLauncherBookmarks } from '../Apps/AppsLauncher/useLauncherBookmarks';
import { resourceIdentifierKey } from '../Apps/resourceIdentifier';
import {
  allQappsAtom,
  availableQappsAtom,
  shownAppPageAtom,
} from '../../atoms/appsAtoms';
import {
  AppSearchSuggestions,
  type SuggestionGroup,
} from './AppSearchSuggestions.tsx';
import {
  type AppOpenCounts,
  readAppOpenCounts,
  recordAppOpen,
} from './appOpenCounts';
import { exactAppNameMatch, type SearchableApp } from './appSearchSuggestions';
import { HubZoomButton } from './HubZoomButton';
import { useHubZoom } from './useHubZoom';
import {
  buildOmniboxOptions,
  findPrivateAppTab,
  isInternalTab,
  isPrivateAppTab,
  NAME_SEARCH_DELAY_MS,
  NAME_SEARCH_LIMIT,
  NAME_SEARCH_MIN_LENGTH,
  type OmniboxLink,
  type OmniboxOption,
  type OmniboxTab,
  omniboxGroupOf,
  omniboxOptionKey,
  omniboxOptionOpenTab,
  omniboxTabPage,
  parseOmniboxLink,
} from './omniboxSuggestions';

// Hub's settings window lives in Home's account card; the account panel opens
// it on its own, loaded when first asked for.
const AccountSettingsWindow = lazy(() =>
  import('../Group/HomeProfileCard').then((module) => ({
    default: module.HomeProfileCard,
  }))
);

export const QORTAL_GROUP_CALL_NAV_SLOT_ID = 'qortal-group-call-nav-slot';
export const DIRECT_VOICE_CALL_NAV_SLOT_ID = 'direct-voice-call-nav-slot';

type GlobalQortalNavBarProps = {
  desktopViewMode: string;
  utilityNav?: CustomTitleBarRightNavProps | null;
};

/** Hub-owned surfaces in the app tab strip (e.g. Q-Chat), not arbitrary Q-Apps */
const INTERNAL_TAB_SERVICE = 'INTERNAL';

/** How a suggestion opens: Alt+Enter asks for a new tab. */
type OpenChoice = { newTab?: boolean };

const NAME_SEARCH_OPTIONS = {
  delayMs: NAME_SEARCH_DELAY_MS,
  minLength: NAME_SEARCH_MIN_LENGTH,
};

type SelectedTab = {
  tabId: string;
  name?: string;
  service?: string;
  identifier?: string;
  path?: string;
  internal?: string;
  isPrivate?: boolean;
  isPreview?: boolean;
  privateAppProperties?: {
    appName?: string;
    groupId?: number;
    identifier?: string;
    logo?: string | null;
    name?: string;
    service?: string;
  };
  refreshFunc?: (tabId?: string) => void;
} | null;

type NavUserInfo = {
  address?: string;
  name?: string | null;
  primaryName?: string | null;
} | null;

const QAppsNavIcon = ({ color = 'currentColor' }: { color?: string }) => (
  <Box
    aria-hidden="true"
    sx={{
      display: 'grid',
      gap: '3px',
      gridTemplateColumns: 'repeat(2, 1fr)',
      height: 14,
      width: 14,
    }}
  >
    {Array.from({ length: 4 }).map((_, index) => (
      <Box
        key={index}
        sx={{
          backgroundColor: color,
          borderRadius: '50%',
          height: 4,
          width: 4,
        }}
      />
    ))}
  </Box>
);

function normalizeQortalInput(value: string) {
  const trimmed = (value || '').trim();
  if (!trimmed) return '';
  if (/^qortal:\/\//i.test(trimmed)) return trimmed;
  return `${QORTAL_PROTOCOL}${trimmed}`;
}

const NO_TAB_IDS: readonly string[] = [];

function shortenAddress(address?: string) {
  if (!address) return '';
  if (address.length <= 18) return address;
  return `${address.slice(0, 8)}...${address.slice(-6)}`;
}

function formatQortBalance(balance: unknown, locale: string) {
  if (typeof balance !== 'number' && typeof balance !== 'string') return '--';
  return formatQortAmount(balance, locale) ?? '--';
}

function AuthenticatedUserAvatar({
  avatarUrl,
  primaryName,
  size,
  onAvatarError,
  borderRadius = '50%',
}: {
  avatarUrl: string | null;
  primaryName: string;
  size: number;
  onAvatarError: () => void;
  borderRadius?: string | number;
}) {
  return (
    <Avatar
      src={avatarUrl ?? undefined}
      onError={onAvatarError}
      sx={{
        bgcolor: (theme) =>
          theme.palette.mode === 'dark'
            ? alpha(theme.palette.common.white, 0.08)
            : alpha(theme.palette.common.black, 0.06),
        color: 'inherit',
        fontSize: size > 40 ? 24 : 16,
        fontWeight: 700,
        height: size,
        width: size,
        borderRadius,
      }}
    >
      {primaryName ? (
        primaryName.charAt(0).toUpperCase()
      ) : (
        <PersonRoundedIcon sx={{ fontSize: size > 40 ? 30 : 20 }} />
      )}
    </Avatar>
  );
}

export function AuthenticatedUserMenu({
  userInfo,
  balance,
  isBalanceLoading,
  buttonSx,
  badgeOutlineColor,
  tooltipSlotProps,
  tooltipTitle,
  onCopied,
  onCopyFailed,
  openTabIds = NO_TAB_IDS,
}: {
  userInfo: NavUserInfo;
  /** The tabs open in the strip, which may hold an earlier chosen name. */
  openTabIds?: readonly string[];
  balance: unknown;
  isBalanceLoading: boolean;
  buttonSx: Record<string, any>;
  badgeOutlineColor: string;
  tooltipSlotProps: Record<string, any>;
  tooltipTitle: (text: string) => React.ReactNode;
  onCopied: () => void;
  onCopyFailed: () => void;
}) {
  const theme = useTheme();
  const { i18n, t } = useTranslation(['core', 'group']);
  const [anchorEl, setAnchorEl] = useState<HTMLElement | null>(null);
  const [avatarError, setAvatarError] = useState(false);
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);
  const {
    color: accountStatusColor,
    label: accountStatusLabel,
    myStatus,
    setMyStatus,
  } = useAccountStatusDisplay();
  const accountStatusOptions = useAccountStatusOptions();
  const address = userInfo?.address || '';
  const primaryName = (userInfo?.name || userInfo?.primaryName || '').trim();
  // Read at sign-in, so a chosen name the account no longer owns is dropped.
  const accountNames = useAccountNames(address || null);
  const chosenName = useChosenName(address || null);
  // The name Hub uses for the account: chosen in this panel, or the primary.
  const shownName = chosenName || primaryName;
  const formattedBalance = formatQortBalance(balance, i18n.language);
  const avatarUrl =
    shownName && !avatarError
      ? `${getBaseApiReactForAvatar()}/arbitrary/THUMBNAIL/${encodeURIComponent(
          shownName
        )}/qortal_avatar?async=true`
      : null;
  const open = Boolean(anchorEl);
  const popoverId = open ? 'authenticated-user-menu' : undefined;
  const isDarkMode = theme.palette.mode === 'dark';
  const { reload: reloadAccountNames } = accountNames;

  useEffect(() => {
    setAvatarError(false);
  }, [shownName]);

  // Names registered or sold since show when the panel opens.
  useEffect(() => {
    if (open) reloadAccountNames();
  }, [open, reloadAccountNames]);

  const handleCopyAddress = useCallback(() => {
    if (!address || !navigator.clipboard?.writeText) {
      onCopyFailed();
      return;
    }

    navigator.clipboard
      .writeText(address)
      .then(onCopied)
      .catch((error) => {
        console.error('Failed to copy address:', error);
        onCopyFailed();
      });
  }, [address, onCopied, onCopyFailed]);

  const handleOpenSettings = useCallback(() => {
    setAnchorEl(null);
    setIsSettingsOpen(true);
  }, []);
  const handleSettingsClosed = useCallback(() => setIsSettingsOpen(false), []);

  const handleSendQort = useCallback(() => {
    const anchorRect = anchorEl?.getBoundingClientRect();
    setAnchorEl(null);
    executeEvent('openPaymentInternal', {
      anchorRect,
    });
  }, [anchorEl]);

  const accountButton = (
    <Box component="span" sx={{ display: 'inline-flex', flexShrink: 0 }}>
      <IconButton
        size="small"
        aria-describedby={popoverId}
        aria-label={t('core:message.generic.account_menu_status', {
          status: accountStatusLabel,
        })}
        onClick={(event) => setAnchorEl(event.currentTarget)}
        sx={{
          ...buttonSx,
          backgroundColor: 'transparent',
          border: 'none',
          borderRadius: '50%',
          overflow: 'visible',
          padding: 0,
          position: 'relative',
          '&:hover': {
            backgroundColor: 'transparent',
            transform: 'translateY(-1px)',
            boxShadow: 'none',
          },
          '&:focus-visible': {
            outline: `1px solid ${theme.palette.primary.main}`,
            outlineOffset: '2px',
          },
        }}
      >
        <Box
          sx={{
            alignItems: 'center',
            background: isDarkMode
              ? 'linear-gradient(145deg, rgba(92,99,112,0.95), rgba(35,39,48,0.98))'
              : 'linear-gradient(145deg, rgba(255,255,255,1), rgba(224,230,239,0.98))',
            border: `1px solid ${
              isDarkMode
                ? alpha(theme.palette.common.white, 0.22)
                : alpha(theme.palette.common.white, 0.92)
            }`,
            borderRadius: '50%',
            boxShadow: isDarkMode
              ? `0 0 0 1px ${alpha(
                  theme.palette.common.black,
                  0.42
                )}, 0 1px 5px rgba(0,0,0,0.2)`
              : `0 0 0 1px ${alpha(
                  theme.palette.common.black,
                  0.08
                )}, 0 1px 5px rgba(15,23,42,0.12)`,
            color: theme.palette.text.primary,
            display: 'flex',
            height: 27,
            justifyContent: 'center',
            overflow: 'hidden',
            transition:
              'border-color 140ms ease, box-shadow 140ms ease, transform 120ms ease',
            width: 27,
            '&:hover': {
              borderColor: isDarkMode
                ? alpha(theme.palette.common.white, 0.34)
                : theme.palette.common.white,
              boxShadow: isDarkMode
                ? `0 0 0 1px ${alpha(
                    theme.palette.primary.light,
                    0.28
                  )}, 0 3px 9px rgba(0,0,0,0.24)`
                : `0 0 0 1px ${alpha(
                    theme.palette.primary.main,
                    0.16
                  )}, 0 3px 9px rgba(15,23,42,0.14)`,
            },
          }}
        >
          <AuthenticatedUserAvatar
            avatarUrl={avatarUrl}
            primaryName={shownName}
            size={27}
            onAvatarError={() => setAvatarError(true)}
          />
        </Box>
        <Box
          aria-hidden="true"
          sx={{
            backgroundColor: accountStatusColor,
            border: `2px solid ${badgeOutlineColor}`,
            borderRadius: '50%',
            bottom: -1,
            boxSizing: 'content-box',
            height: 7,
            position: 'absolute',
            right: -1,
            width: 7,
          }}
        />
      </IconButton>
    </Box>
  );

  return (
    <>
      {shownName ? (
        <Tooltip
          title={tooltipTitle(shownName)}
          placement="bottom"
          arrow
          slotProps={tooltipSlotProps}
        >
          {accountButton}
        </Tooltip>
      ) : (
        accountButton
      )}

      <Popover
        id={popoverId}
        open={open}
        anchorEl={anchorEl}
        onClose={() => setAnchorEl(null)}
        anchorOrigin={{ vertical: 'bottom', horizontal: 'right' }}
        transformOrigin={{ vertical: 'top', horizontal: 'right' }}
        slotProps={{
          paper: {
            sx: {
              background: isDarkMode
                ? 'linear-gradient(145deg, rgba(43,47,56,0.99), rgba(28,31,38,0.995))'
                : 'linear-gradient(180deg, rgba(252,253,255,0.995), rgba(244,247,251,0.995))',
              border: `1px solid ${theme.palette.border.subtle}`,
              borderRadius: '12px',
              boxShadow: isDarkMode
                ? '0 18px 42px rgba(0,0,0,0.36)'
                : '0 18px 42px rgba(15,23,42,0.14)',
              mt: 1,
              // Taller than a short window with the names listed: it scrolls.
              overflowX: 'hidden',
              width: 310,
            },
          },
        }}
      >
        <Box sx={{ p: 1.5 }}>
          <Box
            sx={{
              alignItems: 'center',
              display: 'flex',
              gap: 1.25,
              minWidth: 0,
              pb: 1.25,
            }}
          >
            <Box
              sx={{
                alignItems: 'center',
                background: isDarkMode
                  ? 'linear-gradient(145deg, rgba(95,103,118,0.36), rgba(49,55,67,0.42))'
                  : alpha(theme.palette.text.primary, 0.045),
                border: `1px solid ${theme.palette.border.subtle}`,
                borderRadius: '12px',
                boxShadow: isDarkMode
                  ? '0 2px 10px rgba(0,0,0,0.22)'
                  : '0 2px 10px rgba(15,23,42,0.12)',
                color: theme.palette.text.primary,
                display: 'flex',
                height: 54,
                justifyContent: 'center',
                overflow: 'hidden',
                width: 54,
              }}
            >
              <AuthenticatedUserAvatar
                avatarUrl={avatarUrl}
                primaryName={shownName}
                size={54}
                borderRadius="10px"
                onAvatarError={() => setAvatarError(true)}
              />
            </Box>
            <Box sx={{ minWidth: 0 }}>
              <Typography
                sx={{
                  color: theme.palette.text.primary,
                  fontSize: 15,
                  fontWeight: 700,
                  lineHeight: 1.25,
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                }}
              >
                {shownName || t('core:message.generic.no_primary_name', {})}
              </Typography>
              <Typography
                sx={{
                  color: theme.palette.text.secondary,
                  fontSize: 12,
                  lineHeight: 1.35,
                  mt: 0.35,
                }}
              >
                {shownName !== primaryName && primaryName
                  ? t('core:account_names.primary_name_is', {
                      name: primaryName,
                    })
                  : t('core:message.generic.authenticated_account', {
                      defaultValue: 'Authenticated account',
                    })}
              </Typography>
            </Box>
            <Tooltip
              title={t('group:dashboard.account_settings_tooltip')}
              placement="bottom"
            >
              <IconButton
                size="small"
                aria-label={t('group:dashboard.open_account_settings_aria')}
                onClick={handleOpenSettings}
                sx={{
                  alignSelf: 'flex-start',
                  borderRadius: '9px',
                  color: theme.palette.text.secondary,
                  flexShrink: 0,
                  height: 34,
                  ml: 'auto',
                  width: 34,
                  '&:hover': {
                    backgroundColor: theme.palette.action.hover,
                    color: theme.palette.text.primary,
                  },
                }}
              >
                <SettingsRoundedIcon sx={{ fontSize: 22 }} />
              </IconButton>
            </Tooltip>
          </Box>

          {address && (
            <AccountNamesSection
              address={address}
              names={accountNames.names}
              onRetry={reloadAccountNames}
              openTabIds={openTabIds}
              primaryName={primaryName}
              shownName={shownName}
              status={accountNames.status}
            />
          )}

          <Box
            sx={{
              backgroundColor: isDarkMode
                ? alpha(theme.palette.common.white, 0.04)
                : alpha(theme.palette.common.black, 0.035),
              border: `1px solid ${theme.palette.border.subtle}`,
              borderRadius: '10px',
              mt: 0.5,
              p: 1,
            }}
          >
            <Typography
              id="nav-account-status-label"
              sx={{
                color: theme.palette.text.secondary,
                fontSize: 11,
                fontWeight: 700,
                lineHeight: 1,
                mb: 0.75,
                textTransform: 'uppercase',
              }}
            >
              {t('core:message.generic.status', {
                defaultValue: 'Status',
              })}
            </Typography>
            <Box
              role="group"
              aria-labelledby="nav-account-status-label"
              sx={{ display: 'flex', gap: 0.75 }}
            >
              {accountStatusOptions.map((option) => {
                const isSelected = option.key === myStatus;

                return (
                  <ButtonBase
                    key={option.key}
                    aria-pressed={isSelected}
                    onClick={() => setMyStatus(option.key)}
                    sx={{
                      alignItems: 'center',
                      backgroundColor: isSelected
                        ? alpha(
                            theme.palette.primary.main,
                            isDarkMode ? 0.2 : 0.12
                          )
                        : 'transparent',
                      border: `1px solid ${
                        isSelected
                          ? alpha(theme.palette.primary.main, 0.45)
                          : theme.palette.border.subtle
                      }`,
                      borderRadius: '999px',
                      color: isSelected
                        ? theme.palette.text.primary
                        : theme.palette.text.secondary,
                      display: 'flex',
                      flex: 1,
                      gap: 0.65,
                      justifyContent: 'center',
                      minHeight: 30,
                      px: 1,
                      transition:
                        'background-color 140ms ease, border-color 140ms ease, color 140ms ease',
                      '&:hover': {
                        backgroundColor: theme.palette.action.hover,
                      },
                      '&:focus-visible': {
                        outline: `1px solid ${theme.palette.primary.main}`,
                        outlineOffset: '2px',
                      },
                    }}
                  >
                    <Box
                      aria-hidden="true"
                      sx={{
                        backgroundColor: option.color,
                        borderRadius: '50%',
                        flexShrink: 0,
                        height: 8,
                        width: 8,
                      }}
                    />
                    <Typography
                      sx={{
                        fontSize: 12.5,
                        fontWeight: isSelected ? 700 : 600,
                        whiteSpace: 'nowrap',
                      }}
                    >
                      {option.label}
                    </Typography>
                  </ButtonBase>
                );
              })}
            </Box>
          </Box>

          <Box
            sx={{
              alignItems: 'center',
              background: isDarkMode
                ? 'linear-gradient(145deg, rgba(92,99,112,0.13), rgba(43,48,58,0.32))'
                : 'linear-gradient(180deg, rgba(255,255,255,0.86), rgba(238,242,248,0.8))',
              border: `1px solid ${theme.palette.border.subtle}`,
              borderRadius: '10px',
              display: 'flex',
              gap: 1,
              justifyContent: 'space-between',
              mb: 1,
              mt: 1,
              p: '10px 11px',
            }}
          >
            <Box sx={{ minWidth: 0 }}>
              <Typography
                sx={{
                  color: theme.palette.text.secondary,
                  fontSize: 11,
                  fontWeight: 700,
                  lineHeight: 1,
                  mb: 0.65,
                  textTransform: 'uppercase',
                }}
              >
                {t('core:balance', {
                  defaultValue: 'Balance',
                  postProcess: 'capitalizeFirstChar',
                })}
              </Typography>
              <Typography
                sx={{
                  color: theme.palette.text.primary,
                  fontSize: 18,
                  fontWeight: 800,
                  lineHeight: 1.1,
                  whiteSpace: 'nowrap',
                }}
              >
                {formattedBalance}
              </Typography>
            </Box>
            <Box
              sx={{
                alignItems: 'center',
                border: `1px solid ${theme.palette.border.subtle}`,
                borderRadius: '9px',
                color: theme.palette.text.primary,
                display: 'inline-flex',
                flexShrink: 0,
                fontSize: 12,
                fontWeight: 800,
                height: 32,
                justifyContent: 'center',
                minWidth: 48,
                px: 1,
              }}
            >
              {isBalanceLoading ? (
                <CircularProgress
                  size={16}
                  thickness={5}
                  sx={{ color: theme.palette.text.secondary }}
                />
              ) : (
                'QORT'
              )}
            </Box>
          </Box>

          <Box
            sx={{
              backgroundColor: isDarkMode
                ? alpha(theme.palette.common.white, 0.04)
                : alpha(theme.palette.common.black, 0.035),
              border: `1px solid ${theme.palette.border.subtle}`,
              borderRadius: '10px',
              p: 1,
            }}
          >
            <Typography
              sx={{
                color: theme.palette.text.secondary,
                fontSize: 11,
                fontWeight: 700,
                lineHeight: 1,
                mb: 0.75,
                textTransform: 'uppercase',
              }}
            >
              {t('core:message.generic.address', {
                defaultValue: 'Address',
              })}
            </Typography>
            <Box
              sx={{
                alignItems: 'center',
                display: 'flex',
                gap: 0.75,
                minWidth: 0,
              }}
            >
              <Typography
                title={address}
                sx={{
                  color: theme.palette.text.primary,
                  flex: 1,
                  fontFamily:
                    'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
                  fontSize: 12.5,
                  minWidth: 0,
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                }}
              >
                {shortenAddress(address)}
              </Typography>
              <IconButton
                size="small"
                aria-label={t('core:message.generic.copy_address', {
                  defaultValue: 'Copy address',
                })}
                onClick={handleCopyAddress}
                sx={{
                  borderRadius: '8px',
                  color: theme.palette.text.secondary,
                  height: 28,
                  width: 28,
                  '&:hover': {
                    backgroundColor: theme.palette.action.hover,
                    color: theme.palette.text.primary,
                  },
                }}
              >
                <ContentCopyRoundedIcon sx={{ fontSize: 15 }} />
              </IconButton>
            </Box>
          </Box>

          <ButtonBase
            onClick={handleSendQort}
            sx={{
              alignItems: 'center',
              border: `1px solid ${theme.palette.border.subtle}`,
              borderRadius: '10px',
              color: theme.palette.text.primary,
              display: 'flex',
              gap: 1,
              justifyContent: 'flex-start',
              mt: 1,
              p: '10px 11px',
              textAlign: 'left',
              width: '100%',
              '&:hover': {
                backgroundColor: theme.palette.action.hover,
                borderColor: theme.palette.border.main,
              },
            }}
          >
            <SendRoundedIcon
              sx={{ color: theme.palette.text.secondary, fontSize: 18 }}
            />
            <Typography sx={{ fontSize: 14, fontWeight: 700 }}>
              {t('core:action.send_qort', {
                postProcess: 'capitalizeFirstChar',
              })}
            </Typography>
          </ButtonBase>
        </Box>
      </Popover>

      {isSettingsOpen && (
        <Suspense fallback={null}>
          <AccountSettingsWindow
            settingsOnly={{ onClose: handleSettingsClosed }}
          />
        </Suspense>
      )}
    </>
  );
}

export function GlobalQortalNavBar({
  desktopViewMode,
  utilityNav = null,
}: GlobalQortalNavBarProps) {
  const theme = useTheme();
  const navigationController = useAtomValue(navigationControllerAtom);
  const appsSubPageCanGoBack = useAtomValue(appsSubPageCanGoBackAtom);
  const balance = useAtomValue(balanceAtom);
  const qortBalanceLoading = useAtomValue(qortBalanceLoadingAtom);
  const txList = useAtomValue(txListAtom);
  // Every transaction the node takes from Hub, into the ongoing window.
  useSentTransactions();
  const userInfo = useAtomValue(userInfoAtom);
  const sortablePinnedApps = useAtomValue(sortablePinnedAppsAtom);
  const setOpenSnackGlobal = useSetAtom(openSnackGlobalAtom);
  const setInfoSnackGlobal = useSetAtom(infoSnackGlobalAtom);
  const { t } = useTranslation(['core', 'question']);
  const [selectedTab, setSelectedTab] = useState<SelectedTab>(null);
  const [inputValue, setInputValue] = useState('');
  const [sessionMenuAnchor, setSessionMenuAnchor] =
    useState<HTMLElement | null>(null);
  const [isInputHovered, setIsInputHovered] = useState(false);
  const [isInputFocused, setIsInputFocused] = useState(false);
  const isInputFocusedRef = useRef(false);
  const lastTabsTokenRef = useRef(0);
  const navClearLockUntilRef = useRef(0);
  const inputElementRef = useRef<HTMLInputElement | null>(null);
  const searchBoxRef = useRef<HTMLDivElement | null>(null);
  const availableQapps = useAtomValue(availableQappsAtom);
  // Hidden from the library too: a name typed in full and pins still open them.
  const allQapps = useAtomValue(allQappsAtom);
  // Suggestions are for what the user types, not for the current link.
  const [isEditingInput, setIsEditingInput] = useState(false);
  const [appOpenCounts, setAppOpenCounts] = useState<AppOpenCounts>({});
  // The tabs of the strip, which the suggestions can switch to.
  const [openTabs, setOpenTabs] = useState<OmniboxTab[]>([]);
  const openTabIds = useMemo(
    () => openTabs.map((tab) => String(tab.tabId)),
    [openTabs]
  );
  const openPrivatePin = useOpenLauncherPin();

  const setTabsToNav = useCallback((e: CustomEvent) => {
    const nextToken = Number(e.detail?.data?.tabsToken || 0);
    if (Date.now() < navClearLockUntilRef.current) {
      return;
    }
    if (lastTabsTokenRef.current > 0 && !nextToken) {
      return;
    }
    if (nextToken && nextToken <= lastTabsTokenRef.current) {
      return;
    }
    if (nextToken) {
      lastTabsTokenRef.current = nextToken;
    }
    const nextSelectedTab = e.detail?.data?.selectedTab;
    setSelectedTab(nextSelectedTab ? { ...nextSelectedTab } : null);
    const nextTabs = e.detail?.data?.tabs;
    setOpenTabs(Array.isArray(nextTabs) ? nextTabs.filter(Boolean) : []);
  }, []);

  useEffect(() => {
    subscribeToEvent('setTabsToNav', setTabsToNav);

    return () => {
      unsubscribeFromEvent('setTabsToNav', setTabsToNav);
    };
  }, [setTabsToNav]);

  useEffect(() => {
    const handleClearNavInput = () => {
      setInputValue('');
      setIsEditingInput(false);
      setIsInputFocused(false);
      isInputFocusedRef.current = false;
      if (inputElementRef.current) {
        inputElementRef.current.blur();
      }
    };

    subscribeToEvent('clearNavInput', handleClearNavInput);

    return () => {
      unsubscribeFromEvent('clearNavInput', handleClearNavInput);
    };
  }, []);

  // Ctrl+L (useTabShortcuts): select the field's text so typing replaces it.
  useEffect(() => {
    const handleFocusNavInput = () => {
      inputElementRef.current?.focus();
      inputElementRef.current?.select();
    };

    subscribeToEvent('focusNavInput', handleFocusNavInput);

    return () => {
      unsubscribeFromEvent('focusNavInput', handleFocusNavInput);
    };
  }, []);

  useEffect(() => {
    const handleForceNavClear = (e: CustomEvent) => {
      const nextToken = Number(e.detail?.data?.tabsToken || 0);
      if (nextToken) {
        lastTabsTokenRef.current = nextToken;
      }
      navClearLockUntilRef.current = Date.now() + 250;
      setSelectedTab(null);
      setInputValue('');
      setIsEditingInput(false);
      setIsInputFocused(false);
      isInputFocusedRef.current = false;
      if (inputElementRef.current) {
        inputElementRef.current.blur();
      }
    };

    subscribeToEvent('forceNavClear', handleForceNavClear);

    return () => {
      unsubscribeFromEvent('forceNavClear', handleForceNavClear);
    };
  }, []);

  // How often this account opens each Q-App and website, to rank suggestions.
  useEffect(() => {
    const address = userInfo?.address;
    setAppOpenCounts(readAppOpenCounts(address));
    if (!address) return undefined;

    const handleAddTab = (e: CustomEvent) => {
      const data = e.detail?.data;
      if (!data) return;
      setAppOpenCounts(recordAppOpen(address, data.service, data.name));
    };

    subscribeToEvent('addTab', handleAddTab);

    return () => {
      unsubscribeFromEvent('addTab', handleAddTab);
    };
  }, [userInfo?.address]);

  const currentNavigation = selectedTab?.tabId
    ? navigationController?.[selectedTab.tabId]
    : null;

  const currentLink = useMemo(() => {
    return currentNavigation?.currentLink || '';
  }, [currentNavigation]);
  // A Q-App's or website's page has a link of its own: the bar shows it, and
  // copies it, while the page is on screen. Bookmarks and pins stay with tabs.
  const shownAppPage = useAtomValue(shownAppPageAtom);
  const shownLink =
    currentLink ||
    (desktopViewMode === 'apps' && shownAppPage
      ? appPageLinkFor(shownAppPage)
      : '');
  const bookmarkSelectedTab = useMemo(() => {
    const parsedLink = currentLink
      ? extractComponents(normalizeQortalInput(currentLink))
      : null;
    if (!parsedLink) return selectedTab;
    return {
      ...(selectedTab || {}),
      service: parsedLink.service,
      name: parsedLink.name,
      identifier: parsedLink.identifier,
      path: parsedLink.path,
    };
  }, [currentLink, selectedTab]);
  // A private app pins as its tab says; any other app as the page on screen
  // names it.
  const pinnedCandidate = useMemo(
    () =>
      pinnedAppOfTab(
        selectedTab?.isPrivate || selectedTab?.privateAppProperties
          ? selectedTab
          : bookmarkSelectedTab
      ),
    [bookmarkSelectedTab, selectedTab]
  );
  const isCurrentAppPinned = useMemo(
    () => isPinnedApp(sortablePinnedApps, pinnedCandidate),
    [pinnedCandidate, sortablePinnedApps]
  );
  // The Q-App or website on screen, for its budget: not a launcher tab, one
  // of Hub's own pages or a private app.
  const budgetApp = useMemo(() => {
    if (desktopViewMode !== 'apps' || !selectedTab) return null;
    if (selectedTab.internal || selectedTab.service === INTERNAL_TAB_SERVICE) {
      return null;
    }
    if (selectedTab.isPrivate || selectedTab.privateAppProperties) return null;
    return budgetAppFrom(selectedTab.service, selectedTab.name);
  }, [desktopViewMode, selectedTab]);

  useEffect(() => {
    if (isInputFocusedRef.current) return;
    if (
      (desktopViewMode === 'apps' || desktopViewMode === 'dev') &&
      shownLink
    ) {
      setInputValue(shownLink);
      return;
    }
    setInputValue('');
  }, [shownLink, desktopViewMode]);

  // What the bar shows while nobody types in it: the page on screen.
  const restingInputValue =
    (desktopViewMode === 'apps' || desktopViewMode === 'dev') && shownLink
      ? shownLink
      : '';

  // After a choice the bar stops suggesting and shows the address of what
  // opens, until the tab's own link arrives.
  const finishChoice = useCallback(
    (value?: string | null) => {
      setIsEditingInput(false);
      setInputValue(value || restingInputValue);
      inputElementRef.current?.blur();
    },
    [restingInputValue]
  );

  /**
   * Opens a Q-App, website or page in a tab. If that resource is open
   * already, its tab is switched to and shows this page, or the start page
   * without one (`navigateIfAlreadyOpen`); without an identifier, that is the
   * name's default resource. With `newTab` (Alt+Enter) it gets a new tab.
   */
  const openResource = useCallback(
    (
      target: {
        identifier?: string;
        name: string;
        path?: string;
        service: string;
      },
      { newTab = false }: OpenChoice = {}
    ) => {
      const data: Record<string, unknown> = {
        name: target.name,
        service: target.service.toUpperCase(),
      };
      // 'null' or 'default' is the default resource: no identifier.
      const identifier = resourceIdentifierKey(target.identifier);
      if (identifier) data.identifier = identifier;
      if (target.path) data.path = target.path;
      if (!newTab) data.navigateIfAlreadyOpen = true;
      executeEvent('addTab', { data });
      executeEvent('open-apps-mode', {});
    },
    []
  );

  /** Switches to an open tab, the way clicking it in the strip does. */
  const switchToTab = useCallback((tab: OmniboxTab) => {
    if (!tab.service) {
      executeEvent('open-dev-mode', {});
      executeEvent('setSelectedTab', { data: tab, isDevMode: true });
      return;
    }
    executeEvent('open-apps-mode', {});
    executeEvent('setSelectedTab', { data: tab });
  }, []);

  const openLink = useCallback(
    (link: OmniboxLink, choice?: OpenChoice) => {
      if (link.kind === 'resource') {
        finishChoice(link.link);
        openResource(link, choice);
        return;
      }
      // An app's page shows its link here; a group's link opens a window.
      finishChoice(link.kind === 'page' ? link.link : undefined);
      void openQortalLink(link);
    },
    [finishChoice, openResource]
  );

  // Text that is no exact name: a link opens, other text searches the library.
  const handleOpenInput = useCallback(
    (value: string, choice?: OpenChoice) => {
      const trimmed = value.trim();
      if (!trimmed) return;

      const link = parseOmniboxLink(trimmed);
      if (link) {
        openLink(link, choice);
        return;
      }

      executeEvent('openAppsLibrarySearch', {
        data: {
          query: trimmed,
        },
      });
      executeEvent('open-apps-mode', {});
    },
    [openLink]
  );

  const openSearchApp = useCallback(
    (app: SearchableApp, choice?: OpenChoice) => {
      const service = app.service.toUpperCase();
      finishChoice(`${QORTAL_PROTOCOL}${service}/${app.name}`);
      openResource({ name: app.name, service }, choice);
    },
    [finishChoice, openResource]
  );

  // Enter or the open button: a Q-App or website typed by its exact name opens
  // it. Anything else works as before: links open, text searches the library.
  const submitSearchInput = useCallback(
    (value: string, choice?: OpenChoice) => {
      const exactApp = exactAppNameMatch(value, allQapps, appOpenCounts);
      if (exactApp) {
        openSearchApp(exactApp, choice);
        return;
      }
      handleOpenInput(value, choice);
    },
    [allQapps, appOpenCounts, handleOpenInput, openSearchApp]
  );

  const openTabSuggestion = useCallback(
    (tab: OmniboxTab, choice: OpenChoice) => {
      // Alt+Enter: the same Q-App or website in a new tab, at its start page.
      // Q-Chat and private apps have the one tab only.
      if (
        choice.newTab &&
        tab.service &&
        tab.name &&
        !isInternalTab(tab) &&
        !isPrivateAppTab(tab)
      ) {
        const service = tab.service.toUpperCase();
        finishChoice(`${QORTAL_PROTOCOL}${service}/${tab.name}`);
        openResource(
          { identifier: tab.identifier, name: tab.name, service },
          choice
        );
        return;
      }
      finishChoice(navigationController?.[tab.tabId]?.currentLink);
      switchToTab(tab);
    },
    [finishChoice, navigationController, openResource, switchToTab]
  );

  const openPinnedApp = useCallback(
    (app: PinnedApp, choice: OpenChoice) => {
      if (!app.isPrivate) {
        const service = String(app.service).toUpperCase();
        finishChoice(`${QORTAL_PROTOCOL}${service}/${app.name}`);
        openResource({ name: String(app.name), service }, choice);
        return;
      }
      finishChoice();
      // A private app opens from its own copy: a tab showing it is switched
      // to, else it is downloaded and decrypted again.
      const openTab = choice.newTab ? null : findPrivateAppTab(openTabs, app);
      if (openTab) {
        switchToTab(openTab);
        return;
      }
      void openPrivatePin(app);
    },
    [finishChoice, openPrivatePin, openResource, openTabs, switchToTab]
  );

  const chooseSuggestion = useCallback(
    (option: OmniboxOption, choice: OpenChoice) => {
      switch (option.kind) {
        case 'app':
          openSearchApp(option.app, choice);
          return;
        case 'bookmark': {
          const { bookmark } = option;
          finishChoice(bookmark.link);
          openResource(
            {
              identifier: bookmark.identifier,
              name: bookmark.appName,
              path: bookmark.path,
              service: bookmark.service,
            },
            choice
          );
          return;
        }
        case 'link':
          openLink(option.link, choice);
          return;
        case 'name':
          // The name's Q-App or website, else its owner's profile.
          if (option.app) {
            openSearchApp(option.app, choice);
            return;
          }
          finishChoice();
          executeEvent('openUserLookupDrawer', { addressOrName: option.name });
          return;
        case 'pinned':
          openPinnedApp(option.app, choice);
          return;
        case 'tab':
          openTabSuggestion(option.tab, choice);
          return;
        default:
          handleOpenInput(option.query);
      }
    },
    [
      finishChoice,
      handleOpenInput,
      openLink,
      openPinnedApp,
      openResource,
      openSearchApp,
      openTabSuggestion,
    ]
  );

  // For the buttons on a row whose app is open: its tab, or a new one.
  const openSuggestionFromButton = useCallback(
    (option: OmniboxOption, newTab: boolean) =>
      chooseSuggestion(option, { newTab }),
    [chooseSuggestion]
  );
  const openTabOfSuggestion = useCallback(
    (option: OmniboxOption) => omniboxOptionOpenTab(option, openTabs),
    [openTabs]
  );
  const tabPageOfSuggestion = useCallback(
    (tab: OmniboxTab) =>
      omniboxTabPage(tab, navigationController?.[tab.tabId]?.currentLink),
    [navigationController]
  );

  // Names are looked up once typing stops; links are not names.
  const typedText = inputValue.trim();
  const { results: nameResults } = useNameSearch(
    isEditingInput && !/^qortal:\/\//i.test(typedText) ? typedText : '',
    NAME_SEARCH_LIMIT,
    NAME_SEARCH_OPTIONS
  );
  const foundNames = useMemo(
    () => (nameResults ?? []).map((item) => item?.name).filter(Boolean),
    [nameResults]
  );
  // Read again whenever the field gets focus, so new bookmarks show.
  const { data: bookmarkStore } = useLauncherBookmarks(
    userInfo?.address,
    isInputFocused
  );
  // The tab on screen is not offered: there is nothing to switch to.
  const onScreenTabId =
    desktopViewMode === 'apps' || desktopViewMode === 'dev'
      ? (selectedTab?.tabId ?? null)
      : null;

  const searchOptions = useMemo(
    () =>
      isEditingInput
        ? buildOmniboxOptions(inputValue, {
            allApps: allQapps,
            apps: availableQapps,
            bookmarks: bookmarkStore?.bookmarks,
            names: foundNames,
            onScreenTabId,
            openCounts: appOpenCounts,
            pinnedApps: sortablePinnedApps,
            tabs: openTabs,
          })
        : [],
    [
      allQapps,
      appOpenCounts,
      availableQapps,
      bookmarkStore,
      foundNames,
      inputValue,
      isEditingInput,
      onScreenTabId,
      openTabs,
      sortablePinnedApps,
    ]
  );

  const {
    getInputProps: getSearchInputProps,
    getListboxProps: getSuggestionListProps,
    getOptionProps: getSuggestionProps,
    getRootProps: getSearchRootProps,
    groupedOptions: suggestionGroups,
    popupOpen: isSuggestionListOpen,
  } = useAutocomplete<OmniboxOption, false, false, true>({
    filterOptions: (options) => options,
    freeSolo: true,
    getOptionKey: (option) =>
      typeof option === 'string' ? option : omniboxOptionKey(option),
    // One label per row, so the highlighted row stays highlighted when rows
    // are added (names come later).
    getOptionLabel: (option) =>
      typeof option === 'string' ? option : omniboxOptionKey(option),
    groupBy: omniboxGroupOf,
    inputValue,
    onChange: (event, option) => {
      if (!option) return;
      // Alt+Enter, or Alt and a click: a new tab, even for an open app.
      const choice = {
        newTab: !!(event as { altKey?: boolean } | null)?.altKey,
      };
      if (typeof option === 'string') {
        submitSearchInput(option, choice);
      } else {
        chooseSuggestion(option, choice);
      }
    },
    onInputChange: (_event, value, reason) => {
      if (reason !== 'input') return;
      setInputValue(value);
      setIsEditingInput(true);
    },
    options: searchOptions,
    value: null,
  });

  const canCopyCurrentLink = Boolean(shownLink);
  const canPinCurrentApp =
    desktopViewMode === 'apps' && Boolean(pinnedCandidate);
  const handleCopyCurrentLink = useCallback(() => {
    if (!shownLink) return;
    if (!navigator.clipboard?.writeText) {
      setInfoSnackGlobal({
        compact: true,
        duration: 3200,
        message: t('question:message.error.copy_clipboard', {
          defaultValue: 'Failed to copy to clipboard',
          postProcess: 'capitalizeFirstChar',
        }),
        type: 'error',
      });
      setOpenSnackGlobal(true);
      return;
    }
    navigator.clipboard
      .writeText(shownLink)
      .then(() => {
        setInfoSnackGlobal({
          compact: true,
          duration: 3000,
          message: t('core:message.generic.link_copied', {}),
          type: 'success',
        });
        setOpenSnackGlobal(true);
      })
      .catch((error) => {
        console.error('Failed to copy link:', error);
        setInfoSnackGlobal({
          compact: true,
          duration: 3200,
          message: t('question:message.error.copy_clipboard', {
            defaultValue: 'Failed to copy to clipboard',
            postProcess: 'capitalizeFirstChar',
          }),
          type: 'error',
        });
        setOpenSnackGlobal(true);
      });
  }, [shownLink, setInfoSnackGlobal, setOpenSnackGlobal, t]);
  const togglePinnedApp = useTogglePinnedApp();
  const handleTogglePinnedApp = useCallback(
    () => togglePinnedApp(pinnedCandidate),
    [pinnedCandidate, togglePinnedApp]
  );

  const handleCopyAddressSuccess = useCallback(() => {
    setInfoSnackGlobal({
      compact: true,
      duration: 3000,
      message: t('core:message.generic.address_copied', {}),
      type: 'success',
    });
    setOpenSnackGlobal(true);
  }, [setInfoSnackGlobal, setOpenSnackGlobal, t]);

  const handleCopyAddressFailed = useCallback(() => {
    setInfoSnackGlobal({
      compact: true,
      duration: 3200,
      message: t('question:message.error.copy_clipboard', {
        defaultValue: 'Failed to copy to clipboard',
        postProcess: 'capitalizeFirstChar',
      }),
      type: 'error',
    });
    setOpenSnackGlobal(true);
  }, [setInfoSnackGlobal, setOpenSnackGlobal, t]);

  const isInternalTabSelected = selectedTab?.service === INTERNAL_TAB_SERVICE;
  const canGoBackInSubPage =
    appsSubPageCanGoBack &&
    (desktopViewMode === 'apps' || desktopViewMode === 'dev');
  const canGoBack =
    canGoBackInSubPage ||
    (!!selectedTab?.tabId &&
      !!currentNavigation?.hasBack &&
      !isInternalTabSelected);
  const canRefresh =
    !!selectedTab?.tabId &&
    (desktopViewMode === 'apps' || desktopViewMode === 'dev') &&
    !isInternalTabSelected;
  const isAppsMode = desktopViewMode === 'apps';
  const isDevMode = desktopViewMode === 'dev';
  const isHomeMode = desktopViewMode === 'home';
  // The magnifier: the zoom of the Q-App or website on screen, off Hub's.
  const hubZoom = useHubZoom(desktopViewMode, selectedTab);
  const chromeBackground =
    theme.palette.mode === 'dark'
      ? 'rgba(33, 36, 42, 0.95)'
      : 'rgba(223, 228, 235, 0.96)';
  const navShadow =
    theme.palette.mode === 'dark'
      ? `inset 0 -1px 0 ${theme.palette.border.subtle}`
      : `inset 0 -1px 0 ${theme.palette.border.subtle}`;
  const inputBackground =
    theme.palette.mode === 'dark'
      ? 'rgba(28, 31, 37, 0.98)'
      : 'rgba(232, 236, 241, 0.96)';
  const inputHoverBackground =
    theme.palette.mode === 'dark'
      ? 'rgba(41, 45, 52, 0.99)'
      : 'rgba(214, 220, 228, 0.98)';
  const inputFocusBackground =
    theme.palette.mode === 'dark'
      ? 'rgba(46, 51, 59, 1)'
      : 'rgba(214, 220, 228, 1)';
  const hoverBorderColor =
    theme.palette.mode === 'dark'
      ? theme.palette.border.main
      : theme.palette.border.main;
  const focusBorderColor =
    theme.palette.mode === 'dark'
      ? 'rgba(130, 185, 255, 0.28)'
      : 'rgba(41, 121, 218, 0.2)';
  const inputHoverShadow = 'none';
  const inputFocusShadow = theme.palette.mode === 'dark' ? 'none' : 'none';
  const buttonHoverBackground =
    theme.palette.mode === 'dark'
      ? theme.palette.action.hover
      : theme.palette.action.hover;
  const inputTextDefaultColor = theme.palette.text.secondary;
  const inputTextHoverColor =
    theme.palette.mode === 'dark'
      ? 'rgba(236, 240, 246, 0.96)'
      : 'rgba(0, 0, 0, 0.78)';
  const inputTextFocusColor = theme.palette.text.primary;
  const inputTextColor = isInputFocused
    ? inputTextFocusColor
    : isInputHovered
      ? inputTextHoverColor
      : inputTextDefaultColor;
  const placeholderColor = isInputFocused
    ? inputTextHoverColor
    : theme.palette.text.secondary;
  const selectionBackground = theme.palette.primary.main;
  const selectionColor =
    theme.palette.mode === 'dark' ? 'rgba(0, 0, 0, 0.92)' : '#ffffff';
  const showStyledLinkPreview =
    !isInputFocused && !!inputValue && /^qortal:\/\//i.test(inputValue);
  const protocolMatch = inputValue.match(/^(qortal:\/\/)/i);
  const protocolText = protocolMatch?.[0] || '';
  const remainderText = protocolText
    ? inputValue.slice(protocolText.length)
    : '';
  const protocolColor =
    theme.palette.mode === 'dark'
      ? isInputHovered
        ? 'rgba(242, 246, 252, 0.98)'
        : 'rgba(224, 224, 224, 0.92)'
      : isInputHovered
        ? 'rgba(0, 0, 0, 0.82)'
        : 'rgba(0, 0, 0, 0.74)';
  const remainderColor =
    theme.palette.mode === 'dark'
      ? isInputHovered
        ? 'rgba(218, 226, 238, 0.94)'
        : 'rgba(176, 176, 176, 0.9)'
      : isInputHovered
        ? 'rgba(0, 0, 0, 0.66)'
        : 'rgba(0, 0, 0, 0.56)';
  const linkTextMetrics = {
    fontSize: '13.5px',
    fontWeight: 400,
    letterSpacing: 'normal',
    lineHeight: '20px',
  } as const;
  const tooltipSlotProps = {
    tooltip: {
      sx: {
        color: theme.palette.text.primary,
        backgroundColor: theme.palette.background.paper,
      },
    },
    arrow: {
      sx: {
        color: theme.palette.text.primary,
      },
    },
  } as const;
  const tooltipTitle = (text: string) => (
    <span
      style={{ fontSize: '14px', fontWeight: 700, textTransform: 'uppercase' }}
    >
      {text}
    </span>
  );
  // As the Copy, Pin and Go buttons beside it look.
  const endButtonSx = {
    alignItems: 'center',
    borderRadius: '8px',
    display: 'flex',
    flexShrink: 0,
    height: 26,
    justifyContent: 'center',
    minWidth: 26,
    transition:
      'background-color 140ms ease, color 140ms ease, transform 120ms ease, box-shadow 140ms ease',
    width: 26,
    '&:hover': {
      backgroundColor: buttonHoverBackground,
      color: theme.palette.text.primary,
      transform: 'translateY(-1px)',
      boxShadow: '0 2px 8px rgba(0,0,0,0.08)',
    },
    '&:active': {
      transform: 'translateY(0)',
      boxShadow: 'none',
    },
    '&:focus-visible': {
      outline: `1px solid ${theme.palette.primary.main}`,
      outlineOffset: '2px',
    },
  } as const;
  const utilityModuleButtonSx = {
    alignItems: 'center',
    border: `1px solid ${theme.palette.border.subtle}`,
    borderRadius: '10px',
    color: theme.palette.text.secondary,
    display: 'inline-flex',
    height: 32,
    justifyContent: 'center',
    minWidth: 32,
    transition:
      'background-color 140ms ease, border-color 140ms ease, color 140ms ease, transform 120ms ease, box-shadow 140ms ease',
    width: 32,
    '&:hover': {
      backgroundColor: buttonHoverBackground,
      borderColor: hoverBorderColor,
      color: theme.palette.text.primary,
      transform: 'translateY(-1px)',
      boxShadow: '0 2px 8px rgba(0,0,0,0.08)',
    },
    '&:active': {
      transform: 'translateY(0)',
      boxShadow: 'none',
    },
    '&:focus-visible': {
      outline: `1px solid ${theme.palette.primary.main}`,
      outlineOffset: '2px',
    },
  } as const;
  const utilityModuleIconSx = {
    fontSize: 20,
  } as const;
  const utilitySectionSx = {
    alignItems: 'center',
    display: 'flex',
    flexShrink: 0,
    gap: 0.75,
    ml: 0.125,
    pl: 0.25,
  } as const;
  // The ongoing transactions button: always there while signed in, and
  // while a task is on its way or its window is open.
  const taskWindowOpen = useAtomValue(taskWindowOpenAtom);
  const hasActiveTasks =
    taskWindowOpen || !!txList?.some((item: any) => item && !item.done);
  const showTaskManager =
    utilityNav?.extState === 'authenticated' || hasActiveTasks;
  const utilityLayoutTransition = {
    duration: 0.22,
    ease: [0.22, 1, 0.36, 1],
  } as const;

  return (
    <>
      <Box
        sx={{
          alignItems: 'center',
          backdropFilter: 'blur(10px)',
          backgroundColor: chromeBackground,
          borderBottom: `1px solid ${theme.palette.border.subtle}`,
          boxShadow: navShadow,
          display: 'flex',
          height: `${APP_NAV_BAR_HEIGHT}px`,
          transition: `background-color 180ms ease, box-shadow 180ms ease`,
          width: '100%',
        }}
      >
        <Box
          component={motion.div}
          layout
          transition={utilityLayoutTransition}
          sx={{
            alignItems: 'center',
            display: 'flex',
            gap: 1.25,
            height: '100%',
            maxWidth: '100%',
            pl: { xs: '12px', sm: '16px', md: '20px' },
            pr: { xs: 1.5, sm: 2, md: 2.25 },
            width: '100%',
          }}
        >
          <Box
            sx={{
              alignItems: 'center',
              display: 'flex',
              flexShrink: 0,
              gap: 0.5,
              pr: 1.25,
              position: 'relative',
              '&::after': {
                backgroundColor: theme.palette.border.subtle,
                content: '""',
                height: 18,
                position: 'absolute',
                right: 0,
                top: '50%',
                transform: 'translateY(-50%)',
                width: '1px',
              },
            }}
          >
            <ButtonBase
              disableRipple
              onClick={() => {
                if (isDevMode) {
                  executeEvent('devModeNavigateBack', {});
                  return;
                }
                if (canGoBackInSubPage) {
                  executeEvent('navigateBack', {});
                  return;
                }
                if (!selectedTab?.tabId) return;
                executeEvent(`navigateBackApp-${selectedTab.tabId}`, {});
              }}
              disabled={!canGoBack}
              sx={{
                alignItems: 'center',
                borderRadius: '9px',
                color: theme.palette.text.primary,
                display: 'flex',
                height: 32,
                justifyContent: 'center',
                opacity: canGoBack ? 1 : 0.32,
                transition:
                  'background-color 140ms ease, color 140ms ease, opacity 140ms ease, transform 120ms ease, box-shadow 140ms ease',
                width: 32,
                '&:hover:not(.Mui-disabled)': {
                  backgroundColor: buttonHoverBackground,
                  transform: 'translateY(-1px)',
                  boxShadow: '0 2px 8px rgba(0,0,0,0.08)',
                },
                '&:active:not(.Mui-disabled)': {
                  transform: 'translateY(0)',
                  boxShadow: 'none',
                },
                '&:focus-visible': {
                  outline: `1px solid ${theme.palette.primary.main}`,
                  outlineOffset: '2px',
                },
              }}
            >
              <ArrowBackIosNewRoundedIcon sx={{ fontSize: 15 }} />
            </ButtonBase>

            <Tooltip
              title={tooltipTitle(
                isAppsMode || isDevMode
                  ? t('core:home', { postProcess: 'capitalizeFirstChar' })
                  : t('core:opened_apps', {
                      postProcess: 'capitalizeFirstChar',
                    })
              )}
              arrow
              placement="bottom"
              slotProps={tooltipSlotProps}
            >
              <ButtonBase
                data-tour="hub-top-home"
                disableRipple
                onClick={() => {
                  if (isHomeMode) {
                    executeEvent('open-apps-mode', {});
                    return;
                  }
                  executeEvent('open-home-mode', {});
                }}
                sx={{
                  alignItems: 'center',
                  borderRadius: '9px',
                  color: theme.palette.text.primary,
                  display: 'flex',
                  height: 32,
                  justifyContent: 'center',
                  opacity: isHomeMode || isAppsMode || isDevMode ? 1 : 0.92,
                  transition:
                    'background-color 140ms ease, color 140ms ease, opacity 140ms ease, transform 120ms ease, box-shadow 140ms ease',
                  width: 32,
                  backgroundColor:
                    isHomeMode || isAppsMode || isDevMode
                      ? buttonHoverBackground
                      : 'transparent',
                  '&:hover': {
                    backgroundColor: buttonHoverBackground,
                    transform: 'translateY(-1px)',
                    boxShadow: '0 2px 8px rgba(0,0,0,0.08)',
                  },
                  '&:active': {
                    transform: 'translateY(0)',
                    boxShadow: 'none',
                  },
                  '&:focus-visible': {
                    outline: `1px solid ${theme.palette.primary.main}`,
                    outlineOffset: '2px',
                  },
                }}
              >
                {isAppsMode || isDevMode ? (
                  <HomeRoundedIcon sx={{ fontSize: 19 }} />
                ) : (
                  <QAppsNavIcon color={theme.palette.text.primary} />
                )}
              </ButtonBase>
            </Tooltip>

            <Tooltip
              title={tooltipTitle(
                t('core:action.reload_page', {
                  postProcess: 'capitalizeFirstChar',
                })
              )}
              arrow
              placement="bottom"
              slotProps={tooltipSlotProps}
            >
              <span>
                <ButtonBase
                  disableRipple
                  onClick={() => {
                    if (!selectedTab?.tabId) return;
                    if (selectedTab?.refreshFunc) {
                      selectedTab.refreshFunc(selectedTab?.tabId);
                      return;
                    }
                    executeEvent('refreshApp', {
                      tabId: selectedTab.tabId,
                    });
                  }}
                  disabled={!canRefresh}
                  sx={{
                    alignItems: 'center',
                    borderRadius: '9px',
                    color: theme.palette.text.primary,
                    display: 'flex',
                    height: 32,
                    justifyContent: 'center',
                    opacity: canRefresh ? 1 : 0.32,
                    transition:
                      'background-color 140ms ease, color 140ms ease, opacity 140ms ease, transform 120ms ease, box-shadow 140ms ease',
                    width: 32,
                    '&:hover:not(.Mui-disabled)': {
                      backgroundColor: buttonHoverBackground,
                      transform: 'translateY(-1px)',
                      boxShadow: '0 2px 8px rgba(0,0,0,0.08)',
                    },
                    '&:active:not(.Mui-disabled)': {
                      transform: 'translateY(0)',
                      boxShadow: 'none',
                    },
                    '&:focus-visible': {
                      outline: `1px solid ${theme.palette.primary.main}`,
                      outlineOffset: '2px',
                    },
                  }}
                >
                  <RefreshIcon sx={{ fontSize: 18 }} />
                </ButtonBase>
              </span>
            </Tooltip>

            <Box
              sx={{
                borderLeft: `1px solid ${theme.palette.border.subtle}`,
                display: 'flex',
                ml: 0.75,
                pl: 1,
              }}
            >
              <AppBookmarksButton
                address={userInfo?.address}
                chromeBackground={chromeBackground}
                selectedTab={bookmarkSelectedTab}
                tooltipSlotProps={tooltipSlotProps}
                tooltipTitle={tooltipTitle}
                buttonSx={{
                  alignItems: 'center',
                  borderRadius: '9px',
                  display: 'flex',
                  height: 32,
                  justifyContent: 'center',
                  transition:
                    'background-color 140ms ease, color 140ms ease, opacity 140ms ease, transform 120ms ease, box-shadow 140ms ease',
                  width: 32,
                  '&:hover:not(.Mui-disabled)': {
                    backgroundColor: buttonHoverBackground,
                    transform: 'translateY(-1px)',
                    boxShadow: '0 2px 8px rgba(0,0,0,0.08)',
                  },
                  '&:active:not(.Mui-disabled)': {
                    transform: 'translateY(0)',
                    boxShadow: 'none',
                  },
                  '&:focus-visible': {
                    outline: `1px solid ${theme.palette.primary.main}`,
                    outlineOffset: '2px',
                  },
                }}
              />
            </Box>
          </Box>

          <Box
            component={motion.div}
            layout
            ref={searchBoxRef}
            transition={utilityLayoutTransition}
            onMouseEnter={() => setIsInputHovered(true)}
            onMouseLeave={() => setIsInputHovered(false)}
            sx={{
              alignItems: 'center',
              backgroundColor: inputBackground,
              border: `1px solid ${theme.palette.border.subtle}`,
              borderRadius: '10px',
              display: 'flex',
              flex: 1,
              gap: 1,
              height: 32,
              minWidth: 0,
              px: 1.25,
              boxShadow: 'none',
              transition:
                'background-color 180ms ease, border-color 180ms ease, box-shadow 200ms ease',
              '&:hover': {
                backgroundColor: inputHoverBackground,
                borderColor: hoverBorderColor,
                boxShadow: inputHoverShadow,
              },
              '&:focus-within': {
                backgroundColor: inputFocusBackground,
                borderColor: focusBorderColor,
                boxShadow: `0 0 0 1px ${focusBorderColor}`,
              },
            }}
          >
            <SearchIcon
              sx={{
                color: theme.palette.text.secondary,
                fontSize: 17,
              }}
            />
            <Box
              {...getSearchRootProps()}
              sx={{
                alignItems: 'center',
                display: 'flex',
                flex: 1,
                minWidth: 0,
                position: 'relative',
              }}
            >
              {showStyledLinkPreview && (
                <Box
                  aria-hidden
                  sx={{
                    alignItems: 'center',
                    display: 'flex',
                    inset: 0,
                    overflow: 'hidden',
                    pointerEvents: 'none',
                    position: 'absolute',
                    whiteSpace: 'nowrap',
                  }}
                >
                  <Box
                    component="span"
                    sx={{
                      color: protocolColor,
                      display: 'inline-flex',
                      alignItems: 'center',
                      height: '20px',
                      transition: 'color 220ms ease',
                      ...linkTextMetrics,
                    }}
                  >
                    {protocolText}
                  </Box>
                  <Box
                    component="span"
                    sx={{
                      alignItems: 'center',
                      color: remainderColor,
                      display: 'inline-flex',
                      height: '20px',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      transition: 'color 220ms ease',
                      ...linkTextMetrics,
                    }}
                  >
                    {remainderText}
                  </Box>
                </Box>
              )}
              <InputBase
                inputProps={{
                  ...getSearchInputProps(),
                  'aria-label': t('core:navbar.search_placeholder'),
                }}
                inputRef={inputElementRef}
                value={inputValue}
                onBlur={() => {
                  isInputFocusedRef.current = false;
                  setIsInputFocused(false);
                  setIsEditingInput(false);
                }}
                onFocus={() => {
                  isInputFocusedRef.current = true;
                  setIsInputFocused(true);
                  window.setTimeout(() => {
                    // Only while it still has the focus: select() would take
                    // it back from a window opened from the bar (a group's
                    // join link), whose focus trap takes it again, endlessly.
                    const input = inputElementRef.current;
                    if (input && document.activeElement === input) {
                      input.select();
                    }
                  }, 0);
                }}
                placeholder={t('core:navbar.search_placeholder')}
                sx={{
                  color: inputTextColor,
                  flex: 1,
                  minWidth: 0,
                  transition: 'color 220ms ease',
                  ...linkTextMetrics,
                  '& .MuiInputBase-input': {
                    appearance: 'none',
                    boxSizing: 'border-box',
                    color: showStyledLinkPreview ? 'transparent' : 'inherit',
                    display: 'block',
                    height: '20px',
                    lineHeight: '20px',
                    margin: 0,
                    padding: 0,
                    transition: 'color 220ms ease',
                    ...linkTextMetrics,
                    '::selection': {
                      backgroundColor: selectionBackground,
                      color: selectionColor,
                    },
                  },
                  '& .MuiInputBase-input::placeholder': {
                    color: placeholderColor,
                    opacity: 1,
                    transition: 'color 220ms ease',
                  },
                }}
              />
            </Box>
            <Box
              sx={{
                alignItems: 'center',
                display: 'flex',
                // Only the buttons shown, side by side.
                flexShrink: 0,
                gap: 0.75,
                height: 26,
                justifyContent: 'flex-end',
              }}
            >
              <HubZoomButton
                zoom={hubZoom}
                hoverBackground={buttonHoverBackground}
                tooltipSlotProps={tooltipSlotProps}
                tooltipTitle={tooltipTitle}
              />
              <Tooltip
                title={tooltipTitle(t('core:action.copy_link'))}
                placement="bottom"
                arrow
                slotProps={tooltipSlotProps}
              >
                <Box
                  component="span"
                  sx={{
                    display: canCopyCurrentLink ? 'inline-flex' : 'none',
                  }}
                >
                  <ButtonBase
                    disableRipple
                    aria-label={t('core:action.copy_link')}
                    onClick={handleCopyCurrentLink}
                    tabIndex={canCopyCurrentLink ? 0 : -1}
                    sx={{
                      alignItems: 'center',
                      borderRadius: '8px',
                      color: theme.palette.text.secondary,
                      display: 'flex',
                      flexShrink: 0,
                      height: 26,
                      justifyContent: 'center',
                      minWidth: 26,
                      transition:
                        'background-color 140ms ease, color 140ms ease, transform 120ms ease, box-shadow 140ms ease',
                      width: 26,
                      '&:hover': {
                        backgroundColor: buttonHoverBackground,
                        color: theme.palette.text.primary,
                        transform: 'translateY(-1px)',
                        boxShadow: '0 2px 8px rgba(0,0,0,0.08)',
                      },
                      '&:active': {
                        transform: 'translateY(0)',
                        boxShadow: 'none',
                      },
                      '&:focus-visible': {
                        outline: `1px solid ${theme.palette.primary.main}`,
                        outlineOffset: '2px',
                      },
                    }}
                  >
                    <ContentCopyRoundedIcon
                      sx={{
                        display: 'block',
                        flexShrink: 0,
                        fontSize: 15,
                      }}
                    />
                  </ButtonBase>
                </Box>
              </Tooltip>

              <Tooltip
                title={tooltipTitle(
                  isCurrentAppPinned
                    ? t('core:action.unpin', {
                        postProcess: 'capitalizeFirstChar',
                      })
                    : t('core:action.pin', {
                        postProcess: 'capitalizeFirstChar',
                      })
                )}
                placement="bottom"
                arrow
                slotProps={tooltipSlotProps}
              >
                <Box
                  component="span"
                  sx={{
                    display: canPinCurrentApp ? 'inline-flex' : 'none',
                  }}
                >
                  <ButtonBase
                    disableRipple
                    aria-label={
                      isCurrentAppPinned
                        ? t('core:action.unpin', {
                            postProcess: 'capitalizeFirstChar',
                          })
                        : t('core:action.pin', {
                            postProcess: 'capitalizeFirstChar',
                          })
                    }
                    onClick={handleTogglePinnedApp}
                    tabIndex={canPinCurrentApp ? 0 : -1}
                    sx={{
                      alignItems: 'center',
                      borderRadius: '8px',
                      color: isCurrentAppPinned
                        ? theme.palette.primary.main
                        : theme.palette.text.secondary,
                      display: 'flex',
                      flexShrink: 0,
                      height: 26,
                      justifyContent: 'center',
                      minWidth: 26,
                      transition:
                        'background-color 140ms ease, color 140ms ease, transform 120ms ease, box-shadow 140ms ease',
                      width: 26,
                      '&:hover': {
                        backgroundColor: buttonHoverBackground,
                        color: isCurrentAppPinned
                          ? theme.palette.primary.main
                          : theme.palette.text.primary,
                        transform: 'translateY(-1px)',
                        boxShadow: '0 2px 8px rgba(0,0,0,0.08)',
                      },
                      '&:active': {
                        transform: 'translateY(0)',
                        boxShadow: 'none',
                      },
                      '&:focus-visible': {
                        outline: `1px solid ${theme.palette.primary.main}`,
                        outlineOffset: '2px',
                      },
                    }}
                  >
                    <PushPinRoundedIcon
                      sx={{
                        display: 'block',
                        flexShrink: 0,
                        fontSize: 16,
                        transform: isCurrentAppPinned
                          ? 'rotate(-18deg)'
                          : 'rotate(0deg)',
                        transition: 'transform 140ms ease',
                      }}
                    />
                  </ButtonBase>
                </Box>
              </Tooltip>

              <AppBudgetsButton
                address={userInfo?.address}
                buttonSx={endButtonSx}
                currentApp={budgetApp}
                currentTabId={selectedTab?.tabId ?? null}
                tooltipSlotProps={tooltipSlotProps}
                tooltipTitle={tooltipTitle}
              />

              <Tooltip
                title={tooltipTitle(
                  t('core:navbar.go', { postProcess: 'capitalizeFirstChar' })
                )}
                placement="bottom"
                arrow
                slotProps={tooltipSlotProps}
              >
                <ButtonBase
                  aria-label={t('core:navbar.go', {
                    postProcess: 'capitalizeFirstChar',
                  })}
                  disableRipple
                  onClick={(event) =>
                    submitSearchInput(inputValue, { newTab: event.altKey })
                  }
                  sx={{
                    ...endButtonSx,
                    color: theme.palette.text.secondary,
                    // Nothing to go to in an empty field.
                    display: inputValue.trim() ? 'flex' : 'none',
                  }}
                >
                  <ArrowOutwardIcon
                    sx={{
                      display: 'block',
                      flexShrink: 0,
                      fontSize: 17,
                    }}
                  />
                </ButtonBase>
              </Tooltip>
            </Box>
          </Box>
          <AppSearchSuggestions
            anchorEl={searchBoxRef.current}
            getListboxProps={getSuggestionListProps}
            getOptionProps={getSuggestionProps}
            groups={suggestionGroups as SuggestionGroup[]}
            onOpenOption={openSuggestionFromButton}
            open={isInputFocused && isSuggestionListOpen}
            openTabOf={openTabOfSuggestion}
            query={inputValue}
            tabPageOf={tabPageOfSuggestion}
          />
          <Box
            id={QORTAL_GROUP_CALL_NAV_SLOT_ID}
            component={motion.div}
            layout
            transition={utilityLayoutTransition}
            sx={{
              alignItems: 'center',
              display: 'inline-flex',
              flexShrink: 0,
              minWidth: 0,
            }}
          />
          <Box
            id={DIRECT_VOICE_CALL_NAV_SLOT_ID}
            component={motion.div}
            layout
            transition={utilityLayoutTransition}
            sx={{
              alignItems: 'center',
              display: 'inline-flex',
              flexShrink: 0,
              minWidth: 0,
            }}
          />
          {utilityNav && (
            <Box
              component={motion.div}
              layout
              transition={utilityLayoutTransition}
              sx={utilitySectionSx}
            >
              <GlobalActions />
              <Box
                component={motion.span}
                layout
                transition={utilityLayoutTransition}
                sx={{ display: 'inline-flex', flexShrink: 0 }}
              >
                <QMailStatus
                  compact
                  buttonSx={utilityModuleButtonSx}
                  iconSx={utilityModuleIconSx}
                  tooltipPlacement="bottom"
                />
              </Box>
              {utilityNav.extState === 'authenticated' && (
                <Box
                  component={motion.span}
                  layout
                  transition={utilityLayoutTransition}
                  sx={{ display: 'inline-flex', flexShrink: 0 }}
                >
                  <SubscriptionsStatus
                    compact
                    buttonSx={utilityModuleButtonSx}
                    iconSx={utilityModuleIconSx}
                    tooltipPlacement="bottom"
                  />
                </Box>
              )}
              {utilityNav.extState === 'authenticated' && (
                <Box
                  component={motion.span}
                  layout
                  transition={utilityLayoutTransition}
                  sx={{ display: 'inline-flex', flexShrink: 0 }}
                >
                  <GeneralNotifications
                    address={utilityNav.userInfo?.address}
                    badgeOutlineColor={chromeBackground}
                    tooltipPlacement="bottom"
                    compact
                    buttonSx={utilityModuleButtonSx}
                    iconSx={utilityModuleIconSx}
                  />
                </Box>
              )}
              {showTaskManager && (
                <Box
                  component={motion.span}
                  layout
                  transition={utilityLayoutTransition}
                  sx={{ display: 'inline-flex', flexShrink: 0 }}
                >
                  <TaskManager
                    getUserInfo={utilityNav.getUserInfo}
                    buttonSx={utilityModuleButtonSx}
                    iconSx={utilityModuleIconSx}
                    tooltipSlotProps={tooltipSlotProps}
                    tooltipTitle={tooltipTitle}
                  />
                </Box>
              )}
              {utilityNav.extState === 'authenticated' && (
                <Box
                  component={motion.span}
                  layout
                  transition={utilityLayoutTransition}
                  sx={{ display: 'inline-flex', flexShrink: 0 }}
                >
                  <AuthenticatedUserMenu
                    userInfo={utilityNav.userInfo}
                    openTabIds={openTabIds}
                    balance={balance}
                    isBalanceLoading={qortBalanceLoading}
                    buttonSx={utilityModuleButtonSx}
                    badgeOutlineColor={chromeBackground}
                    tooltipSlotProps={tooltipSlotProps}
                    tooltipTitle={tooltipTitle}
                    onCopied={handleCopyAddressSuccess}
                    onCopyFailed={handleCopyAddressFailed}
                  />
                </Box>
              )}
              <Tooltip
                title={tooltipTitle(t('core:navbar.session.tooltip'))}
                placement="bottom"
                arrow
                slotProps={tooltipSlotProps}
              >
                <Box
                  component={motion.span}
                  layout
                  transition={utilityLayoutTransition}
                  sx={{ display: 'inline-flex', flexShrink: 0 }}
                >
                  <IconButton
                    size="small"
                    onClick={(event) =>
                      setSessionMenuAnchor(event.currentTarget)
                    }
                    sx={utilityModuleButtonSx}
                    aria-label={t('core:navbar.session.tooltip')}
                    aria-haspopup="menu"
                    aria-expanded={Boolean(sessionMenuAnchor)}
                  >
                    <LogoutRoundedIcon sx={utilityModuleIconSx} />
                  </IconButton>
                </Box>
              </Tooltip>
              <Popover
                open={Boolean(sessionMenuAnchor)}
                anchorEl={sessionMenuAnchor}
                onClose={() => setSessionMenuAnchor(null)}
                anchorOrigin={{ vertical: 'bottom', horizontal: 'right' }}
                transformOrigin={{ vertical: 'top', horizontal: 'right' }}
                slotProps={{
                  root: {
                    role: 'menu',
                    'aria-label': t('core:navbar.session.menu_aria'),
                  },
                  paper: {
                    sx: {
                      mt: 1,
                      p: 0.75,
                      width: 250,
                      borderRadius: '14px',
                      border: `1px solid ${alpha(theme.palette.divider, 0.8)}`,
                      boxShadow: '0 16px 46px rgba(0, 0, 0, 0.34)',
                    },
                  },
                }}
              >
                <ButtonBase
                  role="menuitem"
                  onClick={() => {
                    setSessionMenuAnchor(null);
                    utilityNav.onLock();
                  }}
                  sx={{
                    width: '100%',
                    gap: 1.5,
                    p: 1.25,
                    borderRadius: '10px',
                    justifyContent: 'flex-start',
                    textAlign: 'left',
                    '&:hover': {
                      bgcolor: alpha(theme.palette.primary.main, 0.1),
                    },
                  }}
                >
                  <LockRoundedIcon color="primary" />
                  <Box>
                    <Typography fontWeight={700}>
                      {t('core:navbar.session.lock_title')}
                    </Typography>
                    <Typography variant="caption" color="text.secondary">
                      {t('core:navbar.session.lock_description')}
                    </Typography>
                  </Box>
                </ButtonBase>
                <ButtonBase
                  role="menuitem"
                  onClick={() => {
                    setSessionMenuAnchor(null);
                    void utilityNav.onLogout();
                  }}
                  sx={{
                    width: '100%',
                    gap: 1.5,
                    p: 1.25,
                    borderRadius: '10px',
                    justifyContent: 'flex-start',
                    textAlign: 'left',
                    '&:hover': {
                      bgcolor: alpha(theme.palette.error.main, 0.1),
                    },
                  }}
                >
                  <LogoutRoundedIcon color="error" />
                  <Box>
                    <Typography fontWeight={700}>
                      {t('core:navbar.session.logout_title')}
                    </Typography>
                    <Typography variant="caption" color="text.secondary">
                      {t('core:navbar.session.logout_description')}
                    </Typography>
                  </Box>
                </ButtonBase>
              </Popover>
            </Box>
          )}
        </Box>
      </Box>
    </>
  );
}
