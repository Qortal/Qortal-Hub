import { Box, Typography } from '@mui/material';
import LockClockRoundedIcon from '@mui/icons-material/LockClockRounded';
import { useTranslation } from 'react-i18next';
import { NotifyAdminsButton } from '../Group/NotifyAdminsButton';
import { useMemberGroupName } from './groupE2eUi';

/**
 * In place of the composer for a member the group key doesn't include yet,
 * in a group that encrypts: they can neither read new messages nor send
 * (nothing goes out plain). Where it can't be told whether the group
 * encrypts, the composer notice stands in instead (groupComposerE2eState).
 * The caller takes it away by itself once the key arrives.
 */
export function GroupE2eNotCoveredPanel({ groupId }: { groupId: number }) {
  const { t } = useTranslation(['group']);
  const groupName = useMemberGroupName(groupId);

  return (
    <Box
      data-testid="group-e2e-not-covered"
      role="status"
      sx={(theme) => ({
        alignItems: 'center',
        backgroundColor: theme.palette.background.paper,
        borderTop: `1px solid ${theme.palette.divider}`,
        color: theme.palette.text.secondary,
        display: 'flex',
        flexDirection: 'column',
        gap: 1.5,
        px: 2,
        py: 2,
        width: '100%',
      })}
    >
      <Box sx={{ alignItems: 'center', display: 'flex', gap: 1 }}>
        <LockClockRoundedIcon aria-hidden fontSize="small" />
        <Typography sx={{ fontSize: 14, textAlign: 'center' }}>
          {t('group:chat_e2e_ui.not_covered')}
        </Typography>
      </Box>
      <NotifyAdminsButton groupId={groupId} groupName={groupName} reason="r" />
    </Box>
  );
}
