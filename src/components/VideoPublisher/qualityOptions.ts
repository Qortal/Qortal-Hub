/**
 * Which sizes a video can be converted at, and how big each gets at most,
 * with the engine's own budget math (planVideoJob is pure, so the window
 * runs it too).
 */
import {
  planVideoJob,
  VIDEO_QUALITIES,
  type VideoQualityStep,
} from '../../../electron/src/video-tool-plan';
import type {
  VideoJobQuality,
  VideoProbe,
  VideoQualityId,
} from '../../../electron/src/video-tool-types';

export type QualityUnavailableReason =
  /** The video already fits the size below: this one gives the same. */
  | 'above-source'
  /** Even at the lowest bitrate it allows, it wouldn't fit the limit. */
  | 'too-long'
  /** Keep as is: the file is bigger than the limit. */
  | 'too-big';

export type QualityOption = {
  id: VideoJobQuality;
  available: boolean;
  reason?: QualityUnavailableReason;
  /** The result's size at most (the plan's upper bound). */
  estimateBytes?: number;
  width?: number;
  height?: number;
  /** too-long: the longest video this quality fits. */
  maxDurationSec?: number;
};

type Size = { width: number; height: number };

/**
 * What else of a video's job decides its sizes: a burned-in track (it can't
 * be kept as it is). Advanced's CRF needn't: the plan fits every video at
 * it that it fits at the default.
 */
export type QualityExtras = { burnSubtitleIndex?: number | null };

/** A video's extras, as its job gets them. */
export const qualityExtras = (item: {
  burnSubtitleIndex?: number | null;
}): QualityExtras =>
  item.burnSubtitleIndex != null
    ? { burnSubtitleIndex: item.burnSubtitleIndex }
    : {};

/** Its own size as the plan writes it: even, like ffmpeg needs. */
const evenSize = (size: Size): Size => {
  const even = (value: number) => {
    const whole = Math.floor(value);
    return Math.max(2, whole - (whole % 2));
  };
  return { width: even(size.width), height: even(size.height) };
};

const displaySize = (probe: VideoProbe): Size | null =>
  probe?.video
    ? {
        width: probe.video.displayWidth || probe.video.width,
        height: probe.video.displayHeight || probe.video.height,
      }
    : null;

const boxOf = (step: VideoQualityStep, size: Size): Size =>
  size.height > size.width
    ? { width: step.height, height: step.width }
    : { width: step.width, height: step.height };

const fitsInBox = (size: Size, step: VideoQualityStep) => {
  const box = boxOf(step, size);
  return size.width <= box.width && size.height <= box.height;
};

function planOption(
  probe: VideoProbe,
  id: VideoJobQuality,
  sizeLimitBytes: number,
  audioIndex: number | null | undefined,
  extras: QualityExtras
): QualityOption {
  const plan = planVideoJob(probe, {
    sourceId: probe.sourceId,
    quality: id,
    subtitles: [],
    sizeLimitBytes,
    ...(audioIndex !== undefined ? { audioIndex } : {}),
    ...(extras.burnSubtitleIndex != null
      ? { burnSubtitleIndex: extras.burnSubtitleIndex }
      : {}),
  });
  if (plan.ok === true) {
    return {
      id,
      available: true,
      estimateBytes: Math.min(plan.estimateBytes, sizeLimitBytes),
      width: plan.width,
      height: plan.height,
    };
  }
  if (plan.error === 'too-long-for-limit') {
    return {
      id,
      available: false,
      reason: 'too-long',
      maxDurationSec: plan.maxDurationSec,
    };
  }
  return { id, available: false, reason: 'too-big' };
}

/**
 * Every size for this video under `sizeLimitBytes`, largest first, then
 * Keep as is (when it already plays in the apps), each planned as its job
 * would be (`extras`). A size is greyed when the video, evened as the plan
 * evens it, already fits the one below (it would come out the same): one
 * between two sizes (1366×768) keeps its own at the larger one.
 */
export function qualityOptions(
  probe: VideoProbe | undefined,
  sizeLimitBytes: number,
  audioIndex?: number | null,
  extras: QualityExtras = {}
): QualityOption[] {
  const size = probe ? displaySize(probe) : null;
  if (!probe || !size || !(sizeLimitBytes > 0)) return [];
  const own = evenSize(size);

  const options: QualityOption[] = VIDEO_QUALITIES.map((step, index) => {
    const below = VIDEO_QUALITIES[index + 1];
    return below && fitsInBox(own, below)
      ? { id: step.id, available: false, reason: 'above-source' as const }
      : planOption(probe, step.id, sizeLimitBytes, audioIndex, extras);
  });
  if (probe.playableAsIs) {
    options.push(planOption(probe, 'keep', sizeLimitBytes, audioIndex, extras));
  }
  return options;
}

/** The window's one size choice: a size, or Keep as is. */
export type WindowQuality = VideoQualityId | 'keep';

const isStep = (id: WindowQuality) => id !== 'keep';

/**
 * The size the videos are converted at: Advanced's choice, else the
 * largest (each video keeps its own size up to it).
 */
export const preferredQuality = (settings: {
  advanced: boolean;
  quality: WindowQuality;
}): WindowQuality =>
  settings.advanced ? settings.quality : VIDEO_QUALITIES[0].id;

export type WindowQualityChoice = { id: WindowQuality; available: boolean };

/**
 * The window's size choices for these videos (each one's qualityOptions):
 * a size is greyed when no video comes out differently at it than at the
 * one below, Keep as is is offered when a video could keep its file, and is
 * greyed when none can. With no video read yet, every size is open.
 */
export function windowQualityChoices(
  perVideo: readonly (readonly QualityOption[])[]
): WindowQualityChoice[] {
  const read = perVideo.filter((options) => options.length);
  const steps = VIDEO_QUALITIES.map((step) => ({
    id: step.id,
    // Too long for it only steps that video down: still a choice.
    available:
      !read.length ||
      read.some((options) =>
        options.some(
          (option) =>
            option.id === step.id &&
            (option.available || option.reason === 'too-long')
        )
      ),
  }));
  const keeps = read
    .map((options) => options.find((option) => option.id === 'keep'))
    .filter(Boolean);
  return keeps.length
    ? [
        ...steps,
        { id: 'keep', available: keeps.some((option) => option.available) },
      ]
    : steps;
}

/**
 * The choice the window shows as picked: the preferred one, or, when it's
 * greyed, the first open size below it (what the videos then get).
 */
export function shownWindowQuality(
  choices: readonly WindowQualityChoice[],
  preferred: WindowQuality
): WindowQuality | null {
  const own = choices.find((choice) => choice.id === preferred);
  if (own?.available) return preferred;
  const steps = choices.filter((choice) => isStep(choice.id));
  const from = !isStep(preferred)
    ? 0
    : Math.max(
        0,
        steps.findIndex((choice) => choice.id === preferred)
      );
  return steps.slice(from).find((choice) => choice.available)?.id ?? null;
}

export type EffectiveQuality = {
  quality: VideoJobQuality | null;
  /** The preferred size didn't fit the limit: a smaller one is used. */
  steppedDown: boolean;
  /**
   * The size it would have had: the preferred one, or its own when it's
   * smaller (what a step down is from).
   */
  wanted?: VideoQualityId;
};

/**
 * The size a video converts at: its own choice when that is available,
 * else the preferred one or, when the video already fits a smaller one,
 * that one (its own size, never enlarged), or the next smaller one that
 * fits the limit (Keep as is falls back to the largest). Null when nothing
 * fits the limit.
 */
export function effectiveQuality(
  options: readonly QualityOption[],
  preferredChoice: WindowQuality,
  override?: VideoJobQuality
): EffectiveQuality {
  if (override) {
    const own = options.find((option) => option.id === override);
    if (own?.available) return { quality: override, steppedDown: false };
  }
  if (!isStep(preferredChoice)) {
    const own = options.find((option) => option.id === preferredChoice);
    if (own?.available) return { quality: preferredChoice, steppedDown: false };
  }
  const preferred: VideoQualityId = isStep(preferredChoice)
    ? (preferredChoice as VideoQualityId)
    : VIDEO_QUALITIES[0].id;
  const steps = options.filter((option) =>
    VIDEO_QUALITIES.some((step) => step.id === option.id)
  );
  const start = steps.findIndex((option) => option.id === preferred);
  let steppedDown = false;
  let wanted: VideoQualityId | undefined;
  for (const option of steps.slice(Math.max(0, start))) {
    if (option.reason !== 'above-source') {
      wanted ??= option.id as VideoQualityId;
    }
    if (option.available) return { quality: option.id, steppedDown, wanted };
    if (option.reason !== 'above-source') steppedDown = true;
  }
  return { quality: null, steppedDown, wanted };
}

/**
 * The video can go up as its file is: its picture and sound already play
 * in the apps, and Keep as is fits the limit.
 */
export const readyAsIs = (options: readonly QualityOption[]): boolean =>
  options.some((option) => option.id === 'keep' && option.available);

/** The option the video converts at, for its size estimate. */
export const chosenOption = (
  options: readonly QualityOption[],
  quality: VideoJobQuality | null
) => options.find((option) => option.id === quality);
