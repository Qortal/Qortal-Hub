import { describe, expect, it } from 'vitest';
import { FfmpegProgressParser, jobProgress } from './video-tool-progress';

const block = (outTimeUs: number, speed: string, progress = 'continue') =>
  [
    'frame=120',
    'fps=48.0',
    `out_time_us=${outTimeUs}`,
    `out_time_ms=${outTimeUs}`,
    'out_time=00:00:05.000000',
    `speed=${speed}`,
    `progress=${progress}`,
    '',
  ].join('\n');

describe('FfmpegProgressParser', () => {
  it('returns one sample per completed block', () => {
    const parser = new FfmpegProgressParser();
    expect(
      parser.push(block(5_000_000, '2.4x') + block(10_000_000, '2.5x'))
    ).toEqual([
      { ended: false, outTimeSec: 5, speed: 2.4 },
      { ended: false, outTimeSec: 10, speed: 2.5 },
    ]);
  });

  it('joins lines split across chunks, including CRLF', () => {
    const parser = new FfmpegProgressParser();
    const text = block(7_500_000, '1.1x', 'end').replace(/\n/g, '\r\n');
    expect(parser.push(text.slice(0, 23))).toEqual([]);
    expect(parser.push(text.slice(23, 60))).toEqual([]);
    expect(parser.push(text.slice(60))).toEqual([
      { ended: true, outTimeSec: 7.5, speed: 1.1 },
    ]);
  });

  it('leaves out unknown values (N/A at the start)', () => {
    const parser = new FfmpegProgressParser();
    expect(
      parser.push('out_time_us=N/A\nspeed=N/A\nprogress=continue\n')
    ).toEqual([{ ended: false }]);
  });

  it('falls back to out_time_ms (also microseconds)', () => {
    const parser = new FfmpegProgressParser();
    expect(parser.push('out_time_ms=2000000\nprogress=continue\n')).toEqual([
      { ended: false, outTimeSec: 2 },
    ]);
  });
});

describe('jobProgress', () => {
  it('measures the encode against the duration, with speed and ETA', () => {
    expect(
      jobProgress(
        { ended: false, outTimeSec: 30, speed: 2 },
        { durationSec: 120 }
      )
    ).toEqual({ percent: 25, speed: 2, etaSec: 45 });
  });

  it('clamps, scales and copes with an unknown duration', () => {
    expect(
      jobProgress(
        { ended: false, outTimeSec: 500 },
        { durationSec: 120, scale: 97 }
      )
    ).toEqual({ percent: 97 });
    expect(jobProgress({ ended: true, speed: 3 }, { durationSec: 0 })).toEqual({
      percent: 100,
    });
  });
});
