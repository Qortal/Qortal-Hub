import type { ReactNode } from 'react';
import { Box, Button, CircularProgress, Typography } from '@mui/material';
import ErrorOutlineRoundedIcon from '@mui/icons-material/ErrorOutlineRounded';
import LockClockRoundedIcon from '@mui/icons-material/LockClockRounded';
import LockRoundedIcon from '@mui/icons-material/LockRounded';
import ShieldRoundedIcon from '@mui/icons-material/ShieldRounded';
import { useTranslation } from 'react-i18next';
import { GroupKeyPublishButton } from '../Group/GroupKeyPublishButton';
import { NotifyAdminsButton } from '../Group/NotifyAdminsButton';
import type { GroupComposerWaitReason } from './groupE2eSend';
import type { GroupSendScope } from './groupE2eSendPolicy';
import {
  canCreateAdminKey,
  canPublishNewKey,
  useGroupKeyStatePair,
  useHasRegisteredName,
  useMemberGroupName,
  withheldKeyScope,
} from './groupE2eUi';

export type GroupE2eComposerNoticeProps = {
  reason: GroupComposerWaitReason;
  groupId: number;
  isAdmin: boolean;
  onRetry?: () => void;
  /**
   * The key list the send waits on (the composer's scope): which key a
   * `newest_key_not_current` admin makes. Without it, the list whose state
   * says so.
   */
  scope?: GroupSendScope;
};

/**
 * Why a message can't be sent yet in a group that encrypts, in plain words,
 * with the one action that helps: Retry when the key couldn't be checked;
 * where a message that must be sealed meets a group that doesn't encrypt
 * (`not_encrypted`), that it can't be sent there (an "Admins only" mark is
 * turned off with its toggle);
 * where no key file was found, Retry and the button that makes the group key
 * for an admin and "Notify the admins" for a member; where the
 * newest key is no longer published by a current admin, the button that
 * makes a new key for an admin who can and "Notify the admins"
 * otherwise; "Create the admin key" for an admin who may create it; "Notify
 * the admins" for a member waiting for the key. An admin without a
 * registered name can't make a key (it is published under one): where the
 * button would be, they are told so and get "Notify the admins", as the key
 * prompt does. Never where the wait is for the admin key: the note says
 * only that its sender waits for the group key (and with no admin's Hub
 * reached, the owner is asked to make a new group key), so it would ask for
 * the wrong key. It is the one place the chat says a key check failed.
 * Nothing here sends anything plain.
 */
export function GroupE2eComposerNotice({
  reason,
  groupId,
  isAdmin,
  onRetry,
  scope,
}: GroupE2eComposerNoticeProps) {
  const { t } = useTranslation(['core', 'group']);
  const keyStates = useGroupKeyStatePair(groupId);
  const groupName = useMemberGroupName(groupId);
  const hasRegisteredName = useHasRegisteredName();
  // An admin known to have no registered name can't publish a key.
  const nameless = isAdmin && hasRegisteredName === false;

  let icon: ReactNode = <LockClockRoundedIcon aria-hidden fontSize="small" />;
  let text = '';
  /** A second line: why this admin can't make the key themselves. */
  let nameNote = '';
  let action: ReactNode = null;
  let busy = false;
  let warning = false;

  const notifyAdmins = (
    <NotifyAdminsButton groupId={groupId} groupName={groupName} reason="r" />
  );
  const askWithName = () =>
    t('group:key_prompt.ask_admin_with_name', {
      postProcess: 'capitalizeFirstChar',
    });
  const retry = onRetry ? (
    <Button onClick={onRetry} size="small" variant="outlined">
      {t('core:retry', { postProcess: 'capitalizeFirstChar' })}
    </Button>
  ) : null;

  switch (reason) {
    case 'privacy_unknown':
      busy = true;
      text = t('group:chat_e2e_ui.notice.privacy_unknown');
      break;
    case 'checking':
      busy = true;
      text = t('group:chat_e2e_ui.notice.checking');
      break;
    case 'awaiting_key':
      busy = true;
      // An admins-only message waits for the newer admin key.
      text = t(
        scope === 'a'
          ? 'group:chat_e2e_ui.notice.awaiting_admin_key'
          : 'group:chat_e2e_ui.notice.awaiting_key'
      );
      break;
    case 'check_failed':
      warning = true;
      icon = <ErrorOutlineRoundedIcon aria-hidden fontSize="small" />;
      text = t('group:chat_e2e_ui.notice.check_failed');
      action = retry;
      break;
    case 'no_file':
      // A successful search found no key file: an admin makes the group's
      // first key, whatever the group's record says, or looks again (Retry);
      // a member asks the admins to make it.
      if (isAdmin && !nameless) {
        text = t('group:chat_e2e_ui.notice.no_file');
        action = (
          <>
            {retry}
            <GroupKeyPublishButton
              groupId={groupId}
              kind="turn_on"
              scope="g"
              size="small"
            />
          </>
        );
      } else {
        text = t('group:chat_e2e_ui.notice.no_file_member');
        if (nameless) nameNote = askWithName();
        action = notifyAdmins;
      }
      break;
    case 'newest_key_not_current': {
      // The newest key is held only in a former admin's file: a current
      // admin's new key ends the wait, whatever its number (a key sent
      // again never does). Members are told where an admin makes it, as no
      // admin is prompted where none kept the former admin's file.
      const withheld = withheldKeyScope(keyStates, scope);
      if (withheld === 'a') {
        icon = <ShieldRoundedIcon aria-hidden fontSize="small" />;
      }
      const canPublish = isAdmin && canPublishNewKey(keyStates?.[withheld]);
      if (canPublish && !nameless) {
        text = t(
          withheld === 'a'
            ? 'group:chat_e2e_ui.notice.newest_key_not_current_admin_key'
            : 'group:chat_e2e_ui.notice.newest_key_not_current_admin'
        );
        action = (
          <GroupKeyPublishButton
            groupId={groupId}
            kind="update"
            scope={withheld}
            size="small"
          />
        );
      } else if (isAdmin && withheld === 'a') {
        // No "Notify the admins": its note would ask for the group key.
        text = t('group:chat_e2e_ui.notice.no_admin_key_ask');
      } else {
        text = t('group:chat_e2e_ui.notice.newest_key_not_current_member');
        action = notifyAdmins;
      }
      if (canPublish && nameless) nameNote = askWithName();
      break;
    }
    case 'not_covered':
      text = t('group:chat_e2e_ui.notice.not_covered');
      action = notifyAdmins;
      break;
    case 'no_admin_key':
      icon = <ShieldRoundedIcon aria-hidden fontSize="small" />;
      if (!isAdmin) {
        text = t('group:chat_e2e_ui.notice.no_admin_key_member');
      } else if (canCreateAdminKey(keyStates) && nameless) {
        // No "Notify the admins" for the admin key: its note would ask for
        // the group key.
        text = t('group:chat_e2e_ui.notice.no_admin_key_create');
        nameNote = askWithName();
      } else if (canCreateAdminKey(keyStates)) {
        text = t('group:chat_e2e_ui.notice.no_admin_key_create');
        action = (
          <GroupKeyPublishButton
            groupId={groupId}
            kind="create_admin_key"
            scope="a"
            size="small"
          />
        );
      } else {
        text = t('group:chat_e2e_ui.notice.no_admin_key_ask');
      }
      break;
    case 'locked':
      icon = <LockRoundedIcon aria-hidden fontSize="small" />;
      text = t('group:chat_e2e_ui.notice.locked');
      break;
    case 'not_encrypted':
      // Never sent plain in place of an encrypted message: the draft stays.
      warning = true;
      icon =
        scope === 'a' ? (
          <ShieldRoundedIcon aria-hidden fontSize="small" />
        ) : (
          <ErrorOutlineRoundedIcon aria-hidden fontSize="small" />
        );
      text = t(
        scope === 'a'
          ? 'group:chat_e2e_ui.notice.not_encrypted_admins_only'
          : 'group:chat_e2e_ui.notice.not_encrypted_target'
      );
      break;
    default:
      busy = true;
      text = t('group:chat_e2e_ui.notice.checking');
  }

  return (
    <Box
      data-reason={reason}
      data-testid="group-e2e-composer-notice"
      role="status"
      sx={(theme) => ({
        alignItems: 'center',
        color: warning
          ? theme.palette.warning.main
          : theme.palette.text.secondary,
        display: 'flex',
        flexWrap: 'wrap',
        gap: 1,
        justifyContent: 'center',
        px: 2,
        py: 1,
      })}
    >
      {busy ? <CircularProgress aria-hidden color="inherit" size={14} /> : icon}
      <Typography sx={{ fontSize: 14, textAlign: 'center' }}>{text}</Typography>
      {nameNote && (
        <Typography sx={{ fontSize: 14, textAlign: 'center' }}>
          {nameNote}
        </Typography>
      )}
      {action}
    </Box>
  );
}
