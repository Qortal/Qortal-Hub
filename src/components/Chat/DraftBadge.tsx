import { Box } from '@mui/material';
import { useTranslation } from 'react-i18next';

/**
 * The small "DRAFT" marker beside a conversation, or a group's channel, that
 * holds an unsent message (utils/chatDrafts).
 */
export const DraftBadge = ({ fontSize = 10 }: { fontSize?: number }) => {
  const { t } = useTranslation(['core']);
  return (
    <Box
      component="span"
      aria-label={t('core:composer.draft_unsent', {
        postProcess: 'capitalizeFirstChar',
      })}
      role="img"
      sx={{
        color: 'warning.main',
        flexShrink: 0,
        fontSize,
        fontWeight: 700,
        letterSpacing: '0.5px',
        lineHeight: 1.3,
      }}
    >
      {t('core:composer.draft', { postProcess: 'capitalizeAll' })}
    </Box>
  );
};
