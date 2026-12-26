import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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

// ── Imports (after mocks) ────────────────────────────────────────────────────

import { playEncryptedMedia } from '../get';
import { createEndpoint } from '../../background/background';

// ── Tests ────────────────────────────────────────────────────────────────────

const APP = { name: 'Opened-App', service: 'APP', tabId: 'tab-1' };
const REQUEST = {
  mediaId: 'film',
  key: btoa('k'.repeat(32)),
  iv: btoa('i'.repeat(16)),
  location: { service: 'VIDEO', name: 'Publisher', identifier: 'film' },
  totalSize: 5000,
  mimeType: 'video/webm',
};
const STREAM = 'http://127.0.0.1:57000/api/video/abc/stream';

describe('PLAY_ENCRYPTED_MEDIA', () => {
  const register = vi.fn();
  const fetchMock = vi.fn();

  beforeEach(() => {
    vi.mocked(createEndpoint).mockImplementation(
      async (path: string) => `http://node${path}?apiKey=key`
    );
    register.mockResolvedValue({
      success: true,
      port: 57000,
      streamUrl: STREAM,
    });
    vi.stubGlobal('videoServer', { register });
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetAllMocks();
  });

  it('registers the file with main and answers the address of its stream', async () => {
    await expect(playEncryptedMedia(REQUEST, false, APP)).resolves.toEqual({
      success: true,
      mediaId: 'film',
      streamUrl: STREAM,
      serverPort: 57000,
    });
    expect(register).toHaveBeenCalledExactlyOnceWith({
      tabId: 'tab-1',
      mediaId: 'film',
      key: new Uint8Array(32).fill('k'.charCodeAt(0)),
      iv: new Uint8Array(16).fill('i'.charCodeAt(0)),
      resourceUrl: 'http://node/arbitrary/VIDEO/Publisher/film?apiKey=key',
      totalSize: 5000,
      mimeType: 'video/webm',
    });
    // Over IPC: the page sends no request of its own.
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('fills in the size and the type when the app gives none', async () => {
    fetchMock.mockResolvedValue(
      new Response(null, { headers: { 'Content-Length': '777' } })
    );
    await playEncryptedMedia(
      { ...REQUEST, totalSize: undefined, mimeType: undefined },
      false,
      APP
    );
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(
      'http://node/arbitrary/VIDEO/Publisher/film?apiKey=key',
      { method: 'HEAD' }
    );
    expect(register.mock.calls[0][0]).toMatchObject({
      totalSize: 777,
      mimeType: 'video/mp4',
    });
  });

  it('says why main refuses a file', async () => {
    register.mockResolvedValue({ success: false, error: 'The tab is closed' });
    await expect(playEncryptedMedia(REQUEST, false, APP)).rejects.toThrow(
      'Failed to register media: The tab is closed'
    );
  });
});
