import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../Chat/MessageDisplay', () => ({ extractComponents: vi.fn() }));

import type { PinnedApp } from '../../../utils/pinnedAppsSettings';
import {
  isPinLogo,
  loadQdnLogos,
  logosForSave,
  logosOfPins,
  makePinLogo,
  MAX_PIN_LOGO_LENGTH,
  MAX_SAVED_LOGOS,
  PIN_LOGO_LOAD_MS,
  pinLogoHash,
  pinLogoOf,
  pinShowsLogo,
  qdnLogosKey,
  readSavedLogos,
  savedLogosField,
  saveQdnLogos,
  withPinLogo,
  withSavedLogos,
} from './privateAppLogos';

/** SHA-256 of the bytes "logo" and "new logo", as hex. */
const HASH = '3598ce6f965b2481fe26316c06b30950c46ac7f8e7229f104aa78f579997668d';
const NEW_HASH =
  '22e26db2bd325ae2985227a13bf4abc7011721d143ae01b0ce7398b90ff39c2a';
const SMALL = 'data:image/webp;base64,c21hbGw=';
const OTHER_SMALL = 'data:image/webp;base64,b3RoZXI=';
/** A logo kept whole, from before logos were made small. */
const BIG = `data:image/png;base64,${'A'.repeat(MAX_PIN_LOGO_LENGTH)}`;

const KEY = 'DOCUMENT|publisher|app-id';

const privatePin = (
  logo?: string | null,
  logoHash?: string,
  identifier = 'app-id'
): PinnedApp => ({
  isPrivate: true,
  isPreview: true,
  privateAppProperties: {
    name: 'Publisher',
    service: 'DOCUMENT',
    identifier,
    groupId: 7,
    appName: 'Opened-App',
    ...(logo !== undefined ? { logo } : {}),
    ...(logoHash ? { logoHash } : {}),
  },
});

const publicPin: PinnedApp = { name: 'Q-Mail', service: 'APP' };

describe('which logos a pin keeps and a save carries', () => {
  it('takes a small image data URL only', () => {
    expect(isPinLogo(SMALL)).toBe(true);
    expect(isPinLogo('data:image/png;base64,c21hbGw=')).toBe(true);
    expect(isPinLogo(BIG)).toBe(false);
    expect(isPinLogo('data:image/svg+xml;base64,PHN2Zz4=')).toBe(false);
    expect(isPinLogo('data:text/html;base64,PGI+')).toBe(false);
    expect(isPinLogo('https://example.com/logo.png')).toBe(false);
    expect(isPinLogo(`${SMALL}"`)).toBe(false);
    expect(isPinLogo(null)).toBe(false);
  });

  it('hashes the logo as the app holds it, in base64', () => {
    expect(pinLogoHash('bG9nbw==')).toBe(HASH);
    expect(pinLogoHash('')).toBeNull();
    expect(pinLogoHash(null)).toBeNull();
  });

  it('saves a pin’s logo only when it is small and has the app logo’s hash', () => {
    expect(pinLogoOf(privatePin(SMALL, HASH))).toEqual({
      logo: SMALL,
      hash: HASH,
    });
    expect(pinLogoOf(privatePin(SMALL))).toBeNull();
    expect(pinLogoOf(privatePin(BIG, HASH))).toBeNull();
    expect(pinLogoOf(privatePin(null))).toBeNull();
    expect(pinLogoOf(publicPin)).toBeNull();
  });

  it('counts a pin as showing the app’s logo only with its hash and a pin logo or the whole logo', () => {
    // BIG stands for the app's whole logo, too big for a pin.
    const otherWhole = `data:image/png;base64,${'B'.repeat(MAX_PIN_LOGO_LENGTH)}`;
    expect(pinShowsLogo(privatePin(SMALL, HASH), HASH, BIG)).toBe(true);
    expect(pinShowsLogo(privatePin(BIG, HASH), HASH, BIG)).toBe(true);
    expect(pinShowsLogo(privatePin(BIG, HASH), HASH, otherWhole)).toBe(false);
    expect(pinShowsLogo(privatePin(SMALL, NEW_HASH), HASH, BIG)).toBe(false);
    expect(pinShowsLogo(privatePin(BIG), HASH, BIG)).toBe(false);
    expect(pinShowsLogo(privatePin('not a logo', HASH), HASH, BIG)).toBe(false);
    expect(pinShowsLogo(privatePin(undefined, HASH), HASH, undefined)).toBe(
      false
    );
    expect(pinShowsLogo(privatePin(SMALL), undefined, BIG)).toBe(false);
    expect(
      pinShowsLogo({ ...privatePin(BIG, HASH), isPrivate: false }, HASH, BIG)
    ).toBe(false);
  });
});

describe('reading the logos a settings copy carries', () => {
  it('keeps the entries with the right shape and leaves the others out', () => {
    expect(
      readSavedLogos({
        privateAppLogos: {
          [KEY]: { logo: SMALL, hash: HASH },
          'DOCUMENT|publisher|big': { logo: BIG, hash: HASH },
          'DOCUMENT|publisher|svg': {
            logo: 'data:image/svg+xml;base64,PHN2Zz4=',
            hash: HASH,
          },
          'DOCUMENT|publisher|no-hash': { logo: SMALL },
          'DOCUMENT|publisher|short-hash': { logo: SMALL, hash: 'abc' },
          'DOCUMENT|publisher|empty': null,
        },
      })
    ).toEqual({ [KEY]: { logo: SMALL, hash: HASH } });
  });

  it('finds none in settings without the field, or with it in another shape', () => {
    expect(readSavedLogos(null)).toEqual({});
    expect(readSavedLogos({ sortablePinnedApps: [] })).toEqual({});
    expect(readSavedLogos({ privateAppLogos: [SMALL] })).toEqual({});
    expect(readSavedLogos({ privateAppLogos: 'logo' })).toEqual({});
  });

  it(`reads at most ${MAX_SAVED_LOGOS}`, () => {
    const field = Object.fromEntries(
      Array.from({ length: MAX_SAVED_LOGOS + 5 }, (_, index) => [
        `DOCUMENT|publisher|app-${index}`,
        { logo: SMALL, hash: HASH },
      ])
    );
    expect(
      Object.keys(readSavedLogos({ privateAppLogos: field }))
    ).toHaveLength(MAX_SAVED_LOGOS);
  });

  it('writes the field only when there are logos', () => {
    expect(savedLogosField({})).toEqual({});
    expect(savedLogosField(null)).toEqual({});
    expect(savedLogosField({ [KEY]: { logo: SMALL, hash: HASH } })).toEqual({
      privateAppLogos: { [KEY]: { logo: SMALL, hash: HASH } },
    });
  });
});

describe('giving pins the logos a copy carries', () => {
  it('fills a private app pinned without a logo, and only that one', () => {
    const pins = [
      publicPin,
      privatePin(),
      privatePin(OTHER_SMALL, NEW_HASH, 'other-id'),
    ];
    const filled = withSavedLogos(pins, {
      [KEY]: { logo: SMALL, hash: HASH },
      'DOCUMENT|publisher|other-id': { logo: SMALL, hash: HASH },
    });
    expect(filled).toEqual([
      publicPin,
      privatePin(SMALL, HASH),
      // A logo here stays: opening the app is what changes it.
      privatePin(OTHER_SMALL, NEW_HASH, 'other-id'),
    ]);
  });

  it('gives back the same list when no pin needs one', () => {
    const pins = [publicPin, privatePin(SMALL, HASH)];
    expect(
      withSavedLogos(pins, { [KEY]: { logo: OTHER_SMALL, hash: NEW_HASH } })
    ).toBe(pins);
    expect(withSavedLogos(pins, {})).toBe(pins);
  });

  it('puts an opened app’s logo on its pin, and nowhere else', () => {
    const pins = [publicPin, privatePin(BIG), privatePin(null, undefined, 'x')];
    const next = withPinLogo(pins, KEY, { logo: SMALL, hash: HASH });
    expect(next).toEqual([
      publicPin,
      privatePin(SMALL, HASH),
      privatePin(null, undefined, 'x'),
    ]);
    expect(withPinLogo(next, KEY, { logo: SMALL, hash: HASH })).toBe(next);
    expect(
      withPinLogo(pins, 'DOCUMENT|publisher|gone', { logo: SMALL, hash: HASH })
    ).toBe(pins);
  });
});

describe('QDN’s logos, as last read or saved here', () => {
  it('are kept per account, and read back checked', () => {
    localStorage.clear();
    saveQdnLogos('Qaccount', {
      updated: 5,
      logos: { [KEY]: { logo: SMALL, hash: HASH } },
    });
    expect(loadQdnLogos('Qaccount')).toEqual({
      updated: 5,
      logos: { [KEY]: { logo: SMALL, hash: HASH } },
    });
    expect(loadQdnLogos('Qother')).toBeNull();

    localStorage.setItem(
      qdnLogosKey('Qother'),
      JSON.stringify({
        updated: 'soon',
        logos: { [KEY]: { logo: BIG, hash: HASH } },
      })
    );
    expect(loadQdnLogos('Qother')).toEqual({ updated: null, logos: {} });
    localStorage.setItem(qdnLogosKey('Qother'), 'not json');
    expect(loadQdnLogos('Qother')).toBeNull();
  });

  it('are the pins’ own small logos, when taken from pins', () => {
    expect(
      logosOfPins([
        publicPin,
        privatePin(SMALL, HASH),
        privatePin(BIG, HASH, 'b'),
      ])
    ).toEqual({ [KEY]: { logo: SMALL, hash: HASH } });
    expect(logosOfPins(null)).toEqual({});
  });
});

describe('the logos a save carries', () => {
  it('takes QDN’s for a pin without one here, never over this device’s', async () => {
    const qdn = {
      [KEY]: { logo: OTHER_SMALL, hash: NEW_HASH },
      'DOCUMENT|publisher|other-id': { logo: OTHER_SMALL, hash: NEW_HASH },
      'DOCUMENT|publisher|unpinned': { logo: OTHER_SMALL, hash: NEW_HASH },
    };
    const result = await logosForSave(
      [privatePin(), privatePin(null, undefined, 'other-id')],
      [privatePin(SMALL, HASH), privatePin(null, undefined, 'other-id')],
      async () => null,
      qdn
    );
    expect(result.logos).toEqual({
      [KEY]: { logo: SMALL, hash: HASH },
      'DOCUMENT|publisher|other-id': { logo: OTHER_SMALL, hash: NEW_HASH },
    });
  });

  it('takes each saved private app’s small logo from this device’s pin', async () => {
    const makeLogo = vi.fn(async () => SMALL);
    const pins = [publicPin, privatePin(SMALL, HASH)];
    const result = await logosForSave(
      [publicPin, privatePin(), privatePin(null, undefined, 'unlogoed')],
      pins,
      makeLogo
    );
    expect(result.logos).toEqual({ [KEY]: { logo: SMALL, hash: HASH } });
    expect(result.pins).toBe(pins);
    expect(makeLogo).not.toHaveBeenCalled();
  });

  it('leaves out a pin the save doesn’t publish', async () => {
    const result = await logosForSave([publicPin], [privatePin(SMALL, HASH)]);
    expect(result.logos).toEqual({});
  });

  it('makes a logo kept too big small, on the pin too, with its hash', async () => {
    const whole = 'data:image/png;base64,bG9nbw==';
    const makeLogo = vi.fn(async () => SMALL);
    // A small one without a hash was kept whole before, as develop did.
    const pins = [privatePin(whole)];
    const result = await logosForSave([privatePin()], pins, makeLogo);
    expect(makeLogo).toHaveBeenCalledWith(whole);
    expect(result.logos).toEqual({ [KEY]: { logo: SMALL, hash: HASH } });
    expect(result.pins).toEqual([privatePin(SMALL, HASH)]);
  });

  it('leaves out a logo that can’t be made small', async () => {
    const pins = [privatePin(BIG)];
    const result = await logosForSave([privatePin()], pins, async () => null);
    expect(result.logos).toEqual({});
    expect(result.pins).toBe(pins);
  });
});

describe('making a logo small', () => {
  type FakeImage = {
    onload: (() => void) | null;
    onerror: (() => void) | null;
    naturalWidth: number;
    naturalHeight: number;
    src: string;
  };

  const drawn: { width: number; height: number }[] = [];
  let urls: Record<string, string>;
  let size = { width: 400, height: 200 };
  let loads: 'load' | 'error' | 'never' = 'load';
  let hasContext = true;

  const stubPictures = () => {
    drawn.length = 0;
    class Picture implements FakeImage {
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      naturalWidth = size.width;
      naturalHeight = size.height;
      set src(_value: string) {
        if (loads === 'load') queueMicrotask(() => this.onload?.());
        if (loads === 'error') queueMicrotask(() => this.onerror?.());
      }
      get src() {
        return '';
      }
    }
    vi.stubGlobal('Image', Picture);
    const createElement = document.createElement.bind(document);
    vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => {
      if (tag !== 'canvas') return createElement(tag);
      const canvas = {
        width: 0,
        height: 0,
        getContext: () =>
          hasContext
            ? {
                drawImage: () => {
                  drawn.push({ width: canvas.width, height: canvas.height });
                },
              }
            : null,
        toDataURL: (type: string) => urls[type] ?? 'data:,',
      };
      return canvas;
    }) as typeof document.createElement);
  };

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    size = { width: 400, height: 200 };
    loads = 'load';
    hasContext = true;
  });

  it('draws it at most 96 px on its longer side, as WebP', async () => {
    urls = { 'image/webp': SMALL };
    stubPictures();
    expect(await makePinLogo('data:image/png;base64,bG9nbw==')).toBe(SMALL);
    expect(drawn).toEqual([{ width: 96, height: 48 }]);
  });

  it('never draws a small logo bigger', async () => {
    urls = { 'image/webp': SMALL };
    size = { width: 40, height: 20 };
    stubPictures();
    await makePinLogo('data:image/png;base64,bG9nbw==');
    expect(drawn).toEqual([{ width: 40, height: 20 }]);
  });

  it('makes PNG where WebP can’t be made, and nothing too big', async () => {
    // Chromium gives PNG for a type it can't make.
    urls = {
      'image/webp': 'data:image/png;base64,bm90IHdlYnA=',
      'image/png': SMALL.replace('webp', 'png'),
    };
    stubPictures();
    expect(await makePinLogo('data:image/png;base64,bG9nbw==')).toBe(
      SMALL.replace('webp', 'png')
    );
    urls = { 'image/webp': BIG.replace('png', 'webp'), 'image/png': BIG };
    expect(await makePinLogo('data:image/png;base64,bG9nbw==')).toBeNull();
  });

  it('gives nothing for a logo that can’t be read or drawn', async () => {
    urls = { 'image/webp': SMALL };
    loads = 'error';
    stubPictures();
    expect(await makePinLogo('data:image/png;base64,bm9wZQ==')).toBeNull();
    loads = 'load';
    hasContext = false;
    stubPictures();
    expect(await makePinLogo('data:image/png;base64,bG9nbw==')).toBeNull();
    hasContext = true;
    size = { width: 0, height: 0 };
    stubPictures();
    expect(await makePinLogo('data:image/png;base64,bG9nbw==')).toBeNull();
  });

  it('stops waiting for a logo that never loads', async () => {
    vi.useFakeTimers();
    urls = { 'image/webp': SMALL };
    loads = 'never';
    stubPictures();
    const made = makePinLogo('data:image/png;base64,bG9nbw==');
    await vi.advanceTimersByTimeAsync(PIN_LOGO_LOAD_MS);
    expect(await made).toBeNull();
  });
});
