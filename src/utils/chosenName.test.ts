import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CHOSEN_NAME_CHANGE_EVENT,
  MAX_NAME_USES,
  chooseName,
  chosenNameFor,
  filterNames,
  forgetNamesGivenToTabs,
  nameForApp,
  readNameUses,
  rememberAccountNames,
  resetChosenNameMemory,
  sortNamesForPicker,
  tabsGivenOtherName,
} from './chosenName';

const OWN = 'QOwnAddress0000000000000000000000';
const OTHER = 'QOtherAddress00000000000000000000';

describe('chosen name', () => {
  beforeEach(() => {
    localStorage.clear();
    resetChosenNameMemory();
  });

  it('keeps a choice per account', () => {
    chooseName(OWN, 'Publisher Two', 'Publisher', 1_000);
    expect(chosenNameFor(OWN)).toBe('Publisher Two');
    expect(chosenNameFor(OTHER)).toBeNull();
    expect(chosenNameFor(null)).toBeNull();
  });

  it('goes back to the primary name when that is chosen', () => {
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

  it('keeps a chosen name the account still owns', () => {
    chooseName(OWN, 'Second', 'Publisher');
    rememberAccountNames(OWN, ['Publisher', 'Second']);
    expect(chosenNameFor(OWN)).toBe('Second');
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

  beforeEach(() => {
    localStorage.clear();
    resetChosenNameMemory();
    primaryNameOf.mockClear();
  });
  afterEach(() => {
    resetChosenNameMemory();
  });

  it('gives the signed-in account its chosen name', async () => {
    chooseName(OWN, 'Second', 'Publisher');
    await expect(
      nameForApp(OWN, { ownAddress: OWN, primaryNameOf, tabId: 't1' })
    ).resolves.toBe('Second');
    expect(primaryNameOf).not.toHaveBeenCalled();
  });

  it('gives the primary name without a choice', async () => {
    await expect(
      nameForApp(OWN, { ownAddress: OWN, primaryNameOf, tabId: 't1' })
    ).resolves.toBe('Publisher');
  });

  it("gives another account's primary name, whatever this one chose", async () => {
    chooseName(OWN, 'Second', 'Publisher');
    await expect(
      nameForApp(OTHER, { ownAddress: OWN, primaryNameOf, tabId: 't1' })
    ).resolves.toBe('Someone Else');
  });

  it('remembers which name each tab was given', async () => {
    await nameForApp(OWN, { ownAddress: OWN, primaryNameOf, tabId: 't1' });
    chooseName(OWN, 'Second', 'Publisher');
    await nameForApp(OWN, { ownAddress: OWN, primaryNameOf, tabId: 't2' });
    // A tab that asked about another account is not counted.
    await nameForApp(OTHER, { ownAddress: OWN, primaryNameOf, tabId: 't3' });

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
