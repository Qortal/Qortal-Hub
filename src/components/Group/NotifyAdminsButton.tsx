import { useEffect, useRef, useState } from 'react';
import { Box, Typography } from '@mui/material';
import { LoadingButton } from '@mui/lab';
import { useAtomValue } from 'jotai';
import { useTranslation } from 'react-i18next';
import { getBaseApiReact } from '../../App';
import {
  reticulumChatEnabledAtom,
  txListAtom,
  userInfoAtom,
} from '../../atoms/global';
import {
  notifyGroupAdmins,
  type NotifyAdminsOutcome,
  type NotifyAdminsReason,
} from './notifyGroupAdmins';

type NotifyAdminsButtonProps = {
  groupId: number;
  groupName: string;
  reason: NotifyAdminsReason;
};

/**
 * "Notify the admins", with what happened shown under it.
 *
 * One request at a time; its answer is shown only for the account, group and
 * mounted button that sent it.
 */
export function NotifyAdminsButton({
  groupId,
  groupName,
  reason,
}: NotifyAdminsButtonProps) {
  const { t } = useTranslation(['group']);
  const account = useAtomValue(userInfoAtom)?.address ?? '';
  const reticulumChatEnabled = useAtomValue(reticulumChatEnabledAtom);
  const [sending, setSending] = useState(false);
  const [outcome, setOutcome] = useState<NotifyAdminsOutcome | null>(null);
  const runRef = useRef(0);

  useEffect(() => {
    // Another group or account: an earlier answer isn't about this one.
    runRef.current += 1;
    setSending(false);
    setOutcome(null);
    return () => {
      runRef.current += 1;
    };
  }, [account, groupId, reason]);

  const onClick = async () => {
    if (sending || !account) return;
    const run = runRef.current + 1;
    runRef.current = run;
    setSending(true);
    setOutcome(null);
    let result: NotifyAdminsOutcome;
    try {
      result = await notifyGroupAdmins({
        account,
        groupId,
        groupName,
        reason,
        reticulumChatEnabled,
      });
    } catch {
      result = { kind: 'failed' };
    }
    if (runRef.current !== run) return;
    setSending(false);
    setOutcome(result);
  };

  const outcomeText =
    outcome?.kind === 'sent'
      ? t('group:notify_admins.sent', { count: outcome.count })
      : outcome?.kind === 'offline'
        ? t('group:notify_admins.offline')
        : outcome?.kind === 'cooldown'
          ? t('group:notify_admins.cooldown')
          : outcome?.kind === 'failed'
            ? t('group:notify_admins.failed')
            : '';

  return (
    <Box
      sx={{
        alignItems: 'center',
        display: 'flex',
        flexDirection: 'column',
        gap: 1,
      }}
    >
      <LoadingButton
        loading={sending}
        onClick={() => {
          void onClick();
        }}
        size="small"
        sx={{ fontWeight: 600, textTransform: 'none' }}
        variant="contained"
      >
        {t('group:notify_admins.action')}
      </LoadingButton>
      {outcomeText ? (
        <Typography
          role="status"
          sx={{
            color: outcome?.kind === 'failed' ? 'error.main' : 'text.secondary',
            fontSize: 13,
            textAlign: 'center',
          }}
        >
          {outcomeText}
        </Typography>
      ) : null}
    </Box>
  );
}

type PendingState = 'unknown' | 'pending' | 'none';

/**
 * For a closed group the account asked to join: once Core lists the request
 * (its transaction confirmed), says it is waiting and offers "Notify the
 * admins". Shown only with Reticulum chat on: without it the request itself,
 * which the admins' Hubs show, is all there is to send.
 */
export function JoinRequestNotifyAdmins({
  groupId,
  groupName,
}: {
  groupId: number;
  groupName: string;
}) {
  const { t } = useTranslation(['group']);
  const account = useAtomValue(userInfoAtom)?.address ?? '';
  const reticulumChatEnabled = useAtomValue(reticulumChatEnabledAtom);
  const txList = useAtomValue(txListAtom);
  const [pending, setPending] = useState<PendingState>('unknown');
  // A join request sent from this Hub reads again once it is confirmed.
  const confirmedJoins = (txList || []).filter(
    (record) =>
      record?.type === 'joined-group-request' &&
      record?.done === true &&
      Number(record?.groupId) === Number(groupId)
  ).length;

  useEffect(() => {
    if (!account || !Number.isSafeInteger(groupId) || groupId <= 0) {
      setPending('unknown');
      return;
    }
    let current = true;
    const controller = new AbortController();
    setPending('unknown');
    fetch(
      `${getBaseApiReact()}/groups/joinrequests/address/${encodeURIComponent(account)}`,
      { signal: controller.signal }
    )
      .then(async (response) => {
        if (!response.ok) throw new Error(`Core answered ${response.status}`);
        const rows = await response.json();
        if (!current) return;
        if (!Array.isArray(rows)) {
          setPending('unknown');
          return;
        }
        setPending(
          rows.some(
            (row) => Number(row?.groupId) === groupId && row?.joiner === account
          )
            ? 'pending'
            : 'none'
        );
      })
      .catch(() => {
        // Not known: nothing is offered.
        if (current) setPending('unknown');
      });
    return () => {
      current = false;
      controller.abort();
    };
  }, [account, groupId, confirmedJoins]);

  if (!reticulumChatEnabled || pending !== 'pending') return null;
  return (
    <Box
      sx={{
        alignItems: 'center',
        display: 'flex',
        flexDirection: 'column',
        gap: 1,
        mt: 1,
      }}
    >
      <Typography sx={{ fontSize: 14, textAlign: 'center' }}>
        {t('group:notify_admins.join_waiting')}
      </Typography>
      <NotifyAdminsButton groupId={groupId} groupName={groupName} reason="j" />
    </Box>
  );
}
