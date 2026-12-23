import { afterEach, expect, it, vi } from 'vitest';
import {
  clearSessionPermissions,
  setSessionPermissions,
} from './qortal-requests';

const context = vi.hoisted(() => ({ revision: 1, gateway: false }));
vi.mock('../background/background', async () => ({
  ...(await import('./__tests__/common')).backgroundFactory(),
  getApiKeyFromStorage: async () =>
    context.gateway ? null : { url: 'http://localhost:12391' },
  getSaveWallet: async () => ({ address0: 'test-account' }),
  getForeignKey: async () => 'fixture',
  getKeyPair: async () => ({ arrrSeed58: 'fixture' }),
  createEndpoint: async (path: string) => path,
}));
vi.mock('../utils/chromeStorage', () => ({
  getSigningContextRevision: () => context.revision,
  getData: async () => null,
  storeData: vi.fn(),
}));
vi.mock('../hooks/useQortalMessageListener', async () =>
  (await import('./__tests__/common')).messageListenerFactory()
);
vi.mock('../subscriptions/useInitializeMySubscriptions', () => ({
  triggerMemberGroupsFetch: vi.fn(),
}));

const appInfo = {
  name: 'Q-Wallets-TESTING',
  service: 'APP',
  tabId: 'wallet-tab',
};
const action = 'GET_USER_WALLET_TRANSACTIONS';

afterEach(() => {
  context.gateway = false;
  context.revision++;
  clearSessionPermissions(appInfo.tabId, appInfo.name);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it.each(['ready', 'alias', 'gateway', 'changed', 'late'] as const)(
  'dispatches ARRR history with the requesting tab (%s)',
  async (state) => {
    context.gateway = state === 'gateway';
    setSessionPermissions(appInfo.tabId, appInfo.name, [action]);
    vi.stubGlobal('appStorage', { get: async () => ({}) });
    const rows = [{ txHash: 'received', totalAmount: 123 }];
    const fetchNode = vi.fn(async (path: string, _options: RequestInit) => {
      switch (path) {
        case '/crosschain/arrr/walletinitialization':
          return Response.json({
            needsSelection: false,
            defaultBirthday: 152855,
          });
        case '/crosschain/arrr/syncstatus':
          if (state === 'changed') context.revision++;
          return new Response('Synchronized');
        case '/crosschain/arrr/wallettransactions':
          if (state === 'late') context.revision++;
          return Response.json(rows);
        default:
          throw new Error('Unexpected wallet endpoint');
      }
    });
    vi.stubGlobal('fetch', fetchNode);
    const post = vi.spyOn(window, 'postMessage').mockImplementation(() => {});
    const requestId = 'arrr-history';
    window.dispatchEvent(
      new MessageEvent('message', {
        origin: window.location.origin,
        source: window,
        data: {
          type: 'backgroundMessage',
          action,
          requestId,
          payload: { coin: state === 'alias' ? 'PirateChain' : 'ARRR' },
          isExtension: false,
          appInfo,
        },
      })
    );
    if (state !== 'ready' && state !== 'alias') {
      await vi.waitFor(() =>
        expect(post).toHaveBeenCalledWith(
          expect.objectContaining({ requestId, error: expect.any(String) }),
          window.location.origin
        )
      );
      expect(fetchNode.mock.calls.map(([path]) => path)).toEqual(
        state === 'gateway'
          ? []
          : [
              '/crosschain/arrr/walletinitialization',
              '/crosschain/arrr/syncstatus',
              ...(state === 'late'
                ? ['/crosschain/arrr/wallettransactions']
                : []),
            ]
      );
      return;
    }
    await vi.waitFor(() =>
      expect(post).toHaveBeenCalledWith(
        {
          type: 'backgroundMessageResponse',
          action,
          requestId,
          payload: rows,
        },
        window.location.origin
      )
    );
    expect(fetchNode).toHaveBeenCalledWith(
      '/crosschain/arrr/wallettransactions',
      expect.objectContaining({ method: 'POST', body: 'fixture' })
    );
  }
);
