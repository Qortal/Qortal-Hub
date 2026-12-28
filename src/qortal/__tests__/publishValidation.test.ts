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

import {
  publishMultipleQDNResources,
  publishQDNResource,
  saveFile,
} from '../get';
import { hasSessionPermission, isRunningGateway } from '../qortal-requests';
import {
  createEndpoint,
  getFee,
  getBalanceInfo,
  getNameOwner,
  getSaveWallet,
} from '../../background/background';
import {
  chooseName,
  NAME_OWNER_TTL_MS,
  nameForApp,
  rememberAccountNames,
  resetChosenNameMemory,
} from '../../utils/chosenName';
import { getNameInfo, getAllUserNames } from '../../encryption/encryption';
import { publishData } from '../../qdn/publish/publish';
import { showSaveFilePicker } from '../qapp-save-file';
import { simulatePermission } from './common';
import { QAppFileReference } from '../qapp-file-reference';

beforeEach(() => {
  vi.mocked(isRunningGateway).mockResolvedValue(false);
  vi.mocked(createEndpoint).mockImplementation(async (path) => path);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('multi-resource publish input validation', () => {
  it.each([401, 403])(
    'reports the API-key requirement before a multi-publish on HTTP %s',
    async (status) => {
      const call = vi.fn();
      const file = new QAppFileReference(
        { reference: {}, size: 31, type: 'video/mp4' },
        0,
        call
      );
      const fetchMock = vi.fn().mockResolvedValue({ ok: false, status });
      vi.stubGlobal('fetch', fetchMock);
      await expect(
        publishMultipleQDNResources(
          { resources: [{ service: 'VIDEO', file }] },
          null,
          true,
          {}
        )
      ).rejects.toThrow('auth:message.error.publish_needs_api_key');
      expect(fetchMock).toHaveBeenCalledExactlyOnceWith(
        '/arbitrary/check/tmp?totalSize=31'
      );
      expect(call).not.toHaveBeenCalled();
      expect(publishData).not.toHaveBeenCalled();
    }
  );
  it.each(['single', 'multiple', 'save'])(
    'does not operate on native files after permission denial (%s)',
    async (action) => {
      const call = vi.fn();
      const file = new QAppFileReference(
        { reference: {}, size: 31, type: 'video/mp4' },
        0,
        call
      );
      vi.mocked(getFee).mockResolvedValue({ fee: '0.01' } as any);
      vi.mocked(getNameInfo).mockResolvedValue('test');
      vi.mocked(getAllUserNames).mockResolvedValue(['test']);
      vi.mocked(getBalanceInfo).mockResolvedValue(100);
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true }));
      simulatePermission(false);
      const promise =
        action === 'single'
          ? publishQDNResource(
              { name: 'test', service: 'VIDEO', file },
              null,
              true
            )
          : action === 'multiple'
            ? publishMultipleQDNResources(
                { resources: [{ service: 'VIDEO', file }] },
                null,
                true,
                {}
              )
            : saveFile({ filename: 'video.mp4', blob: file }, null, true, {});
      await expect(promise).rejects.toThrow(
        action === 'save'
          ? 'question:message.generic.user_declined_save_file'
          : 'question:message.generic.user_declined_request'
      );
      expect(call).not.toHaveBeenCalled();
      expect(publishData).not.toHaveBeenCalled();
      expect(showSaveFilePicker).not.toHaveBeenCalled();
    }
  );
  it('uses the native file metadata without reading bytes before permission', async () => {
    const call = vi.fn();
    const file = new QAppFileReference(
      { reference: {}, size: 31, type: 'video/mp4' },
      0,
      call
    );
    const fetchMock = vi.fn().mockResolvedValue({ ok: false, status: 400 });
    vi.stubGlobal('fetch', fetchMock);
    await expect(
      publishMultipleQDNResources(
        { resources: [{ service: 'VIDEO', file }] },
        null,
        true,
        {}
      )
    ).rejects.toThrow('question:publish_validation.storage_check_failed');
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(
      '/arbitrary/check/tmp?totalSize=31'
    );
    expect(call).not.toHaveBeenCalled();
  });
  it('rejects files damaged by IPC before making a storage request', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    await expect(
      publishMultipleQDNResources(
        { resources: [{ service: 'VIDEO', file: {} }] },
        null,
        true,
        {}
      )
    ).rejects.toThrow('question:publish_validation.invalid_file');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('checks the combined Blob and File size without mislabelling a failed request', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: false, status: 400 });
    vi.stubGlobal('fetch', fetchMock);
    await expect(
      publishMultipleQDNResources(
        {
          resources: [
            { service: 'VIDEO', file: new File(['123'], 'video.mp4') },
            { service: 'IMAGE', file: new Blob(['12345']) },
          ],
        },
        null,
        true,
        {}
      )
    ).rejects.toThrow('question:publish_validation.storage_check_failed');
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(
      '/arbitrary/check/tmp?totalSize=8'
    );
  });
});

describe('the service of a publish', () => {
  const APP = { name: 'Opened-App', service: 'APP', tabId: 'tab-1' };

  beforeEach(() => {
    vi.mocked(getFee).mockResolvedValue({ fee: '0.01' } as any);
    vi.mocked(getNameInfo).mockResolvedValue('Publisher');
    vi.mocked(getAllUserNames).mockResolvedValue(['Publisher']);
    vi.mocked(getBalanceInfo).mockResolvedValue(100);
    vi.mocked(publishData).mockResolvedValue({ signature: 'sig' } as any);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true }));
  });

  const single = (service: unknown) =>
    publishQDNResource(
      { name: 'Publisher', service, identifier: 'one', data64: 'aGk=' },
      null,
      true,
      APP
    );
  const several = (...services: unknown[]) =>
    publishMultipleQDNResources(
      {
        resources: services.map((service, index) => ({
          service,
          identifier: `item-${index}`,
          data64: 'aGk=',
        })),
      },
      null,
      true,
      APP
    );

  it.each([
    ['one publish', () => single('Blog post')],
    ['one publish with a list', () => single(['BLOG_POST'])],
    ['several publishes', () => several('DOCUMENT', 'Blog post')],
    ['several publishes, one without', () => several('DOCUMENT', undefined)],
  ])('is checked before asking and before publishing (%s)', async (_, run) => {
    const asked: unknown[] = [];
    const onMessage = (event: MessageEvent) => {
      if (event.data?.action === 'QORTAL_REQUEST_PERMISSION')
        asked.push(event.data.payload);
    };
    window.addEventListener('message', onMessage);
    try {
      // Without a window too: the tab may publish until it closes.
      for (const granted of [false, true]) {
        vi.mocked(hasSessionPermission).mockReturnValue(granted);
        await expect(run()).rejects.toThrow(
          'question:message.error.invalid_service'
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(asked).toEqual([]);
    } finally {
      window.removeEventListener('message', onMessage);
    }
    expect(fetch).not.toHaveBeenCalled();
    expect(publishData).not.toHaveBeenCalled();
  });

  it('may be one this Hub does not list', async () => {
    vi.mocked(hasSessionPermission).mockReturnValue(true);
    await expect(single('NEW_SERVICE_2')).resolves.toEqual({
      signature: 'sig',
    });
    await expect(several('NEW_SERVICE_2')).resolves.toEqual([
      { signature: 'sig' },
    ]);
  });
});

describe('the name a Q-App publish goes under when it names none', () => {
  const OWN = 'QOwnAddress0000000000000000000000';
  const BUYER = 'QBuyerAddress00000000000000000000';
  const APP = { name: 'Opened-App', service: 'APP', tabId: 'tab-1' };
  /** Who Core says owns each name. */
  let owners: Record<string, string>;

  beforeEach(() => {
    localStorage.clear();
    resetChosenNameMemory();
    owners = { Publisher: OWN, Second: OWN };
    vi.mocked(getSaveWallet).mockResolvedValue({ address0: OWN } as any);
    vi.mocked(getNameInfo).mockResolvedValue('Publisher');
    vi.mocked(getAllUserNames).mockResolvedValue(['Publisher', 'Second']);
    vi.mocked(getNameOwner).mockImplementation(
      async (name) => owners[name] ?? null
    );
    vi.mocked(getFee).mockResolvedValue({ fee: '0.01' } as any);
    vi.mocked(getBalanceInfo).mockResolvedValue(100);
    vi.mocked(publishData).mockResolvedValue({ signature: 'sig' } as any);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true }));
  });

  /** The name a nameless publish went under, with a session grant (no window). */
  const nameOfGrantedPublish = async () => {
    vi.mocked(hasSessionPermission).mockReturnValue(true);
    await publishQDNResource(
      { service: 'DOCUMENT', identifier: 'profile', data64: 'aGk=' },
      null,
      true,
      APP
    );
    return vi
      .mocked(publishData)
      .mock.calls.map(
        ([args]) => (args as { registeredName: string }).registeredName
      );
  };

  /** The app in APP's tab signed in while 'Second' was chosen; then 'Third' was. */
  const tabGivenSecondThenThirdChosen = async () => {
    owners.Third = OWN;
    rememberAccountNames(OWN, ['Publisher', 'Second', 'Third']);
    chooseName(OWN, 'Second', 'Publisher');
    await expect(
      nameForApp(OWN, {
        ownAddress: OWN,
        primaryNameOf: async () => 'Publisher',
        nameOwnerOf: getNameOwner,
        tabId: APP.tabId,
      })
    ).resolves.toBe('Second');
    // Not reloaded since: the app still shows 'Second'.
    chooseName(OWN, 'Third', 'Publisher');
  };

  it('is the name its tab was given, not one chosen since (no window)', async () => {
    await tabGivenSecondThenThirdChosen();
    // The app reads its resource back under 'Second'.
    expect(await nameOfGrantedPublish()).toEqual(['Second']);
  });

  it('is the name its tab was given for the nameless resources of a multi-publish', async () => {
    await tabGivenSecondThenThirdChosen();
    vi.mocked(hasSessionPermission).mockReturnValue(false);
    const asked = simulatePermission(false);
    await expect(
      publishMultipleQDNResources(
        {
          resources: [
            { service: 'DOCUMENT', identifier: 'one', data64: 'aGk=' },
          ],
        },
        null,
        true,
        APP
      )
    ).rejects.toThrow('question:message.generic.user_declined_request');
    expect(
      asked[0].details.resources.map(
        (resource: { name: string }) => resource.name
      )
    ).toEqual(['Second']);
  });

  it('is the name chosen since once the name its tab was given was sold', async () => {
    await tabGivenSecondThenThirdChosen();
    owners.Second = BUYER;
    // Core's answer that the account owned it is kept for a while.
    const now = Date.now();
    const clock = vi
      .spyOn(Date, 'now')
      .mockReturnValue(now + NAME_OWNER_TTL_MS + 1000);
    try {
      expect(await nameOfGrantedPublish()).toEqual(['Third']);
    } finally {
      clock.mockRestore();
    }
  });

  it('is the chosen name for a tab never given one', async () => {
    rememberAccountNames(OWN, ['Publisher', 'Second']);
    chooseName(OWN, 'Second', 'Publisher');
    expect(await nameOfGrantedPublish()).toEqual(['Second']);
  });

  it('is the primary name once the chosen one was sold while Hub runs (no window)', async () => {
    rememberAccountNames(OWN, ['Publisher', 'Second']);
    chooseName(OWN, 'Second', 'Publisher');
    owners.Second = BUYER;
    expect(await nameOfGrantedPublish()).toEqual(['Publisher']);
  });

  it('is the primary name for a choice stored before this run that Core gives to another account', async () => {
    localStorage.setItem(
      `chosen-name-v1:${OWN}`,
      JSON.stringify({ chosen: 'Second', uses: {} })
    );
    owners.Second = BUYER;
    expect(await nameOfGrantedPublish()).toEqual(['Publisher']);
  });

  it('is the primary name for the nameless resources of a multi-publish once the chosen one was sold', async () => {
    rememberAccountNames(OWN, ['Publisher', 'Second']);
    chooseName(OWN, 'Second', 'Publisher');
    owners.Second = BUYER;
    const asked = simulatePermission(false);
    await expect(
      publishMultipleQDNResources(
        {
          resources: [
            { service: 'DOCUMENT', identifier: 'one', data64: 'aGk=' },
          ],
        },
        null,
        true,
        {}
      )
    ).rejects.toThrow('question:message.generic.user_declined_request');
    expect(
      asked[0].details.resources.map(
        (resource: { name: string }) => resource.name
      )
    ).toEqual(['Publisher']);
  });

  const publishOne = () =>
    publishQDNResource(
      { service: 'DOCUMENT', identifier: 'notes', data64: 'aGk=' },
      null,
      true
    );

  it('is the name chosen in the account panel', async () => {
    chooseName(OWN, 'Second', 'Publisher');
    const asked = simulatePermission(false);
    await expect(publishOne()).rejects.toThrow(
      'question:message.generic.user_declined_request'
    );
    expect(asked[0].text4).toBe('name: Second');
  });

  it('is the primary name without a choice', async () => {
    const asked = simulatePermission(false);
    await expect(publishOne()).rejects.toThrow(
      'question:message.generic.user_declined_request'
    );
    expect(asked[0].text4).toBe('name: Publisher');
  });

  it('is the chosen name for each resource of a multi-publish', async () => {
    chooseName(OWN, 'Second', 'Publisher');
    const asked = simulatePermission(false);
    await expect(
      publishMultipleQDNResources(
        {
          resources: [
            { service: 'DOCUMENT', identifier: 'one', data64: 'aGk=' },
            {
              service: 'DOCUMENT',
              identifier: 'two',
              name: 'Publisher',
              data64: 'aGk=',
            },
          ],
        },
        null,
        true,
        {}
      )
    ).rejects.toThrow('question:message.generic.user_declined_request');
    expect(
      asked[0].details.resources.map(
        (resource: { name: string }) => resource.name
      )
    ).toEqual(['Second', 'Publisher']);
  });
});
