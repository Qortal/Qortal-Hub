/** Its length in seconds, or null while the browser doesn't know it. */
export const getVideoLength = (video: HTMLVideoElement | null) =>
  video && Number.isFinite(video.duration) && video.duration > 0
    ? video.duration
    : null;

/** Lets go of the video. While it waits for data, it asks the node for it. */
export const releaseVideo = (video: HTMLVideoElement | null) => {
  video?.removeAttribute('src');
  video?.load();
};

/** Loads it again at the same place, with the same speed. It's paused then. */
export const loadVideoAgain = (video: HTMLVideoElement) => {
  const { currentTime, playbackRate } = video;
  video.load();
  // The browser keeps these until it knows the video again. Another jump
  // before that counts instead.
  video.currentTime = currentTime;
  video.playbackRate = playbackRate;
};
