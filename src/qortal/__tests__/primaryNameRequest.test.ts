import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// qortal-requests answers Q-App requests posted to Hub's own window. Only its
// GET_PRIMARY_NAME case runs here, so what else it imports is mocked.
vi.mock('../get', () => ({}));
vi.mock('../../background/background', async () =>
  (await import('./common')).backgroundFactory()
);
vi.mock('../../hooks/useQortalMessageListener', async () =>
  (await import('./common')).messageListenerFactory()
);
vi.mock('../../subscriptions/useInitializeMySubscriptions', () => ({
  triggerMemberGroupsFetch: vi.fn(),
}));
vi.mock('../../utils/chromeStorage', () => ({
  getData: vi.fn(),
  storeData: vi.fn(),
}));
vi.mock('../../utils/events', async () =>
  (await import('./common')).eventsFactory()
);
vi.mock('i18next', async () => (await import('./common')).i18nFactory());
vi.mock('../../i18n/i18n', async () =>
  (await import('./common')).i18nFactory()
);

import { getNameInfoForOthers } from '../../background/background';
import {
  chooseName,
  resetChosenNameMemory,
  tabsGivenOtherName,
} from '../../utils/chosenName';
import {
  clearAllSessionPermissions,
  setSessionPermissions,
} from '../qortal-requests';

const OWN = 'QOwnAddress0000000000000000000000';
const OTHER = 'QOtherAddress00000000000000000000';

let answers: any[];
let postMessage: ReturnType<typeof vi.spyOn>;

// A Q-App's request, as Hub's request bridge posts it.
const askName = async (address: string) => {
  window.dispatchEvent(
    new MessageEvent('message', {
      data: {
        type: 'backgroundMessage',
        action: 'GET_PRIMARY_NAME',
        requestId: `name-${answers.length}`,
        payload: { address },
        isExtension: true,
        appInfo: { name: 'Opened-App', service: 'APP', tabId: 'tab-1' },
      },
      origin: window.location.origin,
      source: window,
    })
  );
  const count = answers.length + 1;
  await vi.waitFor(() => expect(answers).toHaveLength(count));
  return answers[count - 1].payload;
};

const signIn = (address: string | null) => {
  (
    window as Window & { __qortalCurrentAddress?: string | null }
  ).__qortalCurrentAddress = address;
};

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  resetChosenNameMemory();
  answers = [];
  postMessage = vi
    .spyOn(window, 'postMessage')
    .mockImplementation((data: any) => {
      if (data?.type === 'backgroundMessageResponse') answers.push(data);
    });
  vi.mocked(getNameInfoForOthers).mockImplementation(async (address) =>
    address === OWN ? 'Publisher' : 'Someone Else'
  );
  signIn(OWN);
});

afterEach(() => {
  postMessage.mockRestore();
  signIn(null);
  clearAllSessionPermissions();
});

// The app signed in: the tab was given the account.
const giveAccount = () =>
  setSessionPermissions('tab-1', 'Opened-App', ['GET_USER_ACCOUNT']);

describe("a Q-App's GET_PRIMARY_NAME", () => {
  it('gets the name the signed-in account chose', async () => {
    chooseName(OWN, 'Second', 'Publisher');
    giveAccount();
    expect(await askName(OWN)).toBe('Second');
    // The tab that asked is known to hold that name.
    expect(tabsGivenOtherName(OWN, ['tab-1'], 'Publisher')).toEqual(['tab-1']);
  });

  it("gets the account's primary name without a choice", async () => {
    expect(await askName(OWN)).toBe('Publisher');
  });

  it("gets another account's primary name", async () => {
    chooseName(OWN, 'Second', 'Publisher');
    giveAccount();
    expect(await askName(OTHER)).toBe('Someone Else');
  });

  it("gets the node's answer for every address before it is given the account", async () => {
    chooseName(OWN, 'Second', 'Publisher');
    // Nothing tells the signed-in address apart from any other.
    expect(await askName(OWN)).toBe('Publisher');
    expect(await askName(OTHER)).toBe('Someone Else');
    expect(tabsGivenOtherName(OWN, ['tab-1'], 'Second')).toEqual([]);
  });

  it('gets primary names only while nobody is signed in', async () => {
    chooseName(OWN, 'Second', 'Publisher');
    giveAccount();
    signIn(null);
    expect(await askName(OWN)).toBe('Publisher');
  });
});
