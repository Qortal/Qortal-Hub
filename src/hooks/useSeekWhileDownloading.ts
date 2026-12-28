import { type SyntheticEvent, useEffect, useRef } from 'react';

type VideoEvent = SyntheticEvent<HTMLVideoElement>;

/** A jump that takes longer waits for a part that isn't downloaded yet. */
export const SEEK_WAIT_MS = 700;

/**
 * Jumps in a video that the node still downloads. A browser ends one jump
 * before it begins the next: after one to a part that isn't there yet, the
 * way back to a part that is there would take as long. The video is loaded
 * again then, at the place of the last jump. A complete one is left alone.
 *
 * It also says when a jump waits, as a browser doesn't for a paused video.
 *
 * What it returns goes on the `<video>`.
 */
export const useSeekWhileDownloading = (
  isComplete: boolean,
  setIsWaiting: (isWaiting: boolean) => void
) => {
  const isCompleteRef = useRef(isComplete);
  const isSeekingRef = useRef(false);
  const timerRef = useRef<number | undefined>(undefined);

  useEffect(() => {
    isCompleteRef.current = isComplete;
  }, [isComplete]);

  useEffect(() => () => window.clearTimeout(timerRef.current), []);

  const endSeek = () => {
    window.clearTimeout(timerRef.current);
    isSeekingRef.current = false;
  };

  const loadAgain = (video: HTMLVideoElement) => {
    if (!video.seeking || video.error || isCompleteRef.current) return;
    const { currentTime, paused, playbackRate } = video;
    // The attribute would start a paused video.
    video.autoplay = false;
    video.load();
    // The browser keeps these until it knows the video again. Another jump or
    // a pause before that counts instead.
    video.currentTime = currentTime;
    video.playbackRate = playbackRate;
    if (!paused) void video.play().catch(() => undefined);
  };

  return {
    onLoadStart: endSeek,
    onSeeked: (event: VideoEvent) => {
      endSeek();
      // One that plays says itself when it can go on.
      if (event.currentTarget.paused) setIsWaiting(false);
    },
    onSeeking: (event: VideoEvent) => {
      if (isComplete) return;
      const video = event.currentTarget;
      if (video.readyState < HTMLMediaElement.HAVE_FUTURE_DATA) {
        setIsWaiting(true);
      }
      window.clearTimeout(timerRef.current);
      if (isSeekingRef.current) {
        timerRef.current = window.setTimeout(
          () => loadAgain(video),
          SEEK_WAIT_MS
        );
      }
      isSeekingRef.current = true;
    },
  };
};
