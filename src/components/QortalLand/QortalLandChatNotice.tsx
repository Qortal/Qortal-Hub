import { Box, Button, Typography } from '@mui/material';
import { useTranslation } from 'react-i18next';
import { GroupKeyPublishButton } from '../Group/GroupKeyPublishButton';
import { NotifyAdminsButton } from '../Group/NotifyAdminsButton';
import type { GroupSendWaitReason } from '../Chat/groupE2eSendPolicy';

export type QortalLandChatNoticeProps = {
  /** The line to show: the send error, or why a send waits. */
  text: string;
  /** `text` is the last send's error (no action then). */
  isError: boolean;
  /** Why a send would wait now, if it would. */
  reason: GroupSendWaitReason | null;
  groupId: number;
  groupName: string;
  isAdmin: boolean;
  /**
   * This account may put a new group key on top (the group key list holds
   * it): an admin's action where the newest key came from someone who is no
   * longer an admin.
   */
  canUpdateKey?: boolean;
  /**
   * Whether this account has a registered name (null: not known yet). A key
   * is published under one, so an admin without one is asked to ask an admin
   * who has one, with "Notify the admins", in place of the button.
   */
  hasRegisteredName?: boolean | null;
  /** Loads the group's keys again; Retry shows only with it. */
  onRetry?: () => void;
};

/**
 * Q-Land chat's status line under its transcript, with the one action that
 * helps, as the group chat's composer notice has: Retry when the group key
 * couldn't be checked; where no key file was found, Retry and the button
 * that makes the group key for an admin; where the newest key is no
 * longer published by a current admin, the button that makes a new key
 * for an admin who can; otherwise "Notify the admins" for a member
 * the key doesn't cover yet or who waits for a key. An admin without a
 * registered name gets "Notify the admins" there, and is told why.
 */
export function QortalLandChatNotice({
  text,
  isError,
  reason,
  groupId,
  groupName,
  isAdmin,
  canUpdateKey = false,
  hasRegisteredName = null,
  onRetry,
}: QortalLandChatNoticeProps) {
  const { t } = useTranslation(['core', 'group']);
  // An admin who could make the key, but has no registered name to publish
  // it under.
  const wouldMakeKey =
    !isError &&
    isAdmin &&
    (reason === 'no_file' ||
      (reason === 'newest_key_not_current' && canUpdateKey === true));
  const nameless = wouldMakeKey && hasRegisteredName === false;
  const showFirstKey = wouldMakeKey && !nameless && reason === 'no_file';
  const showNewKey =
    wouldMakeKey && !nameless && reason === 'newest_key_not_current';
  const showRetry =
    !isError && !!onRetry && (reason === 'check_failed' || showFirstKey);
  const showNotify =
    !isError &&
    (reason === 'not_covered' ||
      (reason === 'no_file' && !showFirstKey) ||
      (reason === 'newest_key_not_current' && !showNewKey));
  return (
    <Box
      data-land-chat-no-drag="true"
      data-reason={reason ?? undefined}
      data-testid="qortal-land-chat-notice"
      role="status"
      sx={{
        alignItems: 'flex-start',
        display: 'flex',
        flexDirection: 'column',
        gap: 0.5,
      }}
    >
      <Typography
        sx={{
          color: isError ? 'error.light' : 'warning.light',
          fontSize: 12,
          lineHeight: 1.3,
        }}
      >
        {text}
      </Typography>
      {nameless && (
        <Typography
          sx={{ color: 'warning.light', fontSize: 12, lineHeight: 1.3 }}
        >
          {t('group:key_prompt.ask_admin_with_name', {
            postProcess: 'capitalizeFirstChar',
          })}
        </Typography>
      )}
      {showRetry && (
        <Button onClick={onRetry} size="small" variant="outlined">
          {t('core:retry', { postProcess: 'capitalizeFirstChar' })}
        </Button>
      )}
      {showFirstKey && (
        <GroupKeyPublishButton
          groupId={groupId}
          kind="turn_on"
          scope="g"
          size="small"
        />
      )}
      {showNewKey && (
        <GroupKeyPublishButton
          groupId={groupId}
          kind="update"
          scope="g"
          size="small"
        />
      )}
      {showNotify && (
        <NotifyAdminsButton
          groupId={groupId}
          groupName={groupName}
          reason="r"
        />
      )}
    </Box>
  );
}
