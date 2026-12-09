import { Box } from '@mui/material';
import { alpha } from '@mui/material/styles';
import { useTranslation } from 'react-i18next';
import { formatBytes } from '../NodeManager/nodeOverview';
import type { TabMemoryState } from './useTabMemory';

const capitalized = { postProcess: 'capitalizeFirstChar' } as const;

/** The line the card shows in place of the figures, by status. */
const NOTICE_KEY: Partial<Record<TabMemoryState['status'], string>> = {
  'no-answer': 'core:app_tab.memory_no_answer',
  'not-loaded': 'core:app_tab.memory_not_loaded',
};

type TabMemoryLinesProps = {
  memory: TabMemoryState;
};

/**
 * A tab's memory, under its title in its hover card (Dev Mode): the page's
 * memory footprint and its JavaScript heap, quietly, as figures that keep
 * their width while they change. Nothing when there is nothing to show.
 */
export const TabMemoryLines = ({ memory }: TabMemoryLinesProps) => {
  const { t, i18n } = useTranslation(['core']);
  if (memory.status === 'off') return null;
  // Electron gives KB of 1,024 bytes, and Chromium's task manager counts
  // 1 MB as 1,024 of them: its 40,960K is 40 MB here too.
  const size = (kb: number) => formatBytes(kb * 1024, i18n.language, 1024);
  const figure = (kb: number | null) => (kb === null ? '…' : size(kb));
  const measured = memory.status === 'measured' ? memory.memory : null;
  const noticeKey = NOTICE_KEY[memory.status];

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
      {noticeKey ? (
        <Box sx={{ gridColumn: '1 / -1', opacity: 0.72 }}>
          {t(noticeKey, capitalized)}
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
