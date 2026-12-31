import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SEEK_WAIT_MS } from '../../hooks/useSeekWhileDownloading';
import { QortinoVideoPlayer } from './QortinoVideoPlayer';

const labels = {
  back: 'Back 10 seconds',
  exitFullScreen: 'Exit full screen',
  forward: 'Forward 10 seconds',
  fullScreen: 'Full screen',
  mute: 'Mute',
  pause: 'Pause',
  play: 'Play',
  unmute: 'Unmute',
};

const renderPlayer = () => {
  const view = render(
    <QortinoVideoPlayer
      autoPlay={false}
      labels={labels}
      src="http://localhost:12391/arbitrary/VIDEO/BigPicture/gold"
    />
  );
  const video = view.container.querySelector('video') as HTMLVideoElement;
  const frame = view.container.firstElementChild as HTMLElement;
  return { frame, video };
};

/** jsdom's media has no clock: the test sets where it is and how long. */
const placeVideo = (video: HTMLVideoElement, at: number, length: number) => {
  Object.defineProperty(video, 'duration', {
    configurable: true,
    value: length,
  });
  Object.defineProperty(video, 'currentTime', {
    configurable: true,
    value: at,
    writable: true,
  });
};

describe('QortinoVideoPlayer', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('goes back and forward 10 seconds, not past either end', () => {
    const { video } = renderPlayer();
    placeVideo(video, 95, 100);

    fireEvent.click(screen.getByRole('button', { name: 'Back 10 seconds' }));
    expect(video.currentTime).toBe(85);
    fireEvent.click(screen.getByRole('button', { name: 'Forward 10 seconds' }));
    expect(video.currentTime).toBe(95);
    fireEvent.click(screen.getByRole('button', { name: 'Forward 10 seconds' }));
    expect(video.currentTime).toBe(100);

    placeVideo(video, 4, 100);
    fireEvent.click(screen.getByRole('button', { name: 'Back 10 seconds' }));
    expect(video.currentTime).toBe(0);
  });

  it('lets its controls rest while it plays, until the pointer moves', () => {
    const { frame, video } = renderPlayer();
    // Paused, they stay.
    expect(frame).not.toHaveAttribute('data-resting');

    fireEvent.play(video);
    expect(screen.getByRole('button', { name: 'Pause' })).toBeInTheDocument();
    expect(frame).toHaveAttribute('data-resting', 'true');

    fireEvent.pointerMove(frame);
    expect(frame).not.toHaveAttribute('data-resting');
    act(() => {
      vi.advanceTimersByTime(2400);
    });
    expect(frame).not.toHaveAttribute('data-resting');
    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(frame).toHaveAttribute('data-resting', 'true');

    fireEvent.pointerMove(frame);
    fireEvent.pause(video);
    act(() => {
      vi.advanceTimersByTime(5000);
    });
    expect(frame).not.toHaveAttribute('data-resting');
  });

  it('keeps its controls while the keyboard is on them', () => {
    const { frame, video } = renderPlayer();
    fireEvent.play(video);
    expect(frame).toHaveAttribute('data-resting', 'true');

    const mute = screen.getByRole('button', { name: 'Mute' });
    fireEvent.keyDown(document.body, { key: 'Tab' });
    act(() => {
      mute.focus();
    });
    act(() => {
      vi.advanceTimersByTime(5000);
    });
    expect(frame).not.toHaveAttribute('data-resting');

    act(() => {
      mute.blur();
    });
    expect(frame).toHaveAttribute('data-resting', 'true');
  });
});

describe('QortinoVideoPlayer, when the browser can’t play the video', () => {
  it('says why, and its controls are off', () => {
    const view = render(
      <QortinoVideoPlayer
        autoPlay={false}
        labels={{ ...labels, failed: 'This video can’t be played.' }}
        src="http://localhost:12391/arbitrary/VIDEO/BigPicture/gold"
      />
    );
    expect(screen.getByRole('button', { name: 'Play' })).toBeEnabled();

    fireEvent.error(view.container.querySelector('video') as HTMLVideoElement);

    expect(screen.getByText('This video can’t be played.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Play' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Mute' })).toBeDisabled();

    // Another address is tried afresh.
    view.rerender(
      <QortinoVideoPlayer
        autoPlay={false}
        labels={{ ...labels, failed: 'This video can’t be played.' }}
        src="http://localhost:12391/arbitrary/VIDEO/BigPicture/silver"
      />
    );
    expect(
      screen.queryByText('This video can’t be played.')
    ).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Play' })).toBeEnabled();
  });
});

describe('QortinoVideoPlayer, while the node still downloads the video', () => {
  const ADDRESS = 'http://localhost:12391/arbitrary/VIDEO/BigPicture/gold';
  const preparing = { error: false, message: 'Preparing 12%' };

  const renderDownloading = () => {
    const player = (
      src: string | null,
      status: { error: boolean; message: string } | null,
      autoPlay = false
    ) => (
      <QortinoVideoPlayer
        autoPlay={autoPlay}
        labels={{ ...labels, failed: 'This video can’t be played.' }}
        src={src}
        status={status}
      />
    );
    const view = render(player(null, preparing, true));
    return {
      show: (...props: Parameters<typeof player>) =>
        view.rerender(player(...props)),
      video: () => view.container.querySelector('video') as HTMLVideoElement,
    };
  };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it('plays it as soon as there’s enough of it', () => {
    const player = renderDownloading();
    expect(player.video()).toBeNull();
    expect(screen.getByText('Preparing 12%')).toBeInTheDocument();

    player.show(ADDRESS, preparing, true);
    expect(player.video()).toHaveAttribute('src', ADDRESS);
    expect(screen.queryByText('Preparing 12%')).not.toBeInTheDocument();

    fireEvent.canPlay(player.video());
    expect(HTMLMediaElement.prototype.play).toHaveBeenCalledTimes(1);

    // Once it has started, it doesn't start by itself again.
    player.show(ADDRESS, preparing);
    fireEvent.canPlay(player.video());
    expect(HTMLMediaElement.prototype.play).toHaveBeenCalledTimes(1);
  });

  it('keeps playing it when the download fails or is complete', () => {
    const player = renderDownloading();
    player.show(ADDRESS, preparing);
    const video = player.video();

    player.show(null, { error: true, message: 'Not finished' });
    expect(player.video()).toBe(video);
    expect(video).toHaveAttribute('src', ADDRESS);
    expect(screen.queryByText('Not finished')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Play' })).toBeEnabled();

    player.show(ADDRESS, null);
    expect(player.video()).toBe(video);
  });

  it('shows how far the download is while it waits for the next part', () => {
    const player = renderDownloading();
    player.show(ADDRESS, preparing);
    fireEvent.play(player.video());

    fireEvent.waiting(player.video());
    expect(screen.getByText('Preparing 12%')).toBeInTheDocument();
    fireEvent.canPlay(player.video());
    expect(screen.queryByText('Preparing 12%')).not.toBeInTheDocument();

    // Nor over a picture that was paused while it waited.
    fireEvent.waiting(player.video());
    fireEvent.pause(player.video());
    expect(screen.queryByText('Preparing 12%')).not.toBeInTheDocument();
    fireEvent.play(player.video());

    // Nothing is said over a complete video.
    player.show(ADDRESS, null);
    fireEvent.waiting(player.video());
    expect(screen.queryByRole('progressbar')).not.toBeInTheDocument();
  });

  it('goes on where it broke off once the video is complete', () => {
    const player = renderDownloading();
    player.show(ADDRESS, preparing);
    placeVideo(player.video(), 42, 100);
    fireEvent.play(player.video());
    fireEvent.click(screen.getByRole('button', { name: 'Mute' }));

    fireEvent.error(player.video());
    expect(player.video()).toBeNull();
    expect(screen.getByText('Preparing 12%')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Play' })).toBeDisabled();

    player.show(ADDRESS, null);
    const video = player.video();
    placeVideo(video, 0, 100);
    fireEvent.loadedMetadata(video);
    expect(video.currentTime).toBe(42);
    fireEvent.canPlay(video);
    expect(HTMLMediaElement.prototype.play).toHaveBeenCalledTimes(1);

    expect(video.muted).toBe(true);
    // The progress bar follows the new video.
    placeVideo(video, 60, 100);
    fireEvent.timeUpdate(video);
    act(() => {
      vi.runOnlyPendingTimers();
    });
    expect(screen.getByText('1:00')).toBeInTheDocument();

    // Paused then, it stays paused.
    fireEvent.play(video);
    fireEvent.pause(video);
    fireEvent.canPlay(video);
    expect(HTMLMediaElement.prototype.play).toHaveBeenCalledTimes(1);

    // What fails now can't be played: it isn't tried over and over.
    fireEvent.error(video);
    expect(player.video()).toBeNull();
    expect(screen.getByText('This video can’t be played.')).toBeInTheDocument();
  });

  it('goes back at once while a jump waits for a part that isn’t there', () => {
    const player = renderDownloading();
    player.show(ADDRESS, preparing);
    const video = player.video();
    const setMedia = (media: Partial<HTMLVideoElement>) =>
      Object.entries(media).forEach(([name, value]) =>
        Object.defineProperty(video, name, {
          configurable: true,
          value,
          writable: true,
        })
      );
    const jump = (currentTime: number) => {
      setMedia({ currentTime, readyState: 1, seeking: true });
      fireEvent.seeking(video);
    };
    setMedia({ currentTime: 5, duration: 7200, paused: false, readyState: 4 });
    fireEvent.durationChange(video);
    fireEvent.play(video);

    jump(6000);
    expect(screen.getByText('Preparing 12%')).toBeInTheDocument();
    jump(60);
    // As browsers do, it forgets the video then.
    vi.mocked(HTMLMediaElement.prototype.load).mockImplementationOnce(() =>
      setMedia({
        currentTime: 0,
        duration: NaN,
        paused: true,
        readyState: 0,
        seeking: false,
      })
    );
    act(() => {
      vi.advanceTimersByTime(SEEK_WAIT_MS);
    });
    expect(HTMLMediaElement.prototype.load).toHaveBeenCalledTimes(1);
    expect(HTMLMediaElement.prototype.play).toHaveBeenCalledTimes(1);
    expect(video.currentTime).toBe(60);
    // Its length isn't known to the browser now.
    [0, Infinity, NaN].forEach((duration) => {
      setMedia({ duration });
      fireEvent.durationChange(video);
    });
    // Still playing for the viewer, and the buttons work.
    expect(screen.getByRole('button', { name: 'Pause' })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'Forward 10 seconds' }));
    expect(video.currentTime).toBe(70);

    // Paused, a jump waits too, which the browser doesn't say.
    fireEvent.loadStart(video);
    fireEvent.pause(video);
    expect(screen.queryByText('Preparing 12%')).not.toBeInTheDocument();
    jump(6000);
    fireEvent.pause(video);
    expect(screen.getByText('Preparing 12%')).toBeInTheDocument();
    setMedia({ readyState: 4, seeking: false });
    fireEvent.seeked(video);
    expect(screen.queryByText('Preparing 12%')).not.toBeInTheDocument();
    expect(HTMLMediaElement.prototype.play).toHaveBeenCalledTimes(1);

    // Once the node has all of it, nothing is loaded again.
    player.show(ADDRESS, null);
    jump(6000);
    jump(60);
    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    expect(HTMLMediaElement.prototype.load).toHaveBeenCalledTimes(1);
  });

  it('asks the node for nothing more once it’s closed', () => {
    const player = renderDownloading();
    player.show(ADDRESS, preparing);
    const video = player.video();
    vi.mocked(HTMLMediaElement.prototype.load).mockClear();
    cleanup();
    expect(video).not.toHaveAttribute('src');
    expect(HTMLMediaElement.prototype.load).toHaveBeenCalledTimes(1);
  });

  it('doesn’t start a paused video that broke off', () => {
    const player = renderDownloading();
    player.show(ADDRESS, preparing);
    placeVideo(player.video(), 42, 100);
    fireEvent.play(player.video());
    fireEvent.pause(player.video());
    fireEvent.error(player.video());

    player.show(ADDRESS, null);
    placeVideo(player.video(), 0, 100);
    fireEvent.loadedMetadata(player.video());
    fireEvent.canPlay(player.video());
    expect(player.video().currentTime).toBe(42);
    expect(player.video()).not.toHaveAttribute('autoplay');
    expect(HTMLMediaElement.prototype.play).not.toHaveBeenCalled();

    // It goes there once: after that, the viewer's own jumps count.
    placeVideo(player.video(), 70, 100);
    fireEvent.loadedMetadata(player.video());
    expect(player.video().currentTime).toBe(70);
  });
});

/** Every style rule on the page, as the browser reads them. */
const pageRules = () =>
  Array.from(document.styleSheets).flatMap((sheet) =>
    Array.from(sheet.cssRules)
  ) as CSSStyleRule[];

describe('QortinoVideoPlayer, a picture from QDN', () => {
  afterEach(() => {
    cleanup();
    document.getElementById('made-by-the-picture')?.remove();
  });

  it('keeps the picture’s address inside its own style', () => {
    // Something else on the page, which the picture has no say over.
    const other = document.body.appendChild(document.createElement('div'));
    other.id = 'made-by-the-picture';
    // A video's details on QDN give the picture: anyone can publish one.
    const poster =
      'data:image/png;base64,AAAA");}#made-by-the-picture{position:fixed}.x{background:url("';

    render(
      <QortinoVideoPlayer
        autoPlay={false}
        labels={labels}
        poster={poster}
        src={null}
        status={{ error: false, message: 'Preparing' }}
      />
    );

    // The player's own styles are there.
    expect(pageRules().length).toBeGreaterThan(0);
    expect(
      pageRules().some((rule) =>
        (rule.selectorText ?? '').includes('#made-by-the-picture')
      )
    ).toBe(false);
    expect(getComputedStyle(other).position).not.toBe('fixed');
  });

  it('keeps the picture’s address out of the names of its styles', () => {
    const other = document.body.appendChild(document.createElement('div'));
    other.id = 'made-by-the-picture';
    // The style sheet names a style by any "label:" in its text, and that
    // name becomes part of the rule's selector.
    const poster =
      'https://pictures.example/label:x,#made-by-the-picture;/cover.png';

    const { container } = render(
      <QortinoVideoPlayer
        autoPlay={false}
        labels={labels}
        poster={poster}
        src={null}
        status={{ error: false, message: 'Preparing' }}
      />
    );

    expect(pageRules().length).toBeGreaterThan(0);
    expect(
      pageRules().some((rule) =>
        (rule.selectorText ?? '').includes('#made-by-the-picture')
      )
    ).toBe(false);
    // The player's own layout stays the player's.
    expect(getComputedStyle(other).display).not.toBe('flex');
    // The picture still shows, on the element itself.
    expect(
      Array.from(container.querySelectorAll('div')).some((node) =>
        node.style.backgroundImage.includes('pictures.example')
      )
    ).toBe(true);
  });
});
