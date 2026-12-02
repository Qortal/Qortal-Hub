import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import i18n from 'i18next';

i18n.init({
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

vi.mock('../../../utils/globalApi', () => ({
  getBaseApiReact: () => 'http://node.test',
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
vi.mock('../AppPage/AppPage', () => ({
  AppPage: ({ app }: { app: { name: string; service: string } }) => (
    <p>{`app page: ${app.service} ${app.name}`}</p>
  ),
}));

import { AppInfo } from '../AppInfo';
import { WIDGET_LINK_KIND } from '../AppPage/appPageLink';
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

const renderLink = () =>
  render(
    <I18nextProvider i18n={i18n}>
      <AppInfo app={LINK} myName="Viewer" />
    </I18nextProvider>
  );

beforeEach(() => {
  fetchWidgetListing.mockReset();
  vi.mocked(executeEvent).mockClear();
});

afterEach(() => {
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
