/**
 * Reads ffmpeg's `-progress pipe:1` output: blocks of key=value lines, each
 * ending with `progress=continue` (or `end`).
 */

export type ProgressSample = {
  /** Media time written so far, in seconds. */
  outTimeSec?: number;
  /** Encode speed vs real time (ffmpeg's "2.4x"). */
  speed?: number;
  ended: boolean;
};

export class FfmpegProgressParser {
  private pending = '';
  private block: Record<string, string> = {};

  /** Feeds stdout text; returns the blocks it completed. */
  push(text: string): ProgressSample[] {
    const samples: ProgressSample[] = [];
    const lines = (this.pending + text).split(/\r?\n/);
    this.pending = lines.pop() ?? '';
    for (const line of lines) {
      const separator = line.indexOf('=');
      if (separator <= 0) continue;
      const key = line.slice(0, separator).trim();
      const value = line.slice(separator + 1).trim();
      if (key !== 'progress') {
        this.block[key] = value;
        continue;
      }
      samples.push(toSample(this.block, value === 'end'));
      this.block = {};
    }
    return samples;
  }
}

function toSample(
  block: Record<string, string>,
  ended: boolean
): ProgressSample {
  // out_time_ms is in microseconds too (an old ffmpeg naming slip).
  const micros = Number(block.out_time_us ?? block.out_time_ms);
  const speed = Number.parseFloat(block.speed ?? '');
  return {
    ended,
    ...(Number.isFinite(micros) && micros >= 0
      ? { outTimeSec: micros / 1_000_000 }
      : {}),
    ...(Number.isFinite(speed) && speed > 0 ? { speed } : {}),
  };
}

export type JobProgress = { percent: number; etaSec?: number; speed?: number };

/**
 * The whole job's progress from one sample of its encode; `scale` leaves
 * room for steps after encoding (subtitle files).
 */
export function jobProgress(
  sample: ProgressSample,
  { durationSec, scale = 100 }: { durationSec: number; scale?: number }
): JobProgress {
  const fraction =
    durationSec > 0 && sample.outTimeSec !== undefined
      ? Math.min(1, sample.outTimeSec / durationSec)
      : sample.ended
        ? 1
        : 0;
  const percent = Math.round(fraction * scale * 10) / 10;
  if (!sample.speed || durationSec <= 0) return { percent };
  return {
    percent,
    speed: sample.speed,
    etaSec: Math.max(
      0,
      Math.round((durationSec * (1 - fraction)) / sample.speed)
    ),
  };
}
