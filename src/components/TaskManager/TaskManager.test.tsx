import { ThemeProvider, type Theme } from '@mui/material/styles';
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createStore, Provider } from 'jotai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The ongoing transactions window as the nav bar mounts it, with the real
// TaskManager and a made-up node behind fetch.
vi.mock('../../App', () => ({
  getBaseApiReact: () => 'http://node.test',
}));
vi.mock('../../utils/globalApi', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../utils/globalApi')>()),
  getBaseApiReact: () => 'http://node.test',
}));
vi.mock('../Chat/reticulumJoinUnreadBaseline', () => ({
  applyReticulumJoinUnreadBaseline: vi.fn(),
  resolveReticulumMembershipJoinedAt: vi.fn(async () => null),
}));

import '../../i18n/i18n';
import { txListAtom, userInfoAtom } from '../../atoms/global';
import { darkTheme } from '../../styles/theme-dark';
import { lightTheme } from '../../styles/theme-light';
import {
  SENT_CHECK_INTERVAL_MS,
  SENT_DROPPED_AFTER_MS,
  TaskManager,
} from './TaskManager';
import { SENT_KIND } from './txWindowData';
import { taskWindowOpenAtom } from './taskWindowState';
import { CHAIN_STATUS_INTERVAL_MS } from './useTxChainStatus';
import { subscribeToEvent, unsubscribeFromEvent } from '../../utils/events';

const SIG_NAME = '2'.repeat(88);
const SIG_GROUP = '3'.repeat(88);
const SIG_SHARE = '4'.repeat(88);
const ACCOUNT = `Q${'P'.repeat(33)}`;
const MINTER = `Q${'R'.repeat(33)}`;
const SENT = Date.now() - 2 * 60_000;

type NodeTx =
  | Record<string, unknown>
  | 'unknown'
  | 'fail'
  | 'hang'
  | 'server-error';

/** The node: its transactions by signature, and its height. */
let node: { height: number; txs: Record<string, NodeTx> };
let fetchMock: ReturnType<typeof vi.fn>;

const txReads = (signature?: string) =>
  fetchMock.mock.calls
    .map(([url]) => String(url))
    .filter((url) =>
      url.startsWith(
        `http://node.test/transactions/signature/${signature ?? ''}`
      )
    ).length;

beforeEach(() => {
  node = { height: 2_816_751, txs: {} };
  fetchMock = vi.fn(async (input: string, init?: RequestInit) => {
    const path = String(input).slice('http://node.test'.length);
    if (path === '/blocks/height') return new Response(String(node.height));
    if (path.startsWith('/transactions/signature/')) {
      const signature = path.slice('/transactions/signature/'.length);
      const tx = node.txs[signature] ?? 'unknown';
      if (tx === 'fail') throw new TypeError('Failed to fetch');
      if (tx === 'server-error')
        return new Response(
          JSON.stringify({ error: 1000, message: 'repository issue' }),
          { status: 500 }
        );
      if (tx === 'hang')
        return new Promise<Response>((_resolve, reject) =>
          init?.signal?.addEventListener('abort', () =>
            reject(new DOMException('aborted', 'AbortError'))
          )
        );
      if (tx === 'unknown')
        return new Response(
          JSON.stringify({ error: 311, message: 'transaction unknown' }),
          { status: 404 }
        );
      return new Response(JSON.stringify(tx));
    }
    if (path.startsWith('/groups/member/')) return new Response('[]');
    return new Response('{}');
  });
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const nameRecord = {
  signature: SIG_NAME,
  type: 'register-name',
  label: 'Registering name Publisher',
  labelDone: 'Registered name Publisher',
  done: false,
  fee: '1.25000000',
  name: 'Publisher',
  timestamp: SENT,
};
const groupRecord = {
  signature: SIG_GROUP,
  type: 'joined-group',
  label: 'Joining group Second',
  labelDone: 'Joined group Second',
  done: true,
  groupId: 7,
  timestamp: SENT,
};
const nameTx = {
  type: 'REGISTER_NAME',
  signature: SIG_NAME,
  timestamp: SENT,
  fee: '1.25000000',
  name: 'Publisher',
  creatorAddress: ACCOUNT,
};
const groupTx = {
  type: 'JOIN_GROUP',
  signature: SIG_GROUP,
  timestamp: SENT,
  fee: '0.01000000',
  groupId: 7,
  blockHeight: 2_816_749,
};

const renderTasks = (records: object[], theme: Theme = lightTheme) => {
  const store = createStore();
  store.set(userInfoAtom, { address: ACCOUNT, name: 'Viewer' });
  store.set(txListAtom, records as never);
  render(
    <Provider store={store}>
      <ThemeProvider theme={theme}>
        <TaskManager getUserInfo={vi.fn(async () => {})} />
      </ThemeProvider>
    </Provider>
  );
  return store;
};

/** The window, opened with its button. */
const openWindow = () => {
  if (!screen.queryByRole('dialog'))
    fireEvent.click(
      screen.getByRole('button', { name: /^Ongoing transactions/ })
    );
  return screen.getByRole('dialog', { name: 'Ongoing transactions' });
};

/** A press outside counts once the open window has settled (a tick). */
const settle = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

/** The bar's button, whatever its state says. */
const barButton = () =>
  screen.getByRole('button', { name: /^Ongoing transactions/ });

const closeWindow = async () => {
  fireEvent.click(
    within(screen.getByRole('dialog')).getByRole('button', { name: 'Close' })
  );
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
};

const rowButton = (dialog: HTMLElement, label: string) =>
  within(dialog).getByRole('button', { name: new RegExp(label) });

/** A section of the window, by its heading. */
const sectionOf = (dialog: HTMLElement, heading: string) =>
  within(dialog).getByRole('heading', { name: heading }).parentElement!;

describe.each([
  ['light', lightTheme],
  ['dark', darkTheme],
])('the ongoing transactions window (%s theme)', (_mode, theme) => {
  it('lists what is on its way and what is done, each with where it stands', async () => {
    node.txs = { [SIG_NAME]: nameTx, [SIG_GROUP]: groupTx };
    renderTasks([nameRecord, groupRecord], theme);
    const dialog = openWindow();

    expect(
      within(dialog).getByRole('heading', { name: 'On their way' })
    ).toBeTruthy();
    expect(within(dialog).getByRole('heading', { name: 'Done' })).toBeTruthy();
    expect(within(dialog).getByText('1 on its way')).toBeTruthy();
    expect(within(dialog).getByText('Registering name Publisher')).toBeTruthy();
    expect(within(dialog).getByText('Joined group Second')).toBeTruthy();

    expect(await within(dialog).findByText('Waiting for a block')).toBeTruthy();
    expect(
      within(dialog).getByText('In block 2,816,749 · 3 confirmations')
    ).toBeTruthy();
    expect(within(dialog).getAllByText('2 minutes ago')).toHaveLength(2);
  });
});

describe('a transaction’s details', () => {
  it('open under its row on a click, one at a time, and close again', async () => {
    node.txs = { [SIG_NAME]: nameTx, [SIG_GROUP]: groupTx };
    renderTasks([nameRecord, groupRecord]);
    const dialog = openWindow();
    await within(dialog).findByText('Waiting for a block');

    const nameRow = rowButton(dialog, 'Registering name Publisher');
    expect(nameRow.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(nameRow);
    expect(nameRow.getAttribute('aria-expanded')).toBe('true');

    const details = within(dialog).getByRole('region', {
      name: /Registering name Publisher/,
    });
    const value = (label: string) =>
      within(details).getByText(label).nextElementSibling?.textContent;
    expect(value('Type')).toBe('Register a name');
    expect(value('Status')).toBe('Waiting for a block');
    expect(value('Name')).toBe('Publisher');
    expect(value('Fee')).toBe('1.25 QORT');
    expect(value('Sent')).toBeTruthy();
    expect(value('Signature')).toContain('222222…222222');
    expect(within(details).queryByText('Block')).toBeNull();
    expect(within(details).queryByText('Amount')).toBeNull();

    // The other one opens in its place.
    fireEvent.click(rowButton(dialog, 'Joined group Second'));
    await waitFor(() =>
      expect(
        within(dialog).queryByRole('region', {
          name: /Registering name Publisher/,
        })
      ).toBeNull()
    );
    const groupDetails = within(dialog).getByRole('region', {
      name: /Joined group Second/,
    });
    const groupValue = (label: string) =>
      within(groupDetails).getByText(label).nextElementSibling?.textContent;
    expect(groupValue('Type')).toBe('Join a group');
    expect(groupValue('Block')).toBe('2,816,749');
    expect(groupValue('Confirmations')).toBe('3');
    expect(groupValue('Group ID')).toBe('7');
    expect(groupValue('Fee')).toBe('0.01 QORT');

    fireEvent.click(rowButton(dialog, 'Joined group Second'));
    await waitFor(() =>
      expect(within(dialog).queryByRole('region')).toBeNull()
    );
  });

  it('copies the whole signature', async () => {
    const writeText = vi.fn(async () => {});
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
    node.txs = { [SIG_NAME]: nameTx };
    renderTasks([nameRecord]);
    const dialog = openWindow();
    fireEvent.click(rowButton(dialog, 'Registering name Publisher'));

    const copy = within(dialog).getByRole('button', {
      name: 'Copy signature',
    });
    fireEvent.click(copy);
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(SIG_NAME));
    fireEvent.mouseOver(copy);
    expect((await screen.findByRole('tooltip')).textContent).toBe(
      'Signature copied'
    );
    // The click stays in the details: the row doesn't close.
    expect(
      rowButton(dialog, 'Registering name Publisher').getAttribute(
        'aria-expanded'
      )
    ).toBe('true');
  });

  it('says so when the signature can’t be copied', async () => {
    const writeText = vi.fn(async () => {
      throw new Error('denied');
    });
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
    renderTasks([nameRecord]);
    const dialog = openWindow();
    fireEvent.click(rowButton(dialog, 'Registering name Publisher'));
    const copy = within(dialog).getByRole('button', {
      name: 'Copy signature',
    });
    fireEvent.click(copy);
    await waitFor(() => expect(writeText).toHaveBeenCalled());
    fireEvent.mouseOver(copy);
    expect((await screen.findByRole('tooltip')).textContent).toBe(
      "Couldn't copy"
    );
  });
});

describe('where a transaction stands', () => {
  it('tells a failed read from an unknown transaction, and tries again', async () => {
    node.txs = { [SIG_NAME]: 'fail', [SIG_GROUP]: 'unknown' };
    renderTasks([nameRecord, { ...groupRecord, done: false }]);
    const dialog = openWindow();

    expect(
      await within(dialog).findByText("Couldn't read it from the node")
    ).toBeTruthy();
    expect(
      within(dialog).getByText("The node doesn't know this transaction")
    ).toBeTruthy();

    fireEvent.click(rowButton(dialog, 'Registering name Publisher'));
    node.txs[SIG_NAME] = { ...nameTx, blockHeight: 2_816_751 };
    fireEvent.click(within(dialog).getByRole('button', { name: 'Try again' }));
    expect(
      await within(dialog).findAllByText('In block 2,816,751 · 1 confirmation')
    ).toHaveLength(2);
    expect(
      within(dialog).queryByRole('button', { name: 'Try again' })
    ).toBeNull();
  });

  it('shows the facts the node first answered while the read is under way', async () => {
    node.txs = { [SIG_NAME]: 'hang' };
    renderTasks([nameRecord]);
    const dialog = openWindow();
    expect(within(dialog).getByText('Checking with the node…')).toBeTruthy();
    fireEvent.click(rowButton(dialog, 'Registering name Publisher'));
    const details = within(dialog).getByRole('region');
    expect(within(details).getByText('Publisher')).toBeTruthy();
    expect(within(details).getByText('1.25 QORT')).toBeTruthy();
    // Core's type only comes with Core's copy.
    expect(within(details).queryByText('Type')).toBeNull();
  });

  it('says a transaction the node hasn’t answered is being sent, and reads nothing for it', async () => {
    renderTasks([
      {
        type: 'joining-group',
        label: 'Joining group Second',
        done: false,
        groupId: 7,
      },
    ]);
    const dialog = openWindow();
    expect(within(dialog).getByText('Sending to the node')).toBeTruthy();
    fireEvent.click(rowButton(dialog, 'Joining group Second'));
    const details = within(dialog).getByRole('region');
    expect(within(details).getByText('Group ID')).toBeTruthy();
    expect(within(details).queryByText('Signature')).toBeNull();
    expect(txReads()).toBe(0);
  });

  it('shows a reward share’s minter and share', async () => {
    node.txs = {
      [SIG_SHARE]: {
        type: 'REWARD_SHARE',
        signature: SIG_SHARE,
        timestamp: SENT,
        fee: '0.01000000',
        recipient: MINTER,
        sharePercent: '0.00',
      },
    };
    renderTasks([
      {
        signature: SIG_SHARE,
        type: 'add-rewardShare',
        label: 'Adding a reward share',
        labelDone: 'Reward share added',
        done: false,
        timestamp: SENT,
      },
    ]);
    const dialog = openWindow();
    await within(dialog).findByText('Waiting for a block');
    fireEvent.click(rowButton(dialog, 'Adding a reward share'));
    const details = within(dialog).getByRole('region');
    const value = (label: string) =>
      within(details).getByText(label).nextElementSibling?.textContent;
    expect(value('Type')).toBe('Reward share');
    expect(value('Recipient')).toBe(MINTER);
    expect(value('Share')).toBe('0%');
  });
});

describe('reading the node', () => {
  // Under a minute in all: TaskManager's own check of a name registration
  // reads the same address once a minute.
  it('reads only while the window is open, and a confirmed transaction once', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    node.txs = { [SIG_NAME]: nameTx, [SIG_GROUP]: groupTx };
    renderTasks([nameRecord, groupRecord]);

    const dialog = openWindow();
    await within(dialog).findByText('Waiting for a block');
    expect(txReads(SIG_NAME)).toBe(1);
    expect(txReads(SIG_GROUP)).toBe(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(CHAIN_STATUS_INTERVAL_MS);
    });
    expect(txReads(SIG_NAME)).toBe(2);
    expect(txReads(SIG_GROUP)).toBe(1);

    await closeWindow();
    const readsWhenClosed = txReads();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(CHAIN_STATUS_INTERVAL_MS * 2);
    });
    expect(txReads()).toBe(readsWhenClosed);

    // Opened again: read again, the one in a block still not.
    openWindow();
    await act(async () => {});
    expect(txReads(SIG_NAME)).toBe(3);
    expect(txReads(SIG_GROUP)).toBe(1);
  });

  it('keeps what it found when a later read fails', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    node.txs = { [SIG_NAME]: nameTx };
    renderTasks([nameRecord]);
    const dialog = openWindow();
    await within(dialog).findByText('Waiting for a block');

    node.txs[SIG_NAME] = 'fail';
    await act(async () => {
      await vi.advanceTimersByTimeAsync(CHAIN_STATUS_INTERVAL_MS);
    });
    expect(txReads(SIG_NAME)).toBe(2);
    expect(within(dialog).getByText('Waiting for a block')).toBeTruthy();
    expect(
      within(dialog).queryByText("Couldn't read it from the node")
    ).toBeNull();
  });

  it('doesn’t take a read cut short by closing the window for a failure', async () => {
    node.txs = { [SIG_NAME]: 'hang' };
    renderTasks([nameRecord]);
    let dialog = openWindow();
    expect(within(dialog).getByText('Checking with the node…')).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    dialog = openWindow();
    await act(async () => {});
    expect(within(dialog).getByText('Checking with the node…')).toBeTruthy();
    expect(
      within(dialog).queryByText("Couldn't read it from the node")
    ).toBeNull();
  });

  it('counts confirmations up as the chain grows', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    node.txs = { [SIG_GROUP]: groupTx };
    renderTasks([nameRecord, groupRecord]);
    const dialog = openWindow();
    await within(dialog).findByText('In block 2,816,749 · 3 confirmations');
    node.height += 2;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(CHAIN_STATUS_INTERVAL_MS);
    });
    expect(
      within(dialog).getByText('In block 2,816,749 · 5 confirmations')
    ).toBeTruthy();
  });
});

describe('the sections', () => {
  it('put a transaction in a block under Done, whatever the task says', async () => {
    node.txs = {
      [SIG_GROUP]: {
        type: 'UPDATE_GROUP',
        signature: SIG_GROUP,
        timestamp: SENT,
        fee: '0.01000000',
        groupId: 7,
        blockHeight: 2_816_700,
      },
    };
    renderTasks([
      nameRecord,
      {
        signature: SIG_GROUP,
        type: 'updated-group',
        label: 'Updating group Second',
        labelDone: 'Updated group Second',
        done: false,
        timestamp: SENT,
      },
    ]);
    const dialog = openWindow();
    await within(dialog).findByRole('heading', { name: 'Done' });
    expect(
      within(sectionOf(dialog, 'Done')).getByText(
        'In block 2,816,700 · 52 confirmations'
      )
    ).toBeTruthy();
    expect(within(dialog).getByText('1 on its way')).toBeTruthy();
  });

  it('keep a task Hub calls done on its way until it is in a block', async () => {
    node.txs = { [SIG_NAME]: nameTx, [SIG_GROUP]: groupTx };
    // The group join is the task still open, so the button shows.
    renderTasks([
      { ...nameRecord, done: true },
      { ...groupRecord, done: false },
    ]);
    const dialog = openWindow();
    await within(dialog).findByText('Waiting for a block');
    expect(
      within(sectionOf(dialog, 'On their way')).getByText('Waiting for a block')
    ).toBeTruthy();
    // Its words are the ones for on its way, as its section.
    expect(
      within(sectionOf(dialog, 'On their way')).getByText(
        'Registering name Publisher'
      )
    ).toBeTruthy();
    expect(
      within(sectionOf(dialog, 'Done')).getByText('Joined group Second')
    ).toBeTruthy();
  });

  it('are what the bar’s button shows: done once in a block, open or closed', async () => {
    // In a block before Hub's own check calls the registration done.
    node.txs = { [SIG_NAME]: { ...nameTx, blockHeight: 2_816_749 } };
    renderTasks([nameRecord]);
    const dialog = openWindow();
    await within(dialog).findByRole('heading', { name: 'Done' });
    expect(within(dialog).queryByText(/on its way/)).toBeNull();
    expect(within(barButton()).queryByTestId('PendingIcon')).toBeNull();
    expect(within(barButton()).getByTestId('TaskAltIcon')).toBeTruthy();

    await closeWindow();
    expect(within(barButton()).queryByTestId('PendingIcon')).toBeNull();
    expect(within(barButton()).getByTestId('TaskAltIcon')).toBeTruthy();
  });

  it('are what the bar’s button shows: on its way while it waits for a block', async () => {
    node.txs = { [SIG_NAME]: nameTx };
    const store = renderTasks([nameRecord]);
    const dialog = openWindow();
    await within(dialog).findByText('Waiting for a block');
    // Hub's own check calls it done while it still waits for a block.
    act(() => {
      store.set(txListAtom, [{ ...nameRecord, done: true }] as never);
    });
    await act(async () => {});
    expect(within(dialog).getByText('1 on its way')).toBeTruthy();
    expect(within(barButton()).getByTestId('PendingIcon')).toBeTruthy();
    expect(within(barButton()).queryByTestId('TaskAltIcon')).toBeNull();
  });

  it('go by the task until the node has answered', () => {
    node.txs = { [SIG_NAME]: 'hang', [SIG_GROUP]: 'hang' };
    renderTasks([nameRecord, groupRecord]);
    const dialog = openWindow();
    expect(
      within(sectionOf(dialog, 'On their way')).getByText(
        'Registering name Publisher'
      )
    ).toBeTruthy();
    expect(
      within(sectionOf(dialog, 'Done')).getByText('Joined group Second')
    ).toBeTruthy();
  });
});

describe('more of the window', () => {
  it('reads a transaction again on Try again while another read is slow', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    node.txs = {
      [SIG_NAME]: 'fail',
      [SIG_GROUP]: { ...groupTx, blockHeight: undefined },
    };
    renderTasks([nameRecord, { ...groupRecord, done: false }]);
    const dialog = openWindow();
    await within(dialog).findByText("Couldn't read it from the node");

    node.txs[SIG_GROUP] = 'hang';
    await act(async () => {
      await vi.advanceTimersByTimeAsync(CHAIN_STATUS_INTERVAL_MS);
    });
    node.txs[SIG_NAME] = { ...nameTx, blockHeight: 2_816_751 };
    fireEvent.click(rowButton(dialog, 'Registering name Publisher'));
    const before = txReads(SIG_NAME);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Try again' }));
    await act(async () => {});
    expect(txReads(SIG_NAME)).toBe(before + 1);
    expect(
      await within(dialog).findAllByText('In block 2,816,751 · 1 confirmation')
    ).toHaveLength(2);
    // The slow one is asked once, not again on every round.
    const slowReads = txReads(SIG_GROUP);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(CHAIN_STATUS_INTERVAL_MS * 2);
    });
    expect(txReads(SIG_GROUP)).toBe(slowReads);
  });

  it('names the service of a QDN publish, which Core sends as a number', async () => {
    node.txs = {
      [SIG_NAME]: {
        type: 'ARBITRARY',
        signature: SIG_NAME,
        timestamp: SENT,
        fee: '0.01000000',
        service: 801,
        name: 'Publisher',
        identifier: 'symmetric-qchat-group-7',
      },
    };
    renderTasks([
      {
        signature: SIG_NAME,
        type: 'created-common-secret',
        label: 'Publishing the key of group 7',
        done: false,
        groupId: 7,
        timestamp: SENT,
      },
    ]);
    const dialog = openWindow();
    await within(dialog).findByText('Waiting for a block');
    fireEvent.click(rowButton(dialog, 'Publishing the key of group 7'));
    const details = within(dialog).getByRole('region');
    expect(
      within(details).getByText('Service').nextElementSibling?.textContent
    ).toBe('DOCUMENT_PRIVATE');
    expect(
      within(details).getByText('Type').nextElementSibling?.textContent
    ).toBe('Publish on QDN');
  });

  it('tells assistive technology the button opens a dialog', () => {
    renderTasks([nameRecord]);
    expect(
      screen
        .getByRole('button', { name: /^Ongoing transactions/ })
        .getAttribute('aria-haspopup')
    ).toBe('dialog');
  });

  it('keeps a join’s details open when the node’s answer replaces its record', async () => {
    const store = renderTasks([
      {
        type: 'joining-group',
        label: 'Joining group Second',
        done: false,
        groupId: 7,
      },
    ]);
    const dialog = openWindow();
    fireEvent.click(rowButton(dialog, 'Joining group Second'));
    act(() => {
      store.set(txListAtom, [
        { ...groupRecord, label: 'Joining group Second', done: false },
      ] as never);
    });
    await act(async () => {});
    expect(
      rowButton(dialog, 'Joining group Second').getAttribute('aria-expanded')
    ).toBe('true');
    expect(within(dialog).getByRole('region')).toBeTruthy();
  });

  it('doesn’t say the node couldn’t be reached when it answered with an error', async () => {
    node.txs = { [SIG_NAME]: 'server-error' };
    renderTasks([nameRecord]);
    const dialog = openWindow();
    expect(
      await within(dialog).findByText("Couldn't read it from the node")
    ).toBeTruthy();
    expect(within(dialog).queryByText(/reach/)).toBeNull();
  });

  it('marks a group update done once the node has it, as other tasks are', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    node.txs = {
      [SIG_GROUP]: {
        type: 'UPDATE_GROUP',
        signature: SIG_GROUP,
        timestamp: SENT,
        groupId: 7,
        blockHeight: 2_816_700,
      },
    };
    const store = renderTasks([
      nameRecord,
      {
        signature: SIG_GROUP,
        type: 'updated-group',
        label: 'Updating group Second',
        labelDone: 'Updated group Second',
        done: false,
        timestamp: SENT,
      },
    ]);
    // TaskManager's own check: once a minute, then a minute's wait.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(125_000);
    });
    const record = (
      store.get(txListAtom) as { type: string; done: boolean }[]
    ).find((item) => item.type === 'updated-group');
    expect(record?.done).toBe(true);
  });
});

describe('when the last task is done', () => {
  it('keeps the window open on Done until it is closed, then the button is neutral', async () => {
    node.txs = { [SIG_GROUP]: { ...groupTx, blockHeight: undefined } };
    const store = renderTasks([{ ...groupRecord, done: false }]);
    const dialog = openWindow();
    await within(dialog).findByText('Waiting for a block');
    expect(store.get(taskWindowOpenAtom)).toBe(true);

    // In a block, and Hub's own check calls it done.
    node.txs[SIG_GROUP] = groupTx;
    act(() => {
      store.set(txListAtom, [{ ...groupRecord, done: true }] as never);
    });
    // Read again at once, not on the next round.
    await within(dialog).findByRole('heading', { name: 'Done' });
    expect(
      within(sectionOf(dialog, 'Done')).getByText(
        'In block 2,816,749 · 3 confirmations'
      )
    ).toBeTruthy();
    expect(screen.getByRole('dialog')).toBe(dialog);

    // Done while the window showed it: green, until the window closes.
    expect(barButton().getAttribute('data-state')).toBe('confirmed');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(barButton().getAttribute('data-state')).toBe('idle');
    expect(store.get(taskWindowOpenAtom)).toBe(false);
  });

  it('closes the window for another account, and keeps the button', async () => {
    const store = renderTasks([nameRecord]);
    openWindow();
    act(() => {
      store.set(userInfoAtom, { address: MINTER, name: 'Other' });
      store.set(txListAtom, [] as never);
    });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(store.get(taskWindowOpenAtom)).toBe(false);
    expect(barButton().getAttribute('data-state')).toBe('idle');
  });
});

describe('opening', () => {
  const nextTask = {
    signature: SIG_SHARE,
    type: 'add-rewardShare',
    label: 'Adding a reward share',
    labelDone: 'Reward share added',
    done: false,
    timestamp: SENT,
  };

  it('never opens by itself, for a task on its way or the next one', async () => {
    const store = renderTasks([nameRecord]);
    await act(async () => {});
    expect(screen.queryByRole('dialog')).toBeNull();
    act(() => {
      store.set(txListAtom, [nextTask, nameRecord] as never);
    });
    await act(async () => {});
    expect(screen.queryByRole('dialog')).toBeNull();
    // Its button opens it.
    expect(openWindow()).toBeTruthy();
  });

  it('closes on a press anywhere else in Hub, which stays usable beside it', async () => {
    renderTasks([nameRecord]);
    const dialog = openWindow();
    await settle();
    expect(dialog.contains(document.activeElement)).toBe(true);
    // Beside Hub, not over it: the rest stays usable and readable.
    expect(document.querySelector('[aria-hidden="true"] button')).toBeNull();
    fireEvent.pointerDown(document.body);
    fireEvent.click(document.body);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(barButton()).toBeTruthy();
    // The keyboard isn't pulled back to the button.
    expect(document.activeElement).toBe(document.body);
  });

  it('stays open on a press inside it, and its button still closes and opens it', async () => {
    node.txs = { [SIG_NAME]: 'hang' };
    renderTasks([nameRecord]);
    const dialog = openWindow();
    await settle();
    const row = rowButton(dialog, 'Registering name Publisher');
    fireEvent.pointerDown(row);
    fireEvent.click(row);
    const details = within(dialog).getByRole('region');
    fireEvent.pointerDown(details);
    expect(screen.getByRole('dialog')).toBe(dialog);

    fireEvent.pointerDown(barButton());
    fireEvent.click(barButton());
    expect(screen.queryByRole('dialog')).toBeNull();
    fireEvent.pointerDown(barButton());
    fireEvent.click(barButton());
    expect(screen.getByRole('dialog')).toBeTruthy();
    await settle();
    fireEvent.pointerDown(barButton());
    fireEvent.click(barButton());
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  // Hub shows a Q-App in a webview; an iframe is the same to the window.
  it.each(['webview', 'iframe'])(
    'closes on a click in a Q-App (%s)',
    async (tag) => {
      renderTasks([nameRecord]);
      openWindow();
      const frame = document.createElement(tag);
      frame.tabIndex = 0;
      document.body.appendChild(frame);
      try {
        frame.focus();
        expect(document.activeElement).toBe(frame);
        fireEvent.blur(window);
        await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
        // The Q-App keeps the keyboard.
        expect(document.activeElement).toBe(frame);
      } finally {
        frame.remove();
      }
    }
  );

  it('stays open when Hub itself loses focus to another program', async () => {
    renderTasks([nameRecord]);
    const dialog = openWindow();
    fireEvent.blur(window);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    expect(screen.getByRole('dialog')).toBe(dialog);
  });

  it('closes on Escape', async () => {
    renderTasks([nameRecord]);
    const dialog = openWindow();
    fireEvent.keyDown(within(dialog).getByRole('button', { name: 'Close' }), {
      key: 'Escape',
    });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('takes the keyboard as it opens, and gives it back to its button on Escape or its close button', async () => {
    const user = userEvent.setup();
    renderTasks([nameRecord]);
    const button = barButton();
    await user.click(button);
    expect(screen.getByRole('dialog').contains(document.activeElement)).toBe(
      true
    );
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(document.activeElement).toBe(button);

    await user.click(button);
    expect(screen.getByRole('dialog').contains(document.activeElement)).toBe(
      true
    );
    await user.click(
      within(screen.getByRole('dialog')).getByRole('button', { name: 'Close' })
    );
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(document.activeElement).toBe(button);
  });

  it('closes only itself on Escape, not what Hub has open under it', async () => {
    // Home's layout editing and widget arranging end on an Escape that
    // reaches the window.
    const hubEscape = vi.fn();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') hubEscape();
    };
    window.addEventListener('keydown', onKeyDown);
    try {
      const user = userEvent.setup();
      renderTasks([nameRecord]);
      const dialog = openWindow();
      within(dialog).getByRole('button', { name: 'Close' }).focus();
      await user.keyboard('{Escape}');
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      expect(hubEscape).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener('keydown', onKeyDown);
    }
  });
});

describe('a transaction Hub only knows as sent', () => {
  const sent = (overrides: object = {}) => ({
    signature: SIG_SHARE,
    type: SENT_KIND,
    txType: 'PAYMENT',
    label: 'Payment of 5 QORT to QRRRRR…RRRRR',
    labelDone: 'Payment of 5 QORT to QRRRRR…RRRRR',
    done: false,
    amount: '5',
    fee: '0.001',
    recipient: MINTER,
    timestamp: Date.now(),
    ...overrides,
  });
  const paymentTx = {
    type: 'PAYMENT',
    signature: SIG_SHARE,
    timestamp: SENT,
    fee: '0.00100000',
    amount: '5.00000000',
    recipient: MINTER,
  };
  const doneOf = (store: ReturnType<typeof renderTasks>) =>
    (store.get(txListAtom) as { done: boolean }[])[0]?.done;

  it('shows it with its kind and words, its type before Core’s copy is read', async () => {
    node.txs = { [SIG_SHARE]: 'hang' };
    renderTasks([sent()]);
    const dialog = openWindow();
    fireEvent.click(rowButton(dialog, 'Payment of 5 QORT'));
    const details = within(dialog).getByRole('region');
    expect(
      within(details).getByText('Type').nextElementSibling?.textContent
    ).toBe('Payment');
    expect(
      within(details).getByText('Amount').nextElementSibling?.textContent
    ).toBe('5 QORT');
  });

  it('is done once it is in a block, not before', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    node.txs = { [SIG_SHARE]: paymentTx };
    const store = renderTasks([sent()]);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SENT_CHECK_INTERVAL_MS);
    });
    expect(doneOf(store)).toBe(false);
    node.txs[SIG_SHARE] = { ...paymentTx, blockHeight: 2_816_751 };
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SENT_CHECK_INTERVAL_MS);
    });
    expect(doneOf(store)).toBe(true);
  });

  it('is done when the node no longer knows it long after it was sent', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    node.txs = {};
    const store = renderTasks([sent()]);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SENT_CHECK_INTERVAL_MS);
    });
    // Just sent: the node may not have it yet.
    expect(doneOf(store)).toBe(false);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SENT_DROPPED_AFTER_MS);
    });
    expect(doneOf(store)).toBe(true);
  });

  it('offers See in Explorer on a dropped send no more, but still on one on its way', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    node.txs = {};
    renderTasks([sent()]);
    const dialog = openWindow();
    expect(
      within(dialog).getAllByRole('button', { name: 'See in Explorer' })
    ).toHaveLength(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(
        SENT_DROPPED_AFTER_MS + SENT_CHECK_INTERVAL_MS
      );
    });
    expect(
      within(sectionOf(dialog, 'Dropped')).getByText(/Dropped by/)
    ).toBeTruthy();
    expect(
      within(dialog).queryByRole('button', { name: 'See in Explorer' })
    ).toBeNull();
  });

  it('is filed apart from Done, never with the check mark, once the node dropped it', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    node.txs = {};
    const store = renderTasks([sent()]);
    const dialog = openWindow();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(
        SENT_DROPPED_AFTER_MS + SENT_CHECK_INTERVAL_MS
      );
    });
    expect(doneOf(store)).toBe(true);
    // A payment that never happened is not done.
    expect(within(dialog).queryByRole('heading', { name: 'Done' })).toBeNull();
    expect(
      within(sectionOf(dialog, 'Dropped')).getByText(
        'Dropped by the node: it never reached a block'
      )
    ).toBeTruthy();
    // Neither the window's header nor the bar's button.
    expect(screen.queryByTestId('TaskAltIcon')).toBeNull();
    expect(within(barButton()).getByTestId('ErrorOutlineIcon')).toBeTruthy();
  });

  it('doesn’t open the window when the node dropped it', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    node.txs = {};
    const store = renderTasks([sent()]);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(
        SENT_DROPPED_AFTER_MS + SENT_CHECK_INTERVAL_MS
      );
    });
    expect(doneOf(store)).toBe(true);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(store.get(taskWindowOpenAtom)).toBe(false);
  });

  it('waits as long for one whose answer said nothing of when it was sent', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    node.txs = {};
    // A publish whose first answer was lost, announced from what Hub knows.
    const store = renderTasks([sent({ timestamp: undefined })]);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SENT_CHECK_INTERVAL_MS);
    });
    expect(doneOf(store)).toBe(false);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SENT_DROPPED_AFTER_MS);
    });
    expect(doneOf(store)).toBe(true);
  });
});

describe('the bar’s button', () => {
  const nextTask = {
    signature: SIG_SHARE,
    type: 'add-rewardShare',
    label: 'Adding a reward share',
    labelDone: 'Reward share added',
    done: false,
    timestamp: SENT,
  };
  const iconColor = () =>
    getComputedStyle(barButton().querySelector('svg')!).color;
  const rgb = (color: string) => {
    const probe = document.createElement('span');
    probe.style.color = color;
    return probe.style.color;
  };

  it('is there with no transactions, neutral, and its window says so', () => {
    renderTasks([]);
    expect(barButton().getAttribute('aria-label')).toBe('Ongoing transactions');
    expect(barButton().getAttribute('data-state')).toBe('idle');
    const dialog = openWindow();
    expect(within(dialog).getByText('No transactions yet')).toBeTruthy();
  });

  it.each([
    ['light', lightTheme],
    ['dark', darkTheme],
  ])(
    'is orange on its way, green once done until the window shows it, then orange for the next (%s theme)',
    async (_mode, theme) => {
      const store = renderTasks([nameRecord], theme);
      expect(barButton().getAttribute('aria-label')).toBe(
        'Ongoing transactions: on their way'
      );
      expect(barButton().getAttribute('data-state')).toBe('pending');
      expect(iconColor()).toBe(rgb(theme.palette.warning.main));

      act(() => {
        store.set(txListAtom, [{ ...nameRecord, done: true }] as never);
      });
      expect(barButton().getAttribute('aria-label')).toBe(
        'Ongoing transactions: all confirmed'
      );
      expect(barButton().getAttribute('data-state')).toBe('confirmed');
      expect(iconColor()).toBe(rgb(theme.palette.success.main));

      // Green stays until the window is opened.
      await act(async () => {});
      expect(barButton().getAttribute('data-state')).toBe('confirmed');

      // The window shows it: neutral.
      openWindow();
      expect(barButton().getAttribute('data-state')).toBe('idle');
      await closeWindow();
      expect(barButton().getAttribute('data-state')).toBe('idle');

      act(() => {
        store.set(txListAtom, [
          nextTask,
          { ...nameRecord, done: true },
        ] as never);
      });
      expect(barButton().getAttribute('data-state')).toBe('pending');
      act(() => {
        store.set(txListAtom, [
          { ...nextTask, done: true },
          { ...nameRecord, done: true },
        ] as never);
      });
      expect(barButton().getAttribute('data-state')).toBe('confirmed');
    }
  );

  it('stays neutral for what the window showed when the bar shows the button anew', () => {
    const store = createStore();
    store.set(userInfoAtom, { address: ACCOUNT, name: 'Viewer' });
    store.set(txListAtom, [{ ...nameRecord, done: true }] as never);
    const tree = () => (
      <Provider store={store}>
        <ThemeProvider theme={lightTheme}>
          <TaskManager getUserInfo={vi.fn(async () => {})} />
        </ThemeProvider>
      </Provider>
    );
    const first = render(tree());
    expect(barButton().getAttribute('data-state')).toBe('confirmed');
    openWindow();
    first.unmount();
    render(tree());
    expect(barButton().getAttribute('data-state')).toBe('idle');
  });

  it('shows the error colour for one the node dropped, until the window shows it', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    node.txs = {};
    renderTasks([
      {
        signature: SIG_SHARE,
        type: SENT_KIND,
        txType: 'PAYMENT',
        label: 'Payment of 5 QORT',
        done: false,
        timestamp: Date.now(),
      },
    ]);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(
        SENT_DROPPED_AFTER_MS + SENT_CHECK_INTERVAL_MS
      );
    });
    expect(barButton().getAttribute('data-state')).toBe('failed');
    expect(barButton().getAttribute('aria-label')).toBe(
      "Ongoing transactions: one didn't go through"
    );
    expect(iconColor()).toBe(rgb(lightTheme.palette.error.main));
    openWindow();
    expect(barButton().getAttribute('data-state')).toBe('idle');
  });

  it('goes by Hub’s own check once the window is closed, not by what the window last read', async () => {
    node.txs = { [SIG_NAME]: nameTx };
    const store = renderTasks([nameRecord]);
    const dialog = openWindow();
    await within(dialog).findByText('Waiting for a block');
    await closeWindow();
    expect(barButton().getAttribute('data-state')).toBe('pending');
    // Nothing reads the node with the window closed: Hub's own check calls
    // it done.
    act(() => {
      store.set(txListAtom, [{ ...nameRecord, done: true }] as never);
    });
    expect(barButton().getAttribute('data-state')).toBe('confirmed');
  });

  it('holds still when Hub’s Reduce UI Animations is on', () => {
    renderTasks([nameRecord]);
    const icon = barButton().querySelector('svg')!;
    expect(getComputedStyle(icon).animation).toMatch(/infinite/);
    document.documentElement.dataset.hubUiAnimations = 'off';
    try {
      expect(getComputedStyle(icon).animation).toBe('none');
    } finally {
      delete document.documentElement.dataset.hubUiAnimations;
    }
  });
});

describe('See in Explorer', () => {
  it('opens each transaction with a signature in the Explorer, and closes the window', async () => {
    node.txs = { [SIG_NAME]: nameTx, [SIG_GROUP]: groupTx };
    const opened: unknown[] = [];
    const listener = (event: Event) =>
      opened.push((event as CustomEvent).detail);
    subscribeToEvent('openUserLookupDrawer', listener);
    try {
      renderTasks([
        nameRecord,
        groupRecord,
        {
          type: 'joining-group',
          label: 'Joining group Third',
          done: false,
          groupId: 9,
        },
      ]);
      const dialog = openWindow();
      // Only the rows with a signature: one still on its way to the node has none.
      const buttons = within(dialog).getAllByRole('button', {
        name: 'See in Explorer',
      });
      expect(buttons).toHaveLength(2);

      const row = rowButton(dialog, 'Joined group Second').parentElement!;
      fireEvent.click(
        within(row).getByRole('button', { name: 'See in Explorer' })
      );
      expect(opened).toEqual([{ addressOrName: SIG_GROUP }]);
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    } finally {
      unsubscribeFromEvent('openUserLookupDrawer', listener);
    }
  });
});
