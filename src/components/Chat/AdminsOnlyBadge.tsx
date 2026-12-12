import { Box, Chip, Tooltip, Typography } from '@mui/material';
import ShieldRoundedIcon from '@mui/icons-material/ShieldRounded';
import { useTranslation } from 'react-i18next';

export type AdminsOnlyBadgeVariant = 'message' | 'channel' | 'chip';

/**
 * "Admins only": on a message sealed with the admin key (`message`), on an
 * admin-only channel's row (`channel`, the shield alone) and in its header
 * (`chip`). Its tooltip says who can read it.
 */
export function AdminsOnlyBadge({
  variant,
}: {
  variant: AdminsOnlyBadgeVariant;
}) {
  const { t } = useTranslation(['group']);
  const label = t('group:chat_e2e_ui.admins_only', {
    postProcess: 'capitalizeFirstChar',
  });
  const tooltip = t('group:chat_e2e_ui.admins_only_tooltip');

  if (variant === 'chip') {
    return (
      <Tooltip title={tooltip}>
        <Chip
          data-testid="admins-only-badge"
          icon={<ShieldRoundedIcon aria-hidden />}
          label={label}
          size="small"
          sx={(theme) => ({
            color: theme.palette.warning.main,
            flexShrink: 0,
            fontSize: 12,
            fontWeight: 600,
            height: 22,
            '& .MuiChip-icon': {
              color: theme.palette.warning.main,
              fontSize: 15,
            },
          })}
          variant="outlined"
        />
      </Tooltip>
    );
  }

  if (variant === 'channel') {
    return (
      <Tooltip title={tooltip}>
        <Box
          component="span"
          data-testid="admins-only-badge"
          role="img"
          sx={{ display: 'inline-flex', flexShrink: 0 }}
        >
          <ShieldRoundedIcon
            aria-hidden
            sx={(theme) => ({
              color: theme.palette.warning.main,
              fontSize: 14,
            })}
          />
        </Box>
      </Tooltip>
    );
  }

  return (
    <Tooltip title={tooltip}>
      <Box
        component="span"
        data-testid="admins-only-badge"
        sx={(theme) => ({
          alignItems: 'center',
          color: theme.palette.warning.main,
          display: 'inline-flex',
          flexShrink: 0,
          gap: '3px',
        })}
      >
        <ShieldRoundedIcon aria-hidden sx={{ fontSize: 14 }} />
        <Typography
          component="span"
          sx={{ fontSize: 12, fontWeight: 600, lineHeight: 1 }}
        >
          {label}
        </Typography>
      </Box>
    </Tooltip>
  );
}
