import { useContext, useEffect, useRef, useState } from 'react';
import {
  Avatar,
  Box,
  Button,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  Typography,
} from '@mui/material';
import ErrorIcon from '@mui/icons-material/Error';
import { useTranslation } from 'react-i18next';
import { QORTAL_APP_CONTEXT, getBaseApiReact } from '../../App';
import { getFee } from '../../background/background.ts';
import ImageUploader from '../../common/ImageUploader';
import { MAX_SIZE_AVATAR } from '../../constants/constants.ts';
import { executeEvent } from '../../utils/events';
import { fileToBase64 } from '../../utils/fileReading';
import {
  groupAvatarIdentifier,
  groupAvatarPath,
  isNullOwner,
} from './groupAvatarName';
import {
  noteGroupPicturePublished,
  useGroupAvatarPicture,
} from './groupAvatarPicture';
import { avatarDataUrl } from './groupCreation';
import { useRememberGroupAvatar } from './useGroupAvatarNames';

type GroupAvatarAdminDialogProps = {
  balance?: number | string | null;
  /** The name whose picture is the group's avatar now, if any. */
  currentAvatarName?: string | null;
  groupId: number;
  groupName?: string;
  myAddress: string;
  myName?: string | null;
  onClose: () => void;
  open: boolean;
};

type Eligibility = 'allowed' | 'not-allowed';

/** How long the admin check waits for Core before it counts as failed. */
export const GROUP_AVATAR_CHECK_TIMEOUT_MS = 15_000;

const readEligibility = async (
  groupId: number,
  myAddress: string,
  signal: AbortSignal
): Promise<Eligibility> => {
  const base = getBaseApiReact();
  const [groupResponse, adminsResponse] = await Promise.all([
    fetch(`${base}/groups/${groupId}`, { signal }),
    fetch(`${base}/groups/members/${groupId}?onlyAdmins=true&limit=0`, {
      signal,
    }),
  ]);
  if (!groupResponse.ok || !adminsResponse.ok) {
    throw new Error('Group or admins could not be read');
  }
  const [group, admins] = await Promise.all([
    groupResponse.json(),
    adminsResponse.json(),
  ]);
  if (!group || !Array.isArray(admins?.members)) {
    throw new Error('Unexpected group answer');
  }
  if (!isNullOwner(group.owner)) return 'not-allowed';
  const isAdmin = admins.members.some(
    (member) => member?.member === myAddress && member?.isAdmin !== false
  );
  return isAdmin ? 'allowed' : 'not-allowed';
};

/**
 * Asks Core whether the group is still owned by the null account and this
 * account still one of its admins. Rejects when Core can't be read in time:
 * nothing is published on a guess.
 */
const checkEligibility = (groupId: number, myAddress: string) => {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      // Stops both reads, and answers even when they don't stop.
      controller.abort();
      reject(new Error('Group check timed out'));
    }, GROUP_AVATAR_CHECK_TIMEOUT_MS);
  });
  return Promise.race([
    readEligibility(groupId, myAddress, controller.signal),
    timeout,
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
};

/** The picture's address under `name`, as Hub's views build it. */
const pictureUrl = (name: string, groupId: number) => {
  const path = groupAvatarPath(name, groupId);
  return path ? `${getBaseApiReact()}${path}` : null;
};

/**
 * Lets an admin of a group owned by the null account publish the group's
 * avatar under their own name. Hub shows the newest one a current admin
 * published (see groupAvatarName.ts).
 */
export const GroupAvatarAdminDialog = ({
  balance,
  currentAvatarName,
  groupId,
  groupName,
  myAddress,
  myName,
  onClose,
  open,
}: GroupAvatarAdminDialogProps) => {
  const { t } = useTranslation(['core', 'group']);
  const { show } = useContext(QORTAL_APP_CONTEXT);
  const rememberGroupAvatar = useRememberGroupAvatar();
  const [avatarFile, setAvatarFile] = useState<File | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [isPublishing, setIsPublishing] = useState(false);
  const [error, setError] = useState('');
  const publishingRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!avatarFile) {
      setPreviewUrl(null);
      return undefined;
    }
    const url = URL.createObjectURL(avatarFile);
    setPreviewUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [avatarFile]);

  const currentAvatarUrl = useGroupAvatarPicture(
    currentAvatarName ? pictureUrl(currentAvatarName, groupId) : null
  );

  const publish = async () => {
    if (!avatarFile || !myName || publishingRef.current) return;
    publishingRef.current = true;
    setIsPublishing(true);
    setError('');
    const ensureAllowed = async () => {
      let eligibility: Eligibility;
      try {
        eligibility = await checkEligibility(groupId, myAddress);
      } catch {
        throw new Error(
          t('group:avatar_admin.check_failed', {
            postProcess: 'capitalizeFirstChar',
          })
        );
      }
      if (eligibility !== 'allowed') {
        throw new Error(
          t('group:avatar_admin.not_allowed', {
            postProcess: 'capitalizeFirstChar',
          })
        );
      }
    };
    try {
      // Before the fee question, so it isn't asked for nothing.
      await ensureAllowed();

      const fee = await getFee('ARBITRARY');
      if (balance != null && +balance < +fee.fee) {
        throw new Error(
          t('core:message.generic.avatar_publish_fee', {
            fee: fee.fee,
            postProcess: 'capitalizeFirstChar',
          })
        );
      }
      // Another question taking this one's place answers it as declined, so
      // this dialog never waits on a question that is gone.
      await show(
        {
          message: t('core:message.question.publish_avatar', {
            postProcess: 'capitalizeFirstChar',
          }),
          publishFee: fee.fee + ' QORT',
        },
        { cancelIfReplaced: true }
      );
      // Again after the question, which may have stayed open a long time.
      await ensureAllowed();

      const avatarBase64 = await fileToBase64(avatarFile);
      await new Promise((resolve, reject) => {
        window
          .sendMessage('publishOnQDN', {
            data: avatarBase64,
            identifier: groupAvatarIdentifier(groupId),
            name: myName,
            service: 'THUMBNAIL',
            uploadType: 'base64',
          })
          .then((response: { error?: string } | undefined) => {
            if (!response?.error) {
              resolve(response);
              return;
            }
            reject(new Error(response.error));
          })
          .catch((publishError) => {
            reject(
              new Error(
                publishError?.message ||
                  t('core:message.error.generic', {
                    postProcess: 'capitalizeFirstChar',
                  })
              )
            );
          });
      });
      // Published: shown here at once, whatever happens to this dialog, also
      // before Core serves it.
      noteGroupPicturePublished(
        pictureUrl(myName, groupId),
        avatarDataUrl({
          base64: String(avatarBase64),
          mimeType: avatarFile.type,
        })
      );
      rememberGroupAvatar(groupId, myName);
      if (mountedRef.current) {
        setAvatarFile(null);
        onClose();
      }
    } catch (publishError: unknown) {
      // Declining the fee question rejects without a message.
      const message = (publishError as { message?: unknown })?.message;
      if (typeof message === 'string' && message) {
        if (mountedRef.current) {
          setError(message);
        } else {
          // The dialog went (another group was opened): say it where it shows.
          executeEvent('openGlobalSnackBar', { type: 'error', message });
        }
      }
    } finally {
      publishingRef.current = false;
      if (mountedRef.current) setIsPublishing(false);
    }
  };

  const shownUrl = previewUrl || currentAvatarUrl;

  return (
    <Dialog
      aria-labelledby="group-avatar-admin-title"
      fullWidth
      maxWidth="xs"
      onClose={() => {
        if (!isPublishing) onClose();
      }}
      open={open}
    >
      <DialogTitle id="group-avatar-admin-title">
        {t('group:context_menu.change_group_avatar')}
      </DialogTitle>
      <DialogContent>
        <Box
          sx={{
            alignItems: 'center',
            display: 'flex',
            flexDirection: 'column',
            gap: 1.5,
          }}
        >
          <Avatar
            alt={groupName || ''}
            src={shownUrl}
            sx={{ height: 100, width: 100 }}
          >
            {groupName?.charAt(0)}
          </Avatar>
          {groupName && (
            <Typography sx={{ fontWeight: 700 }}>{groupName}</Typography>
          )}
          <Typography
            sx={{ color: 'text.secondary', fontSize: 14, textAlign: 'center' }}
          >
            {t('group:avatar_admin.note')}
          </Typography>
          <ImageUploader onPick={(file: File) => setAvatarFile(file)}>
            <Button disabled={isPublishing} variant="outlined">
              {t('core:action.choose_image', {
                postProcess: 'capitalizeFirstChar',
              })}
            </Button>
          </ImageUploader>
          {avatarFile?.name && (
            <Typography sx={{ color: 'text.secondary', fontSize: 12 }}>
              {avatarFile.name}
            </Typography>
          )}
          <Typography sx={{ color: 'text.secondary', fontSize: 11 }}>
            {t('core:message.generic.avatar_size', {
              size: MAX_SIZE_AVATAR,
              postProcess: 'capitalizeFirstChar',
            })}
          </Typography>
          {!myName && (
            <Box sx={{ alignItems: 'center', display: 'flex', gap: 0.75 }}>
              <ErrorIcon sx={{ color: 'warning.main' }} />
              <Typography>
                {t('group:message.generic.avatar_registered_name', {
                  postProcess: 'capitalizeFirstChar',
                })}
              </Typography>
            </Box>
          )}
          {error && (
            <Typography
              role="alert"
              sx={{ color: 'error.main', fontSize: 14, textAlign: 'center' }}
            >
              {error}
            </Typography>
          )}
        </Box>
      </DialogContent>
      <DialogActions>
        <Button disabled={isPublishing} onClick={onClose}>
          {t('core:action.close', { postProcess: 'capitalizeFirstChar' })}
        </Button>
        <Button
          disabled={!avatarFile || !myName}
          loading={isPublishing}
          onClick={() => void publish()}
          variant="contained"
        >
          {t('group:action.publish_avatar', {
            postProcess: 'capitalizeFirstChar',
          })}
        </Button>
      </DialogActions>
    </Dialog>
  );
};
