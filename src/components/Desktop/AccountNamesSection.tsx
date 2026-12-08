import { useMemo, useState } from 'react';
import {
  Avatar,
  Box,
  Button,
  ButtonBase,
  Collapse,
  InputBase,
  Typography,
  useTheme,
} from '@mui/material';
import { alpha } from '@mui/material/styles';
import CheckRoundedIcon from '@mui/icons-material/CheckRounded';
import ExpandMoreRoundedIcon from '@mui/icons-material/ExpandMoreRounded';
import SearchIcon from '@mui/icons-material/Search';
import { useTranslation } from 'react-i18next';
import type { AccountNamesStatus } from '../../hooks/useAccountNames';
import {
  reloadAppOutsideStrip,
  useAppTabIdsOutsideStrip,
} from '../../hooks/useAppsOutsideStrip';
import {
  chooseName,
  filterNames,
  forgetNamesGivenToTabs,
  readNameUses,
  sortNamesForPicker,
  tabsGivenOtherName,
} from '../../utils/chosenName';
import { executeEvent } from '../../utils/events';
import { getBaseApiReactForAvatar } from '../../utils/globalApi';

/** With more names than this, the list gets a search field. */
export const NAME_SEARCH_FROM = 20;

const NameAvatar = ({ name, size }: { name: string; size: number }) => (
  <Avatar
    src={`${getBaseApiReactForAvatar()}/arbitrary/THUMBNAIL/${encodeURIComponent(
      name
    )}/qortal_avatar?async=true`}
    slotProps={{ img: { loading: 'lazy' } }}
    sx={{
      fontSize: size * 0.5,
      fontWeight: 700,
      height: size,
      width: size,
    }}
  >
    {name.charAt(0).toUpperCase()}
  </Avatar>
);

/**
 * The account panel's name: the one Hub uses for the account, and the
 * account's other registered names to switch to.
 */
export function AccountNamesSection({
  address,
  names,
  onRetry,
  openTabIds,
  primaryName,
  shownName,
  status,
}: {
  address: string;
  names: string[];
  onRetry: () => void;
  /**
   * The tabs open in the strip. The Q-Apps shown outside it (Q-Manager in a
   * group, the wallets app, Home widgets) are checked too.
   */
  openTabIds: readonly string[];
  primaryName: string;
  /** The name in use: the chosen one, or the primary name. */
  shownName: string;
  status: AccountNamesStatus;
}) {
  const theme = useTheme();
  const { t } = useTranslation(['core']);
  const isDarkMode = theme.palette.mode === 'dark';
  const [expanded, setExpanded] = useState(false);
  const [query, setQuery] = useState('');
  // Bumped when the tabs given an earlier name are reloaded.
  const [reloads, setReloads] = useState(0);

  const sortedNames = useMemo(
    () => sortNamesForPicker(names, readNameUses(address), primaryName),
    // `expanded`: the order is read again whenever the list opens.
    [address, expanded, names, primaryName]
  );
  const hasSearch = names.length > NAME_SEARCH_FROM;
  // A search left from before the list got shorter filters nothing.
  const shownNames = filterNames(sortedNames, hasSearch ? query : '');
  const tabIdsOutsideStrip = useAppTabIdsOutsideStrip();
  const tabsWithEarlierName = useMemo(
    () =>
      shownName
        ? tabsGivenOtherName(
            address,
            [...new Set([...openTabIds, ...tabIdsOutsideStrip])],
            shownName
          )
        : [],
    // `reloads`: the tabs were reloaded, and forgot the name they had.
    [address, openTabIds, reloads, shownName, tabIdsOutsideStrip]
  );

  const hasOtherNames = names.length > 1;
  const failedWithoutNames = status === 'failed' && !hasOtherNames;
  if (!hasOtherNames && !failedWithoutNames && tabsWithEarlierName.length === 0)
    return null;

  const choose = (name: string) => {
    chooseName(address, name, primaryName);
    setExpanded(false);
    setQuery('');
  };

  const reloadTabs = () => {
    tabsWithEarlierName.forEach((tabId) => {
      if (!reloadAppOutsideStrip(tabId)) executeEvent('refreshApp', { tabId });
    });
    forgetNamesGivenToTabs(address, tabsWithEarlierName);
    setReloads((count) => count + 1);
  };

  const labelSx = {
    color: theme.palette.text.secondary,
    fontSize: 11,
    fontWeight: 700,
    lineHeight: 1,
    mb: 0.75,
    textTransform: 'uppercase',
  } as const;

  const primaryChip = (
    <Box
      component="span"
      sx={{
        border: `1px solid ${theme.palette.border.subtle}`,
        borderRadius: '999px',
        color: theme.palette.text.secondary,
        flexShrink: 0,
        fontSize: 10.5,
        fontWeight: 700,
        lineHeight: 1.6,
        px: 0.75,
      }}
    >
      {t('core:account_names.primary', {
        postProcess: 'capitalizeFirstChar',
      })}
    </Box>
  );

  return (
    <Box
      sx={{
        backgroundColor: isDarkMode
          ? alpha(theme.palette.common.white, 0.04)
          : alpha(theme.palette.common.black, 0.035),
        border: `1px solid ${theme.palette.border.subtle}`,
        borderRadius: '10px',
        mb: 1,
        p: 1,
      }}
    >
      <Typography id="nav-account-name-label" sx={labelSx}>
        {t('core:account_names.title')}
      </Typography>

      {hasOtherNames && (
        <ButtonBase
          aria-expanded={expanded}
          aria-controls="nav-account-name-list"
          aria-label={t('core:account_names.switch_name', {
            postProcess: 'capitalizeFirstChar',
          })}
          onClick={() => setExpanded((open) => !open)}
          sx={{
            alignItems: 'center',
            borderRadius: '8px',
            display: 'flex',
            gap: 1,
            justifyContent: 'flex-start',
            minHeight: 36,
            px: 0.5,
            textAlign: 'left',
            width: '100%',
            '&:hover': { backgroundColor: theme.palette.action.hover },
            '&:focus-visible': {
              outline: `1px solid ${theme.palette.primary.main}`,
              outlineOffset: '2px',
            },
          }}
        >
          <NameAvatar name={shownName} size={26} />
          <Typography
            sx={{
              flexShrink: 1,
              fontSize: 13.5,
              fontWeight: 700,
              minWidth: 0,
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            }}
          >
            {shownName}
          </Typography>
          {shownName === primaryName && primaryChip}
          <Box
            component="span"
            sx={{
              alignItems: 'center',
              color: theme.palette.text.secondary,
              display: 'inline-flex',
              flexShrink: 0,
              fontSize: 12,
              fontWeight: 600,
              gap: 0.25,
              ml: 'auto',
            }}
          >
            {t('core:account_names.switch', {
              postProcess: 'capitalizeFirstChar',
            })}
            <ExpandMoreRoundedIcon
              sx={{
                fontSize: 18,
                transform: expanded ? 'rotate(180deg)' : 'none',
                transition: 'transform 140ms ease',
              }}
            />
          </Box>
        </ButtonBase>
      )}

      {failedWithoutNames && (
        <Box sx={{ alignItems: 'center', display: 'flex', gap: 1 }}>
          <Typography
            sx={{
              color: theme.palette.text.secondary,
              flex: 1,
              fontSize: 12.5,
            }}
          >
            {t('core:account_names.load_failed')}
          </Typography>
          <Button size="small" onClick={onRetry} sx={{ textTransform: 'none' }}>
            {t('core:retry', { postProcess: 'capitalizeFirstChar' })}
          </Button>
        </Box>
      )}

      <Collapse in={expanded && hasOtherNames} unmountOnExit>
        <Box sx={{ pt: 0.75 }}>
          {hasSearch && (
            <Box
              sx={{
                alignItems: 'center',
                border: `1px solid ${theme.palette.border.subtle}`,
                borderRadius: '8px',
                display: 'flex',
                gap: 0.75,
                mb: 0.75,
                px: 1,
              }}
            >
              <SearchIcon
                sx={{ color: theme.palette.text.secondary, fontSize: 16 }}
              />
              <InputBase
                autoFocus
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder={t('core:account_names.search', {
                  postProcess: 'capitalizeFirstChar',
                })}
                inputProps={{
                  'aria-label': t('core:account_names.search', {
                    postProcess: 'capitalizeFirstChar',
                  }),
                }}
                sx={{ flex: 1, fontSize: 13, py: 0.25 }}
              />
            </Box>
          )}
          <Box
            id="nav-account-name-list"
            role="group"
            aria-label={t('core:account_names.list', {
              postProcess: 'capitalizeFirstChar',
            })}
            sx={{
              display: 'flex',
              flexDirection: 'column',
              gap: 0.25,
              maxHeight: 232,
              overflowY: 'auto',
            }}
          >
            {shownNames.map((name) => {
              const isShown = name === shownName;
              return (
                <ButtonBase
                  key={name}
                  aria-pressed={isShown}
                  onClick={() => choose(name)}
                  sx={{
                    alignItems: 'center',
                    backgroundColor: isShown
                      ? alpha(
                          theme.palette.primary.main,
                          isDarkMode ? 0.2 : 0.1
                        )
                      : 'transparent',
                    borderRadius: '8px',
                    display: 'flex',
                    flexShrink: 0,
                    gap: 1,
                    justifyContent: 'flex-start',
                    minHeight: 34,
                    px: 0.75,
                    textAlign: 'left',
                    width: '100%',
                    '&:hover': { backgroundColor: theme.palette.action.hover },
                    '&:focus-visible': {
                      outline: `1px solid ${theme.palette.primary.main}`,
                      outlineOffset: '-1px',
                    },
                  }}
                >
                  <NameAvatar name={name} size={22} />
                  <Typography
                    sx={{
                      flexShrink: 1,
                      fontSize: 13,
                      fontWeight: isShown ? 700 : 500,
                      minWidth: 0,
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {name}
                  </Typography>
                  {name === primaryName && primaryChip}
                  {isShown && (
                    <CheckRoundedIcon
                      aria-hidden="true"
                      sx={{
                        color: theme.palette.primary.main,
                        fontSize: 17,
                        ml: 'auto',
                      }}
                    />
                  )}
                </ButtonBase>
              );
            })}
            {shownNames.length === 0 && (
              <Typography
                sx={{
                  color: theme.palette.text.secondary,
                  fontSize: 12.5,
                  px: 0.75,
                  py: 1,
                }}
              >
                {t('core:account_names.no_match')}
              </Typography>
            )}
          </Box>
          <Typography
            sx={{
              color: theme.palette.text.secondary,
              fontSize: 11.5,
              lineHeight: 1.4,
              mt: 0.75,
              px: 0.25,
            }}
          >
            {t('core:account_names.apps_note')}
          </Typography>
        </Box>
      </Collapse>

      {tabsWithEarlierName.length > 0 && (
        <Box
          role="status"
          sx={{
            alignItems: 'center',
            backgroundColor: alpha(
              theme.palette.primary.main,
              isDarkMode ? 0.14 : 0.08
            ),
            borderRadius: '8px',
            display: 'flex',
            gap: 1,
            mt: 0.75,
            px: 1,
            py: 0.5,
          }}
        >
          <Typography sx={{ flex: 1, fontSize: 12, lineHeight: 1.35 }}>
            {t('core:account_names.apps_use_other_name')}
          </Typography>
          <Button
            size="small"
            onClick={reloadTabs}
            sx={{ flexShrink: 0, textTransform: 'none' }}
          >
            {t('core:account_names.reload_apps', {
              postProcess: 'capitalizeFirstChar',
            })}
          </Button>
        </Box>
      )}
    </Box>
  );
}
