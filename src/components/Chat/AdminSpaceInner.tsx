import { useCallback, useContext, useEffect, useRef, useState } from 'react';
import {
  QORTAL_APP_CONTEXT,
  getArbitrarySearchSimpleEndpointReact,
  getBaseApiReact,
  pauseAllQueues,
  resumeAllQueues,
} from '../../App';
import {
  Box,
  Button,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  Typography,
} from '@mui/material';
import { getGroupAdmins, getPublishesFromAdmins } from '../Group/groupApi';
import {
  groupKeyPublishFailureKey,
  publishGroupKeyUpdate,
  type GroupKeyPublishResult,
} from '../Group/groupKeyPublish';
import {
  adminSearchNames,
  isNoAdminNames,
  keepAdminKeyFiles,
  noAdminNames,
  type NoAdminNames,
} from '../Group/adminKeyFiles';
import { decryptResource } from '../Group/groupDataPublishes';
import { validateSecretKey } from '../Group/groupValidation';
import { getFee } from '../../background/background.ts';
import { base64ToUint8Array } from '../../qdn/encryption/group-encryption';
import { uint8ArrayToObject } from '../../encryption/encryption.ts';
import { formatTimestampForum } from '../../utils/time';
import { Spacer } from '../../common/Spacer';
import { useTranslation } from 'react-i18next';
import i18next from 'i18next';
import { useAtom, useSetAtom } from 'jotai';
import {
  infoSnackGlobalAtom,
  openSnackGlobalAtom,
  txListAtom,
} from '../../atoms/global';

export const getPublishesFromAdminsAdminSpace = async (
  admins: string[],
  groupId
): Promise<Record<string, unknown> | false | NoAdminNames> => {
  // With no admin name the search would match any publisher's file.
  const names = adminSearchNames(admins);
  if (names.length === 0) return noAdminNames();
  const identifier = `admins-symmetric-qchat-group-${groupId}`;
  const queryString = names
    .map((name) => `name=${encodeURIComponent(name)}`)
    .join('&');
  const url = `${getBaseApiReact()}${getArbitrarySearchSimpleEndpointReact()}?mode=ALL&service=DOCUMENT_PRIVATE&identifier=${identifier}&exactmatchnames=true&limit=0&reverse=true&${queryString}`;
  const response = await fetch(url);

  if (!response.ok) {
    throw new Error(i18next.t('core:message.error.network_generic'));
  }
  const adminData = await response.json();
  if (!Array.isArray(adminData)) {
    throw new Error(i18next.t('core:message.error.network_generic'));
  }

  return keepAdminKeyFiles(adminData, names, identifier)[0] ?? false;
};

const EMPTY_ADMINS = [];

/**
 * The admin panel's group key and admin key. Any admin may publish either:
 * every publish adds a key on the merged key list read again right before it
 * (see groupKeyPublish.ts), and Core decides who is an admin.
 */
export const AdminSpaceInner = ({
  selectedGroup,
  adminsWithNames = EMPTY_ADMINS,
  // Unused: any admin may publish the keys, whoever owns the group.
  isOwner: _isOwner,
  compact = false,
}) => {
  const [adminGroupSecretKey, setAdminGroupSecretKey] = useState(null);
  const [isFetchingAdminGroupSecretKey, setIsFetchingAdminGroupSecretKey] =
    useState(true);
  const [isFetchingGroupSecretKey, setIsFetchingGroupSecretKey] =
    useState(true);
  const [
    adminGroupSecretKeyPublishDetails,
    setAdminGroupSecretKeyPublishDetails,
  ] = useState(null);
  const [groupSecretKeyPublishDetails, setGroupSecretKeyPublishDetails] =
    useState(null);
  const [groupKeyLoadError, setGroupKeyLoadError] = useState(false);
  const [adminKeyLoadError, setAdminKeyLoadError] = useState(false);
  const [isLoadingPublishKey, setIsLoadingPublishKey] = useState(false);
  const [isPublishingGroupKey, setIsPublishingGroupKey] = useState(false);
  const [groupKeyPublishConfirmOpen, setGroupKeyPublishConfirmOpen] =
    useState(false);
  const [publishedGroupKey, setPublishedGroupKey] = useState(false);
  const operationInProgress = useRef(false);
  const groupRef = useRef(selectedGroup);
  groupRef.current = selectedGroup;
  const adminScopeRef = useRef('');
  adminScopeRef.current = JSON.stringify(
    adminsWithNames.map((admin) => [admin?.address, admin?.name])
  );
  const mountedRef = useRef(true);
  const groupLoadRevision = useRef(0);
  const adminLoadRevision = useRef(0);
  const [txList, setTxList] = useAtom(txListAtom);
  const { show } = useContext(QORTAL_APP_CONTEXT);
  const setInfoSnackCustom = useSetAtom(infoSnackGlobalAtom);
  const setOpenSnackGlobal = useSetAtom(openSnackGlobalAtom);
  const { t } = useTranslation(['auth', 'core', 'group', 'question']);
  const isCurrentGroup = (groupId) =>
    mountedRef.current && String(groupRef.current) === String(groupId);
  const hasPendingGroupPublish = txList.some(
    (tx) =>
      tx.type === 'created-common-secret' &&
      tx.keyType !== 'admin' &&
      String(tx.groupId) === String(selectedGroup) &&
      !tx.done
  );
  const hasPendingAdminPublish = txList.some(
    (tx) =>
      tx.type === 'created-common-secret' &&
      tx.keyType === 'admin' &&
      String(tx.groupId) === String(selectedGroup) &&
      !tx.done
  );
  const isBusy = isPublishingGroupKey || isLoadingPublishKey;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const showError = useCallback(
    (error) => {
      if (error?.isCanceled) return;
      setInfoSnackCustom({
        type: 'error',
        message:
          error?.message ||
          (typeof error === 'string' && error) ||
          t('auth:message.error.reencrypt_secret_key', {
            postProcess: 'capitalizeFirstChar',
          }),
      });
      setOpenSnackGlobal(true);
    },
    [setInfoSnackCustom, setOpenSnackGlobal, t]
  );

  const noAdminNamesError = useCallback(
    () =>
      new Error(
        t('group:message.error.no_admin_names', {
          postProcess: 'capitalizeFirstChar',
        })
      ),
    [t]
  );

  // The names to look up key files with. The admin list passed in is empty
  // both while it loads and when no admin has a registered name, so an empty
  // list is checked with Core: only a group whose admins Core lists, none of
  // them with a name, searches with no names (and so gets `NoAdminNames`).
  // When Core lists named admins the list passed in hasn't arrived yet: the
  // panel waits for it, as publishing needs it too.
  const searchNames = useCallback(
    async (groupId) => {
      const names = adminsWithNames.map((admin) => admin?.name).filter(Boolean);
      if (!groupId) throw new Error(t('core:message.error.network_generic'));
      if (names.length > 0) return names;
      const admins = await getGroupAdmins(groupId);
      if (!admins?.addresses?.length || admins.names?.length !== 0)
        throw new Error(t('core:message.error.network_generic'));
      return [];
    },
    [adminsWithNames, t]
  );

  const readKeyPublish = async (publish) => {
    const res = await fetch(
      `${getBaseApiReact()}/arbitrary/DOCUMENT_PRIVATE/${encodeURIComponent(publish.name)}/${encodeURIComponent(publish.identifier)}?encoding=base64&rebuild=true`
    );
    if (!res.ok) throw new Error(t('core:message.error.network_generic'));
    const decrypted: any = await decryptResource(await res.text());
    const key = uint8ArrayToObject(base64ToUint8Array(decrypted.data));
    if (!validateSecretKey(key) || Object.keys(key).length === 0) {
      throw new Error(
        t('auth:message.error.invalid_secret_key', {
          postProcess: 'capitalizeFirstChar',
        })
      );
    }
    return key;
  };

  const getGroupSecretKey = useCallback(async () => {
    const groupId = selectedGroup;
    const revision = ++groupLoadRevision.current;
    setIsFetchingGroupSecretKey(true);
    setGroupKeyLoadError(false);
    try {
      const latest = await getPublishesFromAdmins(
        await searchNames(groupId),
        groupId
      );
      if (isNoAdminNames(latest)) throw noAdminNamesError();
      if (latest !== false && !latest)
        throw new Error(t('core:message.error.network_generic'));
      if (!isCurrentGroup(groupId) || revision !== groupLoadRevision.current)
        return;
      setGroupSecretKeyPublishDetails(latest);
      if (latest) setPublishedGroupKey(false);
    } catch (error) {
      if (!isCurrentGroup(groupId) || revision !== groupLoadRevision.current)
        return;
      setGroupSecretKeyPublishDetails(null);
      setGroupKeyLoadError(true);
      showError(error);
    } finally {
      if (isCurrentGroup(groupId) && revision === groupLoadRevision.current)
        setIsFetchingGroupSecretKey(false);
    }
  }, [noAdminNamesError, searchNames, selectedGroup, showError]);

  const getAdminGroupSecretKey = useCallback(async () => {
    const groupId = selectedGroup;
    const revision = ++adminLoadRevision.current;
    setIsFetchingAdminGroupSecretKey(true);
    setAdminKeyLoadError(false);
    try {
      const latest = await getPublishesFromAdminsAdminSpace(
        await searchNames(groupId),
        groupId
      );
      if (isNoAdminNames(latest)) throw noAdminNamesError();
      const key = latest ? await readKeyPublish(latest) : null;
      if (!isCurrentGroup(groupId) || revision !== adminLoadRevision.current)
        return;
      setAdminGroupSecretKey(key);
      setAdminGroupSecretKeyPublishDetails(latest || null);
    } catch (error) {
      if (!isCurrentGroup(groupId) || revision !== adminLoadRevision.current)
        return;
      setAdminGroupSecretKey(null);
      setAdminGroupSecretKeyPublishDetails(null);
      setAdminKeyLoadError(true);
      showError(error);
    } finally {
      if (isCurrentGroup(groupId) && revision === adminLoadRevision.current)
        setIsFetchingAdminGroupSecretKey(false);
    }
  }, [noAdminNamesError, searchNames, selectedGroup, showError]);

  useEffect(() => {
    setGroupSecretKeyPublishDetails(null);
    setAdminGroupSecretKey(null);
    setAdminGroupSecretKeyPublishDetails(null);
    setGroupKeyPublishConfirmOpen(false);
    setPublishedGroupKey(false);
    void getGroupSecretKey();
    void getAdminGroupSecretKey();
    return () => {
      groupLoadRevision.current++;
      adminLoadRevision.current++;
    };
  }, [getAdminGroupSecretKey, getGroupSecretKey]);

  const confirmFee = async () => {
    const fee = await getFee('ARBITRARY');
    await show({
      message: t('core:message.question.perform_transaction', {
        action: 'ARBITRARY',
        postProcess: 'capitalizeFirstChar',
      }),
      publishFee: fee.fee + ' QORT',
    });
  };

  const recordPublish = (response, groupId, keyType = 'group') => {
    setInfoSnackCustom({
      type: 'success',
      message: t('group:admin_space.published'),
    });
    setOpenSnackGlobal(true);
    setTxList((prev) => [
      {
        ...response,
        type: 'created-common-secret',
        keyType,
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
      ...prev,
    ]);
  };

  const openGroupKeyPublishConfirm = () => {
    if (
      isBusy ||
      operationInProgress.current ||
      isFetchingGroupSecretKey ||
      groupKeyLoadError
    )
      return;
    setGroupKeyPublishConfirmOpen(true);
  };

  /** A publish that didn't happen: its reason, in the user's language. */
  const publishFailure = (result: GroupKeyPublishResult) => {
    const failure = result as { code: string; message?: string };
    if (failure.code === 'publish_failed' && failure.message)
      return new Error(failure.message);
    return new Error(
      t(groupKeyPublishFailureKey(failure.code), {
        postProcess: 'capitalizeFirstChar',
      })
    );
  };

  const publishGroupKey = async () => {
    if (
      operationInProgress.current ||
      groupKeyLoadError ||
      isFetchingGroupSecretKey ||
      hasPendingGroupPublish
    )
      return;
    const groupId = selectedGroup;
    const adminScope = adminScopeRef.current;
    operationInProgress.current = true;
    setIsPublishingGroupKey(true);
    let paused = false;
    try {
      await confirmFee();
      if (!isCurrentGroup(groupId) || adminScope !== adminScopeRef.current)
        return;
      pauseAllQueues();
      paused = true;
      // The merged key list is read again inside: another admin may have
      // published meanwhile, and no key is ever dropped.
      const result = await publishGroupKeyUpdate({
        groupId: Number(groupId),
        scope: 'g',
      });
      if (!result.ok) throw publishFailure(result);
      recordPublish(result.response, groupId);
      if (isCurrentGroup(groupId)) {
        setPublishedGroupKey(true);
        setGroupKeyPublishConfirmOpen(false);
      }
    } catch (error) {
      if (isCurrentGroup(groupId)) showError(error);
    } finally {
      if (paused) resumeAllQueues();
      operationInProgress.current = false;
      if (isCurrentGroup(groupId)) setIsPublishingGroupKey(false);
    }
  };

  const createCommonSecretForAdmins = async () => {
    if (
      operationInProgress.current ||
      adminKeyLoadError ||
      isFetchingAdminGroupSecretKey ||
      hasPendingAdminPublish
    )
      return;
    const groupId = selectedGroup;
    const adminScope = adminScopeRef.current;
    operationInProgress.current = true;
    setIsLoadingPublishKey(true);
    let paused = false;
    try {
      await confirmFee();
      if (!isCurrentGroup(groupId) || adminScope !== adminScopeRef.current)
        return;
      pauseAllQueues();
      paused = true;
      // Sealed for every admin Core lists, named or not.
      const result = await publishGroupKeyUpdate({
        groupId: Number(groupId),
        scope: 'a',
      });
      if (!result.ok) throw publishFailure(result);
      recordPublish(result.response, groupId, 'admin');
      if (isCurrentGroup(groupId)) void getAdminGroupSecretKey();
    } catch (error) {
      if (isCurrentGroup(groupId)) showError(error);
    } finally {
      if (paused) resumeAllQueues();
      operationInProgress.current = false;
      if (isCurrentGroup(groupId)) setIsLoadingPublishKey(false);
    }
  };

  return (
    <Box
      sx={{
        alignItems: compact ? 'stretch' : 'center',
        display: 'flex',
        flexDirection: 'column',
        gap: compact ? 1.25 : 0,
        padding: compact ? '12px' : '10px',
        width: '100%',
      }}
    >
      {!compact && (
        <Typography
          sx={{
            fontSize: '14px',
          }}
        >
          {t('auth:message.generic.publishing_key', {
            postProcess: 'capitalizeFirstChar',
          })}
        </Typography>
      )}

      {!compact && <Spacer height="25px" />}

      <Box
        sx={{
          border: compact
            ? '1px solid rgba(255, 255, 255, 0.1)'
            : '1px solid gray',
          borderRadius: compact ? '8px' : '6px',
          display: 'flex',
          flexDirection: 'column',
          gap: compact ? 0.75 : '20px',
          maxWidth: '100%',
          padding: compact ? '12px' : '10px',
          width: compact ? '100%' : '300px',
        }}
      >
        {compact && (
          <Typography
            sx={{ fontSize: 13, fontWeight: 700, letterSpacing: '0.01em' }}
          >
            {t('group:admin_space.gsk_title')}
          </Typography>
        )}
        {isFetchingGroupSecretKey && (
          <Typography
            sx={
              compact
                ? {
                    color: 'text.secondary',
                    fontSize: 12,
                    fontWeight: 500,
                    lineHeight: 1.4,
                  }
                : undefined
            }
          >
            {t('auth:message.generic.fetching_group_secret_key', {
              postProcess: 'capitalizeFirstChar',
            })}
          </Typography>
        )}

        {!isFetchingGroupSecretKey &&
          groupSecretKeyPublishDetails === false &&
          !publishedGroupKey &&
          !hasPendingGroupPublish && (
            <Typography
              sx={
                compact
                  ? {
                      color: 'text.secondary',
                      fontSize: 12,
                      fontWeight: 500,
                      lineHeight: 1.4,
                    }
                  : undefined
              }
            >
              {t('auth:message.generic.no_secret_key_published', {
                postProcess: 'capitalizeFirstChar',
              })}
            </Typography>
          )}

        {groupSecretKeyPublishDetails && (
          <Typography
            sx={
              compact
                ? {
                    color: 'text.secondary',
                    fontSize: 12,
                    fontWeight: 500,
                    lineHeight: 1.4,
                  }
                : undefined
            }
          >
            {t('auth:message.generic.last_encryption_date', {
              date: formatTimestampForum(
                groupSecretKeyPublishDetails?.updated ||
                  groupSecretKeyPublishDetails?.created
              ),
              name: groupSecretKeyPublishDetails?.name,
              postProcess: 'capitalizeFirstChar',
            })}
          </Typography>
        )}

        {groupKeyLoadError && (
          <Button onClick={getGroupSecretKey} disabled={isBusy}>
            {t('core:retry')}
          </Button>
        )}
        {(publishedGroupKey || hasPendingGroupPublish) && (
          <>
            <Typography variant="caption" color="text.secondary">
              {t('auth:message.generic.publishing_key', {
                postProcess: 'capitalizeFirstChar',
              })}
            </Typography>
            <Button
              onClick={getGroupSecretKey}
              disabled={isBusy || isFetchingGroupSecretKey}
            >
              {t('core:action.refresh', { postProcess: 'capitalizeFirstChar' })}
            </Button>
          </>
        )}
        <Button
          onClick={openGroupKeyPublishConfirm}
          loading={isPublishingGroupKey}
          disabled={
            isBusy ||
            isFetchingGroupSecretKey ||
            groupKeyLoadError ||
            groupSecretKeyPublishDetails == null ||
            publishedGroupKey ||
            hasPendingGroupPublish
          }
          size={compact ? 'small' : 'medium'}
          variant="contained"
        >
          {groupSecretKeyPublishDetails === false
            ? t('group:admin_space.create_gsk')
            : t('group:admin_space.publish_gsk')}
        </Button>

        <Dialog
          open={groupKeyPublishConfirmOpen}
          onClose={() =>
            !isPublishingGroupKey && setGroupKeyPublishConfirmOpen(false)
          }
        >
          <DialogTitle>
            {t('auth:message.generic.confirm_publish_group_secret_key', {
              postProcess: 'capitalizeFirstChar',
            })}
          </DialogTitle>
          <DialogContent>
            <Typography>
              {t(
                groupSecretKeyPublishDetails === false
                  ? 'group:admin_space.create_gsk_confirm'
                  : 'group:admin_space.publish_gsk_confirm',
                {
                  postProcess: 'capitalizeFirstChar',
                }
              )}
            </Typography>
          </DialogContent>
          <DialogActions>
            <Button
              onClick={() => setGroupKeyPublishConfirmOpen(false)}
              disabled={isPublishingGroupKey}
            >
              {t('core:action.cancel', {
                postProcess: 'capitalizeFirstChar',
              })}
            </Button>
            <Button
              variant="contained"
              onClick={publishGroupKey}
              loading={isPublishingGroupKey}
              disabled={isLoadingPublishKey}
            >
              {t('core:action.confirm', {
                postProcess: 'capitalizeFirstChar',
              })}
            </Button>
          </DialogActions>
        </Dialog>

        {!compact && <Spacer height="20px" />}

        <Typography
          sx={{
            color: compact ? 'text.secondary' : 'inherit',
            fontSize: compact ? '12px' : '14px',
            lineHeight: compact ? 1.45 : 'normal',
          }}
        >
          {compact
            ? t('group:admin_space.gsk_description_compact')
            : t('group:admin_space.gsk_description')}
        </Typography>
      </Box>

      {!compact && <Spacer height="25px" />}

      <Box
        sx={{
          border: compact
            ? '1px solid rgba(255, 255, 255, 0.1)'
            : '1px solid gray',
          borderRadius: compact ? '8px' : '6px',
          display: 'flex',
          flexDirection: 'column',
          gap: compact ? 0.75 : '20px',
          maxWidth: '100%',
          padding: compact ? '12px' : '10px',
          width: compact ? '100%' : '300px',
        }}
      >
        {compact && (
          <Typography
            sx={{ fontSize: 13, fontWeight: 700, letterSpacing: '0.01em' }}
          >
            {t('group:admin_space.ask_title')}
          </Typography>
        )}
        {isFetchingAdminGroupSecretKey && (
          <Typography
            sx={
              compact
                ? {
                    color: 'text.secondary',
                    fontSize: 12,
                    fontWeight: 500,
                    lineHeight: 1.4,
                  }
                : undefined
            }
          >
            {t('auth:message.generic.fetching_admin_secret_key', {
              postProcess: 'capitalizeFirstChar',
            })}
          </Typography>
        )}

        {!isFetchingAdminGroupSecretKey &&
          !adminKeyLoadError &&
          !adminGroupSecretKey && (
            <Typography
              sx={
                compact
                  ? {
                      color: 'text.secondary',
                      fontSize: 12,
                      fontWeight: 500,
                      lineHeight: 1.4,
                    }
                  : undefined
              }
            >
              {t('auth:message.generic.no_secret_key_published', {
                postProcess: 'capitalizeFirstChar',
              })}
            </Typography>
          )}

        {adminGroupSecretKeyPublishDetails && (
          <Typography
            sx={
              compact
                ? {
                    color: 'text.secondary',
                    fontSize: 12,
                    fontWeight: 500,
                    lineHeight: 1.4,
                  }
                : undefined
            }
          >
            {t('auth:message.generic.last_encryption_date', {
              date: formatTimestampForum(
                adminGroupSecretKeyPublishDetails?.updated ||
                  adminGroupSecretKeyPublishDetails?.created
              ),
              name: adminGroupSecretKeyPublishDetails?.name,
              postProcess: 'capitalizeFirstChar',
            })}
          </Typography>
        )}

        {adminKeyLoadError && (
          <Button onClick={getAdminGroupSecretKey} disabled={isBusy}>
            {t('core:retry')}
          </Button>
        )}
        <Button
          loading={isLoadingPublishKey}
          disabled={
            isBusy ||
            isFetchingAdminGroupSecretKey ||
            adminKeyLoadError ||
            hasPendingAdminPublish
          }
          onClick={createCommonSecretForAdmins}
          size={compact ? 'small' : 'medium'}
          variant="contained"
        >
          {!adminGroupSecretKey
            ? t('group:admin_space.create_ask')
            : t('group:admin_space.publish_ask')}
        </Button>

        {!compact && <Spacer height="20px" />}

        <Typography
          sx={{
            color: compact ? 'text.secondary' : 'inherit',
            fontSize: compact ? '12px' : '14px',
            lineHeight: compact ? 1.45 : 'normal',
          }}
        >
          {t('group:admin_space.ask_description')}
        </Typography>
      </Box>

      {compact && (
        <Typography
          sx={{
            color: 'text.secondary',
            fontSize: 10.5,
            lineHeight: 1.35,
            pt: 0,
          }}
        >
          {t('auth:message.generic.publishing_key', {
            postProcess: 'capitalizeFirstChar',
          })}
        </Typography>
      )}
    </Box>
  );
};
