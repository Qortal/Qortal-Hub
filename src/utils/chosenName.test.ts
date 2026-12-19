import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CHOSEN_NAME_CHANGE_EVENT,
  MAX_NAME_USES,
  NAME_OWNER_TTL_MS,
  chooseName,
  chosenNameFor,
  confirmedChosenName,
  filterNames,
  forgetNamesGivenToTabs,
  nameForApp,
  ownerFromNameAnswer,
  readNameUses,
  rememberAccountNames,
  resetChosenNameMemory,
  sortNamesForPicker,
  tabsGivenOtherName,
} from './chosenName';

const OWN = 'QOwnAddress0000000000000000000000';
const OTHER = 'QOtherAddress00000000000000000000';
const BUYER = 'QBuyerAddress00000000000000000000';

/** Core's answers on who owns each name; a missing name has no owner. */
let owners: Record<string, string | 'unreachable'>;
const nameOwnerOf = vi.fn(async (name: string) => {
  const owner = owners[name];
  if (owner === 'unreachable') return undefined;
  return owner ?? null;
});

describe('chosen name', () => {
  beforeEach(() => {
    localStorage.clear();
    resetChosenNameMemory();
  });

  it('keeps a choice per account', () => {
    rememberAccountNames(OWN, ['Publisher', 'Publisher Two']);
    chooseName(OWN, 'Publisher Two', 'Publisher', 1_000);
    expect(chosenNameFor(OWN)).toBe('Publisher Two');
    expect(chosenNameFor(OTHER)).toBeNull();
    expect(chosenNameFor(null)).toBeNull();
  });

  it('goes back to the primary name when that is chosen', () => {
    rememberAccountNames(OWN, ['Publisher', 'Publisher Two']);
    chooseName(OWN, 'Publisher Two', 'Publisher', 1_000);
    chooseName(OWN, 'Publisher', 'Publisher', 2_000);
    expect(chosenNameFor(OWN)).toBeNull();
    // Both choices count as uses.
    expect(readNameUses(OWN)).toEqual({
      Publisher: { count: 1, lastAt: 2_000 },
      'Publisher Two': { count: 1, lastAt: 1_000 },
    });
  });

  it('counts each choice and when it was last made', () => {
    chooseName(OWN, 'Second', 'Publisher', 1_000);
    chooseName(OWN, 'Second', 'Publisher', 3_000);
    expect(readNameUses(OWN).Second).toEqual({ count: 2, lastAt: 3_000 });
  });

  it('tells listeners when the choice changes', () => {
    const heard = vi.fn();
    document.addEventListener(CHOSEN_NAME_CHANGE_EVENT, heard);
    chooseName(OWN, 'Second', 'Publisher');
    document.removeEventListener(CHOSEN_NAME_CHANGE_EVENT, heard);
    expect(heard).toHaveBeenCalledTimes(1);
  });

  it('stops using a chosen name the account no longer owns', () => {
    chooseName(OWN, 'Sold Name', 'Publisher');
    rememberAccountNames(OWN, ['Publisher', 'Second']);
    expect(chosenNameFor(OWN)).toBeNull();
    // Forgotten for good: owning it again later needs a new choice.
    resetChosenNameMemory();
    expect(chosenNameFor(OWN)).toBeNull();
  });

  it('stops using a sold chosen name even when storage cannot be written', () => {
    chooseName(OWN, 'Sold Name', 'Publisher');
    const setItem = vi
      .spyOn(Storage.prototype, 'setItem')
      .mockImplementation(() => {
        throw new Error('full');
      });
    try {
      rememberAccountNames(OWN, ['Publisher', 'Second']);
      expect(chosenNameFor(OWN)).toBeNull();
    } finally {
      setItem.mockRestore();
    }
  });

  it('keeps a choice for this run of Hub when storage cannot be written', async () => {
    rememberAccountNames(OWN, ['Publisher', 'Second']);
    const setItem = vi
      .spyOn(Storage.prototype, 'setItem')
      .mockImplementation(() => {
        throw new DOMException('Quota exceeded', 'QuotaExceededError');
      });
    try {
      chooseName(OWN, 'Second', 'Publisher', 1_000);
      expect(chosenNameFor(OWN)).toBe('Second');
      expect(readNameUses(OWN).Second).toEqual({ count: 1, lastAt: 1_000 });
      owners = { Publisher: OWN, Second: OWN };
      await expect(
        nameForApp(OWN, {
          ownAddress: OWN,
          primaryNameOf: async () => 'Publisher',
          nameOwnerOf,
          tabId: 't1',
        })
      ).resolves.toBe('Second');
    } finally {
      setItem.mockRestore();
    }
    // Saved with the next choice storage takes.
    chooseName(OWN, 'Publisher', 'Publisher', 2_000);
    resetChosenNameMemory();
    expect(readNameUses(OWN)).toEqual({
      Publisher: { count: 1, lastAt: 2_000 },
      Second: { count: 1, lastAt: 1_000 },
    });
  });

  it('keeps a chosen name the account still owns', () => {
    chooseName(OWN, 'Second', 'Publisher');
    rememberAccountNames(OWN, ['Publisher', 'Second']);
    expect(chosenNameFor(OWN)).toBe('Second');
  });

  it("doesn't use a stored choice before Core lists the account's names in this run", () => {
    chooseName(OWN, 'Second', 'Publisher');
    resetChosenNameMemory();
    // Hub just started: the read hasn't finished, or it failed.
    expect(chosenNameFor(OWN)).toBeNull();
    const heard = vi.fn();
    document.addEventListener(CHOSEN_NAME_CHANGE_EVENT, heard);
    rememberAccountNames(OWN, ['Publisher', 'Second']);
    document.removeEventListener(CHOSEN_NAME_CHANGE_EVENT, heard);
    expect(chosenNameFor(OWN)).toBe('Second');
    expect(heard).toHaveBeenCalledTimes(1);
  });

  it('reads stored junk as no choice', () => {
    localStorage.setItem(`chosen-name-v1:${OWN}`, '{"chosen":7,"uses":[1]}');
    expect(chosenNameFor(OWN)).toBeNull();
    expect(readNameUses(OWN)).toEqual({});
    localStorage.setItem(`chosen-name-v1:${OWN}`, 'not json');
    expect(chosenNameFor(OWN)).toBeNull();
  });

  it('keeps the uses of at most MAX_NAME_USES names', () => {
    for (let index = 0; index <= MAX_NAME_USES; index += 1) {
      chooseName(OWN, `Name ${index}`, 'Publisher', index);
    }
    const uses = readNameUses(OWN);
    expect(Object.keys(uses)).toHaveLength(MAX_NAME_USES);
    // The newest choice is always kept.
    expect(uses[`Name ${MAX_NAME_USES}`]).toBeDefined();
  });
});

describe('picker order', () => {
  it('puts the most chosen first, then the most recent, then the primary', () => {
    const uses = {
      Often: { count: 5, lastAt: 10 },
      Lately: { count: 1, lastAt: 90 },
      Once: { count: 1, lastAt: 20 },
    };
    expect(
      sortNamesForPicker(
        ['alpha', 'Once', 'Publisher', 'Lately', 'Often', 'Beta'],
        uses,
        'Publisher'
      )
    ).toEqual(['Often', 'Lately', 'Once', 'Publisher', 'alpha', 'Beta']);
  });

  it('finds names in any case', () => {
    expect(filterNames(['Publisher', 'Second', 'Publish Two'], 'PUBL')).toEqual(
      ['Publisher', 'Publish Two']
    );
    expect(filterNames(['Publisher', 'Second'], '  ')).toEqual([
      'Publisher',
      'Second',
    ]);
  });
});

describe('the name Q-Apps get', () => {
  const primaryNameOf = vi.fn(async (address: string) =>
    address === OWN ? 'Publisher' : 'Someone Else'
  );

  const ask = (address: string, tabId = 't1') =>
    nameForApp(address, {
      ownAddress: OWN,
      primaryNameOf,
      nameOwnerOf,
      tabId,
    });

  beforeEach(() => {
    localStorage.clear();
    resetChosenNameMemory();
    primaryNameOf.mockClear();
    nameOwnerOf.mockClear();
    owners = { Publisher: OWN, Second: OWN };
  });
  afterEach(() => {
    resetChosenNameMemory();
    vi.restoreAllMocks();
  });

  it('gives the signed-in account its chosen name', async () => {
    chooseName(OWN, 'Second', 'Publisher');
    await expect(ask(OWN)).resolves.toBe('Second');
    expect(primaryNameOf).not.toHaveBeenCalled();
    expect(nameOwnerOf).toHaveBeenCalledWith('Second');
  });

  it('gives the primary name without a choice', async () => {
    await expect(ask(OWN)).resolves.toBe('Publisher');
  });

  it("gives another account's primary name, whatever this one chose", async () => {
    chooseName(OWN, 'Second', 'Publisher');
    await expect(ask(OTHER)).resolves.toBe('Someone Else');
  });

  it('remembers which name each tab was given', async () => {
    await ask(OWN, 't1');
    chooseName(OWN, 'Second', 'Publisher');
    await ask(OWN, 't2');
    // A tab that asked about another account is not counted.
    await ask(OTHER, 't3');

    expect(tabsGivenOtherName(OWN, ['t1', 't2', 't3'], 'Second')).toEqual([
      't1',
    ]);
    // Closed tabs are not offered.
    expect(tabsGivenOtherName(OWN, ['t2', 't3'], 'Second')).toEqual([]);
    expect(tabsGivenOtherName(OTHER, ['t1'], 'Second')).toEqual([]);

    forgetNamesGivenToTabs(OWN, ['t1']);
    expect(tabsGivenOtherName(OWN, ['t1', 't2'], 'Second')).toEqual([]);
  });
});

describe('a chosen name Core no longer gives the account', () => {
  const primaryNameOf = vi.fn(async (address: string) =>
    address === OWN ? 'Publisher' : address === BUYER ? 'Second' : ''
  );
  const ask = (address: string) =>
    nameForApp(address, {
      ownAddress: OWN,
      primaryNameOf,
      nameOwnerOf,
      tabId: 't1',
    });

  beforeEach(() => {
    localStorage.clear();
    resetChosenNameMemory();
    nameOwnerOf.mockClear();
    owners = { Publisher: OWN, Second: OWN };
    // Read when the account signed in; then 'Second' was chosen.
    rememberAccountNames(OWN, ['Publisher', 'Second']);
    chooseName(OWN, 'Second', 'Publisher');
  });
  afterEach(() => {
    resetChosenNameMemory();
    vi.restoreAllMocks();
  });

  it('is not given to a Q-App once Core gives it to another account, and is dropped', async () => {
    owners.Second = BUYER;
    const heard = vi.fn();
    document.addEventListener(CHOSEN_NAME_CHANGE_EVENT, heard);
    await expect(ask(OWN)).resolves.toBe('Publisher');
    document.removeEventListener(CHOSEN_NAME_CHANGE_EVENT, heard);
    // Hub's own views stop showing it too.
    expect(heard).toHaveBeenCalled();
    expect(chosenNameFor(OWN)).toBeNull();
    owners.Second = OWN;
    await expect(ask(OWN)).resolves.toBe('Publisher');
  });

  it('is dropped once Core has no such name (renamed)', async () => {
    delete owners.Second;
    await expect(confirmedChosenName(OWN, nameOwnerOf)).resolves.toBeNull();
    expect(chosenNameFor(OWN)).toBeNull();
  });

  it("is not given while Core can't say, and kept for when it can", async () => {
    owners.Second = 'unreachable';
    await expect(ask(OWN)).resolves.toBe('Publisher');
    expect(chosenNameFor(OWN)).toBe('Second');
    owners.Second = OWN;
    await expect(ask(OWN)).resolves.toBe('Second');
  });

  it("is checked again once Core's answer is older than NAME_OWNER_TTL_MS", async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    await expect(ask(OWN)).resolves.toBe('Second');
    // Sold while Hub runs.
    owners.Second = BUYER;
    now.mockReturnValue(1_000_000 + NAME_OWNER_TTL_MS);
    await expect(ask(OWN)).resolves.toBe('Second');
    expect(nameOwnerOf).toHaveBeenCalledTimes(1);
    now.mockReturnValue(1_000_000 + NAME_OWNER_TTL_MS + 1);
    await expect(ask(OWN)).resolves.toBe('Publisher');
  });

  it("is not given once Core gives it as another address's primary name", async () => {
    await expect(ask(OWN)).resolves.toBe('Second');
    owners.Second = BUYER;
    // A Q-App asks for the buyer's name: Core's answer is 'Second'.
    await expect(ask(BUYER)).resolves.toBe('Second');
    await expect(ask(OWN)).resolves.toBe('Publisher');
  });

  it('asks Core once for requests that overlap', async () => {
    await Promise.all([
      ask(OWN),
      ask(OWN),
      confirmedChosenName(OWN, nameOwnerOf),
    ]);
    expect(nameOwnerOf).toHaveBeenCalledTimes(1);
  });

  it('checks the name chosen while Core was asked about the earlier one', async () => {
    let answer: (owner: string) => void = () => {};
    nameOwnerOf.mockImplementationOnce(
      () => new Promise<string>((resolve) => (answer = resolve))
    );
    const asked = confirmedChosenName(OWN, nameOwnerOf);
    rememberAccountNames(OWN, ['Publisher', 'Second', 'Third']);
    owners.Third = OWN;
    chooseName(OWN, 'Third', 'Publisher');
    answer(OWN);
    await expect(asked).resolves.toBe('Third');
  });
});

describe("Core's answer to /names/{name}", () => {
  const answer = (status: number, body: unknown) => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  });

  it('gives the owner, null for no such name, undefined when unsure', async () => {
    await expect(
      ownerFromNameAnswer(answer(200, { name: 'Second', owner: OWN }))
    ).resolves.toBe(OWN);
    await expect(
      ownerFromNameAnswer(answer(404, { error: 401 }))
    ).resolves.toBeNull();
    await expect(ownerFromNameAnswer(answer(500, {}))).resolves.toBeUndefined();
    await expect(ownerFromNameAnswer(answer(200, {}))).resolves.toBeUndefined();
    await expect(
      ownerFromNameAnswer({
        ok: true,
        status: 200,
        json: async () => {
          throw new SyntaxError('not json');
        },
      })
    ).resolves.toBeUndefined();
  });
});
