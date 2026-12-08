import { Box } from '@mui/material';
import { alpha } from '@mui/material/styles';
import { useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { formatBytes } from '../NodeManager/nodeOverview';
import type { TabMemoryState } from './useTabMemory';

const capitalized = { postProcess: 'capitalizeFirstChar' } as const;

type TabMemoryLinesProps = {
  memory: TabMemoryState;
  /**
   * Told true while the card holds these lines, and false once they go:
   * the card has them from its opening until its fade ends.
   */
  onInCard?: (inCard: boolean) => void;
};

/**
 * A tab's memory, under its title in its hover card (Dev Mode): the page's
 * memory footprint and its JavaScript heap, quietly, as figures that keep
 * their width while they change. Nothing when there is nothing to show.
 */
export const TabMemoryLines = ({ memory, onInCard }: TabMemoryLinesProps) => {
  const { t, i18n } = useTranslation(['core']);
  useEffect(() => {
    if (!onInCard) return;
    onInCard(true);
    return () => onInCard(false);
  }, [onInCard]);
  if (memory.status === 'off') return null;
  const size = (kb: number) => formatBytes(kb * 1024, i18n.language);
  const figure = (kb: number | null) => (kb === null ? '…' : size(kb));
  const measured = memory.status === 'measured' ? memory.memory : null;

  return (
    <Box
      data-testid="tab-memory"
      sx={(theme) => ({
        borderTop: `1px solid ${alpha(theme.palette.common.white, 0.16)}`,
        columnGap: '14px',
        display: 'grid',
        fontVariantNumeric: 'tabular-nums',
        fontWeight: 400,
        gridTemplateColumns: 'auto auto',
        justifyContent: 'space-between',
        marginTop: '5px',
        paddingTop: '5px',
        rowGap: '1px',
      })}
    >
      {memory.status === 'no-answer' ? (
        <Box sx={{ gridColumn: '1 / -1', opacity: 0.72 }}>
          {t('core:app_tab.memory_no_answer', capitalized)}
        </Box>
      ) : (
        <>
          <Box component="span" sx={{ opacity: 0.72 }}>
            {t('core:app_tab.memory', capitalized)}
          </Box>
          <Box component="span" sx={{ minWidth: '6ch', textAlign: 'end' }}>
            {figure(measured?.footprintKB ?? null)}
          </Box>
          <Box component="span" sx={{ opacity: 0.72 }}>
            {t('core:app_tab.js_heap', capitalized)}
          </Box>
          <Box component="span" sx={{ minWidth: '6ch', textAlign: 'end' }}>
            {figure(measured?.heapUsedKB ?? null)}
          </Box>
        </>
      )}
    </Box>
  );
};
