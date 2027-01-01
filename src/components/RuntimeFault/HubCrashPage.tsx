import { useEffect } from 'react';
import { Box, Paper, Typography } from '@mui/material';
import { atom, useSetAtom } from 'jotai';
import { useTranslation } from 'react-i18next';
import { RuntimeFaultActions } from './RuntimeFaultActions';
import { describeRuntimeFault } from './runtimeFaultReport';

/** Whether the page below is on screen: it says all there is to say then. */
export const hubCrashPageShownAtom = atom(false);

type HubCrashPageProps = {
  error: Error | null;
  componentStack?: string;
};

/** In place of the signed-in Hub when drawing it failed. */
export const HubCrashPage = ({ error, componentStack }: HubCrashPageProps) => {
  const { t } = useTranslation(['core']);
  const setShown = useSetAtom(hubCrashPageShownAtom);
  useEffect(() => {
    setShown(true);
    return () => setShown(false);
  }, [setShown]);
  const fault = describeRuntimeFault(error, 'page');
  const parts = describeRuntimeFault(error, 'page', componentStack);

  return (
    <Paper
      elevation={8}
      role="alert"
      sx={{
        bgcolor: 'background.paper',
        border: 1,
        borderColor: 'divider',
        borderRadius: '24px',
        display: 'flex',
        flexDirection: 'column',
        gap: 1.5,
        m: 3,
        maxWidth: 560,
        // The room around it doesn't scroll: in a low or zoomed window the
        // details give way, then this does, so Reload stays in reach.
        overflow: 'auto',
        p: '22px',
      }}
    >
      <Typography
        component="h1"
        dir="auto"
        sx={{ fontSize: '1.05rem', fontWeight: 800 }}
      >
        {t('core:runtime_fault.crash_title')}
      </Typography>
      <Typography color="text.secondary" dir="auto" variant="body2">
        {t('core:runtime_fault.crash_body')}
      </Typography>
      <Box
        sx={{
          color: 'text.secondary',
          fontFamily: 'monospace',
          fontSize: '0.78rem',
          lineHeight: 1.5,
          maxHeight: 240,
          minHeight: '3em',
          overflow: 'auto',
          whiteSpace: 'pre-wrap',
          wordBreak: 'break-word',
        }}
      >
        {[fault.title, ...fault.place].join('\n')}
      </Box>
      <RuntimeFaultActions
        faults={[{ ...fault, place: [...fault.place, ...parts.place] }]}
      />
    </Paper>
  );
};
