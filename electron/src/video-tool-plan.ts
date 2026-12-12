/**
 * Decides how a video becomes an MP4 that plays in Q-Apps (AV1 + Opus,
 * +faststart; a picture or sound that already plays is copied) under the
 * node's publish limit, as ffmpeg argument lists.
 *
 * Pure and free of Node imports, so the renderer can import it too (for
 * example to grey out qualities a long video can't fit at): call
 * planVideoJob(probe, spec) without paths and read everything but `args`.
 */
import {
  isVideoCrf,
  VIDEO_CRF_DEFAULT,
  type VideoJobFailedSubtitle,
  type VideoJobPlanSummary,
  type VideoJobSpec,
  type VideoProbe,
  type VideoQualityId,
} from './video-tool-types';

export type VideoQualityStep = {
  id: VideoQualityId;
  /** The landscape box; a portrait video uses it turned. */
  width: number;
  height: number;
  /** The picture's cap (`-maxrate`), kb/s. */
  maxrateKbps: number;
  /** A video fitted to the limit never goes below this picture bitrate. */
  floorKbps: number;
  /** Converted (Opus) sound. */
  audioKbps: number;
  fpsCap: number;
};

/**
 * Largest first: each size's box, and its caps, floors and sound. The caps
 * and floors are the x264 steps the publisher had before (caps 5000–800
 * kb/s) at 0.6 × the bitrate: on a 2-minute scene of a 1620×1080 film,
 * SVT-AV1 CRF 30 came within 0.3 dB of x264 CRF 22's XPSNR at 62 % of its
 * bitrate, and CRF 36 matched its SSIM at 38 % (2026-11-16). Every size
 * encodes at VIDEO_CRF_DEFAULT: on that scene, under its caps, CRF 28 came
 * out at 674 kb/s and 39.92 dB XPSNR against CRF 31's 584 and 39.67
 * (2026-11-29). The sound is Opus at 32 kb/s less than the AAC it replaced,
 * which sounds as good or better.
 */
export const VIDEO_QUALITIES: readonly VideoQualityStep[] = [
  {
    id: '1080',
    width: 1920,
    height: 1080,
    maxrateKbps: 3000,
    floorKbps: 1200,
    audioKbps: 128,
    fpsCap: 60,
  },
  {
    id: '720',
    width: 1280,
    height: 720,
    maxrateKbps: 1680,
    floorKbps: 660,
    audioKbps: 96,
    fpsCap: 60,
  },
  {
    id: '540',
    width: 960,
    height: 540,
    maxrateKbps: 1080,
    floorKbps: 420,
    audioKbps: 96,
    fpsCap: 30,
  },
  {
    id: '480',
    width: 854,
    height: 480,
    maxrateKbps: 840,
    floorKbps: 330,
    audioKbps: 96,
    fpsCap: 30,
  },
  {
    id: '360',
    width: 640,
    height: 360,
    maxrateKbps: 480,
    floorKbps: 180,
    audioKbps: 64,
    fpsCap: 30,
  },
];

/** The share of the limit a result may fill (the rest is MP4 overhead). */
export const BUDGET_SHARE = 0.98;
/**
 * What the MP4 adds to the streams' own bytes (the moov index, sample
 * tables, chunk headers): a share of them plus a fixed part. The estimate a
 * plan gives counts it, so "at most" holds; the budget checks above compare
 * the streams alone with the BUDGET_SHARE of the limit, as before.
 */
export const MUX_OVERHEAD_SHARE = 0.015;
export const MUX_OVERHEAD_BYTES = 256 * 1024;

/** The MP4's size at most for streams of `bytes`. */
export const withMuxOverhead = (bytes: number): number =>
  Math.ceil(bytes * (1 + MUX_OVERHEAD_SHARE)) + MUX_OVERHEAD_BYTES;
/** Copying a picture is fine up to this much over the quality's cap. */
const COPY_BITRATE_TOLERANCE = 1.25;
/**
 * How many H.264 bits one of the source's own is worth: newer codecs pack
 * the same picture into fewer. Older ones (H.264 itself, MPEG-2, MPEG-4
 * Part 2) count 1, a ceiling that's safe for them too.
 */
const H264_BITS_PER_SOURCE_BIT: Readonly<Record<string, number>> = {
  hevc: 1.5,
  vp9: 1.4,
  av1: 1.8,
};
/**
 * AV1's bits for each of H.264's at the same look (the measurement above
 * VIDEO_QUALITIES): a re-encode's cap from its source is the source's
 * bitrate in H.264's worth times this.
 */
const AV1_BITRATE_SHARE = 0.6;
/**
 * The source's cap never goes below this (a near-still picture), unless the
 * file would then outgrow the original.
 */
const SOURCE_CAP_MIN_KBPS = 200;
/** Converted sound never goes over the original's own rate, nor below this. */
const AUDIO_MIN_KBPS = 64;
/**
 * Beside a copied picture, the converted sound gets at most what the
 * original's sound took; under this, the picture is encoded instead.
 */
const COPY_AUDIO_FLOOR_KBPS = 16;
/**
 * SVT-AV1 2.3.0's preset, on every PC. Against x264 medium on that scene,
 * on 16 threads it took x264's time (2026-11-16); on 4 (two 3.5 GHz cores
 * and their second threads, 2026-11-29) 47.7 s against x264's 55.0 s, or
 * 49.7 s with AVX2 only and 85.7 s with SSE4.1 only (a CPU from before
 * 2013), at 38 % of x264's bitrate. Presets 10 and 12 took 25.5 and 18.7 s,
 * but lost 0.9 and 1.4 dB of XPSNR at about the same size.
 */
export const AV1_PRESET = 8;
/**
 * How far over its cap SVT-AV1's capped CRF may go before it reins in
 * (`mbr-overshoot-pct`, 50 by default). At 50 a busy 10 s clip came out
 * 117 % of a 392 kb/s cap and 128 % of 300, over the window's "at most";
 * at 10, 94 % and 98 %. A 2-minute film scene that wanted more than its cap
 * came out 66 % of 400 kb/s (77 % at 50) and 79 % of 250 (95 %).
 */
export const AV1_CAP_OVERSHOOT_PCT = 10;
/**
 * AAC or Opus sound (both play in Q-Apps) is copied when it's no more than
 * this over the planned (Opus) rate: AAC takes about a third more for the
 * same sound, so AAC keeps the copies it had at 1.5 × its own rates
 * (160/128/96 kb/s then).
 */
const AUDIO_COPY_TOLERANCE = 2;
/** Sound that plays in Q-Apps as it is, in an MP4. */
const PLAYABLE_AUDIO_CODECS = new Set(['aac', 'opus']);

export type VideoJobPaths = {
  input: string;
  /** The MP4 written. */
  video: string;
  subtitle: (id: string) => string;
};

const PLACEHOLDER_PATHS: VideoJobPaths = {
  input: 'input',
  video: 'video.mp4',
  subtitle: (id) => `subtitles/${id}.vtt`,
};

export type PlannedSubtitle = {
  /** Output id: the file is subtitles/<id>.vtt. */
  id: string;
  /** Its position in VideoJobSpec.subtitles. */
  specIndex: number;
  language: string;
  label?: string;
} & (
  | { source: 'stream'; streamIndex: number }
  | { source: 'file'; sourceId: string; encoding?: string }
);

export type VideoPlan = VideoJobPlanSummary & {
  ok: true;
  /**
   * The ffmpeg run for the video alone: subtitles are written afterwards,
   * each in its own run (subtitleStreamArgs, subtitleFileArgs), so a track
   * that can't be converted leaves the video fine.
   */
  args: string[];
  /** The frame rate written (the source's, or capped). */
  outputFps: number;
  hasAudio: boolean;
  audioIndex: number | null;
  /** Of the planned sound, copied or encoded. */
  audioKbps: number;
  /** An encode's cap (`-maxrate`): CRF never goes above it. */
  maxrateKbps?: number;
  /** An encode's CRF. */
  crf?: number;
  /**
   * An encode's picture as its own parts, for an estimate's short runs
   * (sampleArgs): the filter graph on input 0, and the arguments from its
   * `-map` to its cap.
   */
  sample?: { graph: string; videoArgs: string[] };
  /** Capped to fit the limit (SVT-AV1 has no two-pass in ffmpeg). */
  capFit?: boolean;
  /** The quality whose caps apply. */
  quality: VideoQualityId;
  subtitles: PlannedSubtitle[];
  /** Chosen tracks that can't be written (picture subtitles as text). */
  skippedSubtitles: VideoJobFailedSubtitle[];
};

export type VideoPlanErrorCode =
  | 'no-video'
  | 'invalid-spec'
  | 'keep-not-allowed'
  | 'burn-in-not-supported'
  | 'too-long-for-limit';

export type VideoPlanError = {
  ok: false;
  error: VideoPlanErrorCode;
  detail?: string;
  /** too-long-for-limit: the longest video (s) this quality fits. */
  maxDurationSec?: number;
};

type Size = { width: number; height: number };

const evenFloor = (value: number) => {
  const whole = Math.floor(value);
  return Math.max(2, whole - (whole % 2));
};

function boxOf(step: VideoQualityStep, size: Size): Size {
  return size.height > size.width
    ? { width: step.height, height: step.width }
    : { width: step.width, height: step.height };
}

function fitsIn(size: Size, step: VideoQualityStep): boolean {
  const box = boxOf(step, size);
  return size.width <= box.width && size.height <= box.height;
}

/** Fits `size` in the step's box, keeping its shape, never enlarging. */
function fitInto(size: Size, step: VideoQualityStep): Size {
  const box = boxOf(step, size);
  const scale = Math.min(1, box.width / size.width, box.height / size.height);
  return {
    width: evenFloor(Math.round(size.width * scale)),
    height: evenFloor(Math.round(size.height * scale)),
  };
}

/** The smallest step whose box holds `size` (the largest if none does). */
function stepHolding(size: Size): VideoQualityStep {
  for (let index = VIDEO_QUALITIES.length - 1; index >= 0; index -= 1) {
    if (fitsIn(size, VIDEO_QUALITIES[index])) return VIDEO_QUALITIES[index];
  }
  return VIDEO_QUALITIES[0];
}

/** An ffmpeg rational for `fps / divisor`, exact for NTSC rates. */
function rateExpression(fps: number, divisor: number): string {
  const ntscBase = Math.round((fps * 1001) / 1000);
  if (Math.abs(fps - (ntscBase * 1000) / 1001) < 0.01 && fps % 1 !== 0) {
    return `${ntscBase * 1000}/${1001 * divisor}`;
  }
  return `${Math.round(fps * 1000)}/${1000 * divisor}`;
}

/**
 * A rate this close over the cap counts as at it. A phone's variable rate
 * averages a little off what it was shot at (157 frames in 5.2 s: 30.19).
 */
const FPS_CAP_TOLERANCE = 1.05;

/** Halves (thirds…) the rate until it's under the cap: 50 → 25, 120 → 60. */
function cappedRate(fps: number, cap: number) {
  const limit = cap * FPS_CAP_TOLERANCE;
  if (fps <= limit) return null;
  const divisor = Math.ceil(fps / limit);
  return { fps: fps / divisor, expression: rateExpression(fps, divisor) };
}

const fileArg = (path: string) => `file:${path}`;

const COMMON_INPUT_ARGS = [
  '-hide_banner',
  '-nostdin',
  '-loglevel',
  'error',
  '-y',
  '-progress',
  'pipe:1',
  '-nostats',
];

const MP4_OUTPUT_ARGS = [
  '-map_metadata',
  '-1',
  '-map_chapters',
  '-1',
  '-movflags',
  '+faststart',
  '-max_muxing_queue_size',
  '1024',
  '-f',
  'mp4',
];

/**
 * Converts one external subtitle file (already UTF-8) to WebVTT.
 * `inputOptions` go before -i (for example MicroDVD's -subfps).
 */
export function subtitleFileArgs(
  input: string,
  output: string,
  inputOptions: string[] = []
): string[] {
  return [
    '-hide_banner',
    '-nostdin',
    '-loglevel',
    'error',
    '-y',
    ...inputOptions,
    '-i',
    fileArg(input),
    '-map',
    '0:s:0',
    '-c:s',
    'webvtt',
    '-f',
    'webvtt',
    fileArg(output),
  ];
}

/**
 * Writes a video's own subtitle tracks to WebVTT, in one run that reads the
 * file once: each track's stream index and output file.
 */
export function subtitleStreamArgs(
  input: string,
  tracks: { streamIndex: number; output: string }[]
): string[] {
  return [
    '-hide_banner',
    '-nostdin',
    '-loglevel',
    'error',
    '-y',
    '-i',
    fileArg(input),
    ...tracks.flatMap((track) => [
      '-map',
      `0:${track.streamIndex}`,
      '-c:s',
      'webvtt',
      '-f',
      'webvtt',
      fileArg(track.output),
    ]),
  ];
}

/** A frame rate as an ffmpeg rational, exact for NTSC rates (24000/1001). */
export function fpsRational(fps: number): string {
  return rateExpression(fps, 1);
}

/**
 * A second run after an overshoot aims this far under the limit (or the
 * original): even within its cap, SVT-AV1 lands a little closer to a lower
 * one on a hard picture (a busy 10 s clip: 94 % of a 392 kb/s cap, 98 % of
 * 300), so a retry aimed at 96 % could still land over.
 */
const RETRY_SHARE = 0.9;

/**
 * The lower cap for running an encode again when it came out over the
 * limit (one capped to fit it, or one whose cap was within it), or null
 * when a retry can't help.
 */
export function retryUnderLimitKbps(
  plan: VideoPlan,
  outputBytes: number,
  sizeLimitBytes: number,
  durationSec: number
): number | null {
  const current = plan.maxrateKbps;
  if (
    plan.mode !== 'encode' ||
    !current ||
    durationSec <= 0 ||
    outputBytes <= sizeLimitBytes
  ) {
    return null;
  }
  const audioBytes = (plan.audioKbps * 1000 * durationSec) / 8;
  const target = sizeLimitBytes * RETRY_SHARE - audioBytes;
  const actual = outputBytes - audioBytes;
  if (target <= 0 || actual <= 0) return null;
  const kbps = Math.floor((current * target) / actual);
  return kbps > 0 && kbps < current ? kbps : null;
}

/**
 * A lower cap for running an encode again when it came out bigger than its
 * original, which the window promises none does: the cap scaled to land
 * under RETRY_SHARE of the original. CRF's cap binds only on hard pictures
 * (grain, noise), and the encoder can overshoot it a little. Null for
 * copies, or when a retry can't help.
 */
export function retryUnderOriginalKbps(
  plan: VideoPlan,
  outputBytes: number,
  originalBytes: number,
  durationSec: number
): number | null {
  const current = plan.maxrateKbps;
  if (
    plan.mode !== 'encode' ||
    !current ||
    durationSec <= 0 ||
    !(originalBytes > 0) ||
    outputBytes <= originalBytes
  ) {
    return null;
  }
  const audioBytes = (plan.audioKbps * 1000 * durationSec) / 8;
  const target = originalBytes * RETRY_SHARE - audioBytes;
  const actual = outputBytes - audioBytes;
  if (target <= 0 || actual <= 0) return null;
  const kbps = Math.floor((current * target) / actual);
  return kbps >= SOURCE_CAP_MIN_KBPS && kbps < current ? kbps : null;
}

/** An encode's arguments with another cap. */
export function withVideoCap(args: string[], kbps: number): string[] {
  const values: Record<string, string> = {
    '-maxrate': `${kbps}k`,
    '-bufsize': `${kbps * 2}k`,
  };
  return args.map((arg, index) =>
    index > 0 && values[args[index - 1]] ? values[args[index - 1]] : arg
  );
}

/**
 * The source picture's bitrate in kb/s: its stream's own figure, but never
 * more than the whole file holds less its sound. A Matroska BPS tag can be
 * left over from before a re-encode: a 1.5 GB film of 1 h 43 min said
 * 5.98 Mb/s, where its file holds 1.6 at most. Undefined when unknown.
 */
export function sourceVideoKbps(probe: VideoProbe): number | undefined {
  const duration = probe?.durationSec > 0 ? probe.durationSec : 0;
  const room =
    duration && probe.size > 0
      ? (probe.size * 8) / duration / 1000 -
        probe.audio.reduce(
          (sum, stream) => sum + (stream.bitrate ?? 0) / 1000,
          0
        )
      : undefined;
  const fileHolds = room !== undefined && room > 0 ? room : undefined;
  const stated = probe?.video?.bitrate ? probe.video.bitrate / 1000 : undefined;
  if (stated !== undefined && fileHolds !== undefined) {
    return Math.min(stated, fileHolds);
  }
  return stated ?? fileHolds;
}

const isPositiveSafeInteger = (value: unknown) =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

export function planVideoJob(
  probe: VideoProbe,
  spec: VideoJobSpec,
  paths: VideoJobPaths = PLACEHOLDER_PATHS
): VideoPlan | VideoPlanError {
  const video = probe?.video;
  if (!video) return { ok: false, error: 'no-video' };
  if (!isPositiveSafeInteger(spec?.sizeLimitBytes)) {
    return { ok: false, error: 'invalid-spec', detail: 'sizeLimitBytes' };
  }

  // Sound: none, the chosen one, or the default-flagged (else first) one.
  let audio: VideoProbe['audio'][number] | null;
  if (spec.audioIndex === null) audio = null;
  else if (spec.audioIndex === undefined) {
    audio = probe.audio.find((stream) => stream.isDefault) ?? probe.audio[0];
  } else {
    audio = probe.audio.find((stream) => stream.index === spec.audioIndex);
    if (!audio) return { ok: false, error: 'invalid-spec', detail: 'audio' };
  }
  audio = audio ?? null;

  let burn: VideoProbe['subtitles'][number] | null = null;
  if (spec.burnSubtitleIndex != null) {
    burn = probe.subtitles.find(
      (stream) => stream.index === spec.burnSubtitleIndex
    );
    if (!burn) return { ok: false, error: 'invalid-spec', detail: 'burn' };
    // No libass in this build: text can't be drawn, only pictures.
    if (burn.kind !== 'picture') {
      return { ok: false, error: 'burn-in-not-supported' };
    }
  }

  const subtitles: PlannedSubtitle[] = [];
  const skippedSubtitles: VideoJobFailedSubtitle[] = [];
  const chosen = Array.isArray(spec.subtitles) ? spec.subtitles : [];
  for (const [specIndex, track] of chosen.entries()) {
    const common = {
      id: `s${specIndex}`,
      specIndex,
      language: track.language,
      ...(track.label ? { label: track.label } : {}),
    };
    if (track.source === 'stream') {
      const stream = probe.subtitles.find((s) => s.index === track.index);
      if (!stream) {
        return { ok: false, error: 'invalid-spec', detail: 'subtitle' };
      }
      if (stream.kind !== 'text') {
        skippedSubtitles.push({
          specIndex,
          language: track.language,
          ...(track.label ? { label: track.label } : {}),
          reason: stream.kind === 'picture' ? 'picture' : 'unsupported',
        });
        continue;
      }
      subtitles.push({
        ...common,
        source: 'stream',
        streamIndex: stream.index,
      });
    } else if (track.source === 'file' && typeof track.sourceId === 'string') {
      subtitles.push({
        ...common,
        source: 'file',
        sourceId: track.sourceId,
        ...(track.encoding ? { encoding: track.encoding } : {}),
      });
    } else {
      return { ok: false, error: 'invalid-spec', detail: 'subtitle' };
    }
  }

  const duration = probe.durationSec > 0 ? probe.durationSec : 0;
  const budget = Math.floor(spec.sizeLimitBytes * BUDGET_SHARE);
  const bytesAt = (kbps: number) => Math.ceil((kbps * 1000 * duration) / 8);
  const display: Size = {
    width: video.displayWidth,
    height: video.displayHeight,
  };
  const sideways = video.rotation === 90 || video.rotation === 270;
  const coded: Size = sideways
    ? { width: video.height, height: video.width }
    : { width: video.width, height: video.height };

  const audioKbpsKnown = audio?.bitrate ? audio.bitrate / 1000 : undefined;
  const sourceKbps = sourceVideoKbps(probe);
  const sharedResult = {
    ok: true as const,
    hasAudio: Boolean(audio),
    audioIndex: audio?.index ?? null,
    subtitles,
    skippedSubtitles,
  };

  if (spec.quality === 'keep') {
    const audioPlayable = !audio || PLAYABLE_AUDIO_CODECS.has(audio.codec);
    if (!probe.playableAsIs || !audioPlayable || burn) {
      return { ok: false, error: 'keep-not-allowed', detail: 'not-playable' };
    }
    const estimateBytes =
      sourceKbps !== undefined && (!audio || audioKbpsKnown) && duration
        ? bytesAt(sourceKbps + (audioKbpsKnown ?? 0))
        : probe.size;
    if (estimateBytes > budget) {
      return { ok: false, error: 'keep-not-allowed', detail: 'too-big' };
    }
    return {
      ...sharedResult,
      mode: 'keep',
      codec: video.codec === 'av1' ? 'av1' : 'h264',
      outputFps: video.fps,
      // The original's own streams, repackaged: no bigger than the original.
      estimateBytes:
        probe.size > 0
          ? Math.min(withMuxOverhead(estimateBytes), probe.size)
          : withMuxOverhead(estimateBytes),
      width: display.width,
      height: display.height,
      audioKbps: audioKbpsKnown ?? 0,
      quality: stepHolding(display).id,
      args: [
        ...COMMON_INPUT_ARGS,
        '-i',
        fileArg(paths.input),
        '-map',
        `0:${video.index}`,
        ...(audio ? ['-map', `0:${audio.index}`] : []),
        '-c',
        'copy',
        ...MP4_OUTPUT_ARGS,
        fileArg(paths.video),
      ],
    };
  }

  const chosenStep = VIDEO_QUALITIES.find((step) => step.id === spec.quality);
  if (!chosenStep) {
    return { ok: false, error: 'invalid-spec', detail: 'quality' };
  }
  if (spec.crf !== undefined && !isVideoCrf(spec.crf)) {
    return { ok: false, error: 'invalid-spec', detail: 'crf' };
  }
  // The user's own CRF (the window's Advanced): the picture is encoded at
  // it, held under the limit and the original's size only.
  const ownCrf = spec.crf;
  const output = fitInto(display, chosenStep);
  const step = stepHolding(output);
  const rateCap = cappedRate(video.fps, step.fpsCap);
  const outputFps = rateCap ? rateCap.fps : video.fps;

  const playableSound =
    !!audio &&
    PLAYABLE_AUDIO_CODECS.has(audio.codec) &&
    audio.channels <= 2 &&
    audioKbpsKnown !== undefined &&
    audioKbpsKnown <= step.audioKbps * AUDIO_COPY_TOLERANCE;
  // Converted sound: the step's rate, but no more than the original's own
  // (a 32 kb/s sound gains nothing from 96), down to AUDIO_MIN_KBPS.
  const encodedAudioKbps =
    audioKbpsKnown !== undefined
      ? Math.min(
          step.audioKbps,
          Math.max(AUDIO_MIN_KBPS, Math.round(audioKbpsKnown))
        )
      : step.audioKbps;
  const soundFor = (copy: boolean) => {
    const kbps = !audio ? 0 : copy ? audioKbpsKnown : encodedAudioKbps;
    const argsAt = (at: number) =>
      !audio
        ? ['-an']
        : copy
          ? ['-map', `0:${audio.index}`, '-c:a', 'copy']
          : [
              '-map',
              `0:${audio.index}`,
              '-c:a',
              'libopus',
              '-b:a',
              `${at}k`,
              '-ac',
              '2',
              '-ar',
              '48000',
            ];
    return { copy, kbps, argsAt };
  };
  // Copied when it plays as it is: beside a copied picture, and beside an
  // encoded one unless the limit takes the bits from the picture (below).
  const copiedSound = soundFor(playableSound);
  const copyAudio = copiedSound.copy;
  const audioKbps = copiedSound.kbps;
  const audioArgsAt = copiedSound.argsAt;

  // Fast path: an AV1 picture (8- or 10-bit, which every AV1 player
  // decodes) that already fits is copied, only the sound is converted. Not
  // at the user's own CRF: they asked for the picture at it. An H.264 one
  // is smaller converted (Keep as is takes it as it is).
  // What the original holds besides its picture (its sound, its container):
  // a converted sound gets no more, so the file never outgrows the original.
  const soundRoomKbps =
    sourceKbps !== undefined && duration && probe.size > 0
      ? (probe.size * 8) / duration / 1000 - sourceKbps
      : undefined;
  const copyAudioKbps =
    !audio || copyAudio || soundRoomKbps === undefined
      ? audioKbps
      : Math.min(audioKbps, Math.floor(soundRoomKbps));
  const copyEstimate =
    sourceKbps !== undefined && duration
      ? bytesAt(sourceKbps + copyAudioKbps)
      : undefined;
  // The original's own picture and at most its sound's share: no bigger.
  const copyBound =
    soundRoomKbps !== undefined
      ? probe.size -
        Math.floor(
          (Math.max(0, soundRoomKbps - copyAudioKbps) * 1000 * duration) / 8
        )
      : undefined;
  const copyablePicture =
    ownCrf === undefined &&
    video.codec === 'av1' &&
    (video.pixFmt === 'yuv420p' || video.pixFmt === 'yuv420p10le');
  if (
    copyablePicture &&
    !video.interlaced &&
    !burn &&
    !rateCap &&
    fitsIn(display, chosenStep) &&
    sourceKbps !== undefined &&
    sourceKbps <= step.maxrateKbps * COPY_BITRATE_TOLERANCE &&
    copyEstimate !== undefined &&
    copyEstimate <= budget &&
    (!audio || copyAudio || copyAudioKbps >= COPY_AUDIO_FLOOR_KBPS)
  ) {
    return {
      ...sharedResult,
      mode: 'copy-video',
      codec: 'av1',
      outputFps: video.fps,
      estimateBytes:
        copyBound !== undefined
          ? Math.min(withMuxOverhead(copyEstimate), copyBound)
          : withMuxOverhead(copyEstimate),
      width: display.width,
      height: display.height,
      audioKbps: copyAudioKbps,
      quality: step.id,
      args: [
        ...COMMON_INPUT_ARGS,
        '-i',
        fileArg(paths.input),
        '-map',
        `0:${video.index}`,
        '-c:v',
        'copy',
        ...audioArgsAt(copyAudioKbps),
        ...MP4_OUTPUT_ARGS,
        fileArg(paths.video),
      ],
    };
  }

  // Encode, at CRF with the cap. When the cap doesn't fit the budget, the
  // cap drops to the bitrate that fills it (SVT-AV1 has no two-pass in
  // ffmpeg), down to the quality's floor. The cap is the quality's own, but
  //  - never above what the source had, in AV1's worth: a smaller picture
  //    gains no detail from more bits, only size (a 1080p H.264 film of
  //    1.6 Mb/s once came out of 720p at 2.5);
  //  - never so high that the file outgrows the original, the MP4's own
  //    bytes counted (an HEVC film of 1.6 GB was offered 2 GB at 720p).
  // At the user's own CRF only the last one holds, so their CRF decides the
  // size: on a 2-minute film scene CRF 25 came out at 774 kb/s under the
  // caps and at 1,516 without, against CRF 31's 584 under them.
  const sourceCapKbps =
    sourceKbps !== undefined
      ? Math.round(
          sourceKbps *
            (H264_BITS_PER_SOURCE_BIT[video.codec] ?? 1) *
            AV1_BITRATE_SHARE
        )
      : undefined;
  const capsWith = (soundKbps: number) => {
    const originalRoomKbps =
      duration && probe.size > MUX_OVERHEAD_BYTES
        ? Math.floor(
            (((probe.size - MUX_OVERHEAD_BYTES) / (1 + MUX_OVERHEAD_SHARE)) *
              8) /
              duration /
              1000 -
              soundKbps
          )
        : undefined;
    const originalCapKbps =
      originalRoomKbps !== undefined && originalRoomKbps > 0
        ? originalRoomKbps
        : undefined;
    const caps = (
      ownCrf === undefined
        ? [step.maxrateKbps, sourceCapKbps, originalCapKbps]
        : [originalCapKbps]
    ).filter((cap): cap is number => cap !== undefined);
    // The near-still floor never lifts the file over the original.
    const capFloorKbps = Math.min(
      SOURCE_CAP_MIN_KBPS,
      originalCapKbps ?? SOURCE_CAP_MIN_KBPS
    );
    // A video whose length or size isn't known has its quality's cap.
    const maxrate = caps.length
      ? Math.max(capFloorKbps, Math.min(...caps))
      : step.maxrateKbps;
    return {
      maxrate,
      fits: !duration || bytesAt(maxrate + soundKbps) <= budget,
    };
  };
  // A copied sound that's bigger than its conversion would take bits from
  // a picture fitted to the limit: then it's converted instead.
  let sound = copiedSound;
  let { maxrate: maxrateKbps, fits } = capsWith(sound.kbps);
  if (!fits && sound.copy && sound.kbps > encodedAudioKbps) {
    sound = soundFor(false);
    ({ maxrate: maxrateKbps, fits } = capsWith(sound.kbps));
  }
  let capBytes = bytesAt(maxrateKbps + sound.kbps);
  let capFit = false;
  if (!fits) {
    const fitting = Math.floor((budget * 8) / duration / 1000 - sound.kbps);
    // The floor keeps a long video from being squeezed under what its size
    // needs, but no lower than its source had (in AV1's worth): what its
    // caps give it at the default CRF. So the user's own CRF, without that
    // cap, fits every video the default does.
    const floorKbps =
      sourceCapKbps !== undefined
        ? Math.min(step.floorKbps, sourceCapKbps)
        : step.floorKbps;
    if (fitting < floorKbps) {
      return {
        ok: false,
        error: 'too-long-for-limit',
        maxDurationSec: Math.floor(
          (budget * 8) / ((floorKbps + sound.kbps) * 1000)
        ),
      };
    }
    maxrateKbps = fitting;
    capBytes = bytesAt(fitting + sound.kbps);
    capFit = true;
  }

  const filters: string[] = [];
  if (video.interlaced) filters.push('bwdif=mode=send_frame');
  const afterOverlay: string[] = [];
  if (rateCap) afterOverlay.push(`fps=${rateCap.expression}`);
  const squarePixels =
    coded.width === display.width && coded.height === display.height;
  const ownSize =
    output.width === evenFloor(display.width) &&
    output.height === evenFloor(display.height);
  if (!squarePixels || !ownSize) {
    afterOverlay.push(`scale=${output.width}:${output.height}`);
  } else if (
    output.width !== display.width ||
    output.height !== display.height
  ) {
    // Its own size but odd: trim a line rather than resample the picture.
    afterOverlay.push(`crop=${output.width}:${output.height}:0:0`);
  }
  afterOverlay.push('setsar=1', 'format=yuv420p');
  const pre = filters.length ? filters.join(',') : 'null';
  const graph = burn
    ? `[0:${video.index}]${pre}[base];[base][0:${burn.index}]` +
      // A subtitle canvas taller than a cropped film keeps its lines at the
      // bottom of the picture.
      `overlay=x=(W-w)/2:y=H-h:eof_action=pass,${afterOverlay.join(',')}[vout]`
    : `[0:${video.index}]${[...filters, ...afterOverlay].join(',')}[vout]`;

  const crf = ownCrf ?? VIDEO_CRF_DEFAULT;
  const videoArgs = [
    '-map',
    '[vout]',
    '-c:v',
    'libsvtav1',
    '-preset',
    String(AV1_PRESET),
    '-pix_fmt',
    'yuv420p',
    '-svtav1-params',
    `mbr-overshoot-pct=${AV1_CAP_OVERSHOOT_PCT}`,
    // Phones' variable frame rate is kept unless the rate is being capped,
    // on a fine clock: on the frame rate's own, a film's millisecond
    // timestamps (41/42 ms apart) landed two on one tick and played back
    // jerkily (one film: 419 of its first 1,439 frames).
    ...(rateCap
      ? []
      : ['-fps_mode', 'passthrough', '-enc_time_base:v', '1:90000']),
    '-crf',
    String(crf),
    '-maxrate',
    `${maxrateKbps}k`,
    '-bufsize',
    `${maxrateKbps * 2}k`,
  ];
  return {
    ...sharedResult,
    mode: 'encode',
    codec: 'av1',
    outputFps,
    width: output.width,
    height: output.height,
    audioKbps: sound.kbps,
    quality: step.id,
    maxrateKbps,
    crf,
    ...(capFit ? { capFit: true } : {}),
    estimateBytes: withMuxOverhead(capBytes),
    sample: { graph, videoArgs },
    args: [
      ...COMMON_INPUT_ARGS,
      '-i',
      fileArg(paths.input),
      '-filter_complex',
      graph,
      ...videoArgs,
      ...sound.argsAt(sound.kbps),
      ...MP4_OUTPUT_ARGS,
      fileArg(paths.video),
    ],
  };
}

// --- Estimates ---------------------------------------------------------------

/** How many pieces of a video an estimate encodes, spread over it. */
export const SAMPLE_PIECES = 5;
/**
 * A piece's length: 4 s at 1080p, longer at smaller sizes (about the same
 * work each), up to 30 s.
 */
const SAMPLE_PIECE_SEC = 4;
const SAMPLE_PIECE_MAX_SEC = 30;
/** Pieces covering this much of a video: the whole video instead. */
const SAMPLE_WHOLE_SHARE = 2 / 3;

export type SamplePiece = { startSec: number; lengthSec: number };

/**
 * What an estimate encodes of a `durationSec` video coming out at
 * `width`×`height`: SAMPLE_PIECES pieces spread evenly over it, or all of
 * it when they'd cover most of it anyway.
 */
export function samplePieces(
  durationSec: number,
  width: number,
  height: number
): SamplePiece[] {
  if (!(durationSec > 0)) return [];
  const pixels = Math.max(1, width * height);
  const length = Math.min(
    SAMPLE_PIECE_MAX_SEC,
    Math.max(
      SAMPLE_PIECE_SEC,
      Math.round((SAMPLE_PIECE_SEC * 1920 * 1080) / pixels)
    )
  );
  if (SAMPLE_PIECES * length >= durationSec * SAMPLE_WHOLE_SHARE) {
    return [{ startSec: 0, lengthSec: durationSec }];
  }
  return Array.from({ length: SAMPLE_PIECES }, (_, index) => ({
    startSec:
      Math.round(
        ((durationSec * (index + 0.5)) / SAMPLE_PIECES - length / 2) * 1000
      ) / 1000,
    lengthSec: length,
  }));
}

/**
 * One estimate run: the plan's picture encoded for one piece of the video,
 * without sound, into `output` (an MP4 whose size is the piece's).
 * Progress comes often, so a short run still shows its speed. Null for a
 * plan that encodes nothing.
 */
export function sampleArgs(
  plan: VideoPlan,
  input: string,
  output: string,
  piece: SamplePiece
): string[] | null {
  if (plan.mode !== 'encode' || !plan.sample) return null;
  return [
    ...COMMON_INPUT_ARGS,
    '-stats_period',
    '0.1',
    '-ss',
    piece.startSec.toFixed(3),
    '-t',
    piece.lengthSec.toFixed(3),
    '-i',
    fileArg(input),
    '-filter_complex',
    plan.sample.graph,
    ...plan.sample.videoArgs,
    '-an',
    '-map_metadata',
    '-1',
    '-map_chapters',
    '-1',
    '-f',
    'mp4',
    fileArg(output),
  ];
}
