import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('../pirate-wallet-initialization', () => ({
  ensurePirateWalletInitialization: vi.fn(async () => {}),
}));

// ── Module mocks (hoisted before any import) ────────────────────────────────
// Factories live in ./common.ts; async dynamic import is used because vi.mock()
// is hoisted before regular imports.

vi.mock('../qortal-requests', async () =>
  (await import('./common')).qortalRequestsFactory()
);
vi.mock('../../background/background', async () =>
  (await import('./common')).backgroundFactory()
);
vi.mock('../../encryption/encryption', async () =>
  (await import('./common')).encryptionFactory()
);
vi.mock('../../components/Chat/AdminSpaceInner', async () =>
  (await import('./common')).adminSpaceFactory()
);
vi.mock('../../components/Chat/MessageDisplay', async () =>
  (await import('./common')).messageDisplayFactory()
);
vi.mock('../../components/Group/Group', async () =>
  (await import('./common')).groupFactory()
);
vi.mock('../../qdn/encryption/group-encryption', async () =>
  (await import('./common')).groupEncryptionFactory()
);
vi.mock('../../qdn/publish/publish', async () =>
  (await import('./common')).publishFactory()
);
vi.mock('../../transactions/TradeBotCreateRequest', async () =>
  (await import('./common')).tradeBotCreateFactory()
);
vi.mock('../../transactions/TradeBotDeleteRequest', async () =>
  (await import('./common')).tradeBotDeleteFactory()
);
vi.mock('../../transactions/signTradeBotTransaction', async () =>
  (await import('./common')).signTradeBotFactory()
);
vi.mock('../../transactions/transactions', async () =>
  (await import('./common')).transactionsFactory()
);
vi.mock('../../utils/events', async () =>
  (await import('./common')).eventsFactory()
);
vi.mock('../../utils/fileReading/index', async () =>
  (await import('./common')).fileReadingFactory()
);
vi.mock('../../utils/memeTypes', async () =>
  (await import('./common')).mimeTypesFactory()
);
vi.mock('../../utils/queue/queue', async () =>
  (await import('./common')).queueFactory()
);
vi.mock('../../utils/utils', async () =>
  (await import('./common')).utilsFactory()
);
vi.mock('short-unique-id', async () =>
  (await import('./common')).shortUidFactory()
);
vi.mock('../../utils/decode', async () =>
  (await import('./common')).decodeFactory()
);
vi.mock('i18next', async () => (await import('./common')).i18nFactory());
vi.mock('../../i18n/i18n', async () =>
  (await import('./common')).i18nFactory()
);
vi.mock('aes-js', async () => (await import('./common')).aesFactory());
vi.mock('../../encryption/Base58', async () =>
  (await import('./common')).base58Factory()
);
vi.mock('../../encryption/ed2curve', async () =>
  (await import('./common')).ed2curveFactory()
);
vi.mock('../../encryption/nacl-fast', async () =>
  (await import('./common')).naclFactory()
);
vi.mock('asmcrypto.js', async () =>
  (await import('./common')).asmcryptoFactory()
);
vi.mock('../../hooks/useQortalMessageListener', async () =>
  (await import('./common')).messageListenerFactory()
);
vi.mock('../qapp-save-file', async () =>
  (await import('./common')).messageListenerFactory()
);

vi.mock('../local-trade-funding', () => ({
  localTradeCoins: { LITECOIN: 'LTC' },
  fundLocalTrades: vi.fn(),
}));
vi.mock('../foreign-coin-send', () => ({
  sendLocalForeignCoin: vi.fn(),
}));
vi.mock('../pirate-trade-preparation', () => ({ preparePirateTrade: vi.fn() }));
import { preparePirateTrade } from '../pirate-trade-preparation';
import { fundLocalTrades } from '../local-trade-funding';
import { sendLocalForeignCoin } from '../foreign-coin-send';

// ── Imports (after mocks) ────────────────────────────────────────────────────

import { createBuyOrder, createSellOrder, sendCoin } from '../get';
import { isRunningGateway } from '../qortal-requests';
import {
  createEndpoint,
  createBuyOrderTx,
  getKeyPair,
  getSaveWallet,
  processTransactionVersion2,
} from '../../background/background';
import signTradeBotTransaction from '../../transactions/signTradeBotTransaction';
import { simulatePermission } from './common';

// ── Fixtures ─────────────────────────────────────────────────────────────────

const AT_ADDRESS = 'QORTAL_AT_1';
const FOREIGN_BLOCKCHAIN = 'LITECOIN'; // ticker → 'LTC'
const OPENED_APP = { name: 'Opened-App', service: 'APP', tabId: 4 };

const DEFAULT_AT_DATA = {
  qortalAtAddress: AT_ADDRESS,
  foreignBlockchain: FOREIGN_BLOCKCHAIN,
  qortAmount: '100',
  qortBalance: '100.01',
  mode: 'OFFERING',
  atFinished: false,
  backingValid: true,
  expectedForeignAmount: '0.005',
};

// Raw fee values returned by the node (in satoshis / base units).
// getBuyingFees divides by QORT_DECIMALS (1e8) to get the displayed amount.
const UNLOCK_FEE_SATS = 50_000; // 0.0005 LTC
const LOCK_FEE_SATS = 1_000; // 0.00001 LTC

describe('sendCoin on public nodes', () => {
  afterEach(() => vi.clearAllMocks());

  it('routes Bitcoin-family sends to the local signer without loading the private key', async () => {
    vi.mocked(isRunningGateway).mockResolvedValue(true);
    vi.mocked(sendLocalForeignCoin).mockResolvedValue({ success: true } as any);

    await expect(
      sendCoin({ coin: 'BTC', amount: '0.01', recipient: 'btc-address' }, false)
    ).resolves.toEqual({ success: true });
    expect(sendLocalForeignCoin).toHaveBeenCalledWith(
      expect.objectContaining({ coin: 'BTC' }),
      expect.any(Function)
    );
    expect(getKeyPair).not.toHaveBeenCalled();
  });

  it('blocks Pirate Chain before loading a key or contacting a node', async () => {
    vi.mocked(isRunningGateway).mockResolvedValue(true);
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      sendCoin(
        { coin: 'ARRR', amount: '0.01', recipient: 'arrr-address' },
        false
      )
    ).rejects.toThrow('question:message.error.gateway_pirate_local_node');
    expect(getKeyPair).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(sendLocalForeignCoin).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });
});

describe('createSellOrder on public nodes', () => {
  afterEach(() => vi.clearAllMocks());

  it('blocks Bitcoin-family sell offers before accessing wallet keys', async () => {
    vi.mocked(isRunningGateway).mockResolvedValue(true);

    await expect(
      createSellOrder(
        {
          qortAmount: '10',
          foreignBlockchain: 'BITCOIN',
          foreignAmount: '0.1',
        },
        false
      )
    ).rejects.toThrow('question:message.generic.no_action_public_node');
    expect(getKeyPair).not.toHaveBeenCalled();
  });

  it('blocks Pirate Chain offers before accessing wallet keys', async () => {
    vi.mocked(isRunningGateway).mockResolvedValue(true);

    await expect(
      createSellOrder(
        {
          qortAmount: '10',
          foreignBlockchain: 'PIRATECHAIN',
          foreignAmount: '0.1',
        },
        false
      )
    ).rejects.toThrow('question:message.error.gateway_pirate_local_node');
    expect(getKeyPair).not.toHaveBeenCalled();
  });
});

describe('createSellOrder on a local node', () => {
  beforeEach(() => {
    vi.mocked(isRunningGateway).mockResolvedValue(false);
    vi.mocked(getSaveWallet).mockResolvedValue({ address0: 'QORT_ADDRESS' });
    vi.mocked(getKeyPair).mockResolvedValue({
      privateKey: 'PRIVATE',
      publicKey: 'PUBLIC',
      ltcAddress: 'LTC_RECEIVING_ADDRESS',
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.mocked(getSaveWallet).mockReset();
    vi.mocked(getKeyPair).mockReset();
    vi.clearAllMocks();
  });

  it('asks for "I have read this request", and creates no trade bot when declined', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const payloads = simulatePermission(false);

    await expect(
      createSellOrder(
        {
          qortAmount: '10',
          foreignBlockchain: FOREIGN_BLOCKCHAIN,
          foreignAmount: '0.1',
        },
        false,
        OPENED_APP
      )
    ).rejects.toThrow('question:message.generic.user_declined_request');

    expect(payloads).toHaveLength(1);
    expect(payloads[0].confirmCheckbox).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(signTradeBotTransaction).not.toHaveBeenCalled();
    expect(processTransactionVersion2).not.toHaveBeenCalled();
  });
});

// ── Helpers ───────────────────────────────────────────────────────────────────

/**
 * Build a fetch mock that responds correctly to the three URL families that
 * createBuyOrder triggers:
 *   1. /crosschain/trade/<atAddress>  – AT info fetch
 *   2. /crosschain/ltc/feerequired   – unlock fee (getForeignFee)
 *   3. /crosschain/ltc/feekb         – lock fee   (getForeignFee)
 *
 * getForeignFee calls response.clone().json() so the fee responses need a
 * clone() method. The AT trade fetch uses response.json() directly.
 */
function makeFetch({
  atData = DEFAULT_AT_DATA as object,
  unlockFee = UNLOCK_FEE_SATS,
  lockFee = LOCK_FEE_SATS,
} = {}) {
  return vi.fn(async (url: string) => {
    if (url.includes('/crosschain/trade/')) {
      return {
        ok: true,
        json: async () => ({
          ...atData,
          qortalAtAddress: url.split('/').pop(),
        }),
      };
    }
    if (url.includes('/feerequired')) {
      return { ok: true, clone: () => ({ json: async () => unlockFee }) };
    }
    if (url.includes('/feekb')) {
      return { ok: true, clone: () => ({ json: async () => lockFee }) };
    }
    throw new Error(`Unexpected URL in test fetch mock: ${url}`);
  });
}

function makeInput(overrides: Record<string, unknown> = {}) {
  return {
    crosschainAtInfo: [{ qortalAtAddress: AT_ADDRESS }],
    foreignBlockchain: FOREIGN_BLOCKCHAIN,
    ...overrides,
  };
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('createBuyOrder', () => {
  beforeEach(() => {
    vi.mocked(isRunningGateway).mockResolvedValue(false);
    vi.mocked(createEndpoint).mockImplementation(
      async (path: string) => `http://localhost${path}`
    );
    vi.mocked(fundLocalTrades).mockImplementation(
      async (_offers, _coin, approve) => {
        const permission = await approve({});
        if (!permission?.accepted)
          throw new Error('question:message.generic.user_declined_request');
        return { success: true } as any;
      }
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it('waits for ARRR preparation before responding to the trade bot', async () => {
    const atData = { ...DEFAULT_AT_DATA, foreignBlockchain: 'PIRATECHAIN' };
    vi.stubGlobal('fetch', makeFetch({ atData }));
    const assertSession = vi.fn(async () => {});
    vi.mocked(preparePirateTrade).mockResolvedValue(assertSession);
    simulatePermission(true);
    await createBuyOrder(
      makeInput({ foreignBlockchain: 'PIRATECHAIN' }),
      false
    );
    expect(preparePirateTrade).toHaveBeenCalledWith(
      [atData],
      expect.any(Function),
      expect.any(Number)
    );
    expect(assertSession).toHaveBeenCalled();
    expect(createBuyOrderTx).toHaveBeenCalledWith(
      expect.objectContaining({ assertSession })
    );
  });

  it('rejects an offer that loses backing during ARRR preparation', async () => {
    const atData = { ...DEFAULT_AT_DATA, foreignBlockchain: 'PIRATECHAIN' };
    vi.stubGlobal('fetch', makeFetch({ atData }));
    vi.mocked(preparePirateTrade).mockImplementationOnce(async () => {
      vi.stubGlobal(
        'fetch',
        makeFetch({ atData: { ...atData, backingValid: false } })
      );
      return vi.fn(async () => {});
    });
    simulatePermission(true);
    await expect(
      createBuyOrder(makeInput({ foreignBlockchain: 'PIRATECHAIN' }), false)
    ).rejects.toThrow();
    expect(preparePirateTrade).toHaveBeenCalled();
    expect(createBuyOrderTx).not.toHaveBeenCalled();
  });

  it('does not submit an ARRR trade when preparation is pending or declined', async () => {
    const atData = { ...DEFAULT_AT_DATA, foreignBlockchain: 'PIRATECHAIN' };
    for (const reason of ['pending', 'declined']) {
      vi.stubGlobal('fetch', makeFetch({ atData }));
      vi.mocked(preparePirateTrade).mockRejectedValue(new Error(reason));
      simulatePermission(true);
      await expect(
        createBuyOrder(makeInput({ foreignBlockchain: 'PIRATECHAIN' }), false)
      ).rejects.toThrow(reason);
      expect(createBuyOrderTx).not.toHaveBeenCalled();
    }
  });

  // ── Input validation ────────────────────────────────────────────────────────

  describe('required-field validation', () => {
    it('throws when crosschainAtInfo is missing', async () => {
      await expect(
        createBuyOrder({ foreignBlockchain: FOREIGN_BLOCKCHAIN }, false)
      ).rejects.toThrow('question:message.error.missing_fields');
    });

    it('throws when foreignBlockchain is missing', async () => {
      await expect(
        createBuyOrder(
          { crosschainAtInfo: [{ qortalAtAddress: AT_ADDRESS }] },
          false
        )
      ).rejects.toThrow('question:message.error.missing_fields');
    });

    it('throws when both required fields are absent', async () => {
      await expect(createBuyOrder({}, false)).rejects.toThrow(
        'question:message.error.missing_fields'
      );
    });
  });

  // ── AT-address blockchain validation ────────────────────────────────────────

  describe('AT-address blockchain validation', () => {
    it('throws when the fetched AT has a different foreignBlockchain', async () => {
      vi.stubGlobal(
        'fetch',
        makeFetch({
          atData: { ...DEFAULT_AT_DATA, foreignBlockchain: 'BITCOIN' },
        })
      );

      await expect(createBuyOrder(makeInput(), false)).rejects.toThrow(
        'core:message.error.same_foreign_blockchain'
      );
    });

    it.each([
      { qortBalance: '0.01000000', qortAmount: '111' },
      { qortBalance: '100' },
      { mode: 'TRADING', atFinished: true },
      { backingValid: false },
      { backingValid: undefined },
      { qortBalance: 'NaN' },
    ])('blocks unsafe offers before approval %o', async (overrides) => {
      vi.stubGlobal(
        'fetch',
        makeFetch({ atData: { ...DEFAULT_AT_DATA, ...overrides } })
      );
      await expect(createBuyOrder(makeInput(), false)).rejects.toThrow(
        'question:message.error.unsafe_offer'
      );
      expect(fundLocalTrades).not.toHaveBeenCalled();
      expect(createBuyOrderTx).not.toHaveBeenCalled();
    });

    it('still validates each address in a multi-AT batch', async () => {
      // Second AT has the wrong blockchain
      let callCount = 0;
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string) => {
          if (url.includes('/crosschain/trade/')) {
            callCount++;
            const blockchain = callCount === 2 ? 'BITCOIN' : FOREIGN_BLOCKCHAIN;
            return {
              ok: true,
              json: async () => ({
                ...DEFAULT_AT_DATA,
                foreignBlockchain: blockchain,
              }),
            };
          }
          if (url.includes('/feerequired'))
            return {
              ok: true,
              clone: () => ({ json: async () => UNLOCK_FEE_SATS }),
            };
          if (url.includes('/feekb'))
            return {
              ok: true,
              clone: () => ({ json: async () => LOCK_FEE_SATS }),
            };
          throw new Error(`Unexpected URL: ${url}`);
        })
      );

      await expect(
        createBuyOrder(
          {
            crosschainAtInfo: [
              { qortalAtAddress: 'AT_1' },
              { qortalAtAddress: 'AT_2' },
            ],
            foreignBlockchain: FOREIGN_BLOCKCHAIN,
          },
          false
        )
      ).rejects.toThrow('core:message.error.same_foreign_blockchain');
    });
  });

  // ── Fee-fetching errors ─────────────────────────────────────────────────────

  it('propagates a local funding preparation failure without using the legacy sender', async () => {
    vi.stubGlobal('fetch', makeFetch());
    vi.mocked(fundLocalTrades).mockRejectedValueOnce(
      new Error('local signing unavailable')
    );
    await expect(createBuyOrder(makeInput(), false)).rejects.toThrow(
      'local signing unavailable'
    );
    expect(createBuyOrderTx).not.toHaveBeenCalled();
  });

  // ── Permission guard ────────────────────────────────────────────────────────

  describe('permission guard', () => {
    it('throws when the user declines the permission prompt', async () => {
      vi.stubGlobal('fetch', makeFetch());
      simulatePermission(false);

      await expect(createBuyOrder(makeInput(), false)).rejects.toThrow(
        'question:message.generic.user_declined_request'
      );
    });

    it('asks for "I have read this request" before a Pirate Chain buy, and sends no order to the trade bot when declined', async () => {
      vi.stubGlobal(
        'fetch',
        makeFetch({
          atData: { ...DEFAULT_AT_DATA, foreignBlockchain: 'PIRATECHAIN' },
        })
      );
      const payloads = simulatePermission(false);

      await expect(
        createBuyOrder(
          makeInput({ foreignBlockchain: 'PIRATECHAIN' }),
          false,
          OPENED_APP
        )
      ).rejects.toThrow('question:message.generic.user_declined_request');

      expect(payloads).toHaveLength(1);
      expect(payloads[0].confirmCheckbox).toBe(true);
      expect(fundLocalTrades).not.toHaveBeenCalled();
      expect(createBuyOrderTx).not.toHaveBeenCalled();
    });
  });

  // ── Successful flow ─────────────────────────────────────────────────────────

  describe('successful buy order', () => {
    it('returns the local funding result', async () => {
      vi.stubGlobal('fetch', makeFetch());
      simulatePermission(true);

      const result = await createBuyOrder(makeInput(), false);

      expect(result).toEqual({ success: true });
    });

    it('routes validated offers to local signing', async () => {
      vi.stubGlobal('fetch', makeFetch());
      simulatePermission(true);

      await createBuyOrder(makeInput(), false);

      expect(fundLocalTrades).toHaveBeenCalledWith(
        [DEFAULT_AT_DATA],
        'LTC',
        expect.any(Function)
      );
      expect(createBuyOrderTx).not.toHaveBeenCalled();
    });

    it('funds a Bitcoin-family trade on a public node using local signing', async () => {
      vi.mocked(isRunningGateway).mockResolvedValue(true);
      vi.stubGlobal('fetch', makeFetch());
      simulatePermission(true);

      await expect(createBuyOrder(makeInput(), false)).resolves.toEqual({
        success: true,
      });
      expect(fundLocalTrades).toHaveBeenCalledWith(
        [DEFAULT_AT_DATA],
        'LTC',
        expect.any(Function)
      );
      expect(createBuyOrderTx).not.toHaveBeenCalled();
    });

    it('refuses Pirate Chain trades on a public node before fetching or signing', async () => {
      vi.mocked(isRunningGateway).mockResolvedValue(true);
      const fetchMock = makeFetch();
      vi.stubGlobal('fetch', fetchMock);

      await expect(
        createBuyOrder(makeInput({ foreignBlockchain: 'PIRATECHAIN' }), false)
      ).rejects.toThrow('question:message.error.gateway_pirate_local_node');
      expect(fetchMock).not.toHaveBeenCalled();
      expect(fundLocalTrades).not.toHaveBeenCalled();
      expect(createBuyOrderTx).not.toHaveBeenCalled();
    });

    it('aggregates crosschainAtInfo for multiple AT addresses', async () => {
      const AT_ADDRESS_2 = 'QORTAL_AT_2';
      const at2 = { ...DEFAULT_AT_DATA, qortalAtAddress: AT_ADDRESS_2 };

      // Dispatch on URL so each AT address reliably returns its own data,
      // regardless of parallel fetch execution order inside Promise.all.
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string) => {
          if (url.includes(`/crosschain/trade/${AT_ADDRESS}`))
            return { ok: true, json: async () => DEFAULT_AT_DATA };
          if (url.includes(`/crosschain/trade/${AT_ADDRESS_2}`))
            return { ok: true, json: async () => at2 };
          if (url.includes('/feerequired'))
            return {
              ok: true,
              clone: () => ({ json: async () => UNLOCK_FEE_SATS }),
            };
          if (url.includes('/feekb'))
            return {
              ok: true,
              clone: () => ({ json: async () => LOCK_FEE_SATS }),
            };
          throw new Error(`Unexpected URL: ${url}`);
        })
      );
      simulatePermission(true);

      await createBuyOrder(
        {
          crosschainAtInfo: [
            { qortalAtAddress: AT_ADDRESS },
            { qortalAtAddress: AT_ADDRESS_2 },
          ],
          foreignBlockchain: FOREIGN_BLOCKCHAIN,
        },
        false
      );

      const received = vi.mocked(fundLocalTrades).mock.calls[0][0];
      expect(received).toHaveLength(2);
      expect(received).toEqual(expect.arrayContaining([DEFAULT_AT_DATA, at2]));
    });

    it('fetches the trade endpoint once per AT address', async () => {
      const mockFetch = makeFetch();
      vi.stubGlobal('fetch', mockFetch);
      simulatePermission(true);

      await createBuyOrder(
        {
          crosschainAtInfo: [
            { qortalAtAddress: 'AT_1' },
            { qortalAtAddress: 'AT_2' },
            { qortalAtAddress: 'AT_3' },
          ],
          foreignBlockchain: FOREIGN_BLOCKCHAIN,
        },
        false
      );

      const tradeCalls = vi
        .mocked(mockFetch)
        .mock.calls.filter(([url]) =>
          (url as string).includes('/crosschain/trade/')
        );
      expect(tradeCalls).toHaveLength(3);
    });
  });
});
