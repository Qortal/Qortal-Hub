import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

// The general send (processTransactionVersion2), from the real background.ts
// (src/test/setup.ts mocks it for every other test): a transaction the node
// takes is announced to Hub's ongoing transactions window; a refusal isn't.

vi.mock('asmcrypto.js/asmcrypto.all.js', async (importOriginal) =>
  importOriginal()
);
vi.mock('../utils/chromeStorage', () => ({
  getData: vi.fn(async () => null),
  storeData: vi.fn(async () => undefined),
  removeKeysAndLogout: vi.fn(async () => undefined),
}));
vi.mock('../qortal/qortal-requests.ts', () => ({
  getNotificationOsPushDisabled: vi.fn(() => false),
}));
vi.mock('../qortal/qortal-requests', () => ({
  getNotificationOsPushDisabled: vi.fn(() => false),
}));
vi.mock('./background-cases', () => ({}));
vi.mock('../qdn/publish/publish.ts', () => ({}));
vi.mock('../qdn/publish/publish', () => ({}));
vi.mock('../chatComputePow.worker.js?worker', () => ({
  default: class {
    onmessage: ((event: { data: unknown }) => void) | null = null;
    postMessage() {}
  },
}));

import { SENT_TRANSACTION_EVENT } from '../transactions/sentTransactions';

type Background = typeof import('./background');
let bg: Background;
beforeAll(async () => {
  bg = await vi.importActual<Background>('./background');
});

const SIG = '4'.repeat(88);

const heard: unknown[] = [];
const listen = (event: Event) => heard.push((event as CustomEvent).detail);
document.addEventListener(SENT_TRANSACTION_EVENT, listen);

afterEach(() => {
  heard.length = 0;
  vi.unstubAllGlobals();
});

const nodeAnswers = (body: unknown, status = 200) =>
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(JSON.stringify(body), { status }))
  );

describe('processTransactionVersion2', () => {
  it('announces a transaction the node took, and returns its answer', async () => {
    const taken = { type: 'PAYMENT', signature: SIG, amount: '5' };
    nodeAnswers(taken);
    await expect(bg.processTransactionVersion2('bytes')).resolves.toEqual(
      taken
    );
    expect(heard).toEqual([{ tx: taken }]);
  });

  it('announces nothing when the node refuses it', async () => {
    const refused = { error: 2, message: 'invalid signature' };
    nodeAnswers(refused, 400);
    await expect(bg.processTransactionVersion2('bytes')).resolves.toEqual(
      refused
    );
    expect(heard).toEqual([]);
  });
});
