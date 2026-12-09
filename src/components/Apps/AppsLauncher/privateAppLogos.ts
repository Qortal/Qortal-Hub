import type { PinnedApp } from '../../../utils/pinnedAppsSettings';
import { logoHash } from '../publishProfiles';
import { pinKeyOf } from './savedAppsKeys';

/**
 * A private app's logo is inside the encrypted app, so a Hub that hasn't
 * opened the app has no logo to show for its pin. The pin keeps a small copy
 * (`privateAppProperties.logo`), with the SHA-256 of the app's own logo
 * (`logoHash`), and the account's settings on QDN carry those copies in
 * `privateAppLogos`, keyed as saved apps key the pin. See docs/saved-apps.md.
 */

/** The longer side of a pin's logo, in pixels: a tile shows it smaller. */
export const PIN_LOGO_PX = 96;

/** The longest pin logo, as a data URL, that is kept and saved. */
export const MAX_PIN_LOGO_LENGTH = 16_384;

/** The most logos a save carries. */
export const MAX_SAVED_LOGOS = 100;

const LOGO_URL =
  /^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/]+={0,2}$/;
const HASH = /^[0-9a-f]{64}$/;
const MAX_KEY_LENGTH = 1_024;

/** A pin's logo as saved: the small copy and the hash of the app's logo. */
export type SavedLogo = { logo: string; hash: string };

/** The logos a settings copy carries, by the key of the pin. */
export type SavedLogos = Record<string, SavedLogo>;

/** The logos QDN's copy carries, as last read or saved on this device. */
export type QdnLogos = {
  /** QDN's time of the copy they were read from, or null for none. */
  updated: number | null;
  logos: SavedLogos;
};

const QDN_LOGOS_KEY = 'ext_private_app_logos_qdn';

export const qdnLogosKey = (address: string) => `${QDN_LOGOS_KEY}:${address}`;

/** Whether `value` is a logo small enough for a pin and the settings. */
export const isPinLogo = (value: unknown): value is string =>
  typeof value === 'string' &&
  value.length <= MAX_PIN_LOGO_LENGTH &&
  LOGO_URL.test(value);

const isHash = (value: unknown): value is string =>
  typeof value === 'string' && HASH.test(value);

/** The hash a pin keeps of a private app's logo (base64, as the app holds it). */
export const pinLogoHash = (base64Logo: unknown): string | null => {
  const hash = logoHash(base64Logo);
  return isHash(hash) ? hash : null;
};

/** The logo a pin can be saved with, or null. */
export const pinLogoOf = (
  app: PinnedApp | null | undefined
): SavedLogo | null => {
  if (!app?.isPrivate) return null;
  const logo = app.privateAppProperties?.logo;
  const hash = app.privateAppProperties?.logoHash;
  return isPinLogo(logo) && isHash(hash) ? { logo, hash } : null;
};

/**
 * Whether a private pin shows a logo for the app's logo with `hash`: one it
 * can be saved with, or `whole`, the app's logo as it is, which the pin keeps
 * where it couldn't be made small.
 */
export const pinShowsLogo = (
  app: PinnedApp | null | undefined,
  hash: string,
  whole: string
): boolean => {
  if (!isHash(hash)) return false;
  if (pinLogoOf(app)?.hash === hash) return true;
  const properties = app?.isPrivate ? app.privateAppProperties : null;
  return !!whole && properties?.logoHash === hash && properties.logo === whole;
};

const withLogo = (app: PinnedApp, logo: SavedLogo): PinnedApp => ({
  ...app,
  privateAppProperties: {
    ...app.privateAppProperties,
    logo: logo.logo,
    logoHash: logo.hash,
  },
});

/**
 * The logos in an account's settings. An entry without the right shape is
 * left out.
 */
export const readSavedLogos = (settings: unknown): SavedLogos => {
  const field = (settings as { privateAppLogos?: unknown } | null)
    ?.privateAppLogos;
  const logos: SavedLogos = {};
  if (!field || typeof field !== 'object' || Array.isArray(field)) {
    return logos;
  }
  let count = 0;
  for (const [key, value] of Object.entries(field)) {
    if (count >= MAX_SAVED_LOGOS) break;
    if (!key || key.length > MAX_KEY_LENGTH) continue;
    const entry = value as Partial<SavedLogo> | null;
    if (!entry || !isPinLogo(entry.logo) || !isHash(entry.hash)) continue;
    logos[key] = { logo: entry.logo, hash: entry.hash };
    count += 1;
  }
  return logos;
};

/** QDN's logos as last read or saved here for an account, or null. */
export const loadQdnLogos = (
  address: string,
  storage: Pick<Storage, 'getItem'> = localStorage
): QdnLogos | null => {
  try {
    const stored = JSON.parse(storage.getItem(qdnLogosKey(address)) ?? 'null');
    if (!stored || typeof stored !== 'object') return null;
    const updated =
      typeof stored.updated === 'number' && Number.isFinite(stored.updated)
        ? stored.updated
        : null;
    return {
      updated,
      logos: readSavedLogos({ privateAppLogos: stored.logos }),
    };
  } catch {
    return null;
  }
};

export const saveQdnLogos = (
  address: string,
  copy: QdnLogos,
  storage: Pick<Storage, 'setItem'> = localStorage
): void => {
  try {
    storage.setItem(qdnLogosKey(address), JSON.stringify(copy));
  } catch (error) {
    console.error('Error saving private apps’ logos:', error);
  }
};

/** The logos the private apps among `pins` can be saved with, by key. */
export const logosOfPins = (
  pins: PinnedApp[] | null | undefined
): SavedLogos => {
  const logos: SavedLogos = {};
  for (const app of pins ?? []) {
    const logo = pinLogoOf(app);
    if (logo) logos[pinKeyOf(app)] = logo;
  }
  return logos;
};

/**
 * The pins, each private app without a logo here given the one `logos`
 * carries for it. The same list when none needs one.
 */
export const withSavedLogos = <T extends PinnedApp>(
  pins: T[],
  logos: SavedLogos
): T[] => {
  let changed = false;
  const next = pins.map((app) => {
    if (!app?.isPrivate || app.privateAppProperties?.logo) return app;
    const logo = logos[pinKeyOf(app)];
    if (!logo) return app;
    changed = true;
    return withLogo(app, logo) as T;
  });
  return changed ? next : pins;
};

/**
 * The pins with the private app under `key` showing `logo`. The same list
 * when it isn't pinned or already shows it.
 */
export const withPinLogo = <T extends PinnedApp>(
  pins: T[],
  key: string,
  logo: SavedLogo
): T[] => {
  let changed = false;
  const next = pins.map((app) => {
    if (!app?.isPrivate || pinKeyOf(app) !== key) return app;
    const properties = app.privateAppProperties;
    if (properties?.logo === logo.logo && properties?.logoHash === logo.hash) {
      return app;
    }
    changed = true;
    return withLogo(app, logo) as T;
  });
  return changed ? next : pins;
};

/** The settings field that carries `logos`: none when there are none. */
export const savedLogosField = (
  logos: SavedLogos | null | undefined
): { privateAppLogos?: SavedLogos } =>
  logos && Object.keys(logos).length ? { privateAppLogos: logos } : {};

/** Whether this private app is among the pins. */
export const findPrivatePin = <T extends PinnedApp>(
  pins: T[] | null | undefined,
  key: string
): T | undefined =>
  (pins ?? []).find((app) => app?.isPrivate && pinKeyOf(app) === key);

/** How long a logo may take to load before it counts as unreadable. */
export const PIN_LOGO_LOAD_MS = 5_000;

/**
 * A logo made small enough for a pin: its longer side `PIN_LOGO_PX` at most,
 * as WebP, or PNG where WebP can't be made. Null when the picture can't be
 * read in `PIN_LOGO_LOAD_MS` or drawn, or comes out too big.
 */
export const makePinLogo = async (source: string): Promise<string | null> => {
  if (typeof document === 'undefined' || typeof Image === 'undefined') {
    return null;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const image = new Image();
    await new Promise<void>((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('logo')), PIN_LOGO_LOAD_MS);
      image.onload = () => resolve();
      image.onerror = () => reject(new Error('logo'));
      image.src = source;
    });
    const width = image.naturalWidth;
    const height = image.naturalHeight;
    if (!width || !height) return null;
    const scale = Math.min(1, PIN_LOGO_PX / Math.max(width, height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(width * scale));
    canvas.height = Math.max(1, Math.round(height * scale));
    const context = canvas.getContext('2d');
    if (!context) return null;
    context.imageSmoothingEnabled = true;
    context.imageSmoothingQuality = 'high';
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    for (const [type, quality] of [
      ['image/webp', 0.85],
      ['image/webp', 0.6],
      ['image/png', undefined],
    ] as const) {
      const url = canvas.toDataURL(type, quality);
      if (url.startsWith(`data:${type};`) && isPinLogo(url)) return url;
    }
    return null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
};

/**
 * The logos a save carries: one for each private app among `savedPins` (the
 * pins the save publishes), from this device's pin, else the one QDN's copy
 * carries (`qdnLogos`). A pin that still has a logo too big to save (kept
 * before logos were made small) gets a small one, in `pins`, the pin list
 * with it.
 */
export const logosForSave = async (
  savedPins: PinnedApp[],
  pins: PinnedApp[],
  makeLogo: (source: string) => Promise<string | null> = makePinLogo,
  qdnLogos: SavedLogos = {}
): Promise<{ logos: SavedLogos; pins: PinnedApp[] }> => {
  const logos: SavedLogos = {};
  let next = pins;
  let count = 0;
  for (const saved of savedPins) {
    if (count >= MAX_SAVED_LOGOS) break;
    if (!saved?.isPrivate) continue;
    const key = pinKeyOf(saved);
    if (logos[key]) continue;
    const mine = findPrivatePin(next, key);
    let logo = pinLogoOf(mine);
    const big = mine?.privateAppProperties?.logo;
    if (!logo && typeof big === 'string' && big.startsWith('data:image/')) {
      const hash = pinLogoHash(big.slice(big.indexOf(',') + 1));
      const small = hash ? await makeLogo(big) : null;
      if (hash && isPinLogo(small)) {
        logo = { logo: small, hash };
        next = withPinLogo(next, key, logo);
      }
    }
    logo = logo ?? qdnLogos[key] ?? null;
    if (!logo) continue;
    logos[key] = logo;
    count += 1;
  }
  return { logos, pins: next };
};
