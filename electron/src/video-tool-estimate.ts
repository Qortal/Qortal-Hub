/**
 * A video's size and conversion time at any CRF of the window's slider,
 * from an estimate (VideoEstimate): its pieces' bytes and encode time per
 * second of video, between the CRFs they were encoded at (the bytes on a
 * log scale, which they follow closely, the time on a straight line),
 * times the video's length.
 *
 * Pure and free of Node imports, so the renderer can import it.
 */
import { withMuxOverhead } from './video-tool-plan';
import type { VideoEstimate, VideoEstimatePoint } from './video-tool-types';

/** A finished file is written once more (+faststart), about this fast. */
const REWRITE_BYTES_PER_SEC = 150 * 1024 * 1024;
/** Reading the video and writing its subtitles: about this, once. */
const FIXED_SEC = 3;

export type SizeAndTime = { bytes: number; seconds: number };

const usable = (point: VideoEstimatePoint) =>
  point.sampledSec > 0 && point.videoBytes > 0 && point.encodeSec > 0;

/**
 * Whether an estimate can give numbers at all: a file kept or copied, or
 * an encode with a piece measured (not a video too long for the limit, or
 * one whose length isn't known).
 */
export const canEstimate = (estimate: VideoEstimate | undefined): boolean =>
  estimate?.ok === true &&
  (estimate.mode !== 'encode' ||
    (estimate.durationSec > 0 && estimate.points.some(usable)));

const bytesPerSec = (point: VideoEstimatePoint) =>
  point.videoBytes / point.sampledSec;
const encodePerSec = (point: VideoEstimatePoint) =>
  point.encodeSec / point.sampledSec;

/**
 * The size and time at `crf`, or null when the estimate can't tell (it
 * failed, or its CRFs don't reach that one on both sides). Never more than
 * the plan's upper bound: the cap holds the file under it.
 */
export function estimateAt(
  estimate: VideoEstimate | undefined,
  crf: number
): SizeAndTime | null {
  if (!estimate || estimate.ok !== true) return null;
  const { durationSec, audioKbps, boundBytes } = estimate;
  if (estimate.mode !== 'encode') {
    // Repackaged: one read and write of the file.
    return {
      bytes: boundBytes,
      seconds: Math.round(FIXED_SEC + boundBytes / REWRITE_BYTES_PER_SEC),
    };
  }
  if (!(durationSec > 0)) return null;
  const points = estimate.points
    .filter(usable)
    .sort((left, right) => left.crf - right.crf);
  const exact = points.find((point) => point.crf === crf);
  const below = points.filter((point) => point.crf < crf).pop();
  const above = points.find((point) => point.crf > crf);
  let videoRate: number;
  let encodeRate: number;
  if (exact) {
    videoRate = bytesPerSec(exact);
    encodeRate = encodePerSec(exact);
  } else if (below && above) {
    const share = (crf - below.crf) / (above.crf - below.crf);
    const low = Math.log(bytesPerSec(below));
    videoRate = Math.exp(low + share * (Math.log(bytesPerSec(above)) - low));
    encodeRate =
      encodePerSec(below) + share * (encodePerSec(above) - encodePerSec(below));
  } else {
    return null;
  }
  const audioBytes = (audioKbps * 1000 * durationSec) / 8;
  const bytes = Math.min(
    boundBytes,
    withMuxOverhead(videoRate * durationSec + audioBytes)
  );
  return {
    bytes: Math.round(bytes),
    seconds: Math.round(
      encodeRate * durationSec + bytes / REWRITE_BYTES_PER_SEC + FIXED_SEC
    ),
  };
}
