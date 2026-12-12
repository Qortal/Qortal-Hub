/**
 * Advanced's estimates: each video's size and time, from a few short pieces
 * encoded by main (faked here), one video at a time and never during a run.
 */
import { createStore } from 'jotai';
import { userInfoAtom } from '../../atoms/global';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { estimateAt } from '../../../electron/src/video-tool-estimate';
import {
  VIDEO_CRF_DEFAULT,
  type VideoEstimate,
} from '../../../electron/src/video-tool-types';
import {
  createFakeVideoTool,
  type FakeVideoTool,
} from '../../test/mocks/videoTool';
import {
  VIDEO_PUBLISHER_IDLE_RUN,
  videoEstimatesAtom,
  videoQueueAtom,
  videoRunAtom,
} from './videoPublisherAtoms';
import { VideoPublisherController } from './videoPublisherController';

const WEBP = 'data:image/webp;base64,UklGRhIAAABXRUJQVlA4';
const file = (name: string) => new File(['x'], name);

/** Lets pending promises, timers and the estimates' turns run. */
const settle = async (turns = 20) => {
  for (let index = 0; index < turns; index += 1) {
    await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
};

describe("Advanced's estimates", () => {
  let tool: FakeVideoTool;
  let store: ReturnType<typeof createStore>;
  let controller: VideoPublisherController;

  beforeEach(() => {
    tool = createFakeVideoTool();
    store = createStore();
    controller = new VideoPublisherController({
      store,
      bridge: () => tool,
      isPublicNode: async () => false,
      makeCover: vi.fn(async () => WEBP),
      makeExtracts: vi.fn(async (frames) => frames.map(() => WEBP)),
      makeQshareThumbnail: vi.fn(async () => WEBP),
      estimateDelayMs: 0,
    });
  });
  afterEach(() => controller.dispose());

  const items = () => store.get(videoQueueAtom);
  /** [video's file name, CRFs] of each estimate asked, in order. */
  const asked = () =>
    vi
      .mocked(tool.estimate)
      .mock.calls.map(([spec, crfs]) => [
        tool.sources.get(spec.sourceId)?.name,
        crfs,
      ]);
  const shown = (index: number) =>
    controller.estimateOf(items()[index], store.get(videoEstimatesAtom));

  it('estimates nothing until Advanced is on', async () => {
    await controller.addFiles([file('A.mp4')]);
    await settle();
    expect(tool.estimate).not.toHaveBeenCalled();
    controller.updateSettings({ advanced: true });
    await settle();
    // First the slider's CRF, then the rest of its range.
    expect(asked()).toEqual([
      ['A.mp4', [VIDEO_CRF_DEFAULT]],
      ['A.mp4', [22, 35]],
    ]);
    // The job's spec without a CRF: its own size, the destination's limit.
    const [spec] = vi.mocked(tool.estimate).mock.calls[0];
    expect(spec).toMatchObject({
      quality: '1080',
      subtitles: [],
      sizeLimitBytes: controller.sizeLimitFor('qtube'),
    });
    expect(spec.crf).toBeUndefined();
    const entry = shown(0);
    expect(entry.state).toBe('ready');
    if (entry.estimate?.ok !== true) throw new Error('expected an estimate');
    expect(entry.estimate.points.map((point) => point.crf).sort()).toEqual([
      22, 28, 35,
    ]);
    // So the slider reads any CRF between them.
    expect(estimateAt(entry.estimate, 25)).not.toBeNull();
  });

  it('gives every video a number first, then the rest of the range', async () => {
    await controller.addFiles([file('A.mp4'), file('B.mp4')]);
    controller.updateSettings({ advanced: true, crf: 31 });
    await settle();
    expect(asked()).toEqual([
      ['A.mp4', [31]],
      ['B.mp4', [31]],
      ['A.mp4', [22, 28, 35]],
      ['B.mp4', [22, 28, 35]],
    ]);
    // Moving the slider asks for nothing more.
    controller.updateSettings({ crf: 24 });
    await settle();
    expect(tool.estimate).toHaveBeenCalledTimes(4);
  });

  it('estimates another size afresh, and keeps the one before', async () => {
    await controller.addFiles([file('A.mp4')]);
    controller.updateSettings({ advanced: true });
    await settle();
    const at1080 = shown(0);
    controller.updateSettings({ quality: '720' });
    await settle();
    expect(tool.estimate).toHaveBeenCalledTimes(4);
    expect(vi.mocked(tool.estimate).mock.calls[2][0].quality).toBe('720');
    expect(shown(0)).not.toBe(at1080);
    // Back to 1080p: its numbers at once, nothing asked again.
    controller.updateSettings({ quality: '1080' });
    await settle();
    expect(tool.estimate).toHaveBeenCalledTimes(4);
    expect(shown(0)).toBe(at1080);
  });

  it('waits while a run converts, and goes on once it ends', async () => {
    await controller.addFiles([file('A.mp4')]);
    store.set(videoRunAtom, { ...VIDEO_PUBLISHER_IDLE_RUN, active: true });
    controller.updateSettings({ advanced: true });
    await settle();
    expect(tool.estimate).not.toHaveBeenCalled();
    store.set(videoRunAtom, VIDEO_PUBLISHER_IDLE_RUN);
    await settle();
    expect(tool.estimate).toHaveBeenCalledTimes(2);
  });

  it('lets a conversion that took the PC go first, then asks again', async () => {
    await controller.addFiles([file('A.mp4')]);
    vi.mocked(tool.estimate).mockRejectedValueOnce(
      new Error('[video-tool:cancelled]')
    );
    controller.updateSettings({ advanced: true });
    await settle();
    // No estimate shown, and none asked over and over meanwhile.
    expect(tool.estimate).toHaveBeenCalledTimes(1);
    expect(shown(0)).toBeUndefined();
    // The run's end comes back to it.
    store.set(videoRunAtom, { ...VIDEO_PUBLISHER_IDLE_RUN, active: true });
    store.set(videoRunAtom, VIDEO_PUBLISHER_IDLE_RUN);
    await settle();
    expect(tool.estimate).toHaveBeenCalledTimes(3);
    expect(shown(0).state).toBe('ready');
  });

  it('asks again a little later when a conversion was just ending', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      await controller.addFiles([file('A.mp4')]);
      // Main still counted the last job as running: refused, no run to wait
      // for.
      vi.mocked(tool.estimate).mockRejectedValueOnce(
        new Error('[video-tool:busy]')
      );
      controller.updateSettings({ advanced: true });
      await vi.advanceTimersByTimeAsync(100);
      expect(tool.estimate).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1000);
      expect(tool.estimate).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(2500);
      expect(tool.estimate).toHaveBeenCalledTimes(3);
      expect(shown(0).state).toBe('ready');
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps a failure, without asking again', async () => {
    await controller.addFiles([file('A.mp4')]);
    vi.mocked(tool.estimate).mockRejectedValue(
      new Error('[video-tool:estimate-failed] no')
    );
    controller.updateSettings({ advanced: true });
    await settle();
    expect(shown(0).state).toBe('failed');
    controller.updateSettings({ crf: 30 });
    await settle();
    expect(tool.estimate).toHaveBeenCalledTimes(1);
  });

  it('ends at an answer that can give no number', async () => {
    await controller.addFiles([file('A.mp4'), file('B.mp4')]);
    vi.mocked(tool.estimate).mockImplementation(async (spec, crfs) => {
      const name = tool.sources.get(spec.sourceId)?.name;
      // A: too long for the limit; B: its length isn't known.
      return name === 'A.mp4'
        ? { ok: false, error: 'too-long-for-limit', maxDurationSec: 600 }
        : {
            ok: true,
            mode: 'encode',
            durationSec: 0,
            width: 1920,
            height: 1080,
            quality: '1080',
            audioKbps: 128,
            boundBytes: 1e9,
            points: crfs.map((crf) => ({
              crf,
              videoBytes: 0,
              sampledSec: 0,
              encodeSec: 0,
            })),
          };
    });
    controller.updateSettings({ advanced: true });
    await settle();
    expect(shown(0).state).toBe('failed');
    expect(shown(1).state).toBe('failed');
    // Nothing asked again.
    expect(tool.estimate).toHaveBeenCalledTimes(2);
  });

  it('keeps the numbers it has when the rest of the range fails', async () => {
    await controller.addFiles([file('A.mp4')]);
    const real = vi.mocked(tool.estimate).getMockImplementation();
    vi.mocked(tool.estimate).mockImplementation(async (spec, crfs) =>
      crfs.length > 1
        ? { ok: false, error: 'too-long-for-limit' }
        : real(spec, crfs)
    );
    controller.updateSettings({ advanced: true });
    await settle();
    expect(shown(0).state).toBe('ready');
    expect(estimateAt(shown(0).estimate, VIDEO_CRF_DEFAULT)).not.toBeNull();
  });

  it('asks nothing more of a file kept as it is', async () => {
    await controller.addFiles([file('A.mp4')]);
    controller.updateSettings({ advanced: true, quality: 'keep' });
    await settle();
    expect(asked()).toEqual([['A.mp4', [VIDEO_CRF_DEFAULT]]]);
    const kept = shown(0).estimate as VideoEstimate;
    expect(kept).toMatchObject({ ok: true, mode: 'keep', points: [] });
  });

  it('drops an answer that comes after another account signed in', async () => {
    store.set(userInfoAtom, { address: 'Qfirst' });
    await settle();
    await controller.addFiles([file('A.mp4')]);
    let answer: (estimate: VideoEstimate) => void = () => undefined;
    vi.mocked(tool.estimate).mockImplementationOnce(
      () => new Promise((resolve) => (answer = resolve))
    );
    controller.updateSettings({ advanced: true });
    await settle();
    expect(tool.estimate).toHaveBeenCalledTimes(1);
    store.set(userInfoAtom, { address: 'Qsecond' });
    await settle();
    answer({
      ok: true,
      mode: 'encode',
      durationSec: 1200,
      width: 1920,
      height: 1080,
      quality: '1080',
      audioKbps: 128,
      boundBytes: 1e9,
      points: [{ crf: 28, videoBytes: 1e6, sampledSec: 20, encodeSec: 10 }],
    });
    await settle();
    expect(store.get(videoEstimatesAtom)).toEqual({});
  });

  it('forgets the estimates of a video taken off the list', async () => {
    await controller.addFiles([file('A.mp4'), file('B.mp4')]);
    controller.updateSettings({ advanced: true });
    await settle();
    const first = items()[0];
    await controller.removeItem(first.id);
    controller.updateSettings({ crf: 30 });
    await settle();
    const keys = Object.keys(store.get(videoEstimatesAtom));
    expect(keys.length).toBeGreaterThan(0);
    expect(keys.some((key) => key.includes(JSON.stringify(first.id)))).toBe(
      false
    );
  });
});
