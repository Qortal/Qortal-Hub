import { ThemeProvider } from '@mui/material/styles';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createStore, Provider } from 'jotai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
// Initialises the shared i18n instance so useTranslation resolves real strings.
import '../../i18n/i18n';
import { userInfoAtom } from '../../atoms/global';
import { darkTheme } from '../../styles/theme-dark';
import {
  isHomePanelShown,
  readHomeLayout,
  saveHomeLayout,
  withHomePanelShown,
} from '../Group/HomeDesktop/homeLayout';
import { QDN_CARD_DONE_MS } from '../Save/QdnSettingsCard';
import { HOME_WIDGET_LIMIT } from './homeWidgets';
import { PublishedWidgetOfferCard } from './PublishedWidgetOfferCard';
import { publishedWidgetOfferAtom } from './publishedWidgetOffer';
import { savedHomeWidgetsAtom } from './savedHomeWidgets';

const ME = 'QpublisherAddress000000000000000';
const CLOCK = {
  address: ME,
  name: 'TestApp',
  identifier: 'go-widget-clock',
  title: 'Clock',
};

const renderCard = (active: boolean) => {
  const store = createStore();
  store.set(userInfoAtom, { address: ME, name: 'TestApp' });
  const view = (shown: boolean) => (
    <Provider store={store}>
      <ThemeProvider theme={darkTheme}>
        <PublishedWidgetOfferCard active={shown} />
      </ThemeProvider>
    </Provider>
  );
  const result = render(view(active));
  return {
    store,
    showHome: () => result.rerender(view(true)),
  };
};

const offer = (store: ReturnType<typeof createStore>, value = CLOCK) =>
  act(() => store.set(publishedWidgetOfferAtom, value));

const names = (store: ReturnType<typeof createStore>) =>
  store.get(savedHomeWidgetsAtom).map((widget) => widget.identifier);

describe('PublishedWidgetOfferCard', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.stubGlobal('electronAPI', { qappGuestPrepare: vi.fn() });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('asks once Home shows, and adds the widget to Home', async () => {
    const user = userEvent.setup();
    const { store, showHome } = renderCard(false);
    offer(store);
    expect(screen.queryByRole('dialog')).toBeNull();

    showHome();
    const card = await screen.findByRole('dialog');
    expect(card).toHaveTextContent('Clock is published');
    expect(card).toHaveTextContent('Add it to Home now?');
    // Asked once: the offer is taken.
    expect(store.get(publishedWidgetOfferAtom)).toBeNull();

    await user.click(screen.getByRole('button', { name: 'Add to Home' }));
    expect(names(store)).toEqual(['go-widget-clock']);
    expect(await screen.findByRole('status')).toHaveTextContent(
      'Clock is on Home now.'
    );
  });

  it('adds nothing on Not now', async () => {
    const user = userEvent.setup();
    const { store } = renderCard(true);
    offer(store);
    await user.click(await screen.findByRole('button', { name: 'Not now' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(names(store)).toEqual([]);
  });

  it('shows the Widgets window the account had hidden when it adds', async () => {
    saveHomeLayout(
      ME,
      withHomePanelShown(readHomeLayout(ME), 'widgets', false)
    );
    const user = userEvent.setup();
    const { store } = renderCard(true);
    offer(store);
    await user.click(
      await screen.findByRole('button', { name: 'Add to Home' })
    );
    expect(isHomePanelShown(readHomeLayout(ME), 'widgets')).toBe(true);
  });

  it('only says so for a widget on Home already, and goes by itself', async () => {
    const { store } = renderCard(true);
    act(() =>
      store.set(savedHomeWidgetsAtom, [
        {
          name: 'TestApp',
          identifier: 'go-widget-clock',
          x: 0,
          y: 0,
          w: 4,
          h: 5,
          sizedBy: 'default',
        },
      ])
    );
    vi.useFakeTimers();
    offer(store);
    const status = screen.getByRole('status');
    expect(status).toHaveTextContent('Clock is published');
    expect(status).toHaveTextContent('It is on Home already');
    expect(screen.queryByRole('button', { name: 'Add to Home' })).toBeNull();
    act(() => {
      vi.advanceTimersByTime(QDN_CARD_DONE_MS);
    });
    // Then it slides away.
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('gives the limit when Home is full', async () => {
    const { store } = renderCard(true);
    act(() =>
      store.set(
        savedHomeWidgetsAtom,
        Array.from({ length: HOME_WIDGET_LIMIT }, (_, index) => ({
          name: `W${index}`,
          identifier: null,
          x: 0,
          y: index * 5,
          w: 4,
          h: 5,
          sizedBy: 'default' as const,
        }))
      )
    );
    offer(store);
    const card = await screen.findByRole('dialog');
    expect(card).toHaveTextContent(`up to ${HOME_WIDGET_LIMIT} widgets`);
    expect(screen.queryByRole('button', { name: 'Add to Home' })).toBeNull();
  });

  it('never asks another account', () => {
    const { store } = renderCard(true);
    offer(store, { ...CLOCK, address: 'QsomeoneElse' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(store.get(publishedWidgetOfferAtom)).toBeNull();
  });
});
