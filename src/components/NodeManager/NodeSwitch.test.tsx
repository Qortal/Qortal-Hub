import { ThemeProvider } from '@mui/material/styles';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { getDefaultStore } from 'jotai';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
// Initialises the shared i18n instance so useTranslation resolves real strings.
import '../../i18n/i18n';
import { nodeInfosAtom, selectedNodeInfoAtom } from '../../atoms/global';
import { HTTPS_EXT_NODE_QORTAL_LINK } from '../../constants/constants';
import { darkTheme } from '../../styles/theme-dark';
import { nodeSwitchUnderwayAtom } from '../Group/HomeDesktop/useDashboardNodeMenu';
import { NodeInUseCard, NodeSwitchOnly } from './NodeSwitch';

const LOCAL = 'https://127.0.0.1:12391';
const SERVER = 'https://203.0.113.9:12391';
const SWITCH_FAILED = 'Could not switch nodes right now.';

const store = getDefaultStore();

/** The custom nodes saved in Hub, as its storage answers. */
let savedNodes: unknown[];
/** What saving the node choice does: Hub's storage, in main. */
let saveNode: () => Promise<unknown>;

const sendMessage = vi.fn(async (type: string) => {
  if (type === 'getCustomNodesFromStorage') return savedNodes;
  if (type === 'setApiKey') return saveNode();
  if (type === 'balance') return 0;
  return null;
});
const getApiKey = vi.fn(async () => 'local-key');

const renderWith = (ui: ReactNode, url = LOCAL, apikey = 'k') => {
  store.set(selectedNodeInfoAtom, { apikey, url } as never);
  store.set(nodeInfosAtom, { height: 2000, sourceNodeUrl: url } as never);
  return render(<ThemeProvider theme={darkTheme}>{ui}</ThemeProvider>);
};

const card = () => {
  const element = document.querySelector(
    '[data-overview-card="control_switch"]'
  );
  if (!element) throw new Error('no Node in use card');
  return within(element as HTMLElement);
};

const openMenu = async () => {
  fireEvent.click(screen.getByRole('button', { name: 'Change node' }));
  return within(await screen.findByRole('menu'));
};

const savedChoices = () =>
  sendMessage.mock.calls.filter(([type]) => type === 'setApiKey');

beforeEach(() => {
  savedNodes = [{ apikey: 'server-key', name: 'Home server', url: SERVER }];
  saveNode = async () => true;
  sendMessage.mockClear();
  getApiKey.mockClear();
  vi.stubGlobal('sendMessage', sendMessage);
  window.coreSetup = { getApiKey } as unknown as typeof window.coreSetup;
  store.set(nodeSwitchUnderwayAtom, '');
});

/** The next save of the node choice waits until `finish` is called. */
const holdSave = () => {
  let finish: (value: unknown) => void = () => undefined;
  saveNode = () => new Promise((resolve) => (finish = resolve));
  return (value: unknown) => act(async () => finish(value));
};

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  delete (window as { coreSetup?: unknown }).coreSetup;
});

describe('Node in use', () => {
  it('shows the node Hub uses, and lists the nodes Home can change to', async () => {
    renderWith(<NodeInUseCard />);
    expect(card().getByText('Local Node')).toBeInTheDocument();
    expect(card().getByText('127.0.0.1:12391')).toBeInTheDocument();

    const menu = await openMenu();
    await menu.findByText('Home server');
    const items = menu.getAllByRole('menuitemradio');
    expect(items.map((item) => item.textContent)).toEqual([
      'Home server203.0.113.9:12391',
      'Local Node127.0.0.1:12391',
      'Public Nodeext-node.qortal.link',
    ]);
    // The node in use is ticked: Home's own menu leaves it out.
    expect(items.map((item) => item.getAttribute('aria-checked'))).toEqual([
      'false',
      'true',
      'false',
    ]);
  });

  it("switches Hub to the public node as Home's menu does", async () => {
    renderWith(<NodeInUseCard />);
    const menu = await openMenu();
    fireEvent.click(menu.getByRole('menuitemradio', { name: /Public Node/ }));

    await waitFor(() =>
      expect(store.get(selectedNodeInfoAtom)?.url).toBe(
        HTTPS_EXT_NODE_QORTAL_LINK
      )
    );
    expect(savedChoices()).toEqual([
      ['setApiKey', { apikey: '', url: HTTPS_EXT_NODE_QORTAL_LINK }],
    ]);
    // The old node's status isn't taken for the new one's.
    expect(store.get(nodeInfosAtom)).toEqual({});
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    expect(card().getByText('Public Node')).toBeInTheDocument();
  });

  it('switches to a saved node with its own key', async () => {
    renderWith(<NodeInUseCard />);
    const menu = await openMenu();
    fireEvent.click(
      await menu.findByRole('menuitemradio', { name: /Home server/ })
    );

    await waitFor(() =>
      expect(store.get(selectedNodeInfoAtom)?.url).toBe(SERVER)
    );
    expect(savedChoices()).toEqual([
      ['setApiKey', { apikey: 'server-key', name: 'Home server', url: SERVER }],
    ]);
  });

  it("switches from the public node to this PC's node with Core's key", async () => {
    renderWith(<NodeSwitchOnly />, HTTPS_EXT_NODE_QORTAL_LINK, '');
    const menu = await openMenu();
    fireEvent.click(menu.getByRole('menuitemradio', { name: /Local Node/ }));

    await waitFor(() =>
      expect(store.get(selectedNodeInfoAtom)?.url).toBe(LOCAL)
    );
    expect(getApiKey).toHaveBeenCalledTimes(1);
    expect(savedChoices()).toEqual([
      ['setApiKey', { apikey: 'local-key', url: LOCAL }],
    ]);
  });

  it('does nothing when the node in use is chosen again', async () => {
    renderWith(<NodeInUseCard />);
    const menu = await openMenu();
    fireEvent.click(menu.getByRole('menuitemradio', { name: /Local Node/ }));

    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    expect(savedChoices()).toEqual([]);
    expect(store.get(selectedNodeInfoAtom)?.url).toBe(LOCAL);
  });

  it('holds the menu while the switch is under way', async () => {
    let finish: (value: unknown) => void = () => undefined;
    saveNode = () => new Promise((resolve) => (finish = resolve));
    renderWith(<NodeInUseCard />);
    const menu = await openMenu();
    fireEvent.click(menu.getByRole('menuitemradio', { name: /Public Node/ }));

    await waitFor(() => expect(savedChoices()).toHaveLength(1));
    for (const item of menu.getAllByRole('menuitemradio'))
      expect(item).toHaveAttribute('aria-disabled', 'true');
    // Escape doesn't close it on a switch half done.
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
    expect(screen.getByRole('menu')).toBeInTheDocument();

    finish(true);
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    expect(store.get(selectedNodeInfoAtom)?.url).toBe(
      HTTPS_EXT_NODE_QORTAL_LINK
    );
  });

  it('says when the switch fails, and Hub keeps its node', async () => {
    saveNode = async () => {
      throw new Error('storage unavailable');
    };
    renderWith(<NodeInUseCard />);
    const menu = await openMenu();
    fireEvent.click(menu.getByRole('menuitemradio', { name: /Public Node/ }));

    expect(await screen.findByRole('alert')).toHaveTextContent(SWITCH_FAILED);
    expect(store.get(selectedNodeInfoAtom)?.url).toBe(LOCAL);
    // Said once: under the menu while it's open, not among its items.
    expect(card().queryByText(SWITCH_FAILED)).toBeNull();
    expect(menu.queryByText(SWITCH_FAILED)).toBeNull();
    expect(
      Array.from(screen.getByRole('menu').children).map((child) =>
        child.getAttribute('role')
      )
    ).toEqual(['menuitemradio', 'menuitemradio', 'menuitemradio']);

    // Still said in the card once the menu is closed, until it's opened again.
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    expect(card().getByText(SWITCH_FAILED)).toBeInTheDocument();
    await openMenu();
    expect(card().queryByText(SWITCH_FAILED)).toBeNull();
  });

  it('names the menu it opens, and Tab closes it', async () => {
    renderWith(<NodeInUseCard />);
    const button = screen.getByRole('button', { name: 'Change node' });
    expect(button).toHaveAttribute('aria-haspopup', 'menu');
    await openMenu();

    const menu = screen.getByRole('menu');
    expect(button).toHaveAttribute('aria-expanded', 'true');
    expect(button.getAttribute('aria-controls')).toBe(menu.id);
    expect(menu).toHaveAttribute('aria-labelledby', button.id);

    fireEvent.keyDown(menu, { key: 'Tab' });
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    expect(savedChoices()).toEqual([]);
  });

  it('starts no second change while one is under way, from any Change node', async () => {
    const finish = holdSave();
    renderWith(
      <>
        <NodeInUseCard />
        <NodeSwitchOnly />
      </>
    );
    const [inCard, other] = screen.getAllByRole('button', {
      name: 'Change node',
    });
    fireEvent.click(inCard);
    fireEvent.click(
      within(await screen.findByRole('menu')).getByRole('menuitemradio', {
        name: /Public Node/,
      })
    );
    await waitFor(() => expect(savedChoices()).toHaveLength(1));
    expect(other).toBeDisabled();

    await finish(true);
    await waitFor(() => expect(other).toBeEnabled());
    expect(store.get(selectedNodeInfoAtom)?.url).toBe(
      HTTPS_EXT_NODE_QORTAL_LINK
    );
  });

  it('shows a change still under way once the card that started it is gone', async () => {
    const finish = holdSave();
    const first = renderWith(<NodeInUseCard />);
    const menu = await openMenu();
    fireEvent.click(menu.getByRole('menuitemradio', { name: /Public Node/ }));
    await waitFor(() => expect(savedChoices()).toHaveLength(1));
    // The Node Manager closes when Hub locks, with the change still going.
    first.unmount();

    renderWith(<NodeInUseCard />);
    const button = screen.getByRole('button', { name: 'Change node' });
    expect(button).toBeDisabled();
    expect(within(button).getByRole('progressbar')).toBeInTheDocument();

    await finish(true);
    await waitFor(() => expect(button).toBeEnabled());
    expect(store.get(selectedNodeInfoAtom)?.url).toBe(
      HTTPS_EXT_NODE_QORTAL_LINK
    );
    expect(savedChoices()).toHaveLength(1);
  });
});
