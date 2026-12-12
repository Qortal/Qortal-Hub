import { useCallback, useContext, useEffect, useRef, useState } from 'react';
import { Box, Button, Tooltip } from '@mui/material';
import { useTranslation } from 'react-i18next';
import { useAtomValue, useSetAtom } from 'jotai';
import { QORTAL_APP_CONTEXT, pauseAllQueues, resumeAllQueues } from '../../App';
import { getFee } from '../../background/background.ts';
import {
  infoSnackGlobalAtom,
  openSnackGlobalAtom,
  txListAtom,
  userInfoAtom,
} from '../../atoms/global';
import {
  groupE2eKeyStatesAtom,
  groupKeyPromptHoldsAtom,
} from '../../atoms/groupE2eKeys';
import type { GroupKeyStateInfo } from './groupE2eKeyLoader';
import {
  groupKeyPublishFailureKey,
  publishGroupKeyUpdate,
} from './groupKeyPublish';
import { holdActive } from './groupKeyPrompt';
import { adminKeyFileMissing } from '../Chat/groupE2eUi';

export type GroupKeyPublishKind = 'turn_on' | 'update' | 'create_admin_key';

export type GroupKeyPublishButtonProps = {
  groupId: number;
  scope: 'g' | 'a';
  kind: GroupKeyPublishKind;
  size?: 'small' | 'medium';
  disabled?: boolean;
  onPublished?: (result: { keyNumber: number; fingerprint: string }) => void;
};

/** The button's label, without and with the fee. */
const LABELS = {
  turn_on: ['group:key_publish.turn_on', 'group:key_publish.turn_on_fee'],
  create_admin_key: [
    'group:key_publish.create_admin_key',
    'group:key_publish.create_admin_key_fee',
  ],
  update_g: [
    'group:key_publish.update_group_key',
    'group:key_publish.update_group_key_fee',
  ],
  update_a: [
    'group:key_publish.update_admin_key',
    'group:key_publish.update_admin_key_fee',
  ],
} as const;

const NO_STATE: GroupKeyStateInfo = { state: 'loading', marked: null };

const labelsFor = (kind: GroupKeyPublishKind, scope: 'g' | 'a') =>
  kind === 'update'
    ? LABELS[scope === 'a' ? 'update_a' : 'update_g']
    : LABELS[kind];

/**
 * The one-click key publish: "Turn on encryption", "Update the group key" or
 * "Update the admin key", "Create the admin key", with the fee in its label.
 * "Turn on encryption" in a group with no admin key file also makes the admin
 * key in the same click (both fees in its label), so the admin key's first
 * publish never shows when admins first write to admins only; with an admin
 * key file it makes the group key alone.
 * It runs the publish action (the merged key list read again, a new key on
 * top, the notices), shows its progress and errors, and records the publish
 * in the task list. When the fee couldn't be read, the usual fee confirmation
 * asks first. While a newer key of this list is on its way (a key this window
 * just published, or one another admin's notice named: the prompt's hold),
 * it offers nothing and says "Getting the new group key…" (or admin key):
 * the new file may not be loaded here yet, and publishing again would pay
 * for another key.
 */
export function GroupKeyPublishButton({
  groupId,
  scope,
  kind,
  size = 'small',
  disabled = false,
  onPublished,
}: GroupKeyPublishButtonProps) {
  const { t } = useTranslation(['auth', 'core', 'group']);
  const { show } = useContext(QORTAL_APP_CONTEXT);
  const setTxList = useSetAtom(txListAtom);
  const setInfoSnack = useSetAtom(infoSnackGlobalAtom);
  const setOpenSnack = useSetAtom(openSnackGlobalAtom);
  const [fee, setFee] = useState<string | null>(null);
  const [publishing, setPublishing] = useState(false);
  const busyRef = useRef(false);
  const mountedRef = useRef(true);
  const onPublishedRef = useRef(onPublished);
  onPublishedRef.current = onPublished;
  const publishScope =
    kind === 'turn_on' ? 'g' : kind === 'create_admin_key' ? 'a' : scope;
  const account = useAtomValue(userInfoAtom)?.address ?? '';
  const holds = useAtomValue(groupKeyPromptHoldsAtom);
  const keyStates = useAtomValue(groupE2eKeyStatesAtom);
  const hold =
    account && holds?.account === account
      ? holds.holds?.[`${groupId}:${publishScope}`]
      : undefined;
  const listState =
    account && keyStates?.account === account
      ? keyStates.states?.[String(groupId)]?.[publishScope]
      : undefined;
  const adminListState =
    account && keyStates?.account === account
      ? keyStates.states?.[String(groupId)]?.a
      : undefined;
  // "Turn on encryption" makes the admin key too when a search found none.
  const withAdminKey =
    kind === 'turn_on' && adminKeyFileMissing(adminListState);
  const [, setClock] = useState(0);
  const held = holdActive(hold, listState ?? NO_STATE, Date.now());
  const heldRef = useRef(held);
  heldRef.current = held;
  // The hold ends by itself: look again then.
  const holdUntil = held ? hold.until : 0;
  useEffect(() => {
    if (!holdUntil) return undefined;
    const timer = setTimeout(
      () => setClock((tick) => tick + 1),
      Math.min(Math.max(0, holdUntil - Date.now()) + 50, 2 ** 31 - 1)
    );
    return () => clearTimeout(timer);
  }, [holdUntil]);

  useEffect(() => {
    mountedRef.current = true;
    let cancelled = false;
    getFee('ARBITRARY')
      .then((answer) => {
        const value = Number(answer?.fee);
        if (!cancelled && Number.isFinite(value) && value > 0)
          setFee(String(value));
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
      mountedRef.current = false;
    };
  }, []);

  const showMessage = useCallback(
    (type: 'success' | 'error', message: string) => {
      setInfoSnack({ type, message });
      setOpenSnack(true);
    },
    [setInfoSnack, setOpenSnack]
  );

  const publish = useCallback(async () => {
    if (busyRef.current || heldRef.current) return;
    busyRef.current = true;
    setPublishing(true);
    let paused = false;
    try {
      // Both publishes when the label said so (the admin key's own read
      // checks again that there is none).
      const alsoAdminKey = withAdminKey;
      if (!fee) {
        const answer = await getFee('ARBITRARY');
        await show({
          message: t('core:message.question.perform_transaction', {
            action: 'ARBITRARY',
            postProcess: 'capitalizeFirstChar',
          }),
          publishFee: alsoAdminKey
            ? `${answer.fee} + ${answer.fee} QORT`
            : answer.fee + ' QORT',
        });
      }
      pauseAllQueues();
      paused = true;
      const result = await publishGroupKeyUpdate({
        groupId,
        scope: publishScope,
      });
      if (result.ok === false) {
        const failure = result as { code: string; message?: string };
        showMessage(
          'error',
          failure.code === 'publish_failed' && failure.message
            ? failure.message
            : t(groupKeyPublishFailureKey(failure.code), {
                postProcess: 'capitalizeFirstChar',
              })
        );
        return;
      }
      const recordPublish = (
        response: Record<string, unknown>,
        scope: 'g' | 'a'
      ) =>
        setTxList((previous) => [
          {
            ...response,
            type: 'created-common-secret',
            keyType: scope === 'a' ? 'admin' : 'group',
            groupId,
            done: false,
            label: t('group:message.success.published_secret_key', {
              group_id: groupId,
              postProcess: 'capitalizeFirstChar',
            }),
            labelDone: t('group:message.success.published_secret_key_label', {
              group_id: groupId,
              postProcess: 'capitalizeFirstChar',
            }),
          },
          ...previous,
        ]);
      recordPublish(result.response, publishScope);
      let adminKeyFailed = false;
      if (alsoAdminKey) {
        const admin = await publishGroupKeyUpdate({
          groupId,
          scope: 'a',
          firstOnly: true,
        });
        if (admin.ok === true) {
          recordPublish(admin.response, 'a');
        } else {
          // An admin key file found meanwhile: nothing more to make.
          adminKeyFailed = (admin as { code: string }).code !== 'key_exists';
        }
      }
      if (adminKeyFailed) {
        showMessage(
          'error',
          t('group:key_publish.admin_key_failed', {
            postProcess: 'capitalizeFirstChar',
          })
        );
      } else {
        showMessage('success', t('group:admin_space.published'));
      }
      onPublishedRef.current?.({
        keyNumber: result.keyNumber,
        fingerprint: result.fingerprint,
      });
    } catch (error: any) {
      if (error?.isCanceled) return;
      showMessage(
        'error',
        error?.message ||
          t('auth:message.error.reencrypt_secret_key', {
            postProcess: 'capitalizeFirstChar',
          })
      );
    } finally {
      if (paused) resumeAllQueues();
      busyRef.current = false;
      if (mountedRef.current) setPublishing(false);
    }
  }, [
    fee,
    groupId,
    publishScope,
    setTxList,
    show,
    showMessage,
    t,
    withAdminKey,
  ]);

  const [label, labelWithFee] = labelsFor(kind, scope);
  const button = (
    <Button
      color="warning"
      variant="contained"
      size={size}
      loading={publishing}
      disabled={disabled || publishing || held}
      onClick={() => void publish()}
    >
      {held && !publishing
        ? t(
            publishScope === 'a'
              ? 'group:chat_keys.getting_new_admin_key'
              : 'group:chat_keys.getting_new_key',
            { postProcess: 'capitalizeFirstChar' }
          )
        : fee
          ? withAdminKey
            ? // One slot per publish: today both are the same ARBITRARY fee.
              t('group:key_publish.turn_on_with_admin_key_fee', {
                groupFee: fee,
                adminFee: fee,
                postProcess: 'capitalizeFirstChar',
              })
            : t(labelWithFee, { fee, postProcess: 'capitalizeFirstChar' })
          : t(label, { postProcess: 'capitalizeFirstChar' })}
    </Button>
  );
  if (!withAdminKey || (held && !publishing)) return button;
  // Why two fees: the group key and the admin key.
  return (
    <Tooltip
      describeChild
      title={t('group:key_publish.turn_on_with_admin_key_hint', {
        postProcess: 'capitalizeFirstChar',
      })}
    >
      <Box component="span" sx={{ display: 'inline-flex' }}>
        {button}
      </Box>
    </Tooltip>
  );
}
