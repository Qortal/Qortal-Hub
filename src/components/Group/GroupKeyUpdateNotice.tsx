import { Avatar, Box, Typography, alpha, useTheme } from '@mui/material';
import KeyRoundedIcon from '@mui/icons-material/KeyRounded';
import { useTranslation } from 'react-i18next';
import { hasInvisibleCharacters } from '../../utils/hasInvisibleCharacters';
import { shortAddress } from './groupAccessCore';
import { memberAvatarUrl } from './GroupKeyWaitingMembers';
import type {
  GroupKeyUpdatePerson,
  GroupKeyUpdateRemovedWhy,
  GroupKeyUpdateSystem,
} from './groupKeyUpdateNotice';

function PersonChip({
  person,
  why,
}: {
  person: GroupKeyUpdatePerson;
  why?: GroupKeyUpdateRemovedWhy | null;
}) {
  const { t } = useTranslation(['group']);
  const theme = useTheme();
  const label = person.name || shortAddress(person.address);
  return (
    <Box
      component="li"
      title={person.address}
      sx={{
        alignItems: 'center',
        bgcolor: alpha(theme.palette.text.primary, 0.06),
        borderRadius: '999px',
        display: 'inline-flex',
        gap: 0.75,
        maxWidth: '100%',
        minWidth: 0,
        pl: 0.375,
        pr: 1.25,
        py: 0.375,
      }}
    >
      <Avatar
        alt={label}
        src={person.name ? memberAvatarUrl(person.name) : undefined}
        sx={{
          bgcolor: alpha(theme.palette.warning.main, 0.2),
          color: theme.palette.warning.main,
          fontSize: 11,
          fontWeight: 700,
          height: 22,
          width: 22,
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
          ...(person.name && hasInvisibleCharacters(person.name)
            ? {
                textDecorationColor: theme.palette.error.main,
                textDecorationLine: 'line-through',
              }
            : {}),
        }}
      >
        {label}
      </Typography>
      {why && (
        <Typography
          variant="caption"
          noWrap
          sx={{ color: theme.palette.text.secondary, flexShrink: 0 }}
        >
          {t(`group:key_update.why.${why}`)}
        </Typography>
      )}
    </Box>
  );
}

function PeopleSection({
  label,
  people,
}: {
  label: string;
  people: (GroupKeyUpdatePerson & { why?: GroupKeyUpdateRemovedWhy | null })[];
}) {
  const theme = useTheme();
  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 0.5 }}>
      <Typography
        variant="caption"
        sx={{
          color: theme.palette.text.secondary,
          fontWeight: 700,
          letterSpacing: '0.06em',
          textTransform: 'uppercase',
        }}
      >
        {label}
      </Typography>
      <Box
        component="ul"
        aria-label={label}
        sx={{
          display: 'flex',
          flexWrap: 'wrap',
          gap: 0.75,
          listStyle: 'none',
          m: 0,
          p: 0,
        }}
      >
        {people.map((person) => (
          <PersonChip key={person.address} person={person} why={person.why} />
        ))}
      </Box>
    </Box>
  );
}

/**
 * A group key or admin key update, as posted in the group's general channel
 * (groupKeyUpdateNotice.ts): who made it, why, who it added and who is out.
 * Drawn in the reader's language.
 */
export function GroupKeyUpdateNotice({
  system,
}: {
  system: GroupKeyUpdateSystem;
}) {
  const { t } = useTranslation(['group']);
  const theme = useTheme();
  const name =
    system.updatedByName || shortAddress(system.updatedBy || '') || '?';
  const first = system.reasons.includes('first_key');
  const scopeName = system.scope === 'a' ? 'admin' : 'group';
  return (
    <Box
      data-testid="group-key-update-notice"
      sx={{ display: 'flex', flexDirection: 'column', gap: 1, py: 0.5 }}
    >
      <Box sx={{ alignItems: 'center', display: 'flex', gap: 1 }}>
        <Box
          aria-hidden
          sx={{
            alignItems: 'center',
            bgcolor: alpha(theme.palette.warning.main, 0.18),
            borderRadius: '8px',
            color: theme.palette.warning.main,
            display: 'flex',
            flexShrink: 0,
            height: 28,
            justifyContent: 'center',
            width: 28,
          }}
        >
          <KeyRoundedIcon sx={{ fontSize: 18 }} />
        </Box>
        <Typography
          variant="body2"
          sx={{ fontWeight: 700, minWidth: 0, overflowWrap: 'anywhere' }}
        >
          {t(
            `group:key_update.${first ? 'title_first' : 'title_updated'}_${scopeName}`,
            { name }
          )}
        </Typography>
        <Typography
          variant="caption"
          sx={{
            border: `1px solid ${alpha(theme.palette.warning.main, 0.5)}`,
            borderRadius: '999px',
            color: theme.palette.warning.main,
            flexShrink: 0,
            fontWeight: 700,
            px: 0.875,
          }}
        >
          {t('group:key_update.key_number', { number: system.keyNumber })}
        </Typography>
      </Box>
      {system.reasons.map((reason) => (
        <Typography
          key={reason}
          variant="body2"
          sx={{ color: theme.palette.text.secondary }}
        >
          {t(
            reason === 'first_key'
              ? `group:key_update.reason.first_key_${scopeName}`
              : `group:key_update.reason.${reason}`
          )}
        </Typography>
      ))}
      {system.added.length > 0 && (
        <PeopleSection
          label={t(
            system.scope === 'a'
              ? 'group:key_update.added_admins'
              : 'group:key_update.added_members'
          )}
          people={system.added}
        />
      )}
      {system.removed.length > 0 && (
        <PeopleSection
          label={t(
            system.scope === 'a'
              ? 'group:key_update.removed_admins'
              : 'group:key_update.removed_members'
          )}
          people={system.removed}
        />
      )}
    </Box>
  );
}
