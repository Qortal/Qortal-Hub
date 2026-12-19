import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { createStore, Provider } from 'jotai';

vi.mock('../../Chat/MessageDisplay', () => ({ extractComponents: vi.fn() }));
/** How a logo is made small: a canvas, which jsdom doesn't draw. */
const logos = vi.hoisted(() => ({
  make: vi.fn<(source: string) => Promise<string | null>>(),
}));
vi.mock('./privateAppLogos', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  makePinLogo: (source: string) => logos.make(source),
}));

import {
  isUsingImportExportSettingsAtom,
  sortablePinnedAppsAtom,
} from '../../../atoms/global';
import type { PinnedApp } from '../../../utils/pinnedAppsSettings';
import {
  localPinnedAppsTimestamp,
  pinnedAppsStorageKey,
  savePinnedAppsFor,
  setPinnedAppsAccount,
} from '../../../utils/pinnedAppsStorage';
import { loadQdnLogos, saveQdnLogos } from './privateAppLogos';
import {
  emptySavedApps,
  olderFieldsOf,
  recordStores,
  stableJson,
  toSavedAppsField,
} from './savedApps';
import {
  loadSavedAppsReplica,
  nothingCarried,
  oneAtATime,
  RECORD_DELAY_MS,
  saveSavedAppsBase,
  saveSavedAppsReplica,
  useHasUnsavedSavedApps,
  useRecordSavedAppsChanges,
  useSavedAppsSync,
} from './savedAppsSync';

const ADDRESS = 'Qaccount';
const START = 1_800_000_000_000;
/** SHA-256 of the bytes "logo", as hex. */
const HASH = '3598ce6f965b2481fe26316c06b30950c46ac7f8e7229f104aa78f579997668d';
const OTHER_HASH = 'a'.repeat(64);
const SMALL = 'data:image/webp;base64,c21hbGw=';
const OTHER_SMALL = 'data:image/webp;base64,b3RoZXI=';
const KEY = 'DOCUMENT|publisher|app-id';

const mail: PinnedApp = { name: 'Q-Mail', service: 'APP' };
const privatePin = (extra: Record<string, unknown> = {}): PinnedApp => ({
  isPrivate: true,
  isPreview: true,
  privateAppProperties: {
    name: 'Publisher',
    service: 'DOCUMENT',
    identifier: 'app-id',
    groupId: 7,
    appName: 'Opened-App',
    ...extra,
  },
});

const savedWith = (pins: PinnedApp[], at: number) =>
  recordStores(emptySavedApps(), { pins, data: null, order: null }, () => at)
    .apps;

/** This device read QDN's copy holding these pins. */
const signedInWith = (pins: PinnedApp[]) => {
  const apps = savedWith(pins, START - 1000);
  saveSavedAppsBase(ADDRESS, {
    updated: START - 500,
    hasCopy: true,
    hasBookmarks: true,
    carried: nothingCarried(),
    placeholders: [],
    seenAt: START - 500,
    apps,
  });
  saveSavedAppsReplica(ADDRESS, { seen: START - 1000, apps });
  return apps;
};

/** A newer copy on QDN, with the same pins and these logos. */
const foundWith = (
  pins: PinnedApp[],
  privateAppLogos?: unknown,
  updated = START - 100
) => {
  const apps = savedWith(pins, START - 1000);
  return {
    settings: {
      ...olderFieldsOf(apps),
      savedApps: toSavedAppsField(apps),
      ...(privateAppLogos ? { privateAppLogos } : {}),
    },
    updated,
  };
};

const kept = new Map<string, unknown>();

const render = (pins: PinnedApp[]) => {
  const store = createStore();
  store.set(sortablePinnedAppsAtom, pins as never);
  store.set(isUsingImportExportSettingsAtom, false as never);
  const { result } = renderHook(
    () => {
      useRecordSavedAppsChanges(ADDRESS);
      return {
        unsaved: useHasUnsavedSavedApps(ADDRESS, null),
        sync: useSavedAppsSync(),
      };
    },
    { wrapper: ({ children }) => <Provider store={store}>{children}</Provider> }
  );
  return { store, result };
};

/** Lets the recording run, as it does once changes have settled. */
const settle = async () => {
  await act(async () => {
    vi.advanceTimersByTime(RECORD_DELAY_MS + 50);
    await oneAtATime(async () => undefined);
  });
};

const pinsOf = (store: ReturnType<typeof createStore>) =>
  store.get(sortablePinnedAppsAtom) as PinnedApp[];

const storedPins = () =>
  JSON.parse(localStorage.getItem(pinnedAppsStorageKey(ADDRESS)) ?? 'null')
    ?.sortablePinnedApps;

const replicaJson = () =>
  stableJson([...(loadSavedAppsReplica(ADDRESS)?.apps.pins ?? [])]);

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(START);
  localStorage.clear();
  kept.clear();
  logos.make.mockReset();
  logos.make.mockImplementation(async () => SMALL);
  setPinnedAppsAccount(ADDRESS);
  (window as unknown as { appStorage: unknown }).appStorage = {
    get: async (key: string) => kept.get(key),
    set: async (key: string, value: unknown) => {
      kept.set(key, value);
    },
  };
});

afterEach(() => {
  vi.useRealTimers();
  setPinnedAppsAccount(null);
  delete (window as unknown as { appStorage?: unknown }).appStorage;
});

describe('logos a copy on QDN carries', () => {
  it('show on a private app pinned here without one, as nothing to save', async () => {
    signedInWith([mail, privatePin()]);
    const { store, result } = render([mail, privatePin()]);
    await settle();
    const recorded = replicaJson();

    await act(async () => {
      await result.current.sync.takeIn(
        ADDRESS,
        foundWith([mail, privatePin()], {
          [KEY]: { logo: SMALL, hash: HASH },
        })
      );
    });
    await settle();

    expect(pinsOf(store)).toEqual([
      mail,
      privatePin({ logo: SMALL, logoHash: HASH }),
    ]);
    expect(storedPins()).toEqual(pinsOf(store));
    // No change recorded, none to save.
    expect(replicaJson()).toBe(recorded);
    expect(result.current.unsaved).toBe(false);
  });

  it('keep the time the pins last changed here', async () => {
    signedInWith([privatePin()]);
    vi.setSystemTime(START - 50);
    savePinnedAppsFor(ADDRESS, [privatePin()]);
    vi.setSystemTime(START);
    const { result } = render([privatePin()]);
    await settle();

    await act(async () => {
      await result.current.sync.takeIn(
        ADDRESS,
        foundWith([privatePin()], { [KEY]: { logo: SMALL, hash: HASH } })
      );
    });

    expect(storedPins()).toEqual([privatePin({ logo: SMALL, logoHash: HASH })]);
    expect(localPinnedAppsTimestamp()).toBe(START - 50);
  });

  it('are remembered, and an older copy a node answers with doesn’t replace them', async () => {
    signedInWith([privatePin()]);
    const { result } = render([privatePin()]);
    await settle();
    await act(async () => {
      await result.current.sync.takeIn(
        ADDRESS,
        foundWith([privatePin()], { [KEY]: { logo: SMALL, hash: HASH } })
      );
    });
    await act(async () => {
      await result.current.sync.takeIn(
        ADDRESS,
        foundWith(
          [privatePin()],
          { [KEY]: { logo: OTHER_SMALL, hash: OTHER_HASH } },
          START - 300
        )
      );
    });

    expect(loadQdnLogos(ADDRESS)).toEqual({
      updated: START - 100,
      logos: { [KEY]: { logo: SMALL, hash: HASH } },
    });
  });

  it('come back on a private app pinned again by Revert, and stay saved', async () => {
    signedInWith([mail, privatePin()]);
    const { store, result } = render([mail, privatePin()]);
    await settle();
    await act(async () => {
      await result.current.sync.takeIn(
        ADDRESS,
        foundWith([mail, privatePin()], { [KEY]: { logo: SMALL, hash: HASH } })
      );
    });
    expect(pinsOf(store)[1]).toEqual(
      privatePin({ logo: SMALL, logoHash: HASH })
    );

    // Unpinned, then Revert.
    act(() => {
      store.set(sortablePinnedAppsAtom, [mail] as never);
    });
    await settle();
    await act(async () => {
      await result.current.sync.revert(ADDRESS);
    });
    await settle();

    expect(pinsOf(store)).toEqual([
      mail,
      privatePin({ logo: SMALL, logoHash: HASH }),
    ]);
    let prepared: Awaited<ReturnType<typeof result.current.sync.forSave>> =
      null;
    await act(async () => {
      prepared = await result.current.sync.forSave(ADDRESS);
    });
    expect(prepared?.logos).toEqual({ [KEY]: { logo: SMALL, hash: HASH } });
  });

  it('leave a logo this device has as it is', async () => {
    const mine = privatePin({ logo: OTHER_SMALL, logoHash: OTHER_HASH });
    signedInWith([mine]);
    const { store, result } = render([mine]);
    await settle();

    await act(async () => {
      await result.current.sync.takeIn(
        ADDRESS,
        foundWith([privatePin()], { [KEY]: { logo: SMALL, hash: HASH } })
      );
    });

    expect(pinsOf(store)).toEqual([mine]);
  });

  it('leave the pins alone when the copy carries none', async () => {
    signedInWith([privatePin()]);
    const { store, result } = render([privatePin()]);
    await settle();
    const before = pinsOf(store);

    await act(async () => {
      await result.current.sync.takeIn(ADDRESS, foundWith([privatePin()]));
    });

    expect(pinsOf(store)).toBe(before);
  });
});

describe('logos a save carries', () => {
  it('are this device’s small ones, a logo alone never a change to save', async () => {
    const mine = privatePin({ logo: SMALL, logoHash: HASH });
    signedInWith([mail, privatePin()]);
    const { result } = render([mail, mine]);
    await settle();

    expect(result.current.unsaved).toBe(false);
    let prepared: Awaited<ReturnType<typeof result.current.sync.forSave>> =
      null;
    await act(async () => {
      prepared = await result.current.sync.forSave(ADDRESS);
    });

    expect(prepared?.logos).toEqual({ [KEY]: { logo: SMALL, hash: HASH } });
    expect(logos.make).not.toHaveBeenCalled();
  });

  it('keep QDN’s for a pin that has none here', async () => {
    signedInWith([privatePin()]);
    saveQdnLogos(ADDRESS, {
      updated: START - 500,
      logos: { [KEY]: { logo: SMALL, hash: HASH } },
    });
    const { result } = render([privatePin()]);
    await settle();

    let prepared: Awaited<ReturnType<typeof result.current.sync.forSave>> =
      null;
    await act(async () => {
      prepared = await result.current.sync.forSave(ADDRESS);
    });

    expect(prepared?.logos).toEqual({ [KEY]: { logo: SMALL, hash: HASH } });
  });

  it('are what QDN carries once published', async () => {
    const mine = privatePin({ logo: SMALL, logoHash: HASH });
    signedInWith([privatePin()]);
    saveQdnLogos(ADDRESS, { updated: START - 500, logos: {} });
    const { result } = render([mine]);
    await settle();

    await act(async () => {
      const prepared = await result.current.sync.forSave(ADDRESS);
      await result.current.sync.markPublished(
        ADDRESS,
        prepared!.apps,
        prepared!.logos
      );
    });

    expect(loadQdnLogos(ADDRESS)).toEqual({
      updated: START - 500,
      logos: { [KEY]: { logo: SMALL, hash: HASH } },
    });
  });

  it('make a logo kept whole small, on the pin too', async () => {
    const whole = 'data:image/png;base64,bG9nbw==';
    signedInWith([privatePin()]);
    const { store, result } = render([privatePin({ logo: whole })]);
    await settle();
    const recorded = replicaJson();

    let prepared: Awaited<ReturnType<typeof result.current.sync.forSave>> =
      null;
    await act(async () => {
      prepared = await result.current.sync.forSave(ADDRESS);
    });
    await settle();

    expect(logos.make).toHaveBeenCalledWith(whole);
    expect(prepared?.logos).toEqual({ [KEY]: { logo: SMALL, hash: HASH } });
    expect(pinsOf(store)).toEqual([
      privatePin({ logo: SMALL, logoHash: HASH }),
    ]);
    expect(storedPins()).toEqual(pinsOf(store));
    expect(replicaJson()).toBe(recorded);
  });

  it('change no pin of another account that signed in meanwhile', async () => {
    const whole = 'data:image/png;base64,bG9nbw==';
    signedInWith([privatePin()]);
    const { store, result } = render([privatePin({ logo: whole })]);
    await settle();
    logos.make.mockImplementation(async () => {
      setPinnedAppsAccount('Qother');
      return SMALL;
    });

    await act(async () => {
      await result.current.sync.forSave(ADDRESS);
    });

    expect(pinsOf(store)).toEqual([privatePin({ logo: whole })]);
  });
});
