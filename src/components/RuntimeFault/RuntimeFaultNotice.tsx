import CloseRoundedIcon from '@mui/icons-material/CloseRounded';
import { Box, IconButton, Paper, Snackbar, Typography } from '@mui/material';
import { useAtomValue } from 'jotai';
import { useTranslation } from 'react-i18next';
import { hubCrashPageShownAtom } from './HubCrashPage';
import { RuntimeFaultActions } from './RuntimeFaultActions';
import type { RuntimeFault } from './runtimeFaultReport';

type RuntimeFaultNoticeProps = {
  faults: RuntimeFault[];
  onDismiss: () => void;
};

/** An error Hub goes on after: a notice over the page, which stays as it is. */
export const RuntimeFaultNotice = ({
  faults,
  onDismiss,
}: RuntimeFaultNoticeProps) => {
  const { t } = useTranslation(['core']);
  const isCrashPageShown = useAtomValue(hubCrashPageShownAtom);

  return (
    <Snackbar
      anchorOrigin={{ horizontal: 'center', vertical: 'top' }}
      open={faults.length > 0 && !isCrashPageShown}
      sx={{ top: { xs: 64, sm: 64 } }}
    >
      <Paper
        elevation={8}
        role="alert"
        sx={{
          alignItems: 'flex-start',
          bgcolor: 'background.paper',
          border: 1,
          borderColor: 'divider',
          borderRadius: '12px',
          display: 'flex',
          gap: 1,
          maxWidth: 460,
          p: 1.5,
        }}
      >
        <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1.25 }}>
          <Typography dir="auto" variant="body2">
            {t('core:runtime_fault.notice')}
          </Typography>
          <RuntimeFaultActions faults={faults} />
        </Box>
        <IconButton
          aria-label={t('core:runtime_fault.close')}
          onClick={onDismiss}
          size="small"
        >
          <CloseRoundedIcon fontSize="small" />
        </IconButton>
      </Paper>
    </Snackbar>
  );
};
