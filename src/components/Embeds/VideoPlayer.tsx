import {
  FC,
  KeyboardEvent,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import ReactDOM from 'react-dom';
import { Box, Button, IconButton, Slider } from '@mui/material';
import { CircularProgress, Typography } from '@mui/material';
import { Key } from 'ts-key-enum';
import {
  PlayArrow,
  Pause,
  VolumeUp,
  Fullscreen,
  VolumeOff,
} from '@mui/icons-material';
import { styled } from '@mui/system';
import { Refresh } from '@mui/icons-material';
import { QORTAL_APP_CONTEXT, getBaseApiReact } from '../../App';
import {
  resourceDownloadControllerAtom,
  resourceKeySelector,
} from '../../atoms/global';

import { useAtomValue, useSetAtom } from 'jotai';
import { useTranslation } from 'react-i18next';
import { appHeighOffsetPx } from '../Desktop/CustomTitleBar';
import { canPlayResource } from '../../utils/canPlayResource';
import { useSeekWhileDownloading } from '../../hooks/useSeekWhileDownloading';

const VideoContainer = styled(Box)`
  align-items: center;
  display: flex;
  flex-direction: column;
  height: 100%;
  justify-content: center;
  margin: 0px;
  padding: 0px;
  position: relative;
  width: 100%;
`;

const VideoElement = styled('video')`
  background: rgb(33, 33, 33);
  height: auto;
  max-height: calc(100vh - 150px - ${appHeighOffsetPx});
  width: 100%;
`;

const ControlsContainer = styled(Box)`
  align-items: center;
  background-color: rgba(0, 0, 0, 0.6);
  bottom: 0;
  display: flex;
  justify-content: space-between;
  left: 0;
  padding: 8px;
  position: absolute;
  right: 0;
`;

const encodeQdnPathSegment = (value: string) => {
  try {
    return encodeURIComponent(decodeURIComponent(value));
  } catch {
    return encodeURIComponent(value);
  }
};

interface VideoPlayerProps {
  autoplay?: boolean;
  customStyle?: any;
  from?: string | null;
  identifier?: string;
  name?: string;
  poster?: string;
  service?: string;
  src?: string | null;
  user?: string;
}

// TODO translate and theme (optional)
export const VideoPlayer: FC<VideoPlayerProps> = ({
  autoplay = true,
  customStyle = {},
  from = null,
  identifier,
  name,
  node,
  poster,
  service,
}) => {
  const { t } = useTranslation(['core']);
  const keyIdentifier = useMemo(() => {
    if (name && identifier && service) {
      return `${service}-${name}-${identifier}`;
    } else {
      return undefined;
    }
  }, [service, name, identifier]);

  const download = useAtomValue(resourceKeySelector(keyIdentifier));
  const { downloadResource } = useContext(QORTAL_APP_CONTEXT);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [playing, setPlaying] = useState(false);
  const [volume, setVolume] = useState(1);
  const [mutedVolume, setMutedVolume] = useState(1);
  const [isMuted, setIsMuted] = useState(false);
  const [progress, setProgress] = useState(0);
  // The browser forgets it while it loads the video again.
  const [duration, setDuration] = useState(0);
  const [isLoading, setIsLoading] = useState(false);
  const [canPlay, setCanPlay] = useState(false);
  const [startPlay, setStartPlay] = useState(false);
  const [playbackRate, setPlaybackRate] = useState(1);
  const [anchorEl, setAnchorEl] = useState(null);
  // The address it was given to play. It keeps it from then on: a complete
  // download is served at the same address, and a new load would interrupt it.
  const [loadedSrc, setLoadedSrc] = useState<string | null>(null);
  // It gave up while the video was still downloading.
  const [hasStreamFailed, setHasStreamFailed] = useState(false);
  // Play was pressed: it starts by itself as soon as there's enough of it.
  const startsByItself = useRef<boolean>(false);
  const reDownload = useRef<boolean>(false);
  const setResources = useSetAtom(resourceDownloadControllerAtom);

  const resetVideoState = () => {
    // Reset all states to their initial values
    setPlaying(false);
    setVolume(1);
    setMutedVolume(1);
    setIsMuted(false);
    setProgress(0);
    setDuration(0);
    setIsLoading(false);
    setCanPlay(false);
    setStartPlay(false);
    setPlaybackRate(1);
    setAnchorEl(null);
    setHasStreamFailed(false);

    // Reset refs to their initial values
    if (videoRef.current) {
      videoRef.current.pause(); // Ensure the video is paused
      videoRef.current.currentTime = 0; // Reset video progress
    }
    reDownload.current = false;
    startsByItself.current = false;
  };

  const src = useMemo(() => {
    if (name && identifier && service) {
      return `${node || getBaseApiReact()}/arbitrary/${encodeQdnPathSegment(service)}/${encodeQdnPathSegment(name)}/${encodeQdnPathSegment(identifier)}`;
    }
    return null;
  }, [service, name, identifier]);

  useEffect(() => {
    resetVideoState();
  }, [keyIdentifier]);

  const resourceStatus = useMemo(() => {
    return download?.status || {};
  }, [download]);
  const isReady = resourceStatus?.status === 'READY';
  const canLoad = canPlayResource(resourceStatus);
  const isLoaded = startPlay && !!src && loadedSrc === src;

  useEffect(() => {
    if (!startPlay) {
      setLoadedSrc(null);
    } else if (canLoad) {
      setLoadedSrc(src);
    }
  }, [canLoad, src, startPlay]);

  // Left while it waits for data, it would go on asking the node for it.
  useEffect(() => {
    const video = videoRef.current;
    return () => {
      video?.removeAttribute('src');
      video?.load();
    };
  }, [keyIdentifier]);

  const minSpeed = 0.25;
  const maxSpeed = 4.0;
  const speedChange = 0.25;

  const updatePlaybackRate = (newSpeed: number) => {
    if (videoRef.current) {
      if (newSpeed > maxSpeed || newSpeed < minSpeed) newSpeed = minSpeed;
      videoRef.current.playbackRate = newSpeed;
      setPlaybackRate(newSpeed);
    }
  };

  const increaseSpeed = (wrapOverflow = true) => {
    const changedSpeed = playbackRate + speedChange;
    const newSpeed = wrapOverflow
      ? changedSpeed
      : Math.min(changedSpeed, maxSpeed);

    if (videoRef.current) {
      updatePlaybackRate(newSpeed);
    }
  };

  const decreaseSpeed = () => {
    if (videoRef.current) {
      updatePlaybackRate(playbackRate - speedChange);
    }
  };

  const playVideo = useCallback(async () => {
    const video = videoRef.current;
    if (!video) return false;

    try {
      await video.play();
      return true;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const interruptedPlayRequest =
        error instanceof DOMException &&
        (error.name === 'AbortError' || error.name === 'NotAllowedError');

      if (
        !interruptedPlayRequest &&
        !message.includes('play() request was interrupted')
      ) {
        console.error('Failed to play video', error);
      }

      return false;
    }
  }, []);

  const togglePlay = async () => {
    if (!videoRef.current) return;
    setStartPlay(true);
    if (!isReady) {
      // Also while it plays: a download that was given up goes on.
      getSrc();
    }
    if (!isLoaded || hasStreamFailed) {
      startsByItself.current = true;
      if (!isReady || hasStreamFailed) {
        ReactDOM.flushSync(() => {
          setIsLoading(true);
        });
      }
      setPlaying(false);
      return;
    }
    if (playing) {
      startsByItself.current = false;
      videoRef.current.pause();
      setPlaying(false);
    } else {
      setPlaying(await playVideo());
    }
  };

  const onVolumeChange = (_: any, value: number | number[]) => {
    if (!videoRef.current) return;
    videoRef.current.volume = value as number;
    setVolume(value as number);
    setIsMuted(false);
  };

  const onProgressChange = async (_: any, value: number | number[]) => {
    if (!videoRef.current) return;
    videoRef.current.currentTime = value as number;
    setProgress(value as number);
    if (!playing) {
      setPlaying(await playVideo());
    }
  };

  const handleEnded = () => {
    setPlaying(false);
  };

  const updateProgress = () => {
    if (!videoRef.current) return;
    setProgress(videoRef.current.currentTime);
  };

  const [isFullscreen, setIsFullscreen] = useState(false);

  const enterFullscreen = () => {
    if (!videoRef.current) return;
    if (videoRef.current.requestFullscreen) {
      videoRef.current.requestFullscreen();
    }
  };

  const exitFullscreen = () => {
    if (document.exitFullscreen) {
      document.exitFullscreen();
    }
  };

  const toggleFullscreen = () => {
    isFullscreen ? exitFullscreen() : enterFullscreen();
  };

  useEffect(() => {
    const handleFullscreenChange = () => {
      setIsFullscreen(!!document.fullscreenElement);
    };

    document.addEventListener('fullscreenchange', handleFullscreenChange);
    return () => {
      document.removeEventListener('fullscreenchange', handleFullscreenChange);
    };
  }, []);

  const handleCanPlay = () => {
    setIsLoading(false);
    setCanPlay(true);
    setHasStreamFailed(false);
    if (startsByItself.current) {
      startsByItself.current = false;
      // The autoplay attribute alone would wait until the browser expects to
      // get to the end without a break, which can be long during a download.
      void playVideo();
    }
  };

  // It has come to a part that isn't downloaded yet.
  const handleWaiting = () => {
    if (!isReady) {
      setIsLoading(true);
    }
  };

  const handleError = () => {
    if (!isLoaded || isReady) return;
    startsByItself.current = startsByItself.current || playing;
    setHasStreamFailed(true);
    setPlaying(false);
    setIsLoading(true);
  };

  // The complete video goes on where the stream broke off.
  useEffect(() => {
    const video = videoRef.current;
    if (!video || !hasStreamFailed || !isReady) return;
    setHasStreamFailed(false);
    const { currentTime, playbackRate } = video;
    video.load();
    video.currentTime = currentTime;
    video.playbackRate = playbackRate;
    if (startsByItself.current) {
      startsByItself.current = false;
      void playVideo();
    } else {
      // Or the autoplay attribute would start a paused video.
      video.pause();
    }
  }, [hasStreamFailed, isReady, playVideo]);

  const seekHandlers = useSeekWhileDownloading(isReady, setIsLoading);

  const handlePlay = () => {
    if (videoRef.current?.error) {
      // Started by the progress bar after it broke off: once it's complete.
      startsByItself.current = true;
      return;
    }
    setPlaying(true);
  };

  const handlePause = () => {
    setPlaying(false);
    // It doesn't wait any more, and may never say that the next part is
    // there: a browser stops loading for a paused video after a while. One
    // that broke off is paused by the browser, and still waits.
    // A jump still waits, and says when it ends.
    if (canPlay && !videoRef.current?.error && !videoRef.current?.seeking) {
      setIsLoading(false);
    }
  };

  const getSrc = useCallback(async () => {
    if (!name || !identifier || !service) return;
    try {
      downloadResource({
        name,
        service,
        identifier,
      });
    } catch (error) {
      console.error(error);
    }
  }, [identifier, name, service]);

  function formatTime(seconds: number): string {
    seconds = Math.floor(seconds);
    const minutes: number | string = Math.floor(seconds / 60);
    let hours: number | string = Math.floor(minutes / 60);

    let remainingSeconds: number | string = seconds % 60;
    let remainingMinutes: number | string = minutes % 60;

    if (remainingSeconds < 10) {
      remainingSeconds = '0' + remainingSeconds;
    }

    if (remainingMinutes < 10) {
      remainingMinutes = '0' + remainingMinutes;
    }

    if (hours === 0) {
      hours = '';
    } else {
      hours = hours + ':';
    }

    return hours + remainingMinutes + ':' + remainingSeconds;
  }

  const reloadVideo = () => {
    if (!videoRef.current) return;
    const currentTime = videoRef.current.currentTime;
    videoRef.current.src = src;
    videoRef.current.load();
    videoRef.current.currentTime = currentTime;
    if (playing) {
      void playVideo();
    }
  };

  useEffect(() => {
    if (
      resourceStatus?.status === 'DOWNLOADED' &&
      reDownload?.current === false
    ) {
      getSrc();
      reDownload.current = true;
    }
  }, [getSrc, resourceStatus]);

  const handleMenuOpen = (event: any) => {
    setAnchorEl(event.currentTarget);
  };

  const handleMenuClose = () => {
    setAnchorEl(null);
  };

  useEffect(() => {
    const videoWidth = videoRef?.current?.offsetWidth;
  }, [canPlay]);

  const getDownloadProgress = (current: number, total: number) => {
    const progress = (current / total) * 100;
    return Number.isNaN(progress) ? '' : progress.toFixed(0) + '%';
  };

  const mute = () => {
    setIsMuted(true);
    setMutedVolume(volume);
    setVolume(0);
    if (videoRef.current) videoRef.current.volume = 0;
  };

  const unMute = () => {
    setIsMuted(false);
    setVolume(mutedVolume);
    if (videoRef.current) videoRef.current.volume = mutedVolume;
  };

  const toggleMute = () => {
    isMuted ? unMute() : mute();
  };

  const changeVolume = (volumeChange: number) => {
    if (videoRef.current) {
      const minVolume = 0;
      const maxVolume = 1;

      let newVolume = volumeChange + volume;

      newVolume = Math.max(newVolume, minVolume);
      newVolume = Math.min(newVolume, maxVolume);

      setIsMuted(false);
      setMutedVolume(newVolume);
      videoRef.current.volume = newVolume;
      setVolume(newVolume);
    }
  };

  const setProgressRelative = (secondsChange: number) => {
    if (videoRef.current) {
      const currentTime = videoRef.current?.currentTime;
      const minTime = 0;
      const maxTime = duration || 100;

      let newTime = currentTime + secondsChange;
      newTime = Math.max(newTime, minTime);
      newTime = Math.min(newTime, maxTime);
      videoRef.current.currentTime = newTime;
      setProgress(newTime);
    }
  };

  const setProgressAbsolute = (videoPercent: number) => {
    if (videoRef.current) {
      videoPercent = Math.min(videoPercent, 100);
      videoPercent = Math.max(videoPercent, 0);
      const finalTime = (duration * videoPercent) / 100;
      videoRef.current.currentTime = finalTime;
      setProgress(finalTime);
    }
  };

  const keyboardShortcutsDown = (e: KeyboardEvent<HTMLDivElement>) => {
    e.preventDefault();

    switch (e.key) {
      case Key.Add:
        increaseSpeed(false);
        break;
      case '+':
        increaseSpeed(false);
        break;
      case '>':
        increaseSpeed(false);
        break;

      case Key.Subtract:
        decreaseSpeed();
        break;
      case '-':
        decreaseSpeed();
        break;
      case '<':
        decreaseSpeed();
        break;

      case Key.ArrowLeft:
        {
          if (e.shiftKey) setProgressRelative(-300);
          else if (e.ctrlKey) setProgressRelative(-60);
          else if (e.altKey) setProgressRelative(-10);
          else setProgressRelative(-5);
        }
        break;

      case Key.ArrowRight:
        {
          if (e.shiftKey) setProgressRelative(300);
          else if (e.ctrlKey) setProgressRelative(60);
          else if (e.altKey) setProgressRelative(10);
          else setProgressRelative(5);
        }
        break;

      case Key.ArrowDown:
        changeVolume(-0.05);
        break;
      case Key.ArrowUp:
        changeVolume(0.05);
        break;
    }
  };

  const keyboardShortcutsUp = (e: KeyboardEvent<HTMLDivElement>) => {
    e.preventDefault();

    switch (e.key) {
      case ' ':
        togglePlay();
        break;
      case 'm':
        toggleMute();
        break;

      case 'f':
        enterFullscreen();
        break;
      case Key.Escape:
        exitFullscreen();
        break;

      case '0':
        setProgressAbsolute(0);
        break;
      case '1':
        setProgressAbsolute(10);
        break;
      case '2':
        setProgressAbsolute(20);
        break;
      case '3':
        setProgressAbsolute(30);
        break;
      case '4':
        setProgressAbsolute(40);
        break;
      case '5':
        setProgressAbsolute(50);
        break;
      case '6':
        setProgressAbsolute(60);
        break;
      case '7':
        setProgressAbsolute(70);
        break;
      case '8':
        setProgressAbsolute(80);
        break;
      case '9':
        setProgressAbsolute(90);
        break;
    }
  };

  const retry = () => {
    downloadResource({
      name,
      service,
      identifier,
    });
  };

  return (
    <VideoContainer
      tabIndex={0}
      onKeyUp={keyboardShortcutsUp}
      onKeyDown={keyboardShortcutsDown}
      style={{
        padding: from === 'create' ? '8px' : 0,
        width: '100%',
        height: '100%',
      }}
    >
      {isLoading && (
        <Box
          position="absolute"
          top={0}
          left={0}
          right={0}
          bottom={isReady || isLoaded ? '55px ' : 0}
          display="flex"
          justifyContent="center"
          alignItems="center"
          zIndex={25}
          bgcolor="rgba(0, 0, 0, 0.6)"
          sx={{
            display: 'flex',
            flexDirection: 'column',
            gap: '10px',
          }}
        >
          {resourceStatus?.status !== 'FAILED_TO_DOWNLOAD' && (
            <CircularProgress color="secondary" />
          )}

          <Typography
            variant="subtitle2"
            component="div"
            sx={{
              color: 'white',
              fontSize: '15px',
              textAlign: 'center',
            }}
          >
            {resourceStatus?.status === 'FAILED_TO_DOWNLOAD' ? (
              <>
                <>
                  {t('core:video_failed', {
                    postProcess: 'capitalizeFirstChar',
                  })}
                </>

                <Button onClick={retry}>
                  {t('core:retry', {
                    postProcess: 'capitalizeFirstChar',
                  })}
                </Button>
              </>
            ) : resourceStatus?.status === 'REFETCHING' ? (
              <>
                <>
                  {getDownloadProgress(
                    resourceStatus?.localChunkCount,
                    resourceStatus?.totalChunkCount
                  )}
                </>

                <> Refetching data in 25 seconds</>
              </>
            ) : resourceStatus?.status === 'DOWNLOADED' ? (
              <>
                {t('core:video_building', {
                  postProcess: 'capitalizeFirstChar',
                })}
              </>
            ) : resourceStatus?.status !== 'READY' ? (
              <>
                {getDownloadProgress(
                  resourceStatus?.localChunkCount || 0,
                  resourceStatus?.totalChunkCount || 100
                )}
              </>
            ) : (
              <>
                {t('core:video_fetching', {
                  postProcess: 'capitalizeFirstChar',
                })}
              </>
            )}
          </Typography>
        </Box>
      )}
      {((!src && !isLoading) || !startPlay) && (
        <Box
          alignItems="center"
          bgcolor="rgba(0, 0, 0, 0.6)"
          bottom={0}
          display="flex"
          justifyContent="center"
          left={0}
          onClick={() => {
            togglePlay();
          }}
          position="absolute"
          right={0}
          sx={{
            cursor: 'pointer',
          }}
          top={0}
          zIndex={500}
        >
          <PlayArrow
            sx={{
              width: '50px',
              height: '50px',
              color: 'white',
            }}
          />
        </Box>
      )}

      <Box
        sx={{
          display: 'flex',
          flexGrow: 1,
          width: '100%',
          height: 'calc(100% - 60px)',
        }}
      >
        <VideoElement
          id={identifier}
          ref={videoRef}
          src={isLoaded ? src : null}
          poster={!startPlay ? poster : ''}
          onTimeUpdate={updateProgress}
          autoPlay={autoplay}
          onClick={togglePlay}
          onEnded={handleEnded}
          onCanPlay={handleCanPlay}
          onError={handleError}
          onWaiting={handleWaiting}
          onPlay={handlePlay}
          onPause={handlePause}
          onDurationChange={(event) => {
            const length = event.currentTarget.duration;
            if (!Number.isNaN(length)) setDuration(length);
          }}
          {...seekHandlers}
          preload="metadata"
          style={{
            width: '100%',
            height: '100%',
            ...customStyle,
          }}
        />
      </Box>

      <ControlsContainer
        sx={{
          position: 'relative',
          background: 'var(--videoplayer-bg)',
          width: '100%',
          flexShrink: 0,
        }}
      >
        {canPlay ? (
          <>
            <IconButton
              sx={{
                color: 'rgba(255, 255, 255, 0.7)',
              }}
              onClick={togglePlay}
            >
              {playing ? <Pause /> : <PlayArrow />}
            </IconButton>
            <IconButton
              sx={{
                color: 'rgba(255, 255, 255, 0.7)',
                marginLeft: '15px',
              }}
              onClick={reloadVideo}
            >
              <Refresh />
            </IconButton>

            <Slider
              value={progress}
              onChange={onProgressChange}
              min={0}
              max={duration || 100}
              sx={{ flexGrow: 1, mx: 2, color: 'var(--Mail-Background)' }}
            />

            <Typography
              sx={{
                fontSize: '14px',
                marginRight: '5px',
                color: 'rgba(255, 255, 255, 0.7)',
                visibility: !duration || !progress ? 'hidden' : 'visible',
                flexShrink: 0,
              }}
            >
              {progress && duration && formatTime(progress)}/
              {progress && duration && formatTime(duration)}
            </Typography>

            <IconButton
              sx={{
                color: 'rgba(255, 255, 255, 0.7)',
                marginRight: '10px',
              }}
              onClick={toggleMute}
            >
              {isMuted ? <VolumeOff /> : <VolumeUp />}
            </IconButton>

            <Slider
              value={volume}
              onChange={onVolumeChange}
              min={0}
              max={1}
              step={0.01}
              sx={{
                maxWidth: '100px',
                color: 'var(--Mail-Background)',
              }}
            />
            <IconButton
              sx={{
                color: 'rgba(255, 255, 255, 0.7)',
                fontSize: '14px',
                marginLeft: '5px',
              }}
              onClick={(e) => increaseSpeed()}
            >
              Speed: {playbackRate}x
            </IconButton>

            <IconButton
              sx={{
                color: 'rgba(255, 255, 255, 0.7)',
              }}
              onClick={toggleFullscreen}
            >
              <Fullscreen />
            </IconButton>
          </>
        ) : null}
      </ControlsContainer>
    </VideoContainer>
  );
};
