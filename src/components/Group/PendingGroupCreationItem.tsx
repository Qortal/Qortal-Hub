import { memo, useState } from 'react';
import {
  Avatar,
  Box,
  CircularProgress,
  IconButton,
  ListItem,
  ListItemAvatar,
  ListItemText,
  Menu,
  MenuItem,
  Tooltip,
} from '@mui/material';
import { useTheme } from '@mui/material/styles';
import CloseRoundedIcon from '@mui/icons-material/CloseRounded';
import ErrorRoundedIcon from '@mui/icons-material/ErrorRounded';
import { useSetAtom } from 'jotai';
import { useTranslation } from 'react-i18next';
import {
  avatarDataUrl,
  groupCreationsAtom,
  removeGroupCreation,
  type GroupCreation,
} from './groupCreation';

/**
 * A group the chain hasn't confirmed yet, in the Q-Chat rail (`railMode`) or
 * the group list. It shows the picture picked at Create, or the first letter,
 * with a spinner while waiting and an error mark once the transaction is
 * dropped; a dropped one can be removed from the list.
 */
export const PendingGroupCreationItem = memo(
  ({
    creation,
    railMode = false,
  }: {
    creation: GroupCreation;
    railMode?: boolean;
  }) => {
    const theme = useTheme();
    const { t } = useTranslation(['group', 'core']);
    const setCreations = useSetAtom(groupCreationsAtom);
    const [menuAnchor, setMenuAnchor] = useState<HTMLElement | null>(null);
    const failed = creation.status === 'failed';
    const picture = creation.avatar ? avatarDataUrl(creation.avatar) : null;
    const letter = creation.groupName.charAt(0).toUpperCase() || 'G';
    const pendingText = t('group:add_group.pending_status', {
      postProcess: 'capitalizeFirstChar',
    });
    // One translated sentence, for the tooltip and for screen readers.
    const label = failed
      ? t('group:add_group.failed_tooltip', {
          group_name: creation.groupName,
        })
      : t('group:add_group.pending_tooltip', {
          group_name: creation.groupName,
        });
    const removeLabel = t('group:add_group.remove_failed', {
      postProcess: 'capitalizeFirstChar',
    });
    const remove = () => {
      setMenuAnchor(null);
      setCreations((current) =>
        removeGroupCreation(current, creation.signature)
      );
    };
    // Like the rail's other letter avatars (near black in dark), faded while
    // the group isn't there yet.
    const avatarSx = {
      backgroundColor:
        theme.palette.mode === 'dark'
          ? theme.palette.common.black
          : theme.palette.grey[700],
      boxShadow: `inset 0 0 0 1px ${theme.palette.divider}`,
      color: theme.palette.common.white,
      fontWeight: 800,
      opacity: failed ? 0.55 : 0.7,
    };
    const errorMark = (
      <ErrorRoundedIcon
        aria-hidden
        sx={{
          backgroundColor: theme.palette.background.surface,
          borderRadius: '50%',
          bottom: -2,
          color: theme.palette.error.main,
          fontSize: 18,
          position: 'absolute',
          right: -2,
          zIndex: 2,
        }}
      />
    );

    if (railMode) {
      return (
        <>
          <Tooltip placement="right" title={label}>
            <ListItem
              aria-busy={!failed}
              aria-label={label}
              data-group-creation={creation.status}
              onClick={
                failed
                  ? (event) => setMenuAnchor(event.currentTarget)
                  : undefined
              }
              onKeyDown={(event) => {
                if (failed && (event.key === 'Enter' || event.key === ' ')) {
                  event.preventDefault();
                  setMenuAnchor(event.currentTarget);
                }
              }}
              role={failed ? 'button' : 'status'}
              tabIndex={0}
              sx={{
                borderRadius: '8px',
                cursor: failed ? 'pointer' : 'default',
                display: 'grid',
                flexShrink: 0,
                height: 52,
                justifyContent: 'center',
                minHeight: 52,
                p: 0,
                placeItems: 'center',
                position: 'relative',
                width: 52,
                '&:hover': { backgroundColor: theme.palette.action.hover },
              }}
            >
              <Box
                sx={{
                  display: 'grid',
                  height: 46,
                  placeItems: 'center',
                  position: 'relative',
                  width: 46,
                }}
              >
                <Avatar
                  alt={creation.groupName}
                  src={picture || undefined}
                  sx={{ ...avatarSx, height: 38, width: 38 }}
                >
                  {letter}
                </Avatar>
                {!failed && (
                  <CircularProgress
                    aria-hidden
                    size={46}
                    thickness={2.4}
                    sx={{
                      color: theme.palette.primary.main,
                      left: 0,
                      position: 'absolute',
                      top: 0,
                    }}
                  />
                )}
                {failed && errorMark}
              </Box>
            </ListItem>
          </Tooltip>
          <Menu
            anchorEl={menuAnchor}
            anchorOrigin={{ horizontal: 'right', vertical: 'center' }}
            onClose={() => setMenuAnchor(null)}
            open={Boolean(menuAnchor)}
          >
            <MenuItem onClick={remove}>{removeLabel}</MenuItem>
          </Menu>
        </>
      );
    }

    return (
      <ListItem
        aria-busy={!failed}
        data-group-creation={creation.status}
        role="status"
        sx={{
          alignItems: 'center',
          borderLeft: '3px solid transparent',
          borderRadius: '10px',
          display: 'flex',
          gap: '20px',
          marginBottom: '6px',
          padding: '12px 14px',
          width: '100%',
        }}
      >
        <ListItemAvatar sx={{ marginRight: 0, minWidth: 44 }}>
          <Box sx={{ height: 40, position: 'relative', width: 40 }}>
            <Avatar
              alt={creation.groupName}
              src={picture || undefined}
              sx={{ ...avatarSx, height: 40, width: 40 }}
            >
              {letter}
            </Avatar>
            {failed && errorMark}
          </Box>
        </ListItemAvatar>
        <ListItemText
          primary={creation.groupName}
          secondary={failed ? label : pendingText}
          primaryTypographyProps={{
            sx: {
              color: theme.palette.text.secondary,
              fontFamily: 'Inter',
              fontSize: '15px',
              fontWeight: 600,
              lineHeight: 1.3,
            },
          }}
          secondaryTypographyProps={{
            sx: {
              color: failed
                ? theme.palette.error.main
                : theme.palette.text.secondary,
              fontFamily: 'Inter',
              fontSize: '12px',
              lineHeight: 1.4,
              marginTop: '3px',
            },
          }}
          sx={{ flex: 1, margin: 0, minWidth: 0, overflow: 'hidden' }}
        />
        {failed ? (
          <Tooltip title={removeLabel}>
            <IconButton
              aria-label={removeLabel}
              onClick={remove}
              size="small"
              sx={{ color: theme.palette.text.secondary }}
            >
              <CloseRoundedIcon fontSize="small" />
            </IconButton>
          </Tooltip>
        ) : (
          <CircularProgress
            aria-hidden
            size={18}
            thickness={4}
            sx={{ color: theme.palette.primary.main, flexShrink: 0 }}
          />
        )}
      </ListItem>
    );
  }
);
