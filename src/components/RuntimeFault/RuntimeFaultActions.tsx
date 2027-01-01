import { useEffect, useState } from 'react';
import { Box, Button } from '@mui/material';
import { useTranslation } from 'react-i18next';
import { manifestData } from '../NotAuthenticated';
import { runtimeFaultReport, type RuntimeFault } from './runtimeFaultReport';

/** Copy details and Reload Hub, for the notice and for the crash page. */
export const RuntimeFaultActions = ({ faults }: { faults: RuntimeFault[] }) => {
  const { t } = useTranslation(['core']);
  const [copy, setCopy] = useState<'idle' | 'copied' | 'failed'>('idle');

  useEffect(() => {
    if (copy === 'idle') return;
    const timer = setTimeout(() => setCopy('idle'), 2000);
    return () => clearTimeout(timer);
  }, [copy]);

  const copyDetails = async () => {
    try {
      await navigator.clipboard.writeText(
        runtimeFaultReport(faults, manifestData.version)
      );
      setCopy('copied');
    } catch {
      setCopy('failed');
    }
  };

  return (
    <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 1 }}>
      <Button
        // The light theme's blue is too pale for words on paper.
        color="inherit"
        dir="auto"
        onClick={() => void copyDetails()}
        size="small"
        sx={{ textTransform: 'none' }}
        variant="outlined"
      >
        {copy === 'copied'
          ? t('core:runtime_fault.copied')
          : copy === 'failed'
            ? t('core:runtime_fault.copy_failed')
            : t('core:runtime_fault.copy_details')}
      </Button>
      <Button
        dir="auto"
        onClick={() => window.location.reload()}
        size="small"
        sx={{ textTransform: 'none' }}
        variant="contained"
      >
        {t('core:runtime_fault.reload')}
      </Button>
    </Box>
  );
};
