import { afterEach, expect, it, vi } from 'vitest';
import { checkOffer, recheckOffers } from './trade-backing';

vi.mock('../background/background', () => ({
  createEndpoint: async (path: string) => 'https://example.test' + path,
}));
vi.mock('../i18n/i18n', () => ({ default: { t: (key: string) => key } }));

const offer = {
  qortalAtAddress: 'example',
  mode: 'OFFERING',
  atFinished: false,
  backingValid: true,
  qortAmount: '111.00000000',
  qortBalance: '111.01000000',
  foreignBlockchain: 'LITECOIN',
  expectedForeignAmount: '0.04440000',
  creatorForeignPKH: 'exampleKey',
  tradeTimeout: 60,
};

afterEach(() => vi.unstubAllGlobals());

it('requires the correct AT and exact decimal backing', () => {
  expect(() => checkOffer(offer, 'example')).not.toThrow();
  expect(() => checkOffer(offer, 'other')).toThrow();
  expect(() =>
    checkOffer({ ...offer, qortBalance: '110.99999999' }, 'example')
  ).toThrow();
});

it.each([
  { qortBalance: '0.01000000' },
  { mode: 'TRADING', atFinished: true },
  { expectedForeignAmount: '0.04440001' },
  { creatorForeignPKH: 'changed' },
  { tradeTimeout: 120 },
])('rejects changes after approval %o', async (change) => {
  vi.stubGlobal(
    'fetch',
    async () => new Response(JSON.stringify({ ...offer, ...change }))
  );
  await expect(recheckOffers([offer])).rejects.toThrow('unsafe_offer');
});
