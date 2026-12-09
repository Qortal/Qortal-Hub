import { ThemeProvider, type Theme } from '@mui/material/styles';
import {
  act,
  cleanup,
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
import { memberGroupsAtom, txListAtom, userInfoAtom } from '../../atoms/global';
import {
  applyReticulumJoinUnreadBaseline,
  resolveReticulumMembershipJoinedAt,
} from '../Chat/reticulumJoinUnreadBaseline';
import { darkTheme } from '../../styles/theme-dark';
import { lightTheme } from '../../styles/theme-light';
import {
  CONFIRMED_SHOWN_MS,
  SENT_CHECK_INTERVAL_MS,
  SENT_DROPPED_AFTER_MS,
  TaskManager,
} from './TaskManager';
import { RING_AT_END, RING_MAX } from './txTimer';
import { SENT_KIND } from './txWindowData';
import { taskWindowOpenAtom } from './taskWindowState';
import {
  CHAIN_READ_TIMEOUT_MS,
  CHAIN_STATUS_INTERVAL_MS,
  TIP_POLL_MS,
} from './useTxChainStatus';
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

/**
 * The node: its transactions by signature, its height, and the time of its
 * last block (null: it doesn't give its blocks), one every `interval`.
 */
let node: {
  height: number;
  txs: Record<string, NodeTx>;
  tipTime: number | null;
  interval: number;
};
/** The node never answers for its blocks (until the read is given up). */
let summariesHang = false;
let fetchMock: ReturnType<typeof vi.fn>;

const txReads = (signature?: string) =>
  fetchMock.mock.calls
    .map(([url]) => String(url))
    .filter((url) =>
      url.startsWith(
        `http://node.test/transactions/signature/${signature ?? ''}`
      )
    ).length;

/**
 * From now on the node's answers to `path` wait until `answer` gives one,
 * and aren't cut short by their signal (kept in `signals`): so what Hub does
 * with an answer that comes late is seen.
 */
const holdReads = (path: string) => {
  const answerOthers = fetchMock.getMockImplementation() as (
    input: string,
    init?: RequestInit
  ) => Promise<Response>;
  let give: (body: string) => void = () => {};
  const body = new Promise<string>((resolve) => {
    give = resolve;
  });
  const signals: (AbortSignal | null | undefined)[] = [];
  fetchMock.mockImplementation(async (input: string, init?: RequestInit) => {
    if (String(input) !== `http://node.test${path}`)
      return answerOthers(input, init);
    signals.push(init?.signal);
    return new Response(await body);
  });
  return {
    signals,
    answer: (value: unknown) => give(JSON.stringify(value)),
  };
};

beforeEach(() => {
  node = { height: 2_816_751, txs: {}, tipTime: null, interval: 73_000 };
  summariesHang = false;
  fetchMock = vi.fn(async (input: string, init?: RequestInit) => {
    const path = String(input).slice('http://node.test'.length);
    if (path === '/blocks/height') return new Response(String(node.height));
    if (path.startsWith('/blocks/summaries?')) {
      if (summariesHang)
        return new Promise<Response>((_resolve, reject) =>
          init?.signal?.addEventListener('abort', () =>
            reject(new DOMException('aborted', 'AbortError'))
          )
        );
      if (node.tipTime == null) return new Response('{}', { status: 500 });
      const query = new URLSearchParams(path.split('?')[1]);
      const blocks = [];
      const end = Math.min(Number(query.get('end')), node.height + 1);
      for (let height = Number(query.get('start')); height < end; height++)
        blocks.push({
          height,
          timestamp: node.tipTime - (node.height - height) * node.interval,
        });
      return new Response(JSON.stringify(blocks));
    }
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

const renderTasks = (
  records: object[],
  theme: Theme = lightTheme,
  getUserInfo: () => Promise<void> = vi.fn(async () => {})
) => {
  const store = createStore();
  store.set(userInfoAtom, { address: ACCOUNT, name: 'Viewer' });
  store.set(txListAtom, records as never);
  render(
    <Provider store={store}>
      <ThemeProvider theme={theme}>
        <TaskManager getUserInfo={getUserInfo} />
      </ThemeProvider>
    </Provider>
  );
  return store;
};

/** The window, opened with its button. */
const openWindow = () => {
  if (!screen.queryByRole('dialog'))
    fireEvent.click(
      screen.getByRole('button', { name: /^(Ongoing transactions|Dropped$)/ })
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
  screen.getByRole('button', { name: /^(Ongoing transactions|Dropped$)/ });

/** What the bar's button's icon shows. */
const iconState = () =>
  barButton()
    .querySelector('[data-testid="TxStateIcon"]')
    ?.getAttribute('data-state');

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
  it('reads each round while the window is open, a confirmed transaction once, and closed only on a new block', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    node.txs = { [SIG_NAME]: nameTx, [SIG_GROUP]: groupTx };
    renderTasks([nameRecord, groupRecord]);
    // Read as soon as one is on its way; opening the window just after
    // doesn't read them again.
    await act(async () => {});
    expect(txReads(SIG_NAME)).toBe(1);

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
    // A new block: the one on its way is read, once.
    node.height += 1;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(TIP_POLL_MS * 3);
    });
    expect(txReads(SIG_NAME)).toBe(3);
    expect(txReads(SIG_GROUP)).toBe(1);

    // Opened again a while later: read again, the one in a block still not.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(CHAIN_STATUS_INTERVAL_MS);
    });
    openWindow();
    await act(async () => {});
    expect(txReads(SIG_NAME)).toBe(4);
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

  it('sees the block on the next round when a read the node doesn’t answer is dropped', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    node.txs = { [SIG_GROUP]: { ...groupTx, blockHeight: undefined } };
    renderTasks([{ ...groupRecord, done: false }]);
    const dialog = openWindow();
    await within(dialog).findByText('Waiting for a block');

    // A read the node never answers, then it lands in a block.
    node.txs[SIG_GROUP] = 'hang';
    await act(async () => {
      await vi.advanceTimersByTimeAsync(CHAIN_STATUS_INTERVAL_MS);
    });
    node.txs[SIG_GROUP] = { ...groupTx, blockHeight: node.height };
    await act(async () => {
      await vi.advanceTimersByTimeAsync(
        CHAIN_READ_TIMEOUT_MS + CHAIN_STATUS_INTERVAL_MS
      );
    });
    expect(
      within(dialog).getByText('In block 2,816,751 · 1 confirmation')
    ).toBeTruthy();
    expect(iconState()).not.toBe('pending');
  });

  it('says it couldn’t read one the node doesn’t answer, and Try again asks again', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    node.txs = { [SIG_GROUP]: 'hang' };
    renderTasks([{ ...groupRecord, done: false }]);
    const dialog = openWindow();
    expect(within(dialog).getByText('Checking with the node…')).toBeTruthy();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(CHAIN_READ_TIMEOUT_MS);
    });
    expect(
      within(dialog).getByText("Couldn't read it from the node")
    ).toBeTruthy();

    node.txs[SIG_GROUP] = groupTx;
    fireEvent.click(rowButton(dialog, 'Joining group Second'));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Try again' }));
    expect(
      await within(dialog).findAllByText('In block 2,816,749 · 3 confirmations')
    ).toHaveLength(2);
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

  it('keeps nothing of a read that closing the window stopped, also past the read’s time limit', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    node.txs = { [SIG_NAME]: 'hang' };
    // Done, as Hub's own check says: with the window closed, it isn't read.
    renderTasks([{ ...nameRecord, done: true }]);
    let dialog = openWindow();
    expect(within(dialog).getByText('Checking with the node…')).toBeTruthy();
    await closeWindow();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(CHAIN_READ_TIMEOUT_MS);
    });

    // Read again at once, with no failure said for the read cut short.
    dialog = openWindow();
    await act(async () => {});
    expect(txReads(SIG_NAME)).toBe(2);
    expect(within(dialog).getByText('Checking with the node…')).toBeTruthy();
    expect(
      within(dialog).queryByText("Couldn't read it from the node")
    ).toBeNull();
  });

  it('reads at once on opening again a few seconds after closing, when it kept nothing', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    node.txs = { [SIG_NAME]: 'fail' };
    renderTasks([{ ...nameRecord, done: true }]);
    let dialog = openWindow();
    await within(dialog).findByText("Couldn't read it from the node");
    await closeWindow();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    dialog = openWindow();
    await act(async () => {});
    expect(txReads(SIG_NAME)).toBe(2);
    expect(
      within(dialog).getByText("Couldn't read it from the node")
    ).toBeTruthy();
  });

  it('keeps counting confirmations while the node doesn’t answer for its blocks', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    summariesHang = true;
    node.txs = { [SIG_GROUP]: groupTx };
    renderTasks([groupRecord]);
    const dialog = openWindow();
    await within(dialog).findByText('In block 2,816,749 · 3 confirmations');
    node.height += 2;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(TIP_POLL_MS * 3);
    });
    expect(
      within(dialog).getByText('In block 2,816,749 · 5 confirmations')
    ).toBeTruthy();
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
    expect(iconState()).not.toBe('pending');

    await closeWindow();
    expect(iconState()).not.toBe('pending');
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
    expect(iconState()).toBe('pending');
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
    // The slow one isn't asked again on the next round while it is under
    // way (it is dropped after CHAIN_READ_TIMEOUT_MS).
    const slowReads = txReads(SIG_GROUP);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(CHAIN_STATUS_INTERVAL_MS);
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
        .getByRole('button', { name: /^(Ongoing transactions|Dropped$)/ })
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

describe('the signed-in account', () => {
  const updateTx = {
    type: 'UPDATE_GROUP',
    signature: SIG_GROUP,
    timestamp: SENT,
    groupId: 7,
    blockHeight: 2_816_700,
  };
  /** A group update on its way: only TaskManager's own check marks it done. */
  const updateRecord = () => ({
    signature: SIG_GROUP,
    type: 'updated-group',
    label: 'Updating group Second',
    labelDone: 'Updated group Second',
    done: false,
    timestamp: SENT,
  });
  const pass = (ms: number) =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  const doneOf = (store: ReturnType<typeof createStore>, signature: string) =>
    (store.get(txListAtom) as { signature?: string; done: boolean }[]).find(
      (record) => record?.signature === signature
    )?.done;
  const groupReads = () =>
    fetchMock.mock.calls.filter(([url]) =>
      String(url).startsWith('http://node.test/groups/member/')
    ).length;
  /** From now on the node lists `address` in group 7. */
  const nodeListsInGroup = (address: string) => {
    const answer = fetchMock.getMockImplementation() as (
      input: string,
      init?: RequestInit
    ) => Promise<Response>;
    fetchMock.mockImplementation(async (input: string, init?: RequestInit) =>
      String(input) === `http://node.test/groups/member/${address}`
        ? new Response(JSON.stringify([{ groupId: 7, groupName: 'Second' }]))
        : answer(input, init)
    );
  };
  /**
   * Mounted signed in before the account's details came, as at sign-in and
   * on a restart, and a task started then.
   */
  const renderBeforeDetails = (records: object[]) => {
    const store = createStore();
    store.set(userInfoAtom, null);
    render(
      <Provider store={store}>
        <ThemeProvider theme={lightTheme}>
          <TaskManager getUserInfo={vi.fn(async () => {})} />
        </ThemeProvider>
      </Provider>
    );
    act(() => {
      store.set(txListAtom, records as never);
    });
    return store;
  };
  /** The account's details come: Hub's 'userInfo' answer. */
  const detailsCome = (store: ReturnType<typeof createStore>) =>
    act(() => {
      store.set(userInfoAtom, { address: ACCOUNT, name: 'Viewer' });
    });

  it('still marks a group update done when the account’s details come after it started', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    node.txs = { [SIG_GROUP]: updateTx };
    const store = renderBeforeDetails([updateRecord()]);
    await pass(0);
    detailsCome(store);
    // TaskManager's own check: once a minute, then a minute's wait.
    await pass(125_000);
    expect(doneOf(store, SIG_GROUP)).toBe(true);
  });

  it('still refreshes the reward share list when the account’s details come after it was sent', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    node.txs = {
      [SIG_SHARE]: {
        type: 'REWARD_SHARE',
        signature: SIG_SHARE,
        timestamp: SENT,
        creatorAddress: ACCOUNT,
        blockHeight: 2_816_700,
      },
    };
    const refreshed = vi.fn<(event: Event) => void>();
    subscribeToEvent('refresh-rewardshare-list', refreshed);
    try {
      const store = renderBeforeDetails([
        {
          signature: SIG_SHARE,
          type: 'add-rewardShare',
          label: 'Adding a reward share',
          labelDone: 'Reward share added',
          done: false,
          timestamp: SENT,
        },
      ]);
      await pass(0);
      detailsCome(store);
      await pass(125_000);
      // Minting reads its reward shares again.
      expect(refreshed).toHaveBeenCalledTimes(1);
      expect(doneOf(store, SIG_SHARE)).toBe(true);
    } finally {
      unsubscribeFromEvent('refresh-rewardshare-list', refreshed);
    }
  });

  it('stops checking a join once another account signs in, and adds none of its groups there', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    // A join on its way: Hub asks the node for the account's groups.
    const store = renderTasks([{ ...groupRecord, done: false }]);
    await act(async () => {});
    const reads = groupReads();
    expect(reads).toBeGreaterThan(0);

    // Another account: App's sign-out empties the task list with it.
    act(() => {
      store.set(userInfoAtom, { address: MINTER, name: 'Other' });
      store.set(txListAtom, [] as never);
    });
    // The first account's join lands meanwhile.
    nodeListsInGroup(ACCOUNT);
    await pass(10_000);
    expect(groupReads()).toBe(reads);
    expect(store.get(memberGroupsAtom)).toEqual([]);
  });

  it('checks a group update again when it is listed again for its account, after another account', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    node.txs = { [SIG_GROUP]: updateTx };
    const update = updateRecord();
    const store = renderTasks([update]);
    await pass(0);
    act(() => {
      store.set(userInfoAtom, { address: MINTER, name: 'Other' });
      store.set(txListAtom, [] as never);
    });
    // The first account again, with its update listed again.
    act(() => {
      store.set(userInfoAtom, { address: ACCOUNT, name: 'Viewer' });
      store.set(txListAtom, [update] as never);
    });
    await pass(125_000);
    expect(doneOf(store, SIG_GROUP)).toBe(true);
  });

  it('confirms a join when it is listed again for its account, after another account', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const join = { ...groupRecord, done: false };
    const store = renderTasks([join]);
    await pass(0);
    act(() => {
      store.set(userInfoAtom, { address: MINTER, name: 'Other' });
      store.set(txListAtom, [] as never);
    });
    // The first account again, with its join listed again.
    act(() => {
      store.set(userInfoAtom, { address: ACCOUNT, name: 'Viewer' });
      store.set(txListAtom, [join] as never);
    });
    nodeListsInGroup(ACCOUNT);
    await pass(10_000);
    expect(doneOf(store, SIG_GROUP)).toBe(true);
    expect(store.get(memberGroupsAtom)).toEqual([
      { groupId: 7, groupName: 'Second' },
    ]);
  });

  /** Another account: App's sign-out empties the task list with it. */
  const otherAccount = (store: ReturnType<typeof createStore>) =>
    act(() => {
      store.set(userInfoAtom, { address: MINTER, name: 'Other' });
      store.set(txListAtom, [] as never);
    });

  it('adds nothing of a join to the next account’s groups when the node answers its check after the account changed', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const reads = holdReads(`/groups/member/${ACCOUNT}`);
    const store = renderTasks([{ ...groupRecord, done: false }]);
    await pass(0);
    // The check waits for the node when another account signs in, with a
    // group of its own.
    expect(reads.signals).toHaveLength(1);
    otherAccount(store);
    const otherGroups = [{ groupId: 9, groupName: 'Third' }];
    act(() => {
      store.set(memberGroupsAtom, otherGroups as never);
    });
    // The read is cut short, and an answer that comes anyway is dropped.
    expect(reads.signals[0]?.aborted).toBe(true);
    reads.answer([{ groupId: 7, groupName: 'Second' }]);
    await pass(10_000);
    expect(store.get(memberGroupsAtom)).toEqual(otherGroups);
  });

  it('adds nothing of a join to the groups when the node answers its check after signing out', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const reads = holdReads(`/groups/member/${ACCOUNT}`);
    const store = renderTasks([{ ...groupRecord, done: false }]);
    await pass(0);
    expect(reads.signals).toHaveLength(1);
    // Signing out takes the nav bar, and the window with it.
    cleanup();
    expect(reads.signals[0]?.aborted).toBe(true);
    reads.answer([{ groupId: 7, groupName: 'Second' }]);
    await pass(10_000);
    expect(store.get(memberGroupsAtom)).toEqual([]);
  });

  it('finishes nothing of a check waiting out its minute when the account changes', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    node.txs = {
      [SIG_SHARE]: {
        type: 'REWARD_SHARE',
        signature: SIG_SHARE,
        timestamp: SENT,
        creatorAddress: ACCOUNT,
        blockHeight: 2_816_700,
      },
    };
    const refreshed = vi.fn<(event: Event) => void>();
    subscribeToEvent('refresh-rewardshare-list', refreshed);
    try {
      const store = renderTasks([
        {
          signature: SIG_SHARE,
          type: 'add-rewardShare',
          label: 'Adding a reward share',
          labelDone: 'Reward share added',
          done: false,
          timestamp: SENT,
        },
      ]);
      // Found at the first check, a minute in, then a minute's wait.
      await pass(90_000);
      otherAccount(store);
      // Nothing of the last account's checks is left to run.
      await pass(0);
      expect(vi.getTimerCount()).toBe(0);
      await pass(125_000);
      expect(refreshed).not.toHaveBeenCalled();
    } finally {
      unsubscribeFromEvent('refresh-rewardshare-list', refreshed);
    }
  });

  const shareRecord = () => ({
    signature: SIG_SHARE,
    type: 'add-rewardShare',
    label: 'Adding a reward share',
    labelDone: 'Reward share added',
    done: false,
    timestamp: SENT,
  });

  it('cuts a sent transaction’s check short when the account changes', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const reads = holdReads(`/transactions/signature/${SIG_SHARE}`);
    const store = renderTasks([shareRecord()]);
    await pass(59_000);
    const before = reads.signals.length;
    // The first check, a minute in, waits for the node.
    await pass(2_000);
    const check = reads.signals.slice(before);
    expect(check).toHaveLength(1);
    otherAccount(store);
    expect(check[0]?.aborted).toBe(true);
  });

  it('logs nothing of the reads it cuts short when the account changes', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    node.txs = { [SIG_NAME]: nameTx };
    // These reads end as a browser's do once their signal is aborted.
    const held = [
      `/transactions/signature/${SIG_SHARE}`,
      `/names/primary/${ACCOUNT}`,
    ];
    const answerOthers = fetchMock.getMockImplementation() as (
      input: string,
      init?: RequestInit
    ) => Promise<Response>;
    fetchMock.mockImplementation((input: string, init?: RequestInit) => {
      if (!held.includes(String(input).slice('http://node.test'.length)))
        return answerOthers(input, init);
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () =>
          reject(new DOMException('The read was cut short', 'AbortError'))
        );
      });
    });
    const logged = vi.spyOn(console, 'log').mockImplementation(() => {});
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const store = renderTasks([
        { ...nameRecord, creatorAddress: ACCOUNT },
        shareRecord(),
      ]);
      // A minute in, the share's check waits for the node; a minute after
      // the registration was found, so does the look for its name.
      await pass(122_000);
      otherAccount(store);
      await pass(0);
      const aborts = [...logged.mock.calls, ...errors.mock.calls]
        .flat()
        .filter((value) => (value as Error | null)?.name === 'AbortError');
      expect(aborts).toEqual([]);
    } finally {
      logged.mockRestore();
      errors.mockRestore();
    }
  });

  describe('a name registration', () => {
    // A new one each time: Hub's check marks the record itself done.
    const registration = () => ({ ...nameRecord, creatorAddress: ACCOUNT });
    const nameLooks = () =>
      fetchMock.mock.calls.filter(([url]) =>
        String(url).startsWith('http://node.test/names/primary/')
      ).length;

    it('stops looking for the name when the account changes', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      node.txs = { [SIG_NAME]: nameTx };
      const store = renderTasks([registration()]);
      // Found at the first check, a minute in; after a minute's wait the
      // name is looked for every 5 s.
      await pass(122_000);
      expect(nameLooks()).toBe(1);
      otherAccount(store);
      await pass(0);
      expect(vi.getTimerCount()).toBe(0);
      await pass(60_000);
      expect(nameLooks()).toBe(1);
    });

    it('doesn’t read the account’s details again for a name found after the account changed', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      node.txs = { [SIG_NAME]: nameTx };
      const reads = holdReads(`/names/primary/${ACCOUNT}`);
      const getUserInfo = vi.fn(async () => {});
      const store = renderTasks([registration()], lightTheme, getUserInfo);
      await pass(122_000);
      // The first look waits for the node when another account signs in.
      expect(reads.signals).toHaveLength(1);
      otherAccount(store);
      // The look is cut short, and an answer that comes anyway is dropped.
      expect(reads.signals[0]?.aborted).toBe(true);
      reads.answer({ name: 'Publisher' });
      await pass(10_000);
      expect(getUserInfo).not.toHaveBeenCalled();
    });
  });

  it('applies a joined group’s read baseline no more once the account changes', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const baseline = vi.mocked(applyReticulumJoinUnreadBaseline);
    baseline.mockClear();
    vi.mocked(resolveReticulumMembershipJoinedAt).mockResolvedValueOnce(SENT);
    nodeListsInGroup(ACCOUNT);
    const store = renderTasks([{ ...groupRecord, done: false }]);
    // Confirmed at once: applied then, and again 1.5, 4 and 10 s later.
    await pass(2_000);
    expect(baseline).toHaveBeenCalledTimes(2);
    otherAccount(store);
    await pass(0);
    expect(vi.getTimerCount()).toBe(0);
    await pass(10_000);
    expect(baseline).toHaveBeenCalledTimes(2);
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

  it('is checked no more once another account signs in, which sees nothing of it', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    node.txs = { [SIG_SHARE]: paymentTx };
    const store = renderTasks([sent()]);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SENT_CHECK_INTERVAL_MS);
    });
    // Read for the bar's button, then checked.
    const reads = txReads(SIG_SHARE);
    expect(reads).toBe(2);

    // Another account: App's sign-out empties the task list with it.
    act(() => {
      store.set(userInfoAtom, { address: MINTER, name: 'Other' });
      store.set(txListAtom, [] as never);
    });
    // The first account's send reaches its block meanwhile.
    node.txs[SIG_SHARE] = { ...paymentTx, blockHeight: 2_816_751 };
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SENT_CHECK_INTERVAL_MS * 3);
    });
    expect(txReads(SIG_SHARE)).toBe(reads);
    expect(store.get(txListAtom)).toEqual([]);
    expect(barButton().getAttribute('data-state')).toBe('idle');
    expect(within(openWindow()).getByText('No transactions yet')).toBeTruthy();
  });

  it('cuts a check under way short when another account signs in, and writes nothing of its answer there', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    node.txs = { [SIG_SHARE]: paymentTx };
    const store = renderTasks([sent()]);
    // Read for the bar's button; the check 20 s in waits for the node.
    await act(async () => {});
    const reads = holdReads(`/transactions/signature/${SIG_SHARE}`);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SENT_CHECK_INTERVAL_MS);
    });
    expect(reads.signals).toHaveLength(1);

    act(() => {
      store.set(userInfoAtom, { address: MINTER, name: 'Other' });
      store.set(txListAtom, [] as never);
    });
    expect(reads.signals[0]?.aborted).toBe(true);
    const written = vi.fn();
    const stopListening = store.sub(txListAtom, written);
    reads.answer({ ...paymentTx, blockHeight: 2_816_751 });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SENT_CHECK_INTERVAL_MS);
    });
    stopListening();
    expect(written).not.toHaveBeenCalled();
  });

  it('is checked again after a check the node doesn’t answer', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    node.txs = { [SIG_SHARE]: 'hang' };
    const store = renderTasks([sent()]);
    // The first check never gets an answer.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SENT_CHECK_INTERVAL_MS);
    });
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
    expect(iconState()).toBe('failed');
    expect(
      barButton().querySelector('.tx-check')?.getAttribute('stroke-dashoffset')
    ).toBe('1');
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

      // The window shows it: neutral at once.
      openWindow();
      expect(barButton().getAttribute('data-state')).toBe('idle');
      await closeWindow();
      expect(barButton().getAttribute('data-state')).toBe('idle');
      expect(iconColor()).not.toBe(rgb(theme.palette.success.main));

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
    expect(barButton().getAttribute('aria-label')).toBe('Dropped');
    expect(iconColor()).toBe(rgb(lightTheme.palette.error.main));
    // Not just for a few seconds, as green is.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(CONFIRMED_SHOWN_MS * 2);
    });
    expect(barButton().getAttribute('data-state')).toBe('failed');
    openWindow();
    expect(barButton().getAttribute('data-state')).toBe('idle');
  });

  it('goes by the chain with the window closed too: on its way until it is in a block, whatever Hub’s own check says', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    node.txs = { [SIG_NAME]: nameTx };
    const store = renderTasks([nameRecord]);
    await act(async () => {});
    expect(barButton().getAttribute('data-state')).toBe('pending');
    // Hub's own check calls it done while it still waits for a block: read
    // again at once, and still on its way.
    act(() => {
      store.set(txListAtom, [{ ...nameRecord, done: true }] as never);
    });
    await act(async () => {});
    expect(barButton().getAttribute('data-state')).toBe('pending');
    // In the next block: done, with the window never opened.
    node.txs[SIG_NAME] = { ...nameTx, blockHeight: node.height + 1 };
    node.height += 1;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(TIP_POLL_MS);
    });
    expect(barButton().getAttribute('data-state')).toBe('confirmed');
  });

  it('goes by Hub’s own check when the node can’t be read', async () => {
    node.txs = { [SIG_NAME]: 'fail' };
    const store = renderTasks([nameRecord]);
    await act(async () => {});
    expect(barButton().getAttribute('data-state')).toBe('pending');
    act(() => {
      store.set(txListAtom, [{ ...nameRecord, done: true }] as never);
    });
    await act(async () => {});
    expect(barButton().getAttribute('data-state')).toBe('confirmed');
  });

  it('holds still when Hub’s Reduce UI Animations is on', () => {
    // No time to go by: the ring turns.
    renderTasks([nameRecord]);
    const turning = barButton().querySelector('.tx-turn')!;
    const arc = barButton().querySelector('.tx-arc')!;
    expect(getComputedStyle(turning).animation).toMatch(/infinite/);
    expect(getComputedStyle(arc).transition).toMatch(/stroke-dashoffset/);
    document.documentElement.dataset.hubUiAnimations = 'off';
    try {
      expect(getComputedStyle(turning).animation).toMatch(/^none/);
      expect(getComputedStyle(arc).transition).toMatch(/^none/);
    } finally {
      delete document.documentElement.dataset.hubUiAnimations;
    }
  });
});

describe('the timer', () => {
  /** Sent now, as Hub lists it. */
  const sentNow = (record: object) => ({ ...record, timestamp: Date.now() });
  const shareRecord = {
    signature: SIG_SHARE,
    type: 'add-rewardShare',
    label: 'Adding a reward share',
    labelDone: 'Reward share added',
    done: false,
  };
  const shareTx = {
    type: 'REWARD_SHARE',
    signature: SIG_SHARE,
    fee: '0.01000000',
    creatorAddress: ACCOUNT,
  };
  const progressOf = () =>
    Number(
      barButton()
        .querySelector('[data-testid="TxStateIcon"]')
        ?.getAttribute('data-progress')
    );
  const label = () => barButton().getAttribute('aria-label');
  const pass = (ms: number) =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });

  it('fills towards the block it should be in, goes green when it is in it, and neutral a few seconds later', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const start = Date.now();
    // The last block came 10 s ago: the next is due in 63 s, seen about 2 s
    // later.
    node.tipTime = start - 10_000;
    node.txs = { [SIG_NAME]: nameTx };
    renderTasks([sentNow(nameRecord)]);
    await pass(0);
    expect(label()).toBe(
      'Ongoing transactions: on their way, in a block in about 65 sec'
    );
    expect(progressOf()).toBeCloseTo(0, 1);

    await pass(32_500);
    expect(progressOf()).toBeCloseTo(RING_AT_END / 2, 1);
    expect(label()).toBe(
      'Ongoing transactions: on their way, in a block in about 35 sec'
    );

    // The block comes, with it.
    await pass(30_500);
    node.height += 1;
    node.tipTime = start + 63_000;
    node.txs[SIG_NAME] = { ...nameTx, blockHeight: node.height };
    await pass(TIP_POLL_MS);
    expect(iconState()).toBe('confirmed');
    expect(
      barButton().querySelector('.tx-arc')?.getAttribute('stroke-dashoffset')
    ).toBe('0');
    expect(label()).toBe('Ongoing transactions: all confirmed');

    // Green for a few seconds, the window never opened, then neutral.
    await pass(CONFIRMED_SHOWN_MS - 500);
    expect(iconState()).toBe('confirmed');
    await pass(1_000);
    expect(iconState()).toBe('idle');
    expect(label()).toBe('Ongoing transactions');
  });

  it('expects the block after the next when it came too close to it', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    // The next block is due in 13 s: too soon to be in it.
    node.tipTime = Date.now() - 60_000;
    node.txs = { [SIG_NAME]: nameTx };
    renderTasks([sentNow(nameRecord)]);
    await pass(0);
    expect(label()).toBe(
      'Ongoing transactions: on their way, in a block in about 90 sec'
    );
  });

  it('waits near full when its block comes without it, never running back', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const start = Date.now();
    node.tipTime = start - 10_000;
    node.txs = { [SIG_NAME]: nameTx };
    renderTasks([sentNow(nameRecord)]);
    await pass(0);
    await pass(62_000);
    const before = progressOf();
    // Its block comes without it.
    node.height += 1;
    node.tipTime = start + 63_000;
    await pass(4_000);
    expect(iconState()).toBe('pending');
    expect(progressOf()).toBeGreaterThanOrEqual(before);
    expect(progressOf()).toBeGreaterThanOrEqual(RING_AT_END - 0.01);
    expect(label()).toBe(
      'Ongoing transactions: on their way, in a block any moment now'
    );
    const late = progressOf();
    await pass(30_000);
    expect(progressOf()).toBeGreaterThan(late);
    expect(progressOf()).toBeLessThan(RING_MAX);
  });

  it('starts from when it was sent, when Hub lists it a little later', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const start = Date.now();
    // The next block is due in 20 s. Sent 30 s ago, it is in time for it.
    node.tipTime = start - 53_000;
    node.txs = { [SIG_NAME]: nameTx };
    renderTasks([{ ...nameRecord, timestamp: start - 30_000 }]);
    await pass(0);
    expect(label()).toBe(
      'Ongoing transactions: on their way, in a block in about 25 sec'
    );
    expect(progressOf()).toBeCloseTo((RING_AT_END * 30) / 52, 1);
  });

  it('times a QDN publish from when Hub lists it, not from its own time', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const start = Date.now();
    node.tipTime = start - 53_000;
    node.txs = { [SIG_SHARE]: { ...shareTx, type: 'ARBITRARY' } };
    // Its own time is from before its proof of work and upload.
    renderTasks([
      {
        signature: SIG_SHARE,
        type: SENT_KIND,
        txType: 'ARBITRARY',
        label: 'QDN publish: VIDEO',
        done: false,
        timestamp: start - 30_000,
      },
    ]);
    await pass(0);
    // Listed 20 s before the next block: too late for it.
    expect(label()).toBe(
      'Ongoing transactions: on their way, in a block in about 95 sec'
    );
    expect(progressOf()).toBeCloseTo(0, 1);
  });

  it('times the next one from the chain as it is then, not as it was before', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    node.tipTime = Date.now() - 10_000;
    node.txs = { [SIG_NAME]: nameTx, [SIG_SHARE]: shareTx };
    const store = renderTasks([sentNow(nameRecord)]);
    await pass(0);
    node.height += 1;
    node.tipTime = Date.now();
    node.txs[SIG_NAME] = { ...nameTx, blockHeight: node.height };
    await pass(TIP_POLL_MS);
    act(() => {
      store.set(txListAtom, [{ ...nameRecord, done: true }] as never);
    });
    await pass(CONFIRMED_SHOWN_MS + 1_000);
    expect(iconState()).toBe('idle');

    // An hour later, nothing read meanwhile; the chain went at 70 s a block.
    vi.setSystemTime(Date.now() + 3_600_000);
    node.interval = 70_000;
    node.height += Math.floor(3_600_000 / 70_000);
    node.tipTime = Date.now() - 20_000;
    act(() => {
      store.set(txListAtom, [
        sentNow(shareRecord),
        { ...nameRecord, done: true },
      ] as never);
    });
    await pass(0);
    await pass(100);
    // The next block is due in 50 s.
    expect(label()).toBe(
      'Ongoing transactions: on their way, in a block in about 55 sec'
    );
  });

  it('doesn’t run back when the first of two lands in its block', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const start = Date.now();
    node.tipTime = start - 10_000;
    node.txs = { [SIG_NAME]: nameTx, [SIG_SHARE]: shareTx };
    const store = renderTasks([sentNow(nameRecord)]);
    await pass(0);
    await pass(40_000);
    // A second one, too late for the next block.
    act(() => {
      store.set(txListAtom, [sentNow(shareRecord), nameRecord] as never);
    });
    await pass(22_000);
    const before = progressOf();
    expect(before).toBeGreaterThan(0.3);

    node.height += 1;
    node.tipTime = start + 63_000;
    node.txs[SIG_NAME] = { ...nameTx, blockHeight: node.height };
    await pass(TIP_POLL_MS);
    expect(iconState()).toBe('pending');
    expect(progressOf()).toBeGreaterThanOrEqual(before);
  });

  it('promises no block for one the node doesn’t know, nor while one is still being sent', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    node.tipTime = Date.now() - 10_000;
    node.txs = {};
    const store = renderTasks([sentNow(nameRecord)]);
    await pass(0);
    const dialog = openWindow();
    await within(dialog).findByText("The node doesn't know this transaction");
    await closeWindow();
    await pass(10 * 60_000);
    expect(iconState()).toBe('pending');
    expect(label()).toBe('Ongoing transactions: on their way');
    expect(progressOf()).toBe(0);
    expect(
      barButton()
        .querySelector('[data-testid="TxStateIcon"]')
        ?.getAttribute('data-progress')
    ).toBe('');

    // Still on its way to the node: no signature yet.
    act(() => {
      store.set(txListAtom, [
        {
          type: 'joining-group',
          label: 'Joining group Second',
          done: false,
          groupId: 7,
        },
      ] as never);
    });
    await pass(0);
    expect(label()).toBe('Ongoing transactions: on their way');
  });

  it('says the time to the next block when this PC’s clock is behind the chain’s', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    // The chain's clock is 5 min ahead; its last block came 10 s ago by it,
    // so the next is due in 63 s. Before Hub has seen a block arrive, the
    // time is off by at most how old the last block was.
    node.tipTime = Date.now() + 300_000 - 10_000;
    node.txs = { [SIG_NAME]: nameTx };
    renderTasks([sentNow(nameRecord)]);
    await pass(0);
    expect(label()).toBe(
      'Ongoing transactions: on their way, in a block in about 75 sec'
    );
  });

  it('turns, with no time said, while the node doesn’t give its blocks', async () => {
    node.txs = { [SIG_NAME]: nameTx };
    renderTasks([nameRecord]);
    await act(async () => {});
    expect(iconState()).toBe('pending');
    expect(
      barButton()
        .querySelector('[data-testid="TxStateIcon"]')
        ?.getAttribute('data-progress')
    ).toBe('');
    expect(label()).toBe('Ongoing transactions: on their way');
  });

  it('starts the few seconds again for one done after another went on its way', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const nextTask = {
      signature: SIG_SHARE,
      type: 'add-rewardShare',
      label: 'Adding a reward share',
      labelDone: 'Reward share added',
      done: false,
      timestamp: SENT,
    };
    const store = renderTasks([nameRecord]);
    act(() => {
      store.set(txListAtom, [{ ...nameRecord, done: true }] as never);
    });
    expect(iconState()).toBe('confirmed');
    await pass(3_000);
    act(() => {
      store.set(txListAtom, [nextTask, { ...nameRecord, done: true }] as never);
    });
    expect(iconState()).toBe('pending');
    await pass(1_000);
    act(() => {
      store.set(txListAtom, [
        { ...nextTask, done: true },
        { ...nameRecord, done: true },
      ] as never);
    });
    expect(iconState()).toBe('confirmed');
    // Five seconds from the first, but only one from the second.
    await pass(1_500);
    expect(iconState()).toBe('confirmed');
    await pass(CONFIRMED_SHOWN_MS);
    expect(iconState()).toBe('idle');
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
