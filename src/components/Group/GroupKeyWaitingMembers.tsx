import { useEffect, useMemo, useState } from 'react';
import {
  Avatar,
  AvatarGroup,
  Box,
  Typography,
  alpha,
  useTheme,
} from '@mui/material';
import { useTranslation } from 'react-i18next';
import { getBaseApiReact } from '../../App';
import { hasInvisibleCharacters } from '../../utils/hasInvisibleCharacters';
import { primaryName, shortAddress } from './groupAccessCore';
import type { GroupKeyWaiting } from './groupKeyWaiting';

/** How many waiting members the list names; the rest are counted. */
export const GROUP_KEY_WAITING_LIST_MAX = 5;

// Names Core gave, kept for the session (public data). A failed read isn't
// kept: it is asked again next time.
const knownNames = new Map<string, string>();

/** The primary names of `addresses` ('' for none), filled in as they come. */
export function useMemberNames(addresses: string[]): Record<string, string> {
  const key = addresses.join(',');
  const [names, setNames] = useState<Record<string, string>>({});
  useEffect(() => {
    const list = key ? key.split(',') : [];
    let alive = true;
    const fromCache = () =>
      Object.fromEntries(
        list
          .filter((address) => knownNames.has(address))
          .map((address) => [address, knownNames.get(address) as string])
      );
    setNames(fromCache());
    const missing = list.filter((address) => !knownNames.has(address));
    if (missing.length === 0) return;
    void Promise.all(
      missing.map(async (address) => {
        const name = await primaryName(address);
        if (name !== null) knownNames.set(address, name);
      })
    ).then(() => {
      if (alive) setNames(fromCache());
    });
    return () => {
      alive = false;
    };
  }, [key]);
  return names;
}

/** A member's picture: the avatar published under their name. */
export const memberAvatarUrl = (name: string) =>
  `${getBaseApiReact()}/arbitrary/THUMBNAIL/${encodeURIComponent(
    name
  )}/qortal_avatar?async=true`;

/**
 * The members waiting for the group key, each with their picture and name
 * (else their address): up to five, then how many more. Nothing when none
 * can be named.
 */
export function GroupKeyWaitingMembers({
  waiting,
}: {
  waiting: GroupKeyWaiting;
}) {
  const { t } = useTranslation(['group']);
  const theme = useTheme();
  const shown = useMemo(
    () => waiting.addresses.slice(0, GROUP_KEY_WAITING_LIST_MAX),
    [waiting.addresses]
  );
  const names = useMemberNames(shown);
  const more = waiting.addresses.length - shown.length + waiting.unnamed;
  // Members known only by a count (older key files): the prompt's text says
  // they wait; there is no one to show.
  if (shown.length === 0) return null;

  return (
    <Box
      component="ul"
      aria-label={t('group:key_prompt.waiting_members', {
        postProcess: 'capitalizeFirstChar',
      })}
      sx={{
        display: 'flex',
        flexDirection: 'column',
        gap: 0.5,
        listStyle: 'none',
        m: 0,
        p: 0,
      }}
    >
      {shown.map((address) => {
        const name = names[address] || '';
        const label = name || shortAddress(address);
        return (
          <Box
            component="li"
            key={address}
            title={address}
            sx={{
              alignItems: 'center',
              bgcolor: alpha(theme.palette.text.primary, 0.04),
              borderRadius: '10px',
              display: 'flex',
              gap: 1.25,
              minWidth: 0,
              px: 1,
              py: 0.75,
            }}
          >
            <Avatar
              alt={label}
              src={name ? memberAvatarUrl(name) : undefined}
              sx={{
                bgcolor: alpha(theme.palette.primary.main, 0.18),
                color: theme.palette.primary.main,
                fontSize: 13,
                fontWeight: 700,
                height: 28,
                width: 28,
              }}
            >
              {label.charAt(0).toUpperCase()}
            </Avatar>
            <Typography
              variant="body2"
              noWrap
              sx={{
                fontWeight: 600,
                minWidth: 0,
                ...(name && hasInvisibleCharacters(name)
                  ? {
                      textDecorationColor: theme.palette.error.main,
                      textDecorationLine: 'line-through',
                    }
                  : {}),
              }}
            >
              {label}
            </Typography>
          </Box>
        );
      })}
      {more > 0 && (
        <Typography
          component="li"
          variant="caption"
          sx={{ color: theme.palette.text.secondary, pl: 1 }}
        >
          {t('group:key_prompt.waiting_more', { count: more })}
        </Typography>
      )}
    </Box>
  );
}

/**
 * The pictures of the first members waiting for the group key, overlapping,
 * for a bell entry (`keyWaitingMembers`: address and name, '' for none).
 */
export function GroupKeyWaitingAvatars({
  members,
}: {
  members: { address?: unknown; name?: unknown }[];
}) {
  const theme = useTheme();
  const shown = members
    .filter(
      (member): member is { address: string; name?: unknown } =>
        typeof member?.address === 'string' && member.address.length > 0
    )
    .slice(0, 3);
  return (
    <AvatarGroup
      max={3}
      sx={{
        flexShrink: 0,
        '& .MuiAvatar-root': {
          bgcolor: alpha(theme.palette.primary.main, 0.18),
          borderColor: theme.palette.background.paper,
          color: theme.palette.primary.main,
          fontSize: 12,
          fontWeight: 700,
          height: 26,
          width: 26,
        },
      }}
    >
      {shown.map(({ address, name }) => {
        const known = typeof name === 'string' ? name : '';
        const label = known || shortAddress(address);
        return (
          <Avatar
            key={address}
            alt={label}
            src={known ? memberAvatarUrl(known) : undefined}
          >
            {label.charAt(0).toUpperCase()}
          </Avatar>
        );
      })}
    </AvatarGroup>
  );
}
