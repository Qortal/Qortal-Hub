// @vitest-environment jsdom
import { JSDOM } from 'jsdom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  openableLink,
  withFound,
  type QAppMenuParams,
} from './qapp-context-menu';
import { MAX_LINK, MAX_MEDIA_SRC } from './qapp-context-menu-types';
import { installQAppMenuGuest } from './qapp-menu-guest';

// The limits made small: the app's preload and main both follow them, as
// they follow the real ones.
vi.mock('./qapp-context-menu-types', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('./qapp-context-menu-types')>();
  return { ...actual, MAX_MEDIA_SRC: 64, MAX_LINK: 48 };
});

type TestWindow = Window & typeof globalThis;

const NODE = 'https://node.example';

/** An address `length` characters long that starts with `start`. */
const address = (start: string, length: number) =>
  start + 'x'.repeat(length - start.length);

/** A page with the app's preload: the test's right-clicks count as real. */
const page = (html: string) => {
  const win = new JSDOM(`<!doctype html><html><body>${html}</body></html>`)
    .window as unknown as TestWindow;
  const helper = installQAppMenuGuest(win, { isTrusted: () => true });
  const rightClick = (element: Element) =>
    element.dispatchEvent(
      new win.MouseEvent('contextmenu', {
        bubbles: true,
        cancelable: true,
        composed: true,
        clientX: 50,
        clientY: 50,
      })
    );
  return { win, helper, rightClick };
};

/** jsdom lays nothing out: each element a 100 px square at the top left. */
const placed = (...elements: Element[]) => {
  for (const element of elements) {
    vi.spyOn(element, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 0,
      width: 100,
      height: 100,
    } as DOMRect);
  }
};

/** A right-click where Chromium named nothing: main asks the preload. */
const params = (): QAppMenuParams => ({
  x: 50,
  y: 50,
  mediaType: 'none',
  srcURL: '',
  linkURL: '',
  selectionText: '',
  isEditable: false,
  hasImageContents: false,
  misspelledWord: '',
  dictionarySuggestions: [],
  editFlags: {
    canUndo: false,
    canRedo: false,
    canCut: false,
    canCopy: false,
    canPaste: false,
    canSelectAll: true,
  },
  mediaFlags: { canSave: false, hasAudio: false },
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("one limit for the app's preload and main", () => {
  /**
   * What the preload sends for an image viewer's picture loaded from `src`
   * (one that doesn't take the pointer, so Chromium names none).
   */
  const sentForPicture = async (src: string) => {
    const { win, helper, rightClick } = page(
      `<div id="stage"><img id="picture" style="pointer-events: none" src="${src}"></div>`
    );
    const stage = win.document.getElementById('stage');
    const picture = win.document.getElementById('picture');
    placed(stage, picture);
    Object.defineProperties(picture, {
      complete: { configurable: true, value: true },
      naturalWidth: { configurable: true, value: 100 },
    });
    rightClick(stage);
    return helper.at(true);
  };

  /** What the preload sends for a video playing from `src`. */
  const sentForVideo = async (src: string) => {
    const { win, helper, rightClick } = page(
      '<div id="player"><video id="video" style="pointer-events: none"></video></div>'
    );
    const player = win.document.getElementById('player');
    const video = win.document.getElementById('video');
    placed(player, video);
    Object.defineProperty(video, 'currentSrc', {
      configurable: true,
      value: src,
    });
    rightClick(player);
    return helper.at(true);
  };

  /** What the preload sends for a post card that carries `link`. */
  const sentForCard = async (link: string) => {
    const { win, helper, rightClick } = page(
      `<article data-qortal-link="${link}"><p>Post text</p></article>`
    );
    rightClick(win.document.querySelector('p'));
    return helper.at(false);
  };

  it('main takes the longest picture address the preload sends, and none longer', async () => {
    const longest = address(
      `${NODE}/arbitrary/IMAGE/Publisher/`,
      MAX_MEDIA_SRC
    );
    const sent = await sentForPicture(longest);
    expect(sent.picture).toEqual({ src: longest, loaded: true });
    expect(withFound(params(), sent)).toMatchObject({
      mediaType: 'image',
      srcURL: longest,
      hasImageContents: true,
    });
    const longer = `${longest}x`;
    const sentLonger = await sentForPicture(longer);
    // Sent without its address: it can still be copied from its pixels.
    expect(sentLonger.picture).toEqual({ src: '', loaded: true });
    expect(withFound(params(), sentLonger)).toMatchObject({
      mediaType: 'image',
      srcURL: '',
      hasImageContents: true,
    });
    expect(
      withFound(params(), { picture: { src: longer, loaded: true } })
    ).toMatchObject({ mediaType: 'none', srcURL: '' });
  });

  it('main takes the longest video address the preload sends, and none longer', async () => {
    const longest = address(
      `${NODE}/arbitrary/VIDEO/Publisher/`,
      MAX_MEDIA_SRC
    );
    const sent = await sentForVideo(longest);
    expect(sent.video?.src).toBe(longest);
    expect(withFound(params(), sent)).toMatchObject({
      mediaType: 'video',
      srcURL: longest,
      mediaFlags: { canSave: true },
    });
    const longer = `${longest}x`;
    const sentLonger = await sentForVideo(longer);
    // Sent without its address: nothing to save.
    expect(sentLonger.video?.src).toBe('');
    expect(withFound(params(), sentLonger)).toMatchObject({
      mediaType: 'video',
      srcURL: '',
      mediaFlags: { canSave: false },
    });
    expect(
      withFound(params(), { video: { ...sent.video, src: longer } })
    ).toMatchObject({ mediaType: 'none', srcURL: '' });
  });

  it('main takes and opens the longest link the preload sends, and none longer', async () => {
    const longest = address('qortal://APP/Opened-App/post/', MAX_LINK);
    const sent = await sentForCard(longest);
    expect(sent.link).toBe(longest);
    expect(withFound(params(), sent).linkURL).toBe(longest);
    expect(openableLink(longest, NODE)).toBe(longest);
    const longer = `${longest}x`;
    expect((await sentForCard(longer)).link).toBeNull();
    expect(withFound(params(), { link: longer }).linkURL).toBe('');
    expect(openableLink(longer, NODE)).toBeNull();
  });
});
