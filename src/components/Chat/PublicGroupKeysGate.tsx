import ExpandMoreRoundedIcon from '@mui/icons-material/ExpandMoreRounded';
import { Box, Button, Typography } from '@mui/material';
import { useId, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

/**
 * The group key and admin key sections (`children`), as a group's admins see
 * them. In a public group Hub doesn't encrypt the messages, so Q-Chat needs
 * neither key and a key would cost a publishing fee for nothing: its admins
 * get a note instead, with the sections one click away for Q-Apps, which can
 * still encrypt their own data with either key. The sections mount only when
 * shown, so nothing is looked up for the keys before that. In a private group,
 * and while the group's privacy isn't known yet (`null`), the sections show as
 * they are.
 */
export const PublicGroupKeysGate = ({
  children,
  compact = false,
  isPrivate,
}: {
  children: ReactNode;
  compact?: boolean;
  isPrivate: boolean | null | undefined;
}) => {
  const { t } = useTranslation(['group']);
  const [keysShown, setKeysShown] = useState(false);
  const keysId = useId();

  if (isPrivate !== false) return <>{children}</>;

  return (
    <Box
      sx={{
        alignItems: compact ? 'stretch' : 'center',
        display: 'flex',
        flexDirection: 'column',
        pb: compact ? 1 : 0,
        width: '100%',
      }}
    >
      <Typography
        sx={
          compact
            ? { color: 'text.secondary', fontSize: 13, pt: 2, px: 2 }
            : { pt: '25px', px: 2, textAlign: 'center' }
        }
      >
        {t('group:admin_space.public_group_note')}
      </Typography>
      <Button
        aria-controls={keysId}
        aria-expanded={keysShown}
        endIcon={
          <ExpandMoreRoundedIcon
            sx={{
              transform: keysShown ? 'rotate(180deg)' : 'none',
              transition: 'transform 140ms ease',
            }}
          />
        }
        onClick={() => setKeysShown((shown) => !shown)}
        size="small"
        sx={{ alignSelf: compact ? 'flex-start' : 'center', mt: 1, mx: 1.25 }}
      >
        {t('group:admin_space.qapp_keys_toggle')}
      </Button>
      <Box hidden={!keysShown} id={keysId} sx={{ width: '100%' }}>
        {keysShown && children}
      </Box>
    </Box>
  );
};
