import { useEffect, useState } from 'react';
import { Box, Button, CircularProgress, Typography } from '@mui/material';
import { useTranslation } from 'react-i18next';
import { getBaseApiReact } from '../../../utils/globalApi';
import { fetchWidgetListing } from '../../HomeWidgets/fetchHomeWidgets';
import { AppPage } from '../AppPage/AppPage';
import type { WidgetLinkRef } from '../AppPage/appPageLink';
import {
  toLibraryWidget,
  type LibraryWidget,
} from '../AppsLibrary/widgetLibrary';
import { WidgetPage } from './WidgetPage';

type Found =
  | { state: 'loading' }
  | { state: 'widget'; widget: LibraryWidget }
  | { state: 'not-widget' }
  | { state: 'failed' };

/**
 * A widget's page opened from a link (qortal://use-app-page/APP/<name>
 * ?identifier=<id>). It asks the node for that APP and shows the widget's
 * page if it is tagged go-widget, or the name's app page if it is not (any
 * more). A node that doesn't answer shows Retry: a failure is never taken
 * for "not a widget". The lookup belongs to this page: its answer only fills
 * this page, so nothing opens later on its own, and closing it aborts it.
 */
export const WidgetLinkPage = ({
  link,
  myName,
}: {
  link: WidgetLinkRef;
  myName?: string;
}) => {
  const { t } = useTranslation(['core']);
  const [found, setFound] = useState<Found>({ state: 'loading' });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    setFound({ state: 'loading' });
    fetchWidgetListing(getBaseApiReact(), link.name, link.identifier, {
      signal: controller.signal,
    })
      .then((listing) => {
        if (controller.signal.aborted) return;
        setFound(
          listing
            ? { state: 'widget', widget: toLibraryWidget(listing) }
            : { state: 'not-widget' }
        );
      })
      .catch(() => {
        if (!controller.signal.aborted) setFound({ state: 'failed' });
      });
    return () => controller.abort();
  }, [attempt, link.identifier, link.name]);

  if (found.state === 'widget') {
    return <WidgetPage widget={found.widget} myName={myName} />;
  }
  if (found.state === 'not-widget') {
    return (
      <AppPage
        app={{ name: link.name, service: 'APP' }}
        key={`APP:${link.name.toLowerCase()}`}
        myName={myName}
      />
    );
  }
  return (
    <Box
      data-testid="widget-link-page"
      sx={{
        alignItems: 'center',
        display: 'flex',
        flexDirection: 'column',
        gap: 2,
        justifyContent: 'center',
        minHeight: 240,
        p: 3,
        textAlign: 'center',
      }}
    >
      {found.state === 'loading' ? (
        <>
          <CircularProgress size={28} />
          <Typography color="text.secondary">
            {t('core:widgets.link_loading', {
              postProcess: 'capitalizeFirstChar',
            })}
          </Typography>
        </>
      ) : (
        <>
          <Typography color="text.secondary">
            {t('core:widgets.link_failed', {
              postProcess: 'capitalizeFirstChar',
            })}
          </Typography>
          <Button
            variant="outlined"
            onClick={() => setAttempt((count) => count + 1)}
          >
            {t('core:retry', { postProcess: 'capitalizeFirstChar' })}
          </Button>
        </>
      )}
    </Box>
  );
};
