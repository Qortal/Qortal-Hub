import { AppPage } from './AppPage/AppPage';
import { isLibraryWidget } from './AppsLibrary/widgetLibrary';
import { WidgetPage } from './WidgetPage/WidgetPage';
import { WidgetLinkPage } from './WidgetPage/WidgetLinkPage';
import { isWidgetLinkRef } from './AppPage/appPageLink';

/**
 * An app's or website's page in the library, or a widget's; or a widget's
 * page asked for by a link, which finds the widget first.
 */
export const AppInfo = ({ app, myName }) =>
  isWidgetLinkRef(app) ? (
    <WidgetLinkPage
      key={`widget-link:${app.name.toLowerCase()}\n${app.identifier}`}
      link={app}
      myName={myName}
    />
  ) : isLibraryWidget(app) ? (
    <WidgetPage
      key={`widget:${app.name.toLowerCase()}\n${app.identifier ?? ''}`}
      myName={myName}
      widget={app}
    />
  ) : (
    <AppPage
      app={app}
      key={`${String(app?.service || 'APP').toUpperCase()}:${String(app?.name || '').toLowerCase()}`}
      myName={myName}
    />
  );
