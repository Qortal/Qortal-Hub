import { describe, expect, it } from 'vitest';
import { estimateAt } from './video-tool-estimate';
import { withMuxOverhead } from './video-tool-plan';
import type { VideoEstimate } from './video-tool-types';

const MB = 1000 * 1000;

/**
 * An hour of 1080p: 20 s of pieces at CRF 22 (500 kB/s of video, encoded
 * at twice real time), 28 (250 kB/s) and 35 (100 kB/s, three times).
 */
const estimate = (
  overrides: Partial<Extract<VideoEstimate, { ok: true }>> = {}
): VideoEstimate => ({
  ok: true,
  mode: 'encode',
  durationSec: 3600,
  width: 1920,
  height: 1080,
  quality: '1080',
  audioKbps: 128,
  boundBytes: 2000 * MB,
  points: [
    { crf: 22, videoBytes: 10 * MB, sampledSec: 20, encodeSec: 10 },
    { crf: 28, videoBytes: 5 * MB, sampledSec: 20, encodeSec: 8 },
    { crf: 35, videoBytes: 2 * MB, sampledSec: 20, encodeSec: 20 / 3 },
  ],
  ...overrides,
});

const AUDIO_BYTES = (128 * 1000 * 3600) / 8;

describe('estimateAt', () => {
  it("scales a CRF's pieces to the whole video, with its sound and MP4", () => {
    const at = estimateAt(estimate(), 28);
    expect(at.bytes).toBe(
      Math.round(withMuxOverhead(250_000 * 3600 + AUDIO_BYTES))
    );
    // 0.4 s of encoding per second of video, the file written once more and
    // a few seconds to start.
    const bytes = withMuxOverhead(250_000 * 3600 + AUDIO_BYTES);
    expect(at.seconds).toBe(
      Math.round(0.4 * 3600 + bytes / (150 * 1024 * 1024) + 3)
    );
  });

  it('reads a CRF between two on a log scale, its time on a straight line', () => {
    // Halfway from 22 to 28: the bytes' geometric mean, the times' mean.
    const at = estimateAt(estimate(), 25);
    const videoRate = Math.sqrt(500_000 * 250_000);
    expect(at.bytes).toBe(
      Math.round(withMuxOverhead(videoRate * 3600 + AUDIO_BYTES))
    );
    const bytes = withMuxOverhead(videoRate * 3600 + AUDIO_BYTES);
    expect(at.seconds).toBe(
      Math.round(0.45 * 3600 + bytes / (150 * 1024 * 1024) + 3)
    );
    // Smaller and quicker as the CRF goes up.
    const sizes = [22, 24, 26, 28, 30, 33, 35].map(
      (crf) => estimateAt(estimate(), crf).bytes
    );
    expect([...sizes].sort((a, b) => b - a)).toEqual(sizes);
  });

  it("can't tell a CRF its points don't reach on both sides", () => {
    const one = estimate({
      points: [{ crf: 28, videoBytes: 5 * MB, sampledSec: 20, encodeSec: 8 }],
    });
    expect(estimateAt(one, 28)).not.toBeNull();
    expect(estimateAt(one, 25)).toBeNull();
    expect(estimateAt(one, 30)).toBeNull();
    expect(estimateAt(estimate({ points: [] }), 28)).toBeNull();
    expect(estimateAt(estimate({ durationSec: 0 }), 28)).toBeNull();
    expect(
      estimateAt({ ok: false, error: 'too-long-for-limit' }, 28)
    ).toBeNull();
    expect(estimateAt(undefined, 28)).toBeNull();
  });

  it("never says more than the plan's upper bound: the cap holds the file", () => {
    const at = estimateAt(estimate({ boundBytes: 500 * MB }), 22);
    expect(at.bytes).toBe(500 * MB);
  });

  it('skips points it cannot read', () => {
    const at = estimateAt(
      estimate({
        points: [
          { crf: 22, videoBytes: 0, sampledSec: 20, encodeSec: 10 },
          { crf: 28, videoBytes: 5 * MB, sampledSec: 0, encodeSec: 8 },
          { crf: 35, videoBytes: 2 * MB, sampledSec: 20, encodeSec: 20 / 3 },
        ],
      }),
      28
    );
    expect(at).toBeNull();
  });

  it('gives the bound and a moment for a file kept as it is', () => {
    const at = estimateAt(
      estimate({ mode: 'keep', points: [], boundBytes: 300 * MB }),
      28
    );
    expect(at).toEqual({
      bytes: 300 * MB,
      seconds: Math.round(3 + (300 * MB) / (150 * 1024 * 1024)),
    });
  });
});
