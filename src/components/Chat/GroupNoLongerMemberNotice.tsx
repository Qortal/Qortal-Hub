import { Box, Typography } from '@mui/material';
import PersonOffRoundedIcon from '@mui/icons-material/PersonOffRounded';
import { useTranslation } from 'react-i18next';

/**
 * In place of the composer while a group's chat stays open after the
 * account left its member list (a kick): nothing can be sent or marked read
 * there, and this says why.
 */
export function GroupNoLongerMemberNotice() {
  const { t } = useTranslation(['group']);
  return (
    <Box
      data-testid="group-no-longer-member"
      role="status"
      sx={(theme) => ({
        alignItems: 'center',
        borderTop: `1px solid ${theme.palette.divider}`,
        color: theme.palette.text.secondary,
        display: 'flex',
        flexShrink: 0,
        gap: 1,
        justifyContent: 'center',
        px: 2,
        py: 1.5,
      })}
    >
      <PersonOffRoundedIcon aria-hidden fontSize="small" />
      <Typography sx={{ fontSize: 14, textAlign: 'center' }}>
        {t('group:chat_group.no_longer_member')}
      </Typography>
    </Box>
  );
}
