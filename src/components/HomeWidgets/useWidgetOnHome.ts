import { useCallback } from 'react';
import { useAtom, useAtomValue } from 'jotai';
import { userInfoAtom } from '../../atoms/global';
import {
  isHomePanelShown,
  readHomeLayout,
  saveHomeLayout,
  useHomeLayout,
  withHomePanelShown,
  withoutHomeWidgetWindow,
} from '../Group/HomeDesktop/homeLayout';
import { homeWidgetWindowId } from '../Group/HomeDesktop/homeGrid';
import {
  HOME_WIDGET_LIMIT,
  addSavedWidget,
  canHostHomeWidgets,
  homeWidgetKey,
  removeSavedWidget,
} from './homeWidgets';
import { savedHomeWidgetsAtom } from './savedHomeWidgets';
import { WIDGET_GRID_MAX_COLUMNS } from './widgetGrid';

export type WidgetOnHomeChange = 'added' | 'removed' | 'full' | 'unchanged';

interface WidgetRef {
  name: string;
  identifier: string | null;
  title?: string;
}

/**
 * Whether a widget is on the account's Home, and putting it there or taking
 * it off from outside Home (the library's Widgets tab, a widget's page, the
 * offer after publishing one). It is what Home shows: the Widgets window's
 * list while that window shows, and the widgets in windows of their own, with
 * the limit counting both, as Home's Add widget does. Where Home can't host
 * widgets, no widget is on it.
 *
 * Adding shows Home's Widgets window when the account had hidden it:
 * otherwise the widget would be on Home but nowhere to be seen. A widget in
 * that hidden window's list is not on Home: adding it just shows the window.
 */
export const useWidgetOnHome = (widget: WidgetRef | null | undefined) => {
  const [saved, setSaved] = useAtom(savedHomeWidgetsAtom);
  const address: string | undefined = useAtomValue(userInfoAtom)?.address;
  const [layout] = useHomeLayout(address);
  // Where Home can't host widgets (the browser, Android) it shows none.
  const canHost = canHostHomeWidgets();
  const windows = canHost ? (layout.widgetWindows ?? []) : [];
  const key = widget?.name ? homeWidgetKey(widget) : '';
  const panelShown = canHost && isHomePanelShown(layout, 'widgets');
  const inPanel = !!key && saved.some((item) => homeWidgetKey(item) === key);
  const inWindow = !!key && windows.some((item) => homeWidgetKey(item) === key);
  const onHome = (inPanel && panelShown) || inWindow;
  const full = saved.length + windows.length >= HOME_WIDGET_LIMIT;
  // A widget in the hidden Widgets window's list is added by showing it.
  const canAdd = !!key && !onHome && (inPanel || !full);

  const showPanel = useCallback(() => {
    if (!address) return;
    const current = readHomeLayout(address);
    if (!isHomePanelShown(current, 'widgets')) {
      saveHomeLayout(address, withHomePanelShown(current, 'widgets', true));
    }
  }, [address]);

  const add = useCallback((): WidgetOnHomeChange => {
    if (!widget?.name || !address) return 'unchanged';
    if (onHome) return 'unchanged';
    if (inPanel) {
      showPanel();
      return 'added';
    }
    if (full) return 'full';
    setSaved((list) =>
      addSavedWidget(
        list,
        {
          name: widget.name,
          identifier: widget.identifier,
          ...(widget.title ? { title: widget.title } : {}),
        },
        WIDGET_GRID_MAX_COLUMNS
      )
    );
    showPanel();
    return 'added';
  }, [address, full, inPanel, onHome, setSaved, showPanel, widget]);

  const remove = useCallback((): WidgetOnHomeChange => {
    if (!key || !onHome) return 'unchanged';
    if (inPanel) setSaved((list) => removeSavedWidget(list, key));
    if (inWindow && address && widget) {
      saveHomeLayout(
        address,
        withoutHomeWidgetWindow(
          readHomeLayout(address),
          homeWidgetWindowId(widget)
        )
      );
    }
    return 'removed';
  }, [address, inPanel, inWindow, key, onHome, setSaved, widget]);

  return { onHome, full, canAdd, add, remove, limit: HOME_WIDGET_LIMIT };
};
