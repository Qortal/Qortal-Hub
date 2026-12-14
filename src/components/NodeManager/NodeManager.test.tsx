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
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
// Initialises the shared i18n instance so useTranslation resolves real strings.
import '../../i18n/i18n';
import {
  isOpenCoreSetup,
  nodeInfosAtom,
  reticulumEnabledAtom,
  selectedNodeInfoAtom,
} from '../../atoms/global';
import { appLockedAtom } from '../../atoms/presence';
import Base58Untyped from '../../encryption/Base58';
import { darkTheme } from '../../styles/theme-dark';
import { subscribeToEvent, unsubscribeFromEvent } from '../../utils/events';
import { CoreSyncStatus } from '../CoreSyncStatus';
import { nodeSwitchUnderwayAtom } from '../Group/HomeDesktop/useDashboardNodeMenu';
import { NodeManagerHost } from './NodeManager';
import { nodeManagerOpenAtom, openNodeManager } from './nodeManagerEvents';

const stored = vi.hoisted(() => ({ value: null as unknown }));

// Hub holds no API key for the node here, unless a test gives one.
vi.mock('../../background/background', () => ({
  getApiKeyFromStorage: vi.fn(async () => stored.value),
}));

// Base58.ts has no types of its own.
const Base58 = Base58Untyped as unknown as {
  encode: (bytes: Uint8Array) => string;
};

const NODE = 'https://127.0.0.1:12391';
const HOUR = 60 * 60 * 1000;
// The last block's signature, as the node gives it: base58 in /blocks/last,
// base64 in /peers.
const SIGNATURE = Uint8Array.from({ length: 128 }, (_, i) => (i * 11) % 256);
const SIGNATURE_BASE58 = Base58.encode(SIGNATURE);
const SIGNATURE_BASE64 = btoa(String.fromCharCode(...SIGNATURE));

const peer = (direction: string, lastHeight = 2000) => ({
  direction,
  handshakeStatus: 'COMPLETED',
  lastBlockSignature: SIGNATURE_BASE64,
  lastHeight,
  lastPing: 80,
  version: 'qortal-6.1.9-abc',
});

let answers: Record<string, unknown>;
let failing: Set<string>;
let hanging: Set<string>;
/** The key the Core asks for with its settings (Core #393), or null. */
let settingsKey: string | null;

const respond = (body: unknown, ok = true) =>
  ({
    json: async () => body,
    ok,
    status: ok ? 200 : 503,
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  }) as Response;

const pathOf = (url: unknown) =>
  String(url)
    .replace(/^https:\/\/[^/]+/, '')
    .split('?')[0];

const fetchMock = vi.fn(async (url: string) => {
  const path = pathOf(url);
  if (hanging.has(path)) return new Promise<Response>(() => undefined);
  if (failing.has(path)) return respond('unavailable', false);
  if (
    settingsKey !== null &&
    path.startsWith('/admin/settings/') &&
    new URL(url).searchParams.get('apiKey') !== settingsKey
  )
    return {
      json: async () => ({ error: 4, message: 'API key invalid' }),
      ok: false,
      status: 403,
      text: async () => '{"error":4,"message":"API key invalid"}',
    } as Response;
  if (path in answers) return respond(answers[path]);
  if (path.startsWith('/blocks/')) return respond([]);
  return respond({ error: 1, message: 'unknown' });
});

const store = getDefaultStore();

/** How long a test waits for the window after a change of node. */
const SWITCHED = { timeout: 5_000 };

/** Hub's storage, in main: no saved custom nodes, and a node choice kept. */
const sendMessage = vi.fn(async (type: string) =>
  type === 'getCustomNodesFromStorage' ? [] : type === 'setApiKey' ? true : null
);

const STATUS = {
  height: 2000,
  isMintingPossible: false,
  isSynchronizing: false,
  numberOfConnections: 3,
  numberOfDataConnections: 1,
  syncPercent: 100,
};

const OTHER_NODE = 'https://192.168.1.20:12391';

/** As Hub's status socket keeps it: with the node it came from. */
const statusFrom = (url: string, status: object = STATUS) => ({
  sourceNodeUrl: url,
  ...status,
});

/** Null status: the node hasn't sent one (yet). */
const renderHost = (url = NODE, status: object | null = STATUS) => {
  store.set(selectedNodeInfoAtom, { url } as never);
  store.set(nodeInfosAtom, status ? statusFrom(url, status) : {});
  render(
    <ThemeProvider theme={darkTheme}>
      <NodeManagerHost />
    </ThemeProvider>
  );
};

const open = async (section?: Parameters<typeof openNodeManager>[0]) => {
  act(() => openNodeManager(section));
  return screen.findByRole('dialog', { name: 'Node Manager' });
};

const nav = (name: string) => screen.getByRole('button', { name });

const card = (id: string) => {
  const element = document.querySelector(`[data-overview-card="${id}"]`);
  if (!element) throw new Error(`no ${id} card`);
  return within(element as HTMLElement);
};

/** The status chips in the window's header. */
const header = () => {
  const element = document.querySelector(
    '[role="dialog"] [aria-live="polite"]'
  );
  if (!element) throw new Error('no header');
  return within(element as HTMLElement);
};

const SETTINGS = [
  '/admin/settings/apiWhitelistEnabled',
  '/admin/settings/autoUpdateEnabled',
  '/admin/settings/listenPort',
  '/admin/settings/maxDataPeers',
  '/admin/settings/relayModeEnabled',
  '/admin/settings/uPnPEnabled',
];

beforeEach(() => {
  answers = {
    '/admin/info': {
      buildTimestamp: 1793135952,
      buildVersion: 'qortal-6.1.9-abc',
      currentTimestamp: Date.now(),
      isTestNet: false,
      nodeId: 'node-1',
      type: 'full',
      uptime: 2 * HOUR,
    },
    '/admin/mintingaccounts': [],
    '/admin/settings/apiWhitelistEnabled': 'true',
    '/admin/settings/autoUpdateEnabled': 'false',
    '/admin/settings/listenPort': 'null',
    '/admin/settings/maxDataPeers': '64',
    '/admin/settings/relayModeEnabled': 'true',
    '/admin/settings/uPnPEnabled': 'true',
    '/admin/summary': { blockCount: 1440, totalTransactionCount: 99 },
    '/addresses/online/levels': [
      { count: 2, level: 1 },
      { count: 3, level: 5 },
    ],
    '/admin/systeminfo': {
      availableProcessors: 8,
      maxMemory: 8_000_000_000,
      memoryInUse: 2_000_000_000,
    },
    '/blocks/last': {
      height: 2000,
      minterLevel: 3,
      // Core 6.1.9 leaves this at 0: not read.
      onlineAccountsCount: 0,
      signature: SIGNATURE_BASE58,
      timestamp: Date.now() - 30_000,
      totalFees: '0.01000000',
      transactionCount: 2,
    },
    '/peers': [peer('OUTBOUND'), peer('OUTBOUND', 2001), peer('INBOUND')],
    '/peers/data': [peer('OUTBOUND')],
  };
  failing = new Set();
  hanging = new Set();
  settingsKey = null;
  stored.value = null;
  fetchMock.mockClear();
  vi.stubGlobal('fetch', fetchMock);
  sendMessage.mockClear();
  vi.stubGlobal('sendMessage', sendMessage);
  store.set(reticulumEnabledAtom, false);
  store.set(appLockedAtom, false);
  store.set(isOpenCoreSetup, false);
  store.set(nodeSwitchUnderwayAtom, '');
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  delete (window as { coreSetup?: unknown }).coreSetup;
  store.set(appLockedAtom, false);
});

describe('NodeManager', () => {
  it("opens on its event and shows the node's details in full", async () => {
    renderHost();
    expect(screen.queryByRole('dialog')).toBeNull();

    await open();

    // Peers: two out, one in, from the node's own list.
    expect(await card('peers').findByText('2 out · 1 in')).toBeInTheDocument();
    expect(
      card('peers').getByText('1 ahead · 2 level · 0 behind')
    ).toBeInTheDocument();
    expect(card('peers').getByText('6.1.9')).toBeInTheDocument();
    // The highest peer is one block ahead.
    expect(card('sync').getByText('2,001')).toBeInTheDocument();
    expect(card('sync').getByText('2 of 2 at this height')).toBeInTheDocument();
    // Minters online now: 2 + 3, from their own list.
    expect(await card('blocks').findByText('5')).toBeInTheDocument();
    expect(card('blocks').getByText('0.01 QORT')).toBeInTheDocument();
    expect(await card('data_peers').findByText('64')).toBeInTheDocument();
    expect(await card('node').findByText('Full node')).toBeInTheDocument();
    expect(card('node').getByText('2 GB of 8 GB')).toBeInTheDocument();
    expect(
      card('minting').getByText('No minting key is on this node yet.')
    ).toBeInTheDocument();
    expect(
      card('reticulum').getByText('Reticulum is turned off in Hub.')
    ).toBeInTheDocument();
  });

  it('says what helps the network, with the port to open', async () => {
    answers['/peers'] = [peer('OUTBOUND')];
    answers['/admin/settings/relayModeEnabled'] = 'false';
    renderHost();
    await open();

    const help = card('help');
    expect(
      await help.findByText(
        'No other node has connected to yours yet. Opening port 12392 on your router lets them.'
      )
    ).toBeInTheDocument();
    expect(
      await help.findByText(
        'Relay mode is off. With it on, your node passes QDN data on to others.'
      )
    ).toBeInTheDocument();
    expect(help.getByText('QDN data peers connected: 1.')).toBeInTheDocument();
  });

  it("doesn't take reads still under way for answers", async () => {
    hanging.add('/admin/mintingaccounts');
    hanging.add('/peers');
    renderHost();
    await open();
    await card('node').findByText('Full node');

    // The minting keys are still being read: no "couldn't read" yet.
    expect(
      card('minting').queryByText("Couldn't read this node's minting keys.")
    ).toBeNull();
    expect(card('minting').getByText('Loading...')).toBeInTheDocument();
    // Nothing is said about newer Core before the peers are read.
    expect(
      card('help').queryByText("Core is as new as your peers'.")
    ).toBeNull();
    expect(card('node').queryByText('None')).toBeNull();
  });

  it('warns when the API whitelist is off', async () => {
    answers['/admin/settings/apiWhitelistEnabled'] = 'false';
    renderHost();
    await open();
    expect(
      await card('node').findByText(
        "Any device that can reach this PC can call this node's API. Admin actions still need the API key."
      )
    ).toBeInTheDocument();
  });

  it("shows the settings of a Core that gives them only with Hub's key", async () => {
    settingsKey = 'test-key-1';
    stored.value = { apikey: 'test-key-1', url: NODE };
    answers['/admin/settings/apiWhitelistEnabled'] = 'false';
    renderHost();
    await open();

    expect(
      await card('node').findByText(
        "Any device that can reach this PC can call this node's API. Admin actions still need the API key."
      )
    ).toBeInTheDocument();
    expect(await card('data_peers').findByText('64')).toBeInTheDocument();
    expect(
      card('node').queryByText("Couldn't read this node's settings.")
    ).toBeNull();
  });

  it('never opens while Hub is locked, and closes when it locks', async () => {
    renderHost();
    // Hub has been locked a while before anything asks for the window.
    act(() => store.set(appLockedAtom, true));
    act(() => openNodeManager());
    expect(screen.queryByRole('dialog')).toBeNull();

    act(() => store.set(appLockedAtom, false));
    await open();
    act(() => store.set(appLockedAtom, true));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('makes way for the minting window', async () => {
    const onMinting = vi.fn();
    subscribeToEvent('openMintingPanel', onMinting);
    try {
      renderHost();
      await open();
      fireEvent.click(
        screen.getByRole('button', {
          name: 'Minting (opens the minting window)',
        })
      );
      expect(onMinting).toHaveBeenCalledTimes(1);
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    } finally {
      unsubscribeFromEvent('openMintingPanel', onMinting);
    }
  });

  it('closes with its close button', async () => {
    renderHost();
    await open();
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('says it is open, for the node cards on hover to stay shut', async () => {
    renderHost();
    expect(store.get(nodeManagerOpenAtom)).toBe(false);
    await open();
    expect(store.get(nodeManagerOpenAtom)).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(store.get(nodeManagerOpenAtom)).toBe(false));

    // Signing out takes the window away while it's open.
    await open();
    expect(store.get(nodeManagerOpenAtom)).toBe(true);
    cleanup();
    expect(store.get(nodeManagerOpenAtom)).toBe(false);
  });

  it("on a public node, offers a node of the user's own and reads none of its admin parts", async () => {
    renderHost('https://ext-node.qortal.link');
    await open();

    expect(
      card('public').getByText("You're on a public node")
    ).toBeInTheDocument();
    expect(
      card('minting').getByText('Minting needs your own node.')
    ).toBeInTheDocument();
    expect(document.querySelector('[data-overview-card="help"]')).toBeNull();
    // The minting window refuses the public node: no way in from here.
    expect(
      screen.queryByRole('button', { name: /opens the minting window/i })
    ).toBeNull();
    await card('peers').findByText('2 out · 1 in');
    const read = fetchMock.mock.calls.map(([url]) => pathOf(url));
    expect(read).not.toContain('/admin/mintingaccounts');
    expect(read).not.toContain('/admin/systeminfo');
    expect(read.some((path) => path.startsWith('/admin/settings'))).toBe(false);

    fireEvent.click(
      card('public').getByRole('button', { name: 'Set up my own node' })
    );
    expect(store.get(isOpenCoreSetup)).toBe(true);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('shows a failed read with Retry, which reads again', async () => {
    failing.add('/admin/mintingaccounts');
    renderHost();
    await open();

    const minting = card('minting');
    expect(
      await minting.findByText("Couldn't read this node's minting keys.")
    ).toBeInTheDocument();
    expect(
      minting.getByText("Couldn't read this from the node.")
    ).toBeInTheDocument();

    failing.clear();
    answers['/admin/mintingaccounts'] = [{ publicKey: 'key' }];
    fireEvent.click(minting.getByRole('button', { name: 'Retry' }));
    expect(
      await minting.findByText(
        "This node has a minting key, but it isn't minting right now. It mints once it's synchronized and has enough peers."
      )
    ).toBeInTheDocument();
  });

  it('says Status unavailable until the node sends its status, and again after a disconnect', async () => {
    renderHost(NODE, null);
    await open();
    await card('node').findByText('Full node');

    expect(header().getByText('Status unavailable')).toBeInTheDocument();
    expect(card('sync').getByText('Status unavailable')).toBeInTheDocument();
    expect(screen.queryByText('Synchronized')).toBeNull();
    // Nothing else the status would say, either.
    expect(header().queryByText(/^Block /)).toBeNull();
    expect(header().queryByText(/^Peers: /)).toBeNull();
    expect(header().queryByText('Not minting')).toBeNull();

    act(() => store.set(nodeInfosAtom, statusFrom(NODE)));
    expect(header().getByText('Synchronized')).toBeInTheDocument();
    expect(card('sync').getByText('Synchronized')).toBeInTheDocument();
    expect(header().getByText('Block 2,000')).toBeInTheDocument();
    expect(header().getByText('Not minting')).toBeInTheDocument();

    // Hub empties the status when the node's connection closes.
    act(() => store.set(nodeInfosAtom, {}));
    expect(header().getByText('Status unavailable')).toBeInTheDocument();
    expect(card('sync').getByText('Status unavailable')).toBeInTheDocument();
    expect(screen.queryByText('Synchronized')).toBeNull();
    expect(header().queryByText('Block 2,000')).toBeNull();
  });

  it("doesn't show the node used before's status as this node's", async () => {
    answers['/admin/mintingaccounts'] = [{ publicKey: 'key' }];
    renderHost(NODE, {
      ...STATUS,
      height: 3000,
      isMintingPossible: true,
      sourceNodeUrl: OTHER_NODE,
    });
    await open();

    expect(header().getByText('Status unavailable')).toBeInTheDocument();
    expect(header().queryByText('Minting')).toBeNull();
    expect(header().queryByText('Block 3,000')).toBeNull();
    expect(screen.getByText('Using your own node')).toBeInTheDocument();
    expect(card('sync').getByText('Status unavailable')).toBeInTheDocument();
    // This node's height, from its own last block.
    expect(await card('sync').findByText('2,000')).toBeInTheDocument();
    expect(card('sync').queryByText('3,000')).toBeNull();
    expect(
      await card('minting').findByText(
        "This node has a minting key, but its status is unavailable, so Hub can't tell whether it's minting."
      )
    ).toBeInTheDocument();
    expect(card('minting').queryByText('This node is minting.')).toBeNull();
    expect(
      card('help').queryByText('This node mints, which keeps the chain going.')
    ).toBeNull();

    act(() =>
      store.set(nodeInfosAtom, statusFrom(NODE, { ...STATUS, height: 2001 }))
    );
    expect(header().getByText('Synchronized')).toBeInTheDocument();
    expect(header().getByText('Block 2,001')).toBeInTheDocument();
    expect(
      card('minting').getByText(
        "This node has a minting key, but it isn't minting right now. It mints once it's synchronized and has enough peers."
      )
    ).toBeInTheDocument();
  });

  it("says when the node's settings couldn't be read, with Retry, which reads them again", async () => {
    SETTINGS.forEach((path) => failing.add(path));
    renderHost();
    await open();

    const node = card('node');
    expect(
      await node.findByText("Couldn't read this node's settings.")
    ).toBeInTheDocument();
    // The node's own details are there all the same.
    expect(node.getByText('Full node')).toBeInTheDocument();
    expect(node.queryByText('Off')).toBeNull();

    failing.clear();
    fireEvent.click(node.getByRole('button', { name: 'Retry' }));
    // Automatic Core updates: off, as the node says.
    expect(await node.findByText('Off')).toBeInTheDocument();
    expect(node.getByText('On')).toBeInTheDocument();
    expect(node.queryByText("Couldn't read this node's settings.")).toBeNull();
    expect(node.queryByRole('button', { name: 'Retry' })).toBeNull();
  });

  it("says Synchronizing, as the side panel's node card does, while the node isn't up to date", async () => {
    // Core leaves the percent out while the chain isn't up to date and the
    // node isn't syncing either: two peers just after a start, say.
    answers['/peers'] = [peer('OUTBOUND'), peer('OUTBOUND')];
    renderHost(NODE, {
      height: 2000,
      isMintingPossible: false,
      isSynchronizing: false,
      numberOfConnections: 2,
      numberOfDataConnections: 0,
    });
    render(
      <ThemeProvider theme={darkTheme}>
        <CoreSyncStatus onOpenNodeManager={openNodeManager} panelOnly />
      </ThemeProvider>
    );
    expect(screen.getByText('Synchronizing (0%)...')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Open Node Manager' }));
    await screen.findByRole('dialog', { name: 'Node Manager' });
    await card('node').findByText('Full node');
    expect(header().getByText('Synchronizing (0%)')).toBeInTheDocument();
    expect(card('sync').getByText('Synchronizing (0%)')).toBeInTheDocument();
    expect(screen.queryByText('Synchronized')).toBeNull();
  });

  it("doesn't name a port it couldn't read", async () => {
    // Nobody has connected in after two hours up.
    answers['/peers'] = [peer('OUTBOUND')];
    // The node listens on a port of its own; that read fails.
    answers['/admin/settings/listenPort'] = '12400';
    failing.add('/admin/settings/listenPort');
    renderHost();
    await open();

    expect(
      await card('help').findByText(
        "No other node has connected to yours yet. Opening Core's port on your router lets them."
      )
    ).toBeInTheDocument();
    expect(card('help').queryByText(/port 12392/)).toBeNull();
  });

  it("doesn't name a port it couldn't read, and still says UPnP is off", async () => {
    answers['/peers'] = [peer('OUTBOUND')];
    answers['/admin/settings/uPnPEnabled'] = 'false';
    failing.add('/admin/settings/listenPort');
    renderHost();
    await open();

    expect(
      await card('help').findByText(
        "No other node has connected to yours yet. Opening Core's port on your router, or turning on UPnP in Core's settings, lets them."
      )
    ).toBeInTheDocument();
  });

  it("says the settings are still being read once the node's info is in", async () => {
    SETTINGS.forEach((path) => hanging.add(path));
    renderHost();
    await open();

    const node = card('node');
    await node.findByText('Full node');
    expect(node.getByText('Loading...')).toBeInTheDocument();
  });

  it("says Loading once while the node's info and settings are both read", async () => {
    hanging.add('/admin/info');
    SETTINGS.forEach((path) => hanging.add(path));
    renderHost();
    await open();

    expect(card('node').getAllByText('Loading...')).toHaveLength(1);
  });

  it('says when only some of the settings could be read', async () => {
    failing.add('/admin/settings/autoUpdateEnabled');
    renderHost();
    await open();

    const node = card('node');
    expect(
      await node.findByText("Couldn't read some of this node's settings.")
    ).toBeInTheDocument();
    // What was read is shown: the API whitelist is on.
    expect(node.getByText('On')).toBeInTheDocument();
    expect(node.queryByText('Off')).toBeNull();

    failing.clear();
    fireEvent.click(node.getByRole('button', { name: 'Retry' }));
    expect(await node.findByText('Off')).toBeInTheDocument();
    expect(
      node.queryByText("Couldn't read some of this node's settings.")
    ).toBeNull();
  });

  it('starts over after a failure, closing and opening again', async () => {
    failing.add('/peers');
    renderHost();
    await open();
    expect(
      await card('peers').findByText("Couldn't read this from the node.")
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    failing.clear();
    await open();
    expect(await card('peers').findByText('2 out · 1 in')).toBeInTheDocument();
    expect(
      card('peers').queryByText("Couldn't read this from the node.")
    ).toBeNull();
  });

  it('moves between its sections, Node control among them on your own node', async () => {
    renderHost();
    await open();
    expect(nav('Overview')).toHaveAttribute('aria-current', 'page');

    fireEvent.click(nav('Peers'));
    expect(nav('Peers')).toHaveAttribute('aria-current', 'page');
    expect(
      await screen.findByRole('button', { name: 'Add peer' })
    ).toBeInTheDocument();
    // The Overview stays as it was, out of sight.
    expect(
      document
        .querySelector('[data-overview-card="peers"]')
        ?.closest('[hidden]')
    ).not.toBeNull();

    fireEvent.click(nav('Node control'));
    expect(
      await card('control_key').findByText('Hub has no API key for this node.')
    ).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: 'Restart node' })
    ).toBeInTheDocument();

    fireEvent.click(nav('Overview'));
    expect(await card('peers').findByText('2 out · 1 in')).toBeInTheDocument();
  });

  it('opens at the section it was asked for', async () => {
    renderHost();
    await open('peers');
    expect(nav('Peers')).toHaveAttribute('aria-current', 'page');
    expect(
      await screen.findByRole('button', { name: 'Add peer' })
    ).toBeInTheDocument();
  });

  it('has no Node control on a public node, even when asked for it', async () => {
    renderHost('https://ext-node.qortal.link');
    await open('control');

    expect(screen.queryByRole('button', { name: 'Node control' })).toBeNull();
    expect(nav('Overview')).toHaveAttribute('aria-current', 'page');
    expect(
      card('public').getByText("You're on a public node")
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Restart node' })).toBeNull();

    fireEvent.click(nav('Peers'));
    expect(
      await screen.findByText(
        "These are the public node's peers. Adding or removing peers needs your own node."
      )
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Add peer' })).toBeNull();
  });

  it('changes to the public node from Node control, and back from the Overview', async () => {
    const getApiKey = vi.fn(async () => 'local-key');
    window.coreSetup = { getApiKey } as unknown as typeof window.coreSetup;
    renderHost();
    await open('control');

    const inUse = card('control_switch');
    expect(inUse.getByText('Local Node')).toBeInTheDocument();
    const change = inUse.getByRole('button', { name: 'Change node' });
    change.focus();
    fireEvent.click(change);
    fireEvent.click(
      within(await screen.findByRole('menu')).getByRole('menuitemradio', {
        name: /Public Node/,
      })
    );

    // Node control goes with the node: the Overview shows the public one.
    // Each change mounts the window's sections afresh: slow on a busy PC.
    expect(
      await screen.findByText("You're on a public node", {}, SWITCHED)
    ).toBeInTheDocument();
    // Change node went with Node control: focus moves to the section shown.
    // React does that, and lifts the menu's aria-hidden from the window, in
    // effects that a busy PC runs after the new sections show.
    await waitFor(() => expect(nav('Overview')).toHaveFocus(), SWITCHED);
    expect(store.get(selectedNodeInfoAtom)?.url).toBe(
      'https://ext-node.qortal.link'
    );
    expect(screen.queryByRole('button', { name: 'Node control' })).toBeNull();
    expect(nav('Overview')).toHaveAttribute('aria-current', 'page');

    fireEvent.click(
      card('public').getByRole('button', { name: 'Change node' })
    );
    fireEvent.click(
      within(await screen.findByRole('menu')).getByRole('menuitemradio', {
        name: /Local Node/,
      })
    );

    // Back on this PC's node, with Core's key: the Overview stays shown.
    await waitFor(
      () =>
        expect(
          document.querySelector('[data-overview-card="public"]')
        ).toBeNull(),
      SWITCHED
    );
    // The menu went with the public node's card: the same effects again.
    await waitFor(() => expect(nav('Overview')).toHaveFocus(), SWITCHED);
    expect(store.get(selectedNodeInfoAtom)).toEqual({
      apikey: 'local-key',
      url: NODE,
    });
    expect(nav('Overview')).toHaveAttribute('aria-current', 'page');
    expect(nav('Node control')).not.toHaveAttribute('aria-current');
    expect(screen.queryByRole('button', { name: 'Restart node' })).toBeNull();
  }, 15_000);

  it('shows a change of node still under way after Hub locks, and starts no other until it ends', async () => {
    // Hub asks this PC's Core for its certificate first: a busy Core keeps
    // the change waiting.
    let certReady: (value: unknown) => void = () => undefined;
    const ensureCertForBase = vi.fn(
      () => new Promise((resolve) => (certReady = resolve))
    );
    const api = window as { electronAPI?: object };
    const electronAPI = api.electronAPI;
    api.electronAPI = { ...electronAPI, ensureCertForBase };
    window.coreSetup = {
      getApiKey: vi.fn(async () => 'local-key'),
    } as unknown as typeof window.coreSetup;
    try {
      renderHost(OTHER_NODE);
      await open('control');
      fireEvent.click(
        card('control_switch').getByRole('button', { name: 'Change node' })
      );
      fireEvent.click(
        within(await screen.findByRole('menu')).getByRole('menuitemradio', {
          name: /Local Node/,
        })
      );
      await waitFor(() => expect(ensureCertForBase).toHaveBeenCalledTimes(1));

      // Hub locks: the window closes with the change still going.
      act(() => store.set(appLockedAtom, true));
      await waitFor(() =>
        expect(screen.queryByRole('dialog', { hidden: true })).toBeNull()
      );
      act(() => store.set(appLockedAtom, false));
      await open('control');
      const change = card('control_switch').getByRole('button', {
        name: 'Change node',
      });
      expect(change).toBeDisabled();

      // Core answers at last: the change made before the lock ends, alone.
      await act(async () => certReady({ success: true }));
      await waitFor(
        () => expect(store.get(selectedNodeInfoAtom)?.url).toBe(NODE),
        SWITCHED
      );
      expect(
        sendMessage.mock.calls.filter(([type]) => type === 'setApiKey')
      ).toEqual([['setApiKey', { apikey: 'local-key', url: NODE }]]);
      expect(
        await within(
          await screen.findByRole('dialog', { name: 'Node Manager' })
        ).findByRole('button', { name: 'Change node' }, SWITCHED)
      ).toBeEnabled();
    } finally {
      api.electronAPI = electronAPI;
    }
  }, 15_000);
});
