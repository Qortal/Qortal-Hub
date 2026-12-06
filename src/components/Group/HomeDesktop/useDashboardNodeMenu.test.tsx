import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { getDefaultStore } from 'jotai';
import type { MouseEvent } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
// Initialises the shared i18n instance so useTranslation resolves real strings.
import '../../../i18n/i18n';
import { selectedNodeInfoAtom } from '../../../atoms/global';
import { HTTPS_EXT_NODE_QORTAL_LINK } from '../../../constants/constants';
import {
  nodeSwitchUnderwayAtom,
  useDashboardNodeMenu,
} from './useDashboardNodeMenu';

const LOCAL = 'https://127.0.0.1:12391';
const SERVER = 'https://203.0.113.9:12391';

const store = getDefaultStore();

let finishSave: (value: unknown) => void;
const sendMessage = vi.fn(async (type: string) => {
  if (type === 'getCustomNodesFromStorage')
    return [{ apikey: 'server-key', name: 'Home server', url: SERVER }];
  if (type === 'setApiKey')
    return new Promise((resolve) => (finishSave = resolve));
  if (type === 'balance') return 0;
  return null;
});

/** A click on a menu's button, as the hook takes it. */
const clickOn = (button: HTMLElement) =>
  ({
    currentTarget: button,
    stopPropagation: () => undefined,
  }) as unknown as MouseEvent<HTMLButtonElement>;

const optionFor = (
  menu: ReturnType<typeof useDashboardNodeMenu>,
  url: string
) => {
  const option = menu.dashboardNodeOptions.find(
    (candidate) => candidate.node.url === url
  );
  if (!option) throw new Error(`no option for ${url}`);
  return option;
};

const saves = () =>
  sendMessage.mock.calls.filter(([type]) => type === 'setApiKey');

beforeEach(() => {
  finishSave = () => undefined;
  sendMessage.mockClear();
  vi.stubGlobal('sendMessage', sendMessage);
  store.set(selectedNodeInfoAtom, { apikey: 'k', url: LOCAL } as never);
  store.set(nodeSwitchUnderwayAtom, '');
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('useDashboardNodeMenu', () => {
  it('shares a change under way with every Change node menu, and holds only the menu that started it', async () => {
    // Home's menu and the Node Manager's, say.
    const started = renderHook(() => useDashboardNodeMenu());
    const other = renderHook(() => useDashboardNodeMenu());
    await waitFor(() =>
      expect(other.result.current.dashboardNodeOptions).toHaveLength(2)
    );

    act(() =>
      started.result.current.handleOpenNodeMenu(
        clickOn(document.createElement('button'))
      )
    );
    act(() => {
      void started.result.current.handleSelectDashboardNode(
        optionFor(started.result.current, HTTPS_EXT_NODE_QORTAL_LINK)
      );
    });
    await waitFor(() => expect(saves()).toHaveLength(1));
    expect(other.result.current.isSwitchingNodeUrl).toBe(
      HTTPS_EXT_NODE_QORTAL_LINK
    );

    // The other menu starts nothing meanwhile, and can still be closed.
    await act(() =>
      other.result.current.handleSelectDashboardNode(
        optionFor(other.result.current, SERVER)
      )
    );
    expect(saves()).toHaveLength(1);
    act(() =>
      other.result.current.handleOpenNodeMenu(
        clickOn(document.createElement('button'))
      )
    );
    act(() => other.result.current.handleCloseNodeMenu());
    expect(other.result.current.nodeMenuAnchorEl).toBeNull();
    // The menu that started it stays open until it ends.
    act(() => started.result.current.handleCloseNodeMenu());
    expect(started.result.current.nodeMenuAnchorEl).not.toBeNull();

    await act(async () => finishSave(true));
    await waitFor(() =>
      expect(other.result.current.isSwitchingNodeUrl).toBe('')
    );
    expect(started.result.current.nodeMenuAnchorEl).toBeNull();
    expect(store.get(selectedNodeInfoAtom)?.url).toBe(
      HTTPS_EXT_NODE_QORTAL_LINK
    );
  });
});
