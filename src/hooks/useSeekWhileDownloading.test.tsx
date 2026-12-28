import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  SEEK_WAIT_MS,
  useSeekWhileDownloading,
} from './useSeekWhileDownloading';

const setIsWaiting = vi.fn<(isWaiting: boolean) => void>();

const Player = ({ isComplete }: { isComplete: boolean }) => (
  <video
    autoPlay
    muted
    {...useSeekWhileDownloading(isComplete, setIsWaiting)}
  />
);

/** jsdom's media does nothing by itself: the test says how it is. */
const setMedia = (video: HTMLVideoElement, media: Partial<HTMLVideoElement>) =>
  Object.entries(media).forEach(([name, value]) =>
    Object.defineProperty(video, name, {
      configurable: true,
      value,
      writable: true,
    })
  );

const renderPlayer = (media: Partial<HTMLVideoElement> = {}) => {
  const view = render(<Player isComplete={false} />);
  const video = view.container.querySelector('video') as HTMLVideoElement;
  setMedia(video, { paused: false, readyState: 4, ...media });
  // As browsers do, it forgets all this and gives up the jump.
  vi.mocked(HTMLMediaElement.prototype.load).mockImplementation(() =>
    setMedia(video, {
      currentTime: 0,
      paused: true,
      playbackRate: 1,
      readyState: 0,
      seeking: false,
    })
  );
  return {
    /** A jump to a part that isn't there yet, or one that waits for it. */
    jump: (currentTime: number) => {
      setMedia(video, { currentTime, readyState: 1, seeking: true });
      fireEvent.seeking(video);
    },
    /** The last jump has got there. */
    land: () => {
      setMedia(video, { readyState: 4, seeking: false });
      fireEvent.seeked(video);
    },
    setComplete: () => view.rerender(<Player isComplete />),
    video,
    view,
  };
};

const wait = (ms: number) =>
  act(() => {
    vi.advanceTimersByTime(ms);
  });

describe('useSeekWhileDownloading', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.mocked(HTMLMediaElement.prototype.load).mockReset();
  });

  it('loads the video again when a jump waits behind another', () => {
    const player = renderPlayer({ playbackRate: 1.5, volume: 0.4 });
    player.jump(90);
    wait(60_000);
    expect(HTMLMediaElement.prototype.load).not.toHaveBeenCalled();

    player.jump(12);
    wait(SEEK_WAIT_MS - 1);
    expect(HTMLMediaElement.prototype.load).not.toHaveBeenCalled();
    wait(1);
    expect(HTMLMediaElement.prototype.load).toHaveBeenCalledTimes(1);
    expect(HTMLMediaElement.prototype.play).toHaveBeenCalledTimes(1);
    expect(player.video.currentTime).toBe(12);
    expect(player.video.playbackRate).toBe(1.5);
    expect(player.video.volume).toBe(0.4);
    expect(player.video.muted).toBe(true);
  });

  it('leaves a paused video paused', () => {
    const player = renderPlayer({ paused: true });
    player.jump(90);
    player.jump(12);
    wait(SEEK_WAIT_MS);
    expect(HTMLMediaElement.prototype.load).toHaveBeenCalledTimes(1);
    expect(player.video.currentTime).toBe(12);
    expect(HTMLMediaElement.prototype.play).not.toHaveBeenCalled();
    expect(player.video.autoplay).toBe(false);
  });

  it('counts the wait from the last jump, and goes there', () => {
    const player = renderPlayer();
    player.jump(90);
    player.jump(60);
    wait(SEEK_WAIT_MS - 1);
    player.jump(12);
    wait(SEEK_WAIT_MS - 1);
    expect(HTMLMediaElement.prototype.load).not.toHaveBeenCalled();
    wait(1);
    expect(HTMLMediaElement.prototype.load).toHaveBeenCalledTimes(1);
    expect(player.video.currentTime).toBe(12);
  });

  it('loads nothing again for jumps that end', () => {
    const player = renderPlayer();
    player.jump(30);
    player.land();
    player.jump(12);
    wait(60_000);
    // The one behind it ends in time.
    player.jump(20);
    player.land();
    wait(60_000);
    expect(HTMLMediaElement.prototype.load).not.toHaveBeenCalled();
  });

  it('loads it once when the last place isn’t there either', () => {
    const player = renderPlayer();
    player.jump(90);
    player.jump(80);
    wait(SEEK_WAIT_MS);
    fireEvent.loadStart(player.video);
    player.jump(80);
    wait(60_000);
    expect(HTMLMediaElement.prototype.load).toHaveBeenCalledTimes(1);

    player.jump(12);
    wait(SEEK_WAIT_MS);
    expect(HTMLMediaElement.prototype.load).toHaveBeenCalledTimes(2);
  });

  it('never loads a complete video again', () => {
    const player = renderPlayer();
    player.jump(90);
    player.jump(12);
    // The rest of it arrives before the wait is over.
    player.setComplete();
    wait(60_000);
    player.jump(90);
    player.jump(12);
    wait(60_000);
    expect(HTMLMediaElement.prototype.load).not.toHaveBeenCalled();
  });

  it('leaves alone a video that broke off, was replaced or closed', () => {
    const broken = renderPlayer();
    broken.jump(90);
    broken.jump(12);
    setMedia(broken.video, { error: { code: 2 } as MediaError });
    wait(60_000);
    expect(HTMLMediaElement.prototype.load).not.toHaveBeenCalled();
    cleanup();

    // Without an address the browser gives up the jump, and says nothing.
    const replaced = renderPlayer();
    replaced.jump(90);
    replaced.jump(12);
    setMedia(replaced.video, { readyState: 0, seeking: false });
    wait(60_000);
    expect(HTMLMediaElement.prototype.load).not.toHaveBeenCalled();
    cleanup();

    const closed = renderPlayer();
    closed.jump(90);
    closed.jump(12);
    closed.view.unmount();
    wait(60_000);
    expect(HTMLMediaElement.prototype.load).not.toHaveBeenCalled();
  });

  it('says that a jump waits, also in a paused video', () => {
    const player = renderPlayer({ paused: true });
    player.jump(90);
    expect(setIsWaiting.mock.calls).toEqual([[true]]);
    player.land();
    expect(setIsWaiting.mock.calls).toEqual([[true], [false]]);
    setIsWaiting.mockClear();

    // It's there already when the browser tells of the jump.
    setMedia(player.video, { readyState: 4 });
    fireEvent.seeking(player.video);
    expect(setIsWaiting).not.toHaveBeenCalled();
    player.land();
    setIsWaiting.mockClear();

    // One that plays may still wait at the new place.
    setMedia(player.video, { paused: false });
    player.jump(90);
    player.land();
    expect(setIsWaiting.mock.calls).toEqual([[true]]);
    setIsWaiting.mockClear();

    player.setComplete();
    player.jump(90);
    expect(setIsWaiting).not.toHaveBeenCalled();
  });
});
