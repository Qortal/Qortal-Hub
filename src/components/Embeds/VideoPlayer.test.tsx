import { createContext } from 'react';
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resourceDownloadControllerAtom } from '../../atoms/global';
import { SEEK_WAIT_MS } from '../../hooks/useSeekWhileDownloading';
import type { ResourceStatus } from '../../types/resources';
import { VideoPlayer } from './VideoPlayer';

const downloadResource = vi.fn<(metadata: object) => Promise<void>>(
  async () => undefined
);

vi.mock('../../App', () => ({
  getBaseApiReact: () => 'http://localhost:12391',
  QORTAL_APP_CONTEXT: createContext({
    get downloadResource() {
      return downloadResource;
    },
  }),
}));

vi.mock('../Desktop/CustomTitleBar', () => ({ appHeighOffsetPx: '0px' }));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

const ADDRESS = 'http://localhost:12391/arbitrary/VIDEO/Publisher/clip';
const OTHER_ADDRESS = 'http://localhost:12391/arbitrary/VIDEO/Publisher/other';

const renderPlayer = () => {
  const store = createStore();
  const player = (identifier: string) => (
    <Provider store={store}>
      <VideoPlayer identifier={identifier} name="Publisher" service="VIDEO" />
    </Provider>
  );
  const view = render(player('clip'));
  const video = () => view.container.querySelector('video') as HTMLVideoElement;
  return {
    /** The big play button over the picture. */
    pressPlay: () =>
      fireEvent.click(
        view.getAllByTestId('PlayArrowIcon')[0].parentElement as HTMLElement
      ),
    /** What the node answered last about a video. */
    setStatus: (status: Partial<ResourceStatus>, identifier = 'clip') =>
      act(() => {
        store.set(resourceDownloadControllerAtom, {
          [`VIDEO-Publisher-${identifier}`]: { status },
        });
      }),
    show: (identifier: string) => view.rerender(player(identifier)),
    video,
    view,
  };
};

/** Every address the video was given, in order. */
const followAddresses = (video: HTMLVideoElement) => {
  const addresses: (string | null)[] = [];
  const set = video.setAttribute.bind(video);
  const remove = video.removeAttribute.bind(video);
  video.setAttribute = (name, value) => {
    if (name === 'src') addresses.push(value);
    set(name, value);
  };
  video.removeAttribute = (name) => {
    if (name === 'src') addresses.push(null);
    remove(name);
  };
  return addresses;
};

const setError = (video: HTMLMediaElement, error: { code: number } | null) =>
  Object.defineProperty(video, 'error', { configurable: true, value: error });

/** The node answers a request of a playing video with an error. */
const breakOff = (video: HTMLVideoElement) => {
  setError(video, { code: 2 });
  fireEvent.error(video);
};

/** jsdom's media does nothing by itself: the test says how it is. */
const setMedia = (video: HTMLVideoElement, media: Partial<HTMLVideoElement>) =>
  Object.entries(media).forEach(([name, value]) =>
    Object.defineProperty(video, name, {
      configurable: true,
      value,
      writable: true,
    })
  );

const downloading = {
  localChunkCount: 12,
  status: 'DOWNLOADING',
  totalChunkCount: 100,
} as const;

describe('VideoPlayer', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(cleanup);

  it('waits for the complete video on a node that doesn’t stream', () => {
    const player = renderPlayer();
    player.pressPlay();
    expect(downloadResource).toHaveBeenCalledTimes(1);

    player.setStatus(downloading);
    expect(player.video()).not.toHaveAttribute('src');
    expect(player.view.getByText('12%')).toBeInTheDocument();
    player.setStatus({ ...downloading, status: 'DOWNLOADED' });
    expect(player.video()).not.toHaveAttribute('src');

    player.setStatus({ status: 'READY' });
    expect(player.video()).toHaveAttribute('src', ADDRESS);
  });

  it('plays a video while the node still downloads it', () => {
    const player = renderPlayer();
    player.pressPlay();
    player.setStatus({ ...downloading, streamable: false });
    expect(player.video()).not.toHaveAttribute('src');

    player.setStatus({ ...downloading, streamable: true });
    expect(player.video()).toHaveAttribute('src', ADDRESS);
    expect(HTMLMediaElement.prototype.play).not.toHaveBeenCalled();

    fireEvent.canPlay(player.video());
    expect(HTMLMediaElement.prototype.play).toHaveBeenCalledTimes(1);
    expect(player.view.queryByText('12%')).not.toBeInTheDocument();
  });

  it('loads it once, whatever the node says after that', () => {
    const player = renderPlayer();
    player.pressPlay();
    const addresses = followAddresses(player.video());
    player.setStatus({ ...downloading, streamable: true });
    fireEvent.canPlay(player.video());

    player.setStatus({ ...downloading, status: 'REFETCHING' });
    player.setStatus({ ...downloading, streamable: false });
    player.setStatus({ ...downloading, status: 'FAILED_TO_DOWNLOAD' });
    player.setStatus({ status: 'SEARCHING' });
    player.setStatus({ ...downloading, status: 'DOWNLOADED' });
    player.setStatus({ status: 'READY' });

    expect(addresses).toEqual([ADDRESS]);
    expect(HTMLMediaElement.prototype.load).not.toHaveBeenCalled();
    expect(HTMLMediaElement.prototype.play).toHaveBeenCalledTimes(1);
  });

  it('pauses and plays on while it downloads', async () => {
    const player = renderPlayer();
    player.pressPlay();
    player.setStatus({ ...downloading, streamable: true });
    fireEvent.canPlay(player.video());
    fireEvent.play(player.video());
    vi.mocked(HTMLMediaElement.prototype.pause).mockClear();

    fireEvent.click(player.video());
    expect(HTMLMediaElement.prototype.pause).toHaveBeenCalledTimes(1);
    expect(player.view.queryByText('12%')).not.toBeInTheDocument();
    fireEvent.pause(player.video());

    await act(async () => {
      fireEvent.click(player.video());
    });
    expect(HTMLMediaElement.prototype.play).toHaveBeenCalledTimes(2);
  });

  it('stays paused when more of it arrives after a jump', () => {
    const player = renderPlayer();
    player.pressPlay();
    player.setStatus({ ...downloading, streamable: true });
    fireEvent.canPlay(player.video());
    fireEvent.play(player.video());
    // Paused outside the player, with a media key.
    fireEvent.pause(player.video());

    fireEvent.canPlay(player.video());
    expect(HTMLMediaElement.prototype.play).toHaveBeenCalledTimes(1);
  });

  it('doesn’t start when it was paused before there was enough of it', () => {
    const player = renderPlayer();
    player.pressPlay();
    player.setStatus({ ...downloading, streamable: true });
    fireEvent.play(player.video());
    fireEvent.click(player.video());
    expect(HTMLMediaElement.prototype.pause).toHaveBeenCalled();
    fireEvent.pause(player.video());

    fireEvent.canPlay(player.video());
    expect(HTMLMediaElement.prototype.play).not.toHaveBeenCalled();
  });

  it('asks again for a given up download, also when it’s paused', async () => {
    const player = renderPlayer();
    player.pressPlay();
    player.setStatus({ ...downloading, streamable: true });
    fireEvent.canPlay(player.video());
    fireEvent.play(player.video());
    player.setStatus({ ...downloading, status: 'FAILED_TO_DOWNLOAD' });
    downloadResource.mockClear();

    fireEvent.click(player.video());
    expect(downloadResource).toHaveBeenCalledTimes(1);
    fireEvent.pause(player.video());

    // Not for a complete one.
    player.setStatus({ status: 'READY' });
    await act(async () => {
      fireEvent.click(player.video());
    });
    expect(downloadResource).toHaveBeenCalledTimes(1);
  });

  it('doesn’t interrupt a video that was loaded again by hand', () => {
    const player = renderPlayer();
    player.pressPlay();
    player.setStatus({ ...downloading, streamable: true });
    fireEvent.canPlay(player.video());
    fireEvent.error(player.video());
    fireEvent.click(player.view.getByTestId('RefreshIcon'));
    expect(HTMLMediaElement.prototype.load).toHaveBeenCalledTimes(1);
    fireEvent.canPlay(player.video());

    player.setStatus({ status: 'READY' });
    expect(HTMLMediaElement.prototype.load).toHaveBeenCalledTimes(1);
  });

  it('shows how far the download is while it waits for the next part', () => {
    const player = renderPlayer();
    player.pressPlay();
    player.setStatus({ ...downloading, streamable: true });
    fireEvent.canPlay(player.video());
    fireEvent.play(player.video());

    fireEvent.waiting(player.video());
    expect(player.view.getByText('12%')).toBeInTheDocument();
    // The controls below the picture stay within reach.
    expect(player.view.getByRole('progressbar').parentElement).toHaveStyle({
      bottom: '55px',
    });
    fireEvent.canPlay(player.video());
    expect(player.view.queryByText('12%')).not.toBeInTheDocument();

    // A given up download can be asked for again there.
    player.setStatus({ ...downloading, status: 'FAILED_TO_DOWNLOAD' });
    expect(player.view.queryByText('core:retry')).not.toBeInTheDocument();
    fireEvent.waiting(player.video());
    downloadResource.mockClear();
    fireEvent.click(player.view.getByText('core:retry'));
    expect(downloadResource).toHaveBeenCalledTimes(1);
    expect(player.video()).toHaveAttribute('src', ADDRESS);
  });

  it('shows nothing over a picture that was paused while it waited', () => {
    const player = renderPlayer();
    player.pressPlay();
    player.setStatus({ ...downloading, streamable: true });
    fireEvent.canPlay(player.video());
    fireEvent.play(player.video());
    fireEvent.waiting(player.video());

    fireEvent.click(player.view.getByTestId('PauseIcon'));
    fireEvent.pause(player.video());
    expect(player.view.queryByRole('progressbar')).not.toBeInTheDocument();
  });

  it('shows nothing over a complete video that loads its next part', () => {
    const player = renderPlayer();
    player.setStatus({ status: 'READY' });
    player.pressPlay();
    expect(player.view.queryByRole('progressbar')).not.toBeInTheDocument();
    fireEvent.canPlay(player.video());
    fireEvent.play(player.video());

    fireEvent.waiting(player.video());
    expect(player.view.queryByRole('progressbar')).not.toBeInTheDocument();
  });

  it('goes on where it broke off once the video is complete', () => {
    const player = renderPlayer();
    player.pressPlay();
    player.setStatus({ ...downloading, streamable: true });
    fireEvent.canPlay(player.video());
    fireEvent.play(player.video());
    player.video().currentTime = 42;
    fireEvent.click(player.view.getByText(/^Speed/));

    breakOff(player.video());
    // The browser pauses it then.
    fireEvent.pause(player.video());
    expect(player.view.getByText('12%')).toBeInTheDocument();
    // It would only break off again.
    player.setStatus({ ...downloading, localChunkCount: 13, streamable: true });
    expect(HTMLMediaElement.prototype.load).not.toHaveBeenCalled();

    vi.mocked(HTMLMediaElement.prototype.pause).mockClear();
    vi.mocked(HTMLMediaElement.prototype.load).mockImplementationOnce(function (
      this: HTMLMediaElement
    ) {
      this.currentTime = 0;
      this.playbackRate = 1;
      setError(this, null);
    });
    player.setStatus({ status: 'READY' });
    expect(HTMLMediaElement.prototype.load).toHaveBeenCalledTimes(1);
    expect(player.video().currentTime).toBe(42);
    expect(player.video().playbackRate).toBe(1.25);
    expect(HTMLMediaElement.prototype.pause).not.toHaveBeenCalled();
    fireEvent.canPlay(player.video());
    expect(HTMLMediaElement.prototype.play).toHaveBeenCalledTimes(2);
    expect(player.view.queryByRole('progressbar')).not.toBeInTheDocument();

    // Not over and over: what fails now can't be played.
    fireEvent.error(player.video());
    player.setStatus({ status: 'READY' });
    expect(HTMLMediaElement.prototype.load).toHaveBeenCalledTimes(1);
  });

  it('goes on by itself then, without waiting for the browser', () => {
    const player = renderPlayer();
    player.pressPlay();
    player.setStatus({ ...downloading, streamable: true });
    fireEvent.canPlay(player.video());
    fireEvent.play(player.video());
    breakOff(player.video());
    fireEvent.pause(player.video());
    // As a jump during the download leaves it.
    player.video().autoplay = false;
    vi.mocked(HTMLMediaElement.prototype.play).mockClear();

    vi.mocked(HTMLMediaElement.prototype.load).mockImplementationOnce(function (
      this: HTMLMediaElement
    ) {
      setError(this, null);
    });
    player.setStatus({ status: 'READY' });
    expect(HTMLMediaElement.prototype.play).toHaveBeenCalledTimes(1);

    // Paused before there's enough of it, it stays paused.
    fireEvent.play(player.video());
    fireEvent.click(player.view.getByTestId('PauseIcon'));
    fireEvent.pause(player.video());
    fireEvent.canPlay(player.video());
    expect(HTMLMediaElement.prototype.play).toHaveBeenCalledTimes(1);
  });

  it('doesn’t start a paused video that broke off, until Play is pressed', () => {
    const breakOffPaused = () => {
      const player = renderPlayer();
      player.pressPlay();
      player.setStatus({ ...downloading, streamable: true });
      fireEvent.canPlay(player.video());
      fireEvent.play(player.video());
      fireEvent.click(player.video());
      fireEvent.pause(player.video());
      fireEvent.error(player.video());
      vi.mocked(HTMLMediaElement.prototype.play).mockClear();
      vi.mocked(HTMLMediaElement.prototype.pause).mockClear();
      return player;
    };

    const left = breakOffPaused();
    left.setStatus({ status: 'READY' });
    fireEvent.canPlay(left.video());
    expect(HTMLMediaElement.prototype.pause).toHaveBeenCalledTimes(1);
    expect(HTMLMediaElement.prototype.play).not.toHaveBeenCalled();
    cleanup();

    const pressed = breakOffPaused();
    fireEvent.click(pressed.video());
    expect(HTMLMediaElement.prototype.play).not.toHaveBeenCalled();
    pressed.setStatus({ status: 'READY' });
    fireEvent.canPlay(pressed.video());
    expect(HTMLMediaElement.prototype.play).toHaveBeenCalledTimes(1);
  });

  it('starts one that broke off once it’s complete, if the bar was used', () => {
    const player = renderPlayer();
    player.pressPlay();
    player.setStatus({ ...downloading, streamable: true });
    fireEvent.canPlay(player.video());
    fireEvent.play(player.video());
    fireEvent.click(player.video());
    fireEvent.pause(player.video());
    breakOff(player.video());
    vi.mocked(HTMLMediaElement.prototype.play).mockClear();
    vi.mocked(HTMLMediaElement.prototype.pause).mockClear();

    // The bar starts a paused video. This one can't yet.
    fireEvent.play(player.video());
    expect(player.view.queryByTestId('PauseIcon')).not.toBeInTheDocument();
    player.setStatus({ status: 'READY' });
    expect(HTMLMediaElement.prototype.pause).not.toHaveBeenCalled();
    fireEvent.canPlay(player.video());
    expect(HTMLMediaElement.prototype.play).toHaveBeenCalledTimes(1);
  });

  it('shows the loading of a video whose last download failed', () => {
    const player = renderPlayer();
    player.setStatus({
      ...downloading,
      status: 'FAILED_TO_DOWNLOAD',
      streamable: true,
    });
    player.pressPlay();
    // The new download has started, and the node has nothing of it yet.
    player.setStatus({ ...downloading, localChunkCount: 0 });
    expect(player.view.getByText('0%')).toBeInTheDocument();
  });

  describe('after a jump to a part that isn’t there yet', () => {
    /** It plays what the node has so far of its two hours. */
    const renderPlaying = () => {
      const player = renderPlayer();
      player.pressPlay();
      player.setStatus({ ...downloading, streamable: true });
      const video = player.video();
      setMedia(video, { duration: 7200, paused: false, readyState: 4 });
      fireEvent.durationChange(video);
      fireEvent.canPlay(video);
      fireEvent.play(video);
      vi.mocked(HTMLMediaElement.prototype.play).mockClear();
      return {
        ...player,
        bar: () => player.view.getAllByRole('slider')[0],
        /** To this tenth of it. The browser waits for that part. */
        jump: (tenth: number) => {
          fireEvent.keyUp(video, { key: String(tenth) });
          setMedia(video, { readyState: 1, seeking: true });
          fireEvent.seeking(video);
        },
        /** The jump waited too long: the browser forgets the video. */
        loadAgain: () => {
          vi.mocked(HTMLMediaElement.prototype.load).mockImplementationOnce(
            () =>
              setMedia(video, {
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
        },
        pause: () => {
          fireEvent.click(player.view.getByTestId('PauseIcon'));
          setMedia(video, { paused: true });
          fireEvent.pause(video);
        },
      };
    };

    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      cleanup();
      vi.useRealTimers();
    });

    it('plays on at once where it goes back to', () => {
      const player = renderPlaying();
      player.jump(9);
      player.jump(1);
      player.loadAgain();
      expect(player.video().currentTime).toBe(720);
      expect(HTMLMediaElement.prototype.play).toHaveBeenCalledTimes(1);

      // The browser tells of the new start before it knows the video.
      fireEvent.timeUpdate(player.video());
      setMedia(player.video(), { paused: false });
      fireEvent.play(player.video());
      expect(player.view.getByTestId('PauseIcon')).toBeInTheDocument();
      expect(player.bar()).toHaveAttribute('aria-valuenow', '720');

      // Another jump counts then too.
      fireEvent.keyDown(player.video(), { key: 'ArrowRight' });
      expect(player.video().currentTime).toBe(725);
      expect(player.bar()).toHaveAttribute('aria-valuenow', '725');
      expect(player.bar()).toHaveAttribute('aria-valuemax', '7200');
      fireEvent.keyUp(player.video(), { key: '2' });
      expect(player.video().currentTime).toBe(1440);

      fireEvent.canPlay(player.video());
      expect(HTMLMediaElement.prototype.play).toHaveBeenCalledTimes(1);
    });

    it('knows its length while the browser doesn’t', () => {
      const player = renderPlaying();
      player.jump(9);
      player.jump(1);
      player.loadAgain();
      [NaN, 0, Infinity].forEach((duration) => {
        setMedia(player.video(), { duration });
        fireEvent.durationChange(player.video());
        fireEvent.timeUpdate(player.video());
        expect(player.bar()).toHaveAttribute('aria-valuemax', '7200');
      });
      fireEvent.keyUp(player.video(), { key: '2' });
      expect(player.video().currentTime).toBe(1440);
    });

    it('stays paused where it goes back to', () => {
      const player = renderPlaying();
      player.pause();
      player.jump(9);
      // The browser doesn't say that a paused video waits.
      expect(player.view.getByText('12%')).toBeInTheDocument();
      player.jump(1);
      player.loadAgain();
      expect(player.video().currentTime).toBe(720);

      fireEvent.seeked(player.video());
      expect(player.view.queryByText('12%')).not.toBeInTheDocument();
      fireEvent.canPlay(player.video());
      expect(player.view.queryByTestId('PauseIcon')).not.toBeInTheDocument();
      expect(HTMLMediaElement.prototype.play).not.toHaveBeenCalled();
    });

    it('shows the wait until it’s there, also when it’s paused then', () => {
      const player = renderPlaying();
      player.jump(9);
      player.pause();
      expect(player.view.getByText('12%')).toBeInTheDocument();
      setMedia(player.video(), { readyState: 4, seeking: false });
      fireEvent.seeked(player.video());
      expect(player.view.queryByText('12%')).not.toBeInTheDocument();
    });

    it('never loads a complete video again', () => {
      const player = renderPlaying();
      player.setStatus({ status: 'READY' });
      player.jump(9);
      player.jump(1);
      act(() => {
        vi.advanceTimersByTime(60_000);
      });
      expect(HTMLMediaElement.prototype.load).not.toHaveBeenCalled();
      expect(player.view.queryByRole('progressbar')).not.toBeInTheDocument();
    });
  });

  it('asks the node for nothing more once it’s off the page', () => {
    const player = renderPlayer();
    player.pressPlay();
    player.setStatus({ ...downloading, streamable: true });
    const video = player.video();
    player.view.unmount();
    expect(video).not.toHaveAttribute('src');
    expect(HTMLMediaElement.prototype.load).toHaveBeenCalledTimes(1);
  });

  it('waits again for another video shown in its place', () => {
    const player = renderPlayer();
    player.pressPlay();
    player.setStatus({ ...downloading, streamable: true });
    fireEvent.canPlay(player.video());
    const addresses = followAddresses(player.video());

    player.setStatus({ ...downloading, streamable: true }, 'other');
    player.show('other');
    // Loaded again without an address, it lets go of the first one.
    expect(HTMLMediaElement.prototype.load).toHaveBeenCalledTimes(1);
    addresses.splice(0);

    // It isn't streamable any more when Play is pressed.
    player.setStatus({ status: 'SEARCHING' }, 'other');
    player.pressPlay();
    expect(addresses).toEqual([]);
    player.setStatus({ ...downloading, streamable: true }, 'other');
    expect(addresses).toEqual([OTHER_ADDRESS]);
  });
});
