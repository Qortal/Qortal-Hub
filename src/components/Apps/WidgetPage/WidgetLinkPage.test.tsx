import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import i18n from 'i18next';
import { capitalizeFirstChar } from '../../../i18n/processors';

i18n.use(capitalizeFirstChar as never).init({
  lng: 'en',
  fallbackLng: 'en',
  interpolation: { escapeValue: false },
  resources: {
    en: {
      core: {
        retry: 'retry',
        widgets: {
          link_failed: "your node didn't answer",
          link_loading: 'looking up this widget…',
        },
      },
    },
  },
});

vi.mock('../../../App', () => ({
  getBaseApiReact: () => 'http://node.test',
}));
vi.mock('../../../utils/globalApi', () => ({
  getBaseApiReact: () => 'http://node.test',
}));
vi.mock('../../Group/groupApi', () => ({
  getPrimaryNamesForAddresses: vi.fn(async () => ({})),
}));
vi.mock('../../../utils/events', () => ({ executeEvent: vi.fn() }));
const fetchWidgetListing =
  vi.fn<
    (
      base: string,
      name: string,
      identifier: string,
      options?: { signal?: AbortSignal }
    ) => Promise<unknown>
  >();
vi.mock('../../HomeWidgets/fetchHomeWidgets', () => ({
  fetchWidgetListing: (
    base: string,
    name: string,
    identifier: string,
    options?: { signal?: AbortSignal }
  ) => fetchWidgetListing(base, name, identifier, options),
}));
vi.mock('./WidgetPage', () => ({
  WidgetPage: ({ widget }: { widget: { title: string; kind: string } }) => (
    <p>{`widget page: ${widget.title} (${widget.kind})`}</p>
  ),
}));
// The app page, with its real lookup of the app's listing (useAppListing).
vi.mock('../AppPage/AppPage', async () => {
  const { useAppListing } = await vi.importActual<
    typeof import('../AppPage/useAppPage')
  >('../AppPage/useAppPage');
  return {
    AppPage: ({ app }: { app: { name: string; service: string } }) => {
      const { listing, status } = useAppListing(app);
      return (
        <>
          <p>{`app page: ${app.service} ${app.name}`}</p>
          <p>{`listing: ${status}, ${listing?.metadata?.title ?? 'no title'}`}</p>
        </>
      );
    },
  };
});
// The launcher tab around the page: only the page is shown.
vi.mock('../AppsLauncher', () => ({ AppsLauncher: () => null }));
vi.mock('../AppPublish', () => ({ AppPublish: () => null }));
vi.mock('../AppsCategoryDesktop', () => ({ AppsCategoryDesktop: () => null }));

import { AppInfo } from '../AppInfo';
import { LauncherTabView } from '../LauncherTabView';
import { WIDGET_LINK_KIND } from '../AppPage/appPageLink';
import { newLauncherTabState, showAppInfo } from '../launcherTabs';
import { executeEvent } from '../../../utils/events';

const LINK = {
  kind: WIDGET_LINK_KIND,
  service: 'APP' as const,
  name: 'Publisher',
  identifier: 'go-widget-news',
};
const LISTING = {
  name: 'Publisher',
  identifier: 'go-widget-news',
  title: 'News',
  description: '',
  updated: 1,
};
// The node's listing of the name's app.
const APP_ROWS = [
  {
    name: 'Publisher',
    service: 'APP',
    identifier: null,
    metadata: { title: 'Publisher App' },
  },
];

const isListingSearch = (input: unknown) =>
  String(input).startsWith('http://node.test/arbitrary/resources/search?');

const renderLink = () =>
  render(
    <I18nextProvider i18n={i18n}>
      <AppInfo app={LINK} myName="Viewer" />
    </I18nextProvider>
  );

beforeEach(() => {
  fetchWidgetListing.mockReset();
  vi.mocked(executeEvent).mockClear();
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) =>
    isListingSearch(input)
      ? new Response(JSON.stringify(APP_ROWS))
      : new Response('', { status: 404 })
  );
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('a widget’s page opened from a link', () => {
  it('shows it is looking, then the widget’s page', async () => {
    let answer: (value: unknown) => void = () => {};
    fetchWidgetListing.mockReturnValue(
      new Promise((resolve) => (answer = resolve))
    );
    renderLink();
    expect(screen.getByText('Looking up this widget…')).toBeInTheDocument();
    expect(fetchWidgetListing).toHaveBeenCalledWith(
      'http://node.test',
      'Publisher',
      'go-widget-news',
      { signal: expect.any(AbortSignal) }
    );
    await act(async () => answer(LISTING));
    expect(screen.getByText('widget page: News (widget)')).toBeInTheDocument();
  });

  it('shows the name’s app page when it is no widget (any more)', async () => {
    fetchWidgetListing.mockResolvedValue(null);
    renderLink();
    expect(
      await screen.findByText('app page: APP Publisher')
    ).toBeInTheDocument();
  });

  it('keeps what the name’s app page found while its launcher tab is hidden and shown again', async () => {
    fetchWidgetListing.mockResolvedValue(null);
    let searches = 0;
    vi.mocked(fetch).mockImplementation(async (input) => {
      if (!isListingSearch(input)) return new Response('', { status: 404 });
      searches += 1;
      // The node answers the first time; a later request takes its time.
      if (searches > 1) return new Promise<Response>(() => {});
      return new Response(JSON.stringify(APP_ROWS));
    });
    const state = showAppInfo(newLauncherTabState(), LINK);
    const tab = (isShown: boolean) => (
      <I18nextProvider i18n={i18n}>
        <LauncherTabView
          availableQapps={[]}
          categories={[]}
          contentHeight="600px"
          getQapps={vi.fn()}
          isShown={isShown}
          myAddress="QViewer"
          myApp={null}
          myName="Viewer"
          myWebsite={null}
          onChange={vi.fn()}
          onUnsavedPublishChange={vi.fn()}
          state={state}
          tabId="launcher-1"
        />
      </I18nextProvider>
    );
    const view = render(tab(true));
    expect(
      await screen.findByText('listing: found, Publisher App')
    ).toBeInTheDocument();
    expect(searches).toBe(1);

    // Another tab is shown, then this one again.
    await act(async () => view.rerender(tab(false)));
    await act(async () => view.rerender(tab(true)));
    expect(screen.getByText(/^listing:/)).toHaveTextContent(
      'listing: found, Publisher App'
    );
    expect(searches).toBe(1);
  });

  it('offers Retry when the node fails, never taking that for no widget', async () => {
    fetchWidgetListing.mockRejectedValueOnce(new Error('HTTP 500'));
    renderLink();
    expect(
      await screen.findByText("Your node didn't answer")
    ).toBeInTheDocument();
    expect(screen.queryByText(/app page/)).toBeNull();
    fetchWidgetListing.mockResolvedValueOnce(LISTING);
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(
      await screen.findByText('widget page: News (widget)')
    ).toBeInTheDocument();
    expect(fetchWidgetListing).toHaveBeenCalledTimes(2);
  });

  it('offers Retry when the node takes the lookup and doesn’t answer', async () => {
    vi.useFakeTimers();
    let signal: AbortSignal | undefined;
    fetchWidgetListing.mockImplementationOnce(
      (_base, _name, _identifier, options) => {
        signal = options?.signal;
        return new Promise(() => {});
      }
    );
    renderLink();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(19_000);
    });
    expect(screen.getByText('Looking up this widget…')).toBeInTheDocument();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    expect(screen.getByText("Your node didn't answer")).toBeInTheDocument();
    expect(signal?.aborted).toBe(true);
    expect(screen.queryByText(/app page/)).toBeNull();

    fetchWidgetListing.mockResolvedValueOnce(LISTING);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    });
    expect(screen.getByText('widget page: News (widget)')).toBeInTheDocument();
    // An answer in time keeps its page.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(screen.getByText('widget page: News (widget)')).toBeInTheDocument();
    expect(fetchWidgetListing).toHaveBeenCalledTimes(2);
  });

  it('drops the lookup when the page goes, and never opens anything itself', async () => {
    let signal: AbortSignal | undefined;
    let answer: (value: unknown) => void = () => {};
    fetchWidgetListing.mockImplementation(
      (_base, _name, _identifier, options) => {
        signal = options?.signal;
        return new Promise((resolve) => (answer = resolve));
      }
    );
    const view = renderLink();
    view.unmount();
    expect(signal?.aborted).toBe(true);
    await act(async () => answer(LISTING));
    expect(executeEvent).not.toHaveBeenCalled();
  });
});
