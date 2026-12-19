import type { ReactNode } from 'react';
import { Box, Tooltip, Typography } from '@mui/material';
import KeyOffRoundedIcon from '@mui/icons-material/KeyOffRounded';
import LockClockRoundedIcon from '@mui/icons-material/LockClockRounded';
import LockOpenRoundedIcon from '@mui/icons-material/LockOpenRounded';
import LockRoundedIcon from '@mui/icons-material/LockRounded';
import { useTranslation } from 'react-i18next';
import { GroupKeyPublishButton } from '../Group/GroupKeyPublishButton';
import type { GroupHeaderE2eStatus } from './groupE2eSend';
import { useHasRegisteredName } from './groupE2eUi';

export type GroupE2eHeaderStatusValue = GroupHeaderE2eStatus;

/**
 * The group chat header's encryption state: "End-to-end encrypted" once the
 * group encrypts; for a private group that doesn't yet, "Turn on encryption"
 * for admins and a quiet "Not encrypted yet" for members; "Waiting for the
 * group key" for a member the newest key file leaves out; where no
 * key file was found, the button that makes the group key for admins and "No
 * group key yet" for members; nothing otherwise. An admin without a
 * registered name can't make a key (it is published under one), so they see
 * what members see; where sending waits for the key, the composer notice and
 * group key prompt say why.
 */
export function GroupE2eHeaderStatus({
  status,
  isAdmin,
  groupId,
}: {
  status: GroupE2eHeaderStatusValue;
  isAdmin: boolean;
  groupId: number;
}) {
  const { t } = useTranslation(['group']);
  const hasRegisteredName = useHasRegisteredName();
  const canMakeKey = isAdmin && hasRegisteredName !== false;

  const quiet = (
    value: GroupE2eHeaderStatusValue,
    icon: ReactNode,
    text: string,
    tooltip: string
  ) => (
    <Tooltip title={tooltip}>
      <Box
        data-testid="group-e2e-header-status"
        data-status={value}
        sx={(theme) => ({
          alignItems: 'center',
          color: theme.palette.text.secondary,
          display: 'inline-flex',
          flexShrink: 0,
          gap: '4px',
        })}
      >
        {icon}
        <Typography component="span" sx={{ fontSize: 12 }}>
          {text}
        </Typography>
      </Box>
    </Tooltip>
  );

  if (status === 'not_covered') {
    return quiet(
      'not_covered',
      <LockClockRoundedIcon aria-hidden sx={{ fontSize: 14 }} />,
      t('group:chat_e2e_ui.header.not_covered'),
      t('group:chat_e2e_ui.header.not_covered_tooltip')
    );
  }

  if (status === 'no_file') {
    // The key file wasn't found where the group encrypts: an admin makes
    // the group's first key.
    if (canMakeKey) {
      return (
        <GroupKeyPublishButton
          groupId={groupId}
          kind="turn_on"
          scope="g"
          size="small"
        />
      );
    }
    return quiet(
      'no_file',
      <KeyOffRoundedIcon aria-hidden sx={{ fontSize: 14 }} />,
      t('group:chat_e2e_ui.header.no_file'),
      t('group:chat_e2e_ui.header.no_file_tooltip')
    );
  }

  if (status === 'encrypted') {
    const tooltip = t('group:chat_e2e_ui.header.encrypted_tooltip');
    return (
      <Tooltip title={tooltip}>
        <Box
          data-testid="group-e2e-header-status"
          data-status="encrypted"
          sx={(theme) => ({
            alignItems: 'center',
            color: theme.palette.success.main,
            display: 'inline-flex',
            flexShrink: 0,
            gap: '4px',
          })}
        >
          <LockRoundedIcon aria-hidden sx={{ fontSize: 14 }} />
          <Typography component="span" sx={{ fontSize: 12, fontWeight: 600 }}>
            {t('group:chat_e2e_ui.header.encrypted')}
          </Typography>
        </Box>
      </Tooltip>
    );
  }

  if (status === 'not_encrypted_yet') {
    if (canMakeKey) {
      return (
        <GroupKeyPublishButton
          groupId={groupId}
          kind="turn_on"
          scope="g"
          size="small"
        />
      );
    }
    return quiet(
      'not_encrypted_yet',
      <LockOpenRoundedIcon aria-hidden sx={{ fontSize: 14 }} />,
      t('group:chat_e2e_ui.header.not_encrypted_yet'),
      t('group:chat_e2e_ui.header.not_encrypted_yet_tooltip')
    );
  }

  return null;
}
