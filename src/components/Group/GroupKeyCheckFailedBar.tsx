import { useLayoutEffect, useRef } from 'react';
import { Box, Button, Typography } from '@mui/material';
import { useTranslation } from 'react-i18next';

/**
 * Shown above the chat of a group that encrypts when its key couldn't be
 * checked (Core or QDN didn't answer, no admin has a name, or no key file was
 * found). It reports its height so the chat below can make room for it.
 */
export function GroupKeyCheckFailedBar({
  onRetry,
  onHeight,
}: {
  onRetry: () => void;
  onHeight: (height: number) => void;
}) {
  const { t } = useTranslation(['core', 'group']);
  const ref = useRef<HTMLDivElement | null>(null);
  const onHeightRef = useRef(onHeight);
  onHeightRef.current = onHeight;

  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    const report = () => onHeightRef.current(element.offsetHeight);
    report();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(report);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  return (
    <Box
      ref={ref}
      role="status"
      sx={(theme) => ({
        alignItems: 'center',
        backgroundColor: theme.palette.background.paper,
        borderBottom: `1px solid ${theme.palette.divider}`,
        display: 'flex',
        gap: 1,
        left: 0,
        position: 'absolute',
        px: 2,
        py: 1,
        right: 0,
        top: 0,
        zIndex: 2,
      })}
    >
      <Typography
        variant="body2"
        sx={(theme) => ({ color: theme.palette.warning.main, flex: 1 })}
      >
        {t('group:chat_keys.check_failed', {
          postProcess: 'capitalizeFirstChar',
        })}
      </Typography>
      <Button size="small" onClick={onRetry}>
        {t('core:retry', { postProcess: 'capitalizeFirstChar' })}
      </Button>
    </Box>
  );
}
