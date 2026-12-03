import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The account a signed-in Q-App gets (GET_USER_ACCOUNT), with the account's
// names. Factories live in ./common.ts, as for the other get.ts tests.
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

import { getUserAccount } from '../get';
import { getPermission } from '../qortal-requests';
import { getNameOwner, getSaveWallet } from '../../background/background';
import { getNameInfo } from '../../encryption/encryption';
import {
  chooseName,
  rememberAccountNames,
  resetChosenNameMemory,
  tabsGivenOtherName,
} from '../../utils/chosenName';

const OWN = 'QOwnAddress0000000000000000000000';
const BUYER = 'QBuyerAddress00000000000000000000';
const app = { name: 'Opened-App', service: 'APP', tabId: 'tab-1' };

/** Who Core says owns each name. */
let owners: Record<string, string>;

beforeEach(() => {
  localStorage.clear();
  resetChosenNameMemory();
  // "Always authenticate" ticked: no window to answer.
  vi.mocked(getPermission).mockResolvedValue(true);
  vi.mocked(getSaveWallet).mockResolvedValue({
    address0: OWN,
    publicKey: 'own-public-key',
  } as any);
  vi.mocked(getNameInfo).mockResolvedValue('Publisher');
  owners = { Publisher: OWN, 'Second Name': OWN };
  vi.mocked(getNameOwner).mockImplementation(
    async (name) => owners[name] ?? null
  );
});
afterEach(() => {
  vi.clearAllMocks();
});

describe('GET_USER_ACCOUNT', () => {
  it('gives the chosen name and the primary name apart', async () => {
    chooseName(OWN, 'Second Name', 'Publisher');
    await expect(
      getUserAccount({ isFromExtension: true, appInfo: app })
    ).resolves.toEqual({
      address: OWN,
      publicKey: 'own-public-key',
      name: 'Second Name',
      primaryName: 'Publisher',
    });
    // The tab now holds that name.
    expect(tabsGivenOtherName(OWN, ['tab-1'], 'Publisher')).toEqual(['tab-1']);
  });

  it('gives the primary name as both without a choice', async () => {
    await expect(
      getUserAccount({ isFromExtension: true, appInfo: app })
    ).resolves.toMatchObject({ name: 'Publisher', primaryName: 'Publisher' });
  });

  it('still signs in when the names cannot be read', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(getNameInfo).mockRejectedValue(new Error('node unreachable'));
    await expect(
      getUserAccount({ isFromExtension: true, appInfo: app })
    ).resolves.toEqual({ address: OWN, publicKey: 'own-public-key' });
  });
});

describe('GET_USER_ACCOUNT for a chosen name Core no longer gives the account', () => {
  it('gives the primary name once the chosen one was sold while Hub runs', async () => {
    rememberAccountNames(OWN, ['Publisher', 'Second Name']);
    chooseName(OWN, 'Second Name', 'Publisher');
    owners['Second Name'] = BUYER;
    await expect(
      getUserAccount({ isFromExtension: true, appInfo: app })
    ).resolves.toMatchObject({ name: 'Publisher', primaryName: 'Publisher' });
  });

  it('gives the primary name for a choice stored before this run that Core gives to another account', async () => {
    // Hub just started: its read of the account's names hasn't finished.
    localStorage.setItem(
      `chosen-name-v1:${OWN}`,
      JSON.stringify({ chosen: 'Second Name', uses: {} })
    );
    owners['Second Name'] = BUYER;
    await expect(
      getUserAccount({ isFromExtension: true, appInfo: app })
    ).resolves.toMatchObject({ name: 'Publisher', primaryName: 'Publisher' });
  });

  it("gives the primary name while Core can't say who owns the chosen one", async () => {
    chooseName(OWN, 'Second Name', 'Publisher');
    vi.mocked(getNameOwner).mockResolvedValue(undefined);
    await expect(
      getUserAccount({ isFromExtension: true, appInfo: app })
    ).resolves.toMatchObject({ name: 'Publisher', primaryName: 'Publisher' });
  });
});
