import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  barStateOf,
  detailRowsOf,
  familyOf,
  readHeight,
  readTransaction,
  recordKey,
  sectionsOf,
  settledKeys,
  shortAddress,
  shortSignature,
  signatureOf,
  statusOf,
  type ChainRead,
  type TaskRecord,
} from './txWindowData';

const SIG = '2'.repeat(88);
const ADDRESS = `Q${'P'.repeat(33)}`;

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('signatureOf', () => {
  it('takes a well-formed signature only', () => {
    expect(signatureOf({ signature: SIG })).toBe(SIG);
    expect(signatureOf({ signature: 'short' })).toBeNull();
    expect(signatureOf({ signature: `${SIG.slice(1)}0` })).toBeNull();
    expect(signatureOf({ signature: `../${SIG}` })).toBeNull();
    expect(signatureOf({})).toBeNull();
    expect(signatureOf(null)).toBeNull();
  });
});

describe('recordKey', () => {
  it('keys by signature, else by kind and group, as the list did', () => {
    expect(recordKey({ signature: SIG, type: 'register-name' })).toBe(SIG);
    expect(recordKey({ type: 'joining-group', groupId: 7 })).toBe(
      'joining-group-7'
    );
  });
});

describe('familyOf', () => {
  it("reads Hub's kind first, then Core's type", () => {
    expect(familyOf({ type: 'joined-group' })).toBe('groups');
    expect(familyOf({ type: 'join-request-accept' })).toBe('groups');
    expect(familyOf({ type: 'register-name' })).toBe('names');
    expect(familyOf({ type: 'remove-rewardShare' })).toBe('minting');
    expect(familyOf({ type: 'created-common-secret' })).toBe('keys');
    expect(familyOf({ type: 'something-else' }, { type: 'JOIN_GROUP' })).toBe(
      'groups'
    );
    expect(familyOf({ type: 'something-else' }, { type: 'PAYMENT' })).toBe(
      'payments'
    );
    expect(familyOf({ type: 'something-else' }, { type: 'MESSAGE' })).toBe(
      'other'
    );
    // A send Hub only knows by Core's type, before Core's copy is read.
    expect(familyOf({ type: 'sent-transaction', txType: 'ARBITRARY' })).toBe(
      'qdn'
    );
  });
});

describe('statusOf', () => {
  const record = { signature: SIG };

  it('says a record without a signature is still being sent', () => {
    expect(statusOf({ type: 'joining-group' }, undefined, 100)).toEqual({
      kind: 'sending',
    });
  });

  it('keeps checking, a failed read and an unknown transaction apart', () => {
    expect(statusOf(record, undefined, 100)).toEqual({ kind: 'checking' });
    expect(statusOf(record, { state: 'failed' }, 100)).toEqual({
      kind: 'failed',
    });
    expect(statusOf(record, { state: 'unknown' }, 100)).toEqual({
      kind: 'unknown',
    });
  });

  it('keeps a send Hub found dropped as dropped, unless the node has it', () => {
    const dropped = { signature: SIG, dropped: true, done: true };
    expect(statusOf(dropped, undefined, 100)).toEqual({ kind: 'dropped' });
    expect(statusOf(dropped, { state: 'unknown' }, 100)).toEqual({
      kind: 'dropped',
    });
    expect(statusOf(dropped, { state: 'failed' }, 100)).toEqual({
      kind: 'dropped',
    });
    expect(
      statusOf(dropped, { state: 'found', tx: { signature: SIG } }, 100)
    ).toEqual({ kind: 'waiting' });
  });

  it('waits while the transaction has no block', () => {
    expect(
      statusOf(record, { state: 'found', tx: { signature: SIG } }, 100)
    ).toEqual({ kind: 'waiting' });
  });

  it('counts the block itself as the first confirmation', () => {
    const read = {
      state: 'found' as const,
      tx: { signature: SIG, blockHeight: 98 },
    };
    expect(statusOf(record, read, 100)).toEqual({
      kind: 'confirmed',
      blockHeight: 98,
      confirmations: 3,
    });
    expect(statusOf(record, read, 98)).toMatchObject({ confirmations: 1 });
  });

  it('gives no confirmations when the height is unknown or older', () => {
    const read = {
      state: 'found' as const,
      tx: { signature: SIG, blockHeight: 98 },
    };
    expect(statusOf(record, read, null)).toMatchObject({
      confirmations: null,
    });
    expect(statusOf(record, read, 97)).toMatchObject({ confirmations: null });
  });
});

describe('detailRowsOf', () => {
  it('lists a name registration from Core’s copy', () => {
    const rows = detailRowsOf(
      { signature: SIG, type: 'register-name' },
      {
        type: 'REGISTER_NAME',
        signature: SIG,
        name: 'Publisher',
        fee: '1.25000000',
        timestamp: 1_700_000_000_000,
      }
    );
    expect(rows).toEqual([
      { id: 'type', coreType: 'REGISTER_NAME' },
      { id: 'name', name: 'Publisher' },
      { id: 'fee', fee: 1.25 },
      { id: 'sent', timestamp: 1_700_000_000_000 },
    ]);
  });

  it('shows a reward share’s share, and none for a removal', () => {
    const add = detailRowsOf(
      { signature: SIG },
      {
        type: 'REWARD_SHARE',
        recipient: ADDRESS,
        sharePercent: '0.00',
        fee: '0.01',
      }
    );
    expect(add).toContainEqual({ id: 'share', percent: 0 });
    expect(add).toContainEqual({ id: 'recipient', address: ADDRESS });

    const removal = detailRowsOf(
      { signature: SIG },
      { type: 'REWARD_SHARE', recipient: ADDRESS, sharePercent: '-1' }
    );
    expect(removal.map((row) => row.id)).not.toContain('share');
  });

  it('shows an amount with its asset, QORT being asset 0', () => {
    expect(
      detailRowsOf({ signature: SIG }, { type: 'PAYMENT', amount: '2.5' })
    ).toContainEqual({ id: 'amount', amount: 2.5, assetId: 0 });
    expect(
      detailRowsOf(
        { signature: SIG },
        { type: 'TRANSFER_ASSET', amount: '3', assetId: 12 }
      )
    ).toContainEqual({ id: 'amount', amount: 3, assetId: 12 });
  });

  it('has no amount where the transaction has none', () => {
    const rows = detailRowsOf(
      { signature: SIG, groupId: 7 },
      { type: 'JOIN_GROUP', groupId: 7, fee: '0.01' }
    );
    expect(rows.map((row) => row.id)).toEqual(['type', 'group_id', 'fee']);
  });

  it("uses the node's first answer until Core's copy is read", () => {
    const rows = detailRowsOf(
      {
        signature: SIG,
        type: 'created-group',
        groupName: 'Second',
        fee: '0.01',
        timestamp: 1_700_000_000_000,
      },
      null
    );
    expect(rows).toEqual([
      { id: 'group', name: 'Second' },
      { id: 'fee', fee: 0.01 },
      { id: 'sent', timestamp: 1_700_000_000_000 },
    ]);
  });

  it('shows a QDN resource and a group member', () => {
    const rows = detailRowsOf(
      { signature: SIG },
      {
        type: 'ARBITRARY',
        name: 'Publisher',
        service: 'DOCUMENT_PRIVATE',
        identifier: 'symmetric-qchat-group-7',
      }
    );
    expect(rows).toContainEqual({ id: 'service', service: 'DOCUMENT_PRIVATE' });
    expect(rows).toContainEqual({
      id: 'identifier',
      identifier: 'symmetric-qchat-group-7',
    });
    expect(
      detailRowsOf(
        { signature: SIG },
        { type: 'GROUP_INVITE', invitee: ADDRESS, groupId: 7 }
      )
    ).toContainEqual({ id: 'member', address: ADDRESS });
  });

  it('shows only the group of a record the node hasn’t answered yet', () => {
    expect(detailRowsOf({ type: 'joining-group', groupId: 7 }, null)).toEqual([
      { id: 'group_id', groupId: 7 },
    ]);
  });
});

describe('shortAddress', () => {
  it('keeps both ends, as the Explorer does', () => {
    expect(shortAddress(`QWWByH${'P'.repeat(23)}MUgKx`)).toBe('QWWByH…MUgKx');
    expect(shortAddress('Qshort')).toBe('Qshort');
  });
});

describe('shortSignature', () => {
  it('keeps both ends', () => {
    expect(shortSignature(`abcdef${'2'.repeat(70)}uvwxyz`)).toBe(
      'abcdef…uvwxyz'
    );
    expect(shortSignature('abc')).toBe('abc');
  });
});

describe('readTransaction', () => {
  const answer = (status: number, body: unknown) =>
    vi.fn(async () => new Response(JSON.stringify(body), { status }));

  it('finds the transaction the node has', async () => {
    const fetchMock = answer(200, { signature: SIG, type: 'JOIN_GROUP' });
    vi.stubGlobal('fetch', fetchMock);
    await expect(readTransaction('http://node.test', SIG)).resolves.toEqual({
      state: 'found',
      tx: { signature: SIG, type: 'JOIN_GROUP' },
    });
    expect(fetchMock).toHaveBeenCalledWith(
      `http://node.test/transactions/signature/${SIG}`,
      expect.anything()
    );
  });

  it("takes only Core's error 311 as an unknown transaction", async () => {
    vi.stubGlobal(
      'fetch',
      answer(404, { error: 311, message: 'transaction unknown' })
    );
    await expect(readTransaction('http://node.test', SIG)).resolves.toEqual({
      state: 'unknown',
    });

    vi.stubGlobal('fetch', answer(500, { error: 1, message: 'unknown error' }));
    await expect(readTransaction('http://node.test', SIG)).resolves.toEqual({
      state: 'failed',
    });
  });

  it('fails on another transaction, a broken answer or no answer', async () => {
    vi.stubGlobal('fetch', answer(200, { signature: '3'.repeat(88) }));
    await expect(readTransaction('http://node.test', SIG)).resolves.toEqual({
      state: 'failed',
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('<html>', { status: 502 }))
    );
    await expect(readTransaction('http://node.test', SIG)).resolves.toEqual({
      state: 'failed',
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('Failed to fetch');
      })
    );
    await expect(readTransaction('http://node.test', SIG)).resolves.toEqual({
      state: 'failed',
    });
  });
});

describe('readHeight', () => {
  it('reads the height, or null', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('2816751'))
    );
    await expect(readHeight('http://node.test')).resolves.toBe(2816751);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('busy', { status: 503 }))
    );
    await expect(readHeight('http://node.test')).resolves.toBeNull();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('not a number'))
    );
    await expect(readHeight('http://node.test')).resolves.toBeNull();
  });
});

describe('barStateOf', () => {
  const onItsWay = { signature: SIG, type: 'register-name', done: false };
  const done = { ...onItsWay, done: true };
  const next = { signature: '3'.repeat(88), type: 'joined-group', done: false };
  const sections = (
    records: TaskRecord[],
    reads: Record<string, ChainRead> = {}
  ) => sectionsOf(records, reads, 100);
  /** What the window showed done or dropped when it opened or closed. */
  const shown = (records: TaskRecord[]) => settledKeys(sections(records));

  it('is neutral with no tasks, orange while one is on its way', () => {
    expect(barStateOf(sections([]), [])).toBe('idle');
    expect(barStateOf(sections([onItsWay]), [])).toBe('pending');
    expect(barStateOf(sections([next, done]), shown([done]))).toBe('pending');
  });

  it('is green once the last is done, until the window has shown it', () => {
    expect(barStateOf(sections([done]), [])).toBe('confirmed');
    expect(barStateOf(sections([done]), shown([done]))).toBe('idle');
    // Shown on its way, done since: green again.
    expect(barStateOf(sections([done]), shown([onItsWay]))).toBe('confirmed');
  });

  it('shows one the node dropped, before one on its way, until the window has shown it', () => {
    const dropped = { ...done, dropped: true };
    expect(barStateOf(sections([next, dropped]), [])).toBe('failed');
    expect(barStateOf(sections([next, dropped]), shown([dropped]))).toBe(
      'pending'
    );
  });

  it('files each task as the window does, by where the chain says it stands', () => {
    // In a block before Hub's own check says so: done.
    const inBlock: ChainRead = {
      state: 'found',
      tx: { signature: SIG, blockHeight: 90 },
    };
    expect(barStateOf(sections([onItsWay], { [SIG]: inBlock }), [])).toBe(
      'confirmed'
    );
    // Called done by Hub while the node has it without a block: on its way.
    const noBlock: ChainRead = { state: 'found', tx: { signature: SIG } };
    expect(barStateOf(sections([done], { [SIG]: noBlock }), [])).toBe(
      'pending'
    );
    // A dropped send the node has after all is on its way again.
    expect(
      barStateOf(sections([{ ...done, dropped: true }], { [SIG]: noBlock }), [])
    ).toBe('pending');
  });
});
