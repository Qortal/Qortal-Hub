import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import { userInfoAtom } from '../../atoms/global';
import {
  isHomePanelShown,
  readHomeLayout,
  saveHomeLayout,
  withHomePanelShown,
  withHomeWidgetWindow,
} from '../Group/HomeDesktop/homeLayout';
import { HOME_WIDGET_LIMIT, homeWidgetKey } from './homeWidgets';
import { savedHomeWidgetsAtom } from './savedHomeWidgets';
import { useWidgetOnHome } from './useWidgetOnHome';

const NOW = { name: 'Q-Weather', identifier: 'go-widget-now', title: 'Now' };

const renderOnHome = (widget: typeof NOW | null = NOW, address = 'QMe') => {
  const store = createStore();
  store.set(userInfoAtom, { address });
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <Provider store={store}>{children}</Provider>
  );
  return { store, ...renderHook(() => useWidgetOnHome(widget), { wrapper }) };
};

describe('useWidgetOnHome', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.stubGlobal('electronAPI', { qappGuestPrepare: vi.fn() });
  });
  afterEach(() => vi.unstubAllGlobals());

  it('puts the widget in Home’s list once, and takes it off', () => {
    const { result, store } = renderOnHome();
    expect(result.current.onHome).toBe(false);

    let change: string | undefined;
    act(() => {
      change = result.current.add();
    });
    expect(change).toBe('added');
    expect(result.current.onHome).toBe(true);
    const saved = store.get(savedHomeWidgetsAtom);
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({
      name: 'Q-Weather',
      identifier: 'go-widget-now',
      title: 'Now',
      sizedBy: 'default',
    });

    act(() => {
      change = result.current.add();
    });
    expect(change).toBe('unchanged');
    expect(store.get(savedHomeWidgetsAtom)).toHaveLength(1);

    act(() => {
      change = result.current.remove();
    });
    expect(change).toBe('removed');
    expect(result.current.onHome).toBe(false);
    expect(store.get(savedHomeWidgetsAtom)).toEqual([]);
  });

  it('shows Home’s Widgets window when the account had hidden it', () => {
    saveHomeLayout(
      'QMe',
      withHomePanelShown(readHomeLayout('QMe'), 'widgets', false)
    );
    expect(isHomePanelShown(readHomeLayout('QMe'), 'widgets')).toBe(false);
    const { result } = renderOnHome();
    act(() => {
      result.current.add();
    });
    expect(isHomePanelShown(readHomeLayout('QMe'), 'widgets')).toBe(true);
  });

  it('keeps to Home’s limit', () => {
    const { result, store } = renderOnHome();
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
    expect(result.current.full).toBe(true);
    let change: string | undefined;
    act(() => {
      change = result.current.add();
    });
    expect(change).toBe('full');
    expect(
      store
        .get(savedHomeWidgetsAtom)
        .some((saved) => homeWidgetKey(saved) === homeWidgetKey(NOW))
    ).toBe(false);
  });

  it('is not on Home in the list of a Widgets window the account hid', () => {
    const { result, store } = renderOnHome();
    act(() => {
      result.current.add();
    });
    act(() =>
      saveHomeLayout(
        'QMe',
        withHomePanelShown(readHomeLayout('QMe'), 'widgets', false)
      )
    );
    expect(result.current.onHome).toBe(false);
    let change: string | undefined;
    act(() => {
      change = result.current.add();
    });
    // Shown again, not added twice.
    expect(change).toBe('added');
    expect(result.current.onHome).toBe(true);
    expect(isHomePanelShown(readHomeLayout('QMe'), 'widgets')).toBe(true);
    expect(store.get(savedHomeWidgetsAtom)).toHaveLength(1);
  });

  it('can add one from a hidden Widgets window’s full list', () => {
    const { result, store } = renderOnHome();
    act(() =>
      store.set(
        savedHomeWidgetsAtom,
        Array.from({ length: HOME_WIDGET_LIMIT }, (_, index) => ({
          name: index ? `W${index}` : NOW.name,
          identifier: index ? null : NOW.identifier,
          x: 0,
          y: index * 5,
          w: 4,
          h: 5,
          sizedBy: 'default' as const,
        }))
      )
    );
    act(() =>
      saveHomeLayout(
        'QMe',
        withHomePanelShown(readHomeLayout('QMe'), 'widgets', false)
      )
    );
    expect(result.current).toMatchObject({
      onHome: false,
      full: true,
      canAdd: true,
    });
    let change: string | undefined;
    act(() => {
      change = result.current.add();
    });
    expect(change).toBe('added');
    expect(result.current.onHome).toBe(true);
  });

  it('is only on the Home of the account that added it', () => {
    const { result, store } = renderOnHome();
    act(() => {
      result.current.add();
    });
    act(() => store.set(userInfoAtom, { address: 'QOther' }));
    expect(result.current.onHome).toBe(false);
    act(() => {
      result.current.add();
    });
    expect(result.current.onHome).toBe(true);
    act(() => {
      result.current.remove();
    });
    act(() => store.set(userInfoAtom, { address: 'QMe' }));
    expect(result.current.onHome).toBe(true);
  });

  describe('with widgets in windows of their own', () => {
    it('counts a widget in its own window as on Home, and takes it off', () => {
      saveHomeLayout('QMe', withHomeWidgetWindow(readHomeLayout('QMe'), NOW));
      const { result, store } = renderOnHome();
      expect(result.current.onHome).toBe(true);
      let change: string | undefined;
      act(() => {
        change = result.current.add();
      });
      expect(change).toBe('unchanged');
      expect(store.get(savedHomeWidgetsAtom)).toEqual([]);
      act(() => {
        change = result.current.remove();
      });
      expect(change).toBe('removed');
      expect(readHomeLayout('QMe').widgetWindows ?? []).toEqual([]);
      expect(result.current.onHome).toBe(false);
    });

    it('counts the windows towards Home’s limit', () => {
      let layout = readHomeLayout('QMe');
      for (let index = 0; index < HOME_WIDGET_LIMIT; index += 1) {
        layout = withHomeWidgetWindow(layout, {
          name: `W${index}`,
          identifier: null,
        });
      }
      saveHomeLayout('QMe', layout);
      const { result } = renderOnHome();
      expect(result.current.full).toBe(true);
      let change: string | undefined;
      act(() => {
        change = result.current.add();
      });
      expect(change).toBe('full');
    });
  });

  it('is on no Home where Home can’t host widgets', () => {
    const OTHER = { name: 'Q-Clock', identifier: null, title: 'Clock' };
    const { result, store } = renderOnHome();
    act(() => {
      result.current.add();
    });
    act(() =>
      saveHomeLayout('QMe', withHomeWidgetWindow(readHomeLayout('QMe'), OTHER))
    );
    expect(store.get(savedHomeWidgetsAtom)).toHaveLength(1);
    expect(result.current.onHome).toBe(true);
    expect(renderOnHome(OTHER).result.current.onHome).toBe(true);

    vi.unstubAllGlobals();
    expect(renderOnHome().result.current.onHome).toBe(false);
    expect(renderOnHome(OTHER).result.current.onHome).toBe(false);
  });

  it('does nothing without a widget', () => {
    const { result } = renderOnHome(null);
    let change: string | undefined;
    act(() => {
      change = result.current.add();
    });
    expect(change).toBe('unchanged');
    expect(result.current.onHome).toBe(false);
  });
});
