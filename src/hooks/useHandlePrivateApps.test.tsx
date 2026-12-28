import { act, renderHook } from '@testing-library/react';
import { Provider, createStore } from 'jotai';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
// Initialises the shared i18n instance the hook's messages come from.
import '../i18n/i18n';

const NODE = 'http://127.0.0.1:12391';

vi.mock('../App', () => ({ getBaseApiReact: () => 'http://127.0.0.1:12391' }));
// As in src/test/setup.ts, plus the address the hook builds previews at.
vi.mock('../background/background', () => ({
  createEndpoint: async (path: string) => `http://127.0.0.1:12391${path}`,
  performPowTask: vi.fn(async () => ({ success: true, nonce: 0, hash: '00' })),
}));
vi.mock('../components/Apps/AppsNavBarDesktop', () => ({
  saveToLocalStorage: vi.fn(),
}));
vi.mock('../components/Chat/MessageDisplay', () => ({
  extractComponents: vi.fn(),
}));
/** How a logo is made small: a canvas, which jsdom doesn't draw. */
const logos = vi.hoisted(() => ({
  make: vi.fn<(source: string) => Promise<string | null>>(),
}));
vi.mock(
  '../components/Apps/AppsLauncher/privateAppLogos',
  async (importOriginal) => ({
    ...(await importOriginal<object>()),
    makePinLogo: (source: string) => logos.make(source),
  })
);

import { infoSnackGlobalAtom, sortablePinnedAppsAtom } from '../atoms/global';
import {
  emptySavedApps,
  olderFieldsOf,
  recordStores,
  toSavedAppsField,
} from '../components/Apps/AppsLauncher/savedApps';
import { useSavedAppsSync } from '../components/Apps/AppsLauncher/savedAppsSync';
import type { PinnedApp } from '../utils/pinnedAppsSettings';
import {
  localPinnedAppsTimestamp,
  pinnedAppsStorageKey,
  savePinnedAppsFor,
  setPinnedAppsAccount,
} from '../utils/pinnedAppsStorage';
import { useHandlePrivateApps } from './useHandlePrivateApps';
import { pinnedAppOfTab, useTogglePinnedApp } from './usePinnedApps';

const minter = {
  service: 'DOCUMENT',
  name: 'Minter',
  identifier: 'app-id',
  groupId: 42,
};
const APP_DATA = `${NODE}/arbitrary/DOCUMENT/Minter/app-id?encoding=base64`;
const PREVIEW_BUILD = `${NODE}/arbitrary/APP/Minter/zip?preview=true`;
const PREVIEW_URL = `${NODE}/render/hash/abc?secret=xyz`;

let store: ReturnType<typeof createStore>;
let messages: Record<string, any>[];
let events: { type: string; detail: any }[];
let sendMessage: ReturnType<typeof vi.fn>;
let fetchMock: ReturnType<typeof vi.fn>;

const record = (event: Event) => {
  events.push({ type: event.type, detail: (event as CustomEvent).detail });
};

const renderOpenApp = () => {
  const wrapper = ({ children }: { children: ReactNode }) => (
    <Provider store={store}>{children}</Provider>
  );
  return renderHook(() => useHandlePrivateApps(), { wrapper }).result.current
    .openApp;
};

const eventsOf = (type: string) =>
  events.filter((event) => event.type === type).map((event) => event.detail);

describe('useHandlePrivateApps openApp', () => {
  beforeEach(() => {
    store = createStore();
    messages = [];
    store.sub(infoSnackGlobalAtom, () => {
      const message = store.get(infoSnackGlobalAtom);
      if (message) messages.push(message);
    });
    events = [];
    document.addEventListener('addTab', record);
    document.addEventListener('closeGlobalSnackBar', record);

    fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === APP_DATA) {
        return { ok: true, status: 200, text: async () => 'ZW5jcnlwdGVk' };
      }
      if (url === PREVIEW_BUILD && init?.method === 'POST') {
        return {
          ok: true,
          status: 200,
          text: async () => '/render/hash/abc?secret=xyz',
        };
      }
      return { ok: false, status: 404, text: async () => '' };
    });
    vi.stubGlobal('fetch', fetchMock);
    sendMessage = vi.fn(async () =>
      btoa(JSON.stringify({ app: 'UEsDBA==', name: 'Minter Helper' }))
    );
    (window as any).sendMessage = sendMessage;
  });

  afterEach(() => {
    document.removeEventListener('addTab', record);
    document.removeEventListener('closeGlobalSnackBar', record);
    delete (window as any).sendMessage;
    vi.unstubAllGlobals();
  });

  const openedTab = expect.objectContaining({
    service: 'DOCUMENT',
    name: 'Minter',
    identifier: 'app-id',
    url: PREVIEW_URL,
    isPreview: true,
    isPrivate: true,
    privateAppProperties: { ...minter, appName: 'Minter Helper', logo: null },
  });

  it('opens the app with the addTab event when nothing else is asked', async () => {
    const openApp = renderOpenApp();
    let opened: boolean | undefined;
    await act(async () => {
      opened = await openApp(minter, false, undefined);
    });

    expect(opened).toBe(true);
    expect(eventsOf('addTab')).toEqual([{ data: openedTab }]);
    // Its messages, from fetching to opened, are marked as its own.
    const [first] = messages;
    expect(first.sourceId).toEqual(expect.any(String));
    expect(messages.map((message) => message.sourceId)).toEqual(
      messages.map(() => first.sourceId)
    );
    expect(messages[messages.length - 1]?.type).toBe('success');
  });

  it("builds the app under its publisher's whole name", async () => {
    const openApp = renderOpenApp();
    fetchMock.mockImplementation(async (url: string) => ({
      ok: true,
      status: 200,
      text: async () =>
        url.includes('/zip') ? '/render/hash/abc?secret=xyz' : 'ZW5jcnlwdGVk',
    }));
    await act(async () => {
      await openApp({ ...minter, name: 'What now?' }, false, undefined);
    });

    expect(fetchMock.mock.calls[0][0]).toBe(
      `${NODE}/arbitrary/${minter.service}/What%20now%3F/${minter.identifier}?encoding=base64`
    );
    expect(fetchMock).toHaveBeenCalledWith(
      `${NODE}/arbitrary/APP/What%20now%3F/zip?preview=true`,
      expect.objectContaining({ method: 'POST' })
    );
  });

  it('asks the node for nothing when the service is no service name', async () => {
    const openApp = renderOpenApp();
    await act(async () => {
      await openApp({ ...minter, service: 'Document' }, false, undefined);
    });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(messages[messages.length - 1]).toMatchObject({
      type: 'error',
      message: 'Invalid service name',
    });
  });

  it('gives the tab to openTab instead, when asked', async () => {
    const openApp = renderOpenApp();
    const openTab = vi.fn();
    let opened: boolean | undefined;
    await act(async () => {
      opened = await openApp(minter, false, undefined, {
        isWanted: () => true,
        openTab,
      });
    });

    expect(opened).toBe(true);
    expect(openTab).toHaveBeenCalledWith(openedTab);
    expect(eventsOf('addTab')).toEqual([]);
  });

  it.each([
    ['after the download', 1],
    ['after decrypting', 2],
    ['after the preview is built', 3],
  ])(
    'stops quietly once the app is no longer wanted, %s',
    async (_when, wantedChecks) => {
      const openApp = renderOpenApp();
      const openTab = vi.fn();
      let checks = 0;
      let opened: boolean | undefined;
      await act(async () => {
        opened = await openApp(minter, false, undefined, {
          isWanted: () => {
            checks += 1;
            return checks < wantedChecks;
          },
          openTab,
        });
      });

      expect(opened).toBe(false);
      expect(openTab).not.toHaveBeenCalled();
      expect(eventsOf('addTab')).toEqual([]);
      expect(sendMessage).toHaveBeenCalledTimes(wantedChecks >= 2 ? 1 : 0);
      expect(
        fetchMock.mock.calls.filter(([url]) => url === PREVIEW_BUILD)
      ).toHaveLength(wantedChecks >= 3 ? 1 : 0);
      // Its message closes, and says nothing more.
      expect(eventsOf('closeGlobalSnackBar')).toEqual([
        { sourceId: messages[0].sourceId },
      ]);
      expect(messages.map((message) => message.type)).not.toContain('error');
      expect(messages.map((message) => message.type)).not.toContain('success');
    }
  );

  it('reports a failure only while the app is still wanted', async () => {
    fetchMock.mockImplementation(async () => {
      throw new Error('offline');
    });
    const openApp = renderOpenApp();
    let wanted = true;
    await act(async () => {
      await openApp(minter, false, undefined, { isWanted: () => wanted });
    });
    expect(messages[messages.length - 1]).toMatchObject({
      type: 'error',
      message: 'offline',
    });

    messages = [];
    wanted = false;
    await act(async () => {
      await openApp(minter, false, undefined, { isWanted: () => wanted });
    });
    expect(messages.map((message) => message.type)).not.toContain('error');
    expect(eventsOf('closeGlobalSnackBar')).toEqual([
      { sourceId: messages[0].sourceId },
    ]);
  });

  describe('a pinned app’s logo, once the app is open', () => {
    const ACCOUNT = 'Qaccount';
    /** SHA-256 of the bytes "logo" and "new logo", as hex. */
    const HASH =
      '3598ce6f965b2481fe26316c06b30950c46ac7f8e7229f104aa78f579997668d';
    const NEW_HASH =
      '22e26db2bd325ae2985227a13bf4abc7011721d143ae01b0ce7398b90ff39c2a';
    const WHOLE = 'data:image/png;base64,bG9nbw==';
    const SMALL = 'data:image/webp;base64,c21hbGw=';
    const OTHER_SMALL = 'data:image/webp;base64,b3RoZXI=';
    /** A logo too big for a pin as it is: 12,288 bytes "A", and their hash. */
    const BIG = 'QUFB'.repeat(4_096);
    const BIG_WHOLE = `data:image/png;base64,${BIG}`;
    const BIG_HASH =
      'eca452a44280732ad0eb1282f3c56da88994fb686fb6b38fc1487e4664d2d15c';
    const publicPin = { name: 'Q-Mail', service: 'APP' };
    const minterPin = (extra: Record<string, unknown> = {}) => ({
      isPrivate: true,
      isPreview: true,
      privateAppProperties: { ...minter, appName: 'Minter Helper', ...extra },
    });

    const pins = () => store.get(sortablePinnedAppsAtom) as unknown[];
    const storedPins = () =>
      JSON.parse(localStorage.getItem(pinnedAppsStorageKey(ACCOUNT)) ?? 'null')
        ?.sortablePinnedApps;

    /** Opens it from the launcher, as a pin opens: not pinned again. */
    const open = async (logo = 'bG9nbw==', addToPinnedApps = false) => {
      sendMessage.mockImplementation(async () =>
        btoa(JSON.stringify({ app: 'UEsDBA==', name: 'Minter Helper', logo }))
      );
      const openApp = renderOpenApp();
      await act(async () => {
        await openApp(minter, addToPinnedApps, undefined);
      });
    };

    beforeEach(() => {
      localStorage.clear();
      setPinnedAppsAccount(ACCOUNT);
      logos.make.mockReset();
      logos.make.mockImplementation(async () => SMALL);
    });

    afterEach(() => {
      setPinnedAppsAccount(null);
    });

    it('shows on its pin, made small, after an open from the launcher', async () => {
      store.set(sortablePinnedAppsAtom, [publicPin, minterPin()] as never);
      await open();

      await vi.waitFor(() =>
        expect(pins()).toEqual([
          publicPin,
          minterPin({ logo: SMALL, logoHash: HASH }),
        ])
      );
      expect(logos.make).toHaveBeenCalledWith(WHOLE);
      expect(storedPins()).toEqual(pins());
      // The tab shows the whole logo.
      expect(eventsOf('addTab')[0].data.privateAppProperties.logo).toBe(WHOLE);
    });

    it('changes when the app has another logo', async () => {
      store.set(sortablePinnedAppsAtom, [
        minterPin({ logo: OTHER_SMALL, logoHash: HASH }),
      ] as never);
      await open('bmV3IGxvZ28=');

      await vi.waitFor(() =>
        expect(pins()).toEqual([minterPin({ logo: SMALL, logoHash: NEW_HASH })])
      );
    });

    it('isn’t made again when the pin shows the app’s logo', async () => {
      const shown = [minterPin({ logo: OTHER_SMALL, logoHash: HASH })];
      store.set(sortablePinnedAppsAtom, shown as never);
      await open();
      await act(async () => {});

      expect(logos.make).not.toHaveBeenCalled();
      expect(pins()).toBe(shown);
    });

    it('leaves the pins alone when the app isn’t pinned', async () => {
      const shown = [publicPin];
      store.set(sortablePinnedAppsAtom, shown as never);
      await open();
      await act(async () => {});

      expect(logos.make).not.toHaveBeenCalled();
      expect(pins()).toBe(shown);
      expect(storedPins()).toBeUndefined();
    });

    it('shows whole where it can’t be made small', async () => {
      logos.make.mockImplementation(async () => null);
      store.set(sortablePinnedAppsAtom, [minterPin()] as never);
      await open();

      await vi.waitFor(() =>
        expect(pins()).toEqual([minterPin({ logo: WHOLE, logoHash: HASH })])
      );
    });

    it('isn’t drawn or saved again at each open where it can’t be made small', async () => {
      logos.make.mockImplementation(async () => null);
      store.set(sortablePinnedAppsAtom, [minterPin()] as never);
      const setItem = vi.spyOn(Storage.prototype, 'setItem');
      const pinListWrites = () =>
        setItem.mock.calls.filter(
          ([key]) => key === pinnedAppsStorageKey(ACCOUNT)
        ).length;

      await open(BIG);
      await vi.waitFor(() =>
        expect(pins()).toEqual([
          minterPin({ logo: BIG_WHOLE, logoHash: BIG_HASH }),
        ])
      );
      const kept = pins();
      await open(BIG);
      await act(async () => {});
      await open(BIG);
      await act(async () => {});

      expect(logos.make).toHaveBeenCalledTimes(1);
      expect(pinListWrites()).toBe(1);
      expect(pins()).toBe(kept);

      // Another logo is still taken.
      logos.make.mockImplementation(async () => SMALL);
      await open('bmV3IGxvZ28=');
      await vi.waitFor(() =>
        expect(pins()).toEqual([minterPin({ logo: SMALL, logoHash: NEW_HASH })])
      );
      expect(logos.make).toHaveBeenCalledTimes(2);
      setItem.mockRestore();
    });

    it('makes a whole logo kept from before small at the next open', async () => {
      // As Private apps > Access, and Hubs before logos were made small, pin
      // it: whole, without a hash.
      store.set(sortablePinnedAppsAtom, [
        minterPin({ logo: BIG_WHOLE }),
      ] as never);
      await open(BIG);

      await vi.waitFor(() =>
        expect(pins()).toEqual([minterPin({ logo: SMALL, logoHash: BIG_HASH })])
      );
      expect(logos.make).toHaveBeenCalledWith(BIG_WHOLE);
    });

    it('is made small at the next open after it is pinned again from its tab', async () => {
      // A logo too big for a pin as it is, which the pin shows made small.
      store.set(sortablePinnedAppsAtom, [
        minterPin({ logo: SMALL, logoHash: BIG_HASH }),
      ] as never);
      sendMessage.mockImplementation(async () =>
        btoa(
          JSON.stringify({ app: 'UEsDBA==', name: 'Minter Helper', logo: BIG })
        )
      );
      const wrapper = ({ children }: { children: ReactNode }) => (
        <Provider store={store}>{children}</Provider>
      );
      const { result } = renderHook(
        () => ({ priv: useHandlePrivateApps(), toggle: useTogglePinnedApp() }),
        { wrapper }
      );
      // As the launcher opens it: with its pin's properties.
      const openFromPin = async () => {
        await act(async () => {
          await result.current.priv.openApp(
            (pins()[0] as PinnedApp).privateAppProperties,
            false,
            undefined
          );
        });
      };

      await openFromPin();
      await act(async () => {});
      expect(logos.make).not.toHaveBeenCalled();

      // Unpinned, then pinned again, with its tab's pin button.
      const fromTab = pinnedAppOfTab(eventsOf('addTab')[0].data);
      act(() => result.current.toggle(fromTab));
      expect(pins()).toEqual([]);
      act(() => result.current.toggle(fromTab));
      expect((pins()[0] as PinnedApp).privateAppProperties?.logo).toBe(
        BIG_WHOLE
      );

      await openFromPin();
      await vi.waitFor(() =>
        expect(pins()).toEqual([minterPin({ logo: SMALL, logoHash: BIG_HASH })])
      );
      expect(logos.make).toHaveBeenCalledWith(BIG_WHOLE);
    });

    it('gives a pin without a logo one, also when it has the logo’s hash', async () => {
      // Kept from an earlier Hub, whose tabs carried the hash of the pin they
      // were opened from: pinned again from a tab opened while the app had no
      // logo.
      store.set(sortablePinnedAppsAtom, [
        minterPin({ logo: null, logoHash: HASH }),
      ] as never);
      await open();

      await vi.waitFor(() =>
        expect(pins()).toEqual([minterPin({ logo: SMALL, logoHash: HASH })])
      );
    });

    it.each([
      ['text that isn’t a picture', 'not a logo'],
      [
        'a picture of a type pins don’t keep',
        'data:image/svg+xml;base64,PHN2Zz4=',
      ],
      ['a logo too big for a pin that isn’t the app’s', BIG_WHOLE],
      ['a number', 42],
    ])(
      'is made again where the pin has the logo’s hash with %s',
      async (_what, kept) => {
        store.set(sortablePinnedAppsAtom, [
          minterPin({ logo: kept, logoHash: HASH }),
        ] as never);
        await open();

        await vi.waitFor(() =>
          expect(pins()).toEqual([minterPin({ logo: SMALL, logoHash: HASH })])
        );
        expect(logos.make).toHaveBeenCalledWith(WHOLE);
      }
    );

    it('goes to no other account that signs in meanwhile', async () => {
      let finish: (logo: string) => void = () => undefined;
      logos.make.mockImplementation(
        () => new Promise<string>((resolve) => (finish = resolve))
      );
      const shown = [minterPin()];
      store.set(sortablePinnedAppsAtom, shown as never);
      await open();
      await vi.waitFor(() => expect(logos.make).toHaveBeenCalled());

      setPinnedAppsAccount('Qother');
      await act(async () => {
        finish(SMALL);
      });

      expect(pins()).toBe(shown);
      expect(storedPins()).toBeUndefined();
    });

    it('goes to no other account that signs in while the app downloads', async () => {
      let release: () => void = () => undefined;
      fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
        if (url === APP_DATA) {
          await new Promise<void>((resolve) => (release = resolve));
          return { ok: true, status: 200, text: async () => 'ZW5jcnlwdGVk' };
        }
        if (url === PREVIEW_BUILD && init?.method === 'POST') {
          return {
            ok: true,
            status: 200,
            text: async () => '/render/hash/abc?secret=xyz',
          };
        }
        return { ok: false, status: 404, text: async () => '' };
      });
      sendMessage.mockImplementation(async () =>
        btoa(
          JSON.stringify({
            app: 'UEsDBA==',
            name: 'Minter Helper',
            logo: 'bG9nbw==',
          })
        )
      );
      store.set(sortablePinnedAppsAtom, [minterPin()] as never);
      const openApp = renderOpenApp();
      let opening: Promise<unknown> = Promise.resolve();
      act(() => {
        opening = openApp(minter, false, undefined);
      });
      await vi.waitFor(() =>
        expect(fetchMock).toHaveBeenCalledWith(APP_DATA, expect.anything())
      );

      // Another account with the same app pinned signs in.
      setPinnedAppsAccount('Qother');
      const othersPins = [minterPin()];
      store.set(sortablePinnedAppsAtom, othersPins as never);
      await act(async () => {
        release();
        await opening;
      });
      await act(async () => {});

      expect(logos.make).not.toHaveBeenCalled();
      expect(pins()).toBe(othersPins);
      expect(localStorage.getItem(pinnedAppsStorageKey('Qother'))).toBeNull();
    });

    it('keeps the time the pins last changed', async () => {
      const now = vi.spyOn(Date, 'now').mockReturnValue(1_000);
      savePinnedAppsFor(ACCOUNT, [minterPin()]);
      store.set(sortablePinnedAppsAtom, [minterPin()] as never);
      now.mockReturnValue(9_000);
      await open();

      await vi.waitFor(() =>
        expect(storedPins()).toEqual([
          minterPin({ logo: SMALL, logoHash: HASH }),
        ])
      );
      expect(localPinnedAppsTimestamp()).toBe(1_000);
      now.mockRestore();
    });

    it('never undoes a change another device saved, at a first sign-in', async () => {
      // This Hub's pins, kept before another device removed Q-Mail and saved.
      const now = vi.spyOn(Date, 'now').mockReturnValue(1_000);
      savePinnedAppsFor(ACCOUNT, [publicPin, minterPin()]);
      store.set(sortablePinnedAppsAtom, [publicPin, minterPin()] as never);
      const before = recordStores(
        emptySavedApps(),
        { pins: [publicPin, minterPin()], data: null, order: null },
        () => 500
      ).apps;
      const after = recordStores(
        before,
        { pins: [minterPin()], data: null, order: null },
        () => 1_500
      ).apps;
      const found = {
        settings: {
          ...olderFieldsOf(after),
          savedApps: toSavedAppsField(after),
        },
        updated: 2_000,
      };
      now.mockReturnValue(9_000);
      const wrapper = ({ children }: { children: ReactNode }) => (
        <Provider store={store}>{children}</Provider>
      );
      const { result } = renderHook(
        () => ({ priv: useHandlePrivateApps(), sync: useSavedAppsSync() }),
        { wrapper }
      );

      // The app is opened before the settings are read.
      sendMessage.mockImplementation(async () =>
        btoa(
          JSON.stringify({
            app: 'UEsDBA==',
            name: 'Minter Helper',
            logo: 'bG9nbw==',
          })
        )
      );
      await act(async () => {
        await result.current.priv.openApp(minter, false, undefined);
      });
      await vi.waitFor(() =>
        expect(storedPins()?.[1]?.privateAppProperties?.logoHash).toBe(HASH)
      );
      await act(async () => {
        await result.current.sync.takeIn(ACCOUNT, found);
      });

      expect(pins()).toEqual([minterPin({ logo: SMALL, logoHash: HASH })]);
      now.mockRestore();
    });

    it('stays pinned once, as it was pinned, when an update pins it with its name as the node writes it', async () => {
      // Pinned from the Access form with the name typed in lower case; the
      // publish of an update opens it pinned, with the name as registered.
      store.set(sortablePinnedAppsAtom, [
        publicPin,
        minterPin({ name: 'minter' }),
      ] as never);
      await open('bG9nbw==', true);

      await vi.waitFor(() =>
        expect(pins()).toEqual([
          publicPin,
          minterPin({ name: 'minter', logo: SMALL, logoHash: HASH }),
        ])
      );
      expect(storedPins()).toEqual(pins());
    });

    it('is pinned once again when an older Hub left it pinned twice', async () => {
      store.set(sortablePinnedAppsAtom, [
        minterPin(),
        publicPin,
        minterPin({ name: 'minter' }),
      ] as never);
      await open('bG9nbw==', true);

      await vi.waitFor(() =>
        expect(pins()).toEqual([
          minterPin({ logo: SMALL, logoHash: HASH }),
          publicPin,
        ])
      );
    });

    it('is pinned made small when the app is pinned as it opens', async () => {
      store.set(sortablePinnedAppsAtom, [] as never);
      await open('bG9nbw==', true);

      await vi.waitFor(() =>
        expect(pins()).toEqual([minterPin({ logo: SMALL, logoHash: HASH })])
      );
      expect(storedPins()).toEqual(pins());
    });

    it('is pinned made small as it opens, also when opened with a pin’s hash', async () => {
      // No caller pins it with a pin's properties today: the pin made as it
      // opens keeps no hash it was opened with.
      store.set(sortablePinnedAppsAtom, [] as never);
      sendMessage.mockImplementation(async () =>
        btoa(
          JSON.stringify({ app: 'UEsDBA==', name: 'Minter Helper', logo: BIG })
        )
      );
      const openApp = renderOpenApp();
      await act(async () => {
        await openApp(
          { ...minter, logo: SMALL, logoHash: BIG_HASH },
          true,
          undefined
        );
      });

      await vi.waitFor(() =>
        expect(pins()).toEqual([minterPin({ logo: SMALL, logoHash: BIG_HASH })])
      );
    });
  });
});
