/**
 * The real ffmpeg/ffprobe Hub ships, on a tiny generated clip: probe → plan
 * → encode → check the MP4. Skipped when the binaries for this platform
 * aren't built (CI), or when there's neither an ffmpeg with test sources on
 * PATH to make clips nor a folder of clips made elsewhere.
 */
import { execFileSync, spawnSync } from 'child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  promises as fs,
  writeFileSync,
} from 'fs';
import os from 'os';
import path from 'path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { estimateAt } from './video-tool-estimate';
import { VideoToolService, resolveFfmpegDir } from './video-tool';
import type { VideoJobEvent, VideoJobState } from './video-tool-types';

const binDir = resolveFfmpegDir({
  isPackaged: false,
  resourcesPath: '',
  appPath: path.resolve(__dirname, '..'),
});
const exe = process.platform === 'win32' ? '.exe' : '';
const shippedFfmpeg = path.join(binDir, `ffmpeg${exe}`);
const shippedFfprobe = path.join(binDir, `ffprobe${exe}`);

/** A full ffmpeg (with lavfi test sources and encoders) to make clips. */
function clipMaker(): string | null {
  for (const candidate of [
    '/usr/bin/ffmpeg',
    '/usr/local/bin/ffmpeg',
    'ffmpeg',
  ]) {
    const result = spawnSync(candidate, ['-hide_banner', '-filters'], {
      encoding: 'utf8',
    });
    if (result.status === 0 && result.stdout.includes('testsrc2')) {
      return candidate;
    }
  }
  return null;
}

/**
 * Clips another run made, by file name: the ffmpeg workflow
 * (.github/workflows/ffmpeg.yml) makes them on Linux, saving each it makes
 * (QORTAL_VIDEO_TEST_SAVE_CLIPS), for its Windows and macOS machines, which
 * have no ffmpeg that makes them (QORTAL_VIDEO_TEST_CLIPS).
 */
const clipsFrom = process.env.QORTAL_VIDEO_TEST_CLIPS || null;
const saveClipsTo = process.env.QORTAL_VIDEO_TEST_SAVE_CLIPS || null;

const shipped = existsSync(shippedFfmpeg);
const maker = shipped && !clipsFrom ? clipMaker() : null;
const clipsAtHand = shipped && Boolean(maker || clipsFrom);
const OWNER = 3;

/**
 * Each time limit below, made this many times as long on a slower machine:
 * the ffmpeg workflow's have 3 or 4 cores (QORTAL_VIDEO_TEST_TIME_SCALE).
 */
const timeScale = Number(process.env.QORTAL_VIDEO_TEST_TIME_SCALE) || 1;
const within = (ms: number) => ms * timeScale;
// A test may take three minutes: the longest, the estimate's (its encodes
// and the conversion), took 1.5 on a 16-thread laptop and 2.7 on four busy
// threads of it. beforeAll, making the clips, one. A job that stops moving
// fails sooner, in finished().
vi.setConfig({ testTimeout: within(180_000), hookTimeout: within(60_000) });

/** Top-level MP4 box types, in file order. */
async function topLevelBoxes(filePath: string): Promise<string[]> {
  const data = await fs.readFile(filePath);
  const boxes: string[] = [];
  let offset = 0;
  while (offset + 8 <= data.length) {
    let size = data.readUInt32BE(offset);
    const type = data.toString('latin1', offset + 4, offset + 8);
    if (size === 1) size = Number(data.readBigUInt64BE(offset + 8));
    if (size < 8) break;
    boxes.push(type);
    offset += size;
  }
  return boxes;
}

function streamsOf(filePath: string) {
  return JSON.parse(
    execFileSync(shippedFfprobe, [
      '-v',
      'error',
      '-print_format',
      'json',
      '-show_streams',
      '-show_format',
      filePath,
    ]).toString('utf8')
  ) as {
    streams: {
      codec_type: string;
      codec_name: string;
      width?: number;
      height?: number;
      pix_fmt?: string;
      channels?: number;
      sample_rate?: string;
      side_data_list?: unknown[];
    }[];
    format: { duration: string; tags?: Record<string, string> };
  };
}

describe.skipIf(!clipsAtHand)('video tool with the real ffmpeg', () => {
  const work = path.join(
    os.homedir(),
    '.cache',
    'video-publisher-test',
    `integration-${process.pid}-${Date.now()}`
  );
  const events: VideoJobEvent[] = [];
  let service: VideoToolService;

  /** Makes the clip its last argument names, or takes it from clipsFrom. */
  const make = (args: string[]) => {
    const clip = args[args.length - 1];
    if (clipsFrom) {
      copyFileSync(path.join(clipsFrom, path.basename(clip)), clip);
    } else {
      execFileSync(maker, [
        '-hide_banner',
        '-loglevel',
        'error',
        '-y',
        ...args,
      ]);
    }
    if (saveClipsTo) {
      mkdirSync(saveClipsTo, { recursive: true });
      copyFileSync(clip, path.join(saveClipsTo, path.basename(clip)));
    }
  };

  beforeAll(() => {
    mkdirSync(work, { recursive: true });
    writeFileSync(
      path.join(work, 'track.srt'),
      '1\n00:00:00,500 --> 00:00:01,500\nHello <i>there</i>\n\n' +
        '2\n00:00:01,800 --> 00:00:02,600\nSecond line\n'
    );
    // "Žluťoučký kůň" in Windows-1250, as old Czech subtitles are.
    writeFileSync(
      path.join(work, 'clip.cs.srt'),
      Buffer.concat([
        Buffer.from('1\r\n00:00:01,000 --> 00:00:02,000\r\n'),
        Buffer.from([
          0x8e, 0x6c, 0x75, 0x9d, 0x6f, 0x75, 0xe8, 0x6b, 0xfd, 0x20, 0x6b,
          0xf9, 0xf2,
        ]),
        Buffer.from('\r\n'),
      ])
    );
    // MKV: MPEG-4 Part 2 picture, 5.1 AC-3 sound, an SRT track; 3 s.
    make([
      '-f',
      'lavfi',
      '-i',
      'testsrc2=size=320x240:rate=25',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:sample_rate=48000',
      '-i',
      path.join(work, 'track.srt'),
      '-t',
      '3',
      '-map',
      '0:v',
      '-map',
      '1:a',
      '-map',
      '2:s',
      '-c:v',
      'mpeg4',
      '-q:v',
      '5',
      '-c:a',
      'ac3',
      '-ac',
      '6',
      '-c:s',
      'srt',
      '-metadata:s:s:0',
      'language=eng',
      '-metadata',
      'title=Secret place',
      path.join(work, 'clip.mkv'),
    ]);
    // A busy picture at 2 Mb/s, no sound: its own bitrate is no cap at 360p.
    make([
      '-f',
      'lavfi',
      '-i',
      'testsrc2=size=640x360:rate=25',
      '-t',
      '10',
      '-c:v',
      'mpeg4',
      '-b:v',
      '2M',
      '-minrate',
      '2M',
      '-maxrate',
      '2M',
      '-bufsize',
      '2M',
      path.join(work, 'busy.mkv'),
    ]);
    // A phone-style clip: anamorphic, turned by the display matrix.
    make([
      '-f',
      'lavfi',
      '-i',
      'testsrc2=size=320x240:rate=30',
      '-t',
      '2',
      '-vf',
      'setsar=4/3',
      '-c:v',
      'mpeg4',
      path.join(work, 'flat.mp4'),
    ]);
    make([
      '-display_rotation',
      '90',
      '-i',
      path.join(work, 'flat.mp4'),
      '-c',
      'copy',
      path.join(work, 'turned.mp4'),
    ]);
    // H.264 with AC-3 (picture copied, sound converted) and with AAC (kept).
    make([
      '-f',
      'lavfi',
      '-i',
      'testsrc2=size=320x240:rate=25',
      '-f',
      'lavfi',
      '-i',
      'sine=sample_rate=48000',
      '-t',
      '2',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'ac3',
      path.join(work, 'h264-ac3.mkv'),
    ]);
    make([
      '-i',
      path.join(work, 'h264-ac3.mkv'),
      '-c:v',
      'copy',
      '-c:a',
      'aac',
      path.join(work, 'h264-aac.mkv'),
    ]);
    // Interlaced 50 fields/s MPEG-2 in a transport stream, at 100 fps out.
    make([
      '-f',
      'lavfi',
      '-i',
      'testsrc2=size=720x576:rate=100',
      '-t',
      '1',
      '-vf',
      'setsar=16/15',
      '-c:v',
      'mpeg2video',
      '-flags',
      '+ilme+ildct',
      '-top',
      '1',
      '-b:v',
      '4M',
      path.join(work, 'interlaced.ts'),
    ]);
    // MP4 with a tagged mov_text (tx3g) track, as phones and iTunes write.
    make([
      '-f',
      'lavfi',
      '-i',
      'testsrc2=size=320x240:rate=25',
      '-i',
      path.join(work, 'track.srt'),
      '-t',
      '3',
      '-map',
      '0:v',
      '-map',
      '1:s',
      '-c:v',
      'mpeg4',
      '-c:s',
      'mov_text',
      '-metadata:s:s:0',
      'language=eng',
      path.join(work, 'movtext.mp4'),
    ]);
    // MicroDVD counts frames: 250 is 10 s at the clip's 25 fps.
    writeFileSync(path.join(work, 'movtext.sub'), '{25}{50}Hello\n');
    service = new VideoToolService({
      userDataDir: () => path.join(work, 'userData'),
      binDir: () => binDir,
      emit: (_owner, event) => events.push(event),
      fetch: async () => new Response(null, { status: 200 }),
      showSaveDialog: async () => ({ canceled: true }),
    });
  });

  afterAll(async () => {
    service?.shutdown();
    await fs.rm(work, { recursive: true, force: true });
    vi.resetConfig();
  });

  /** The job's end: within a minute, or limitMs for a long clip. */
  async function finished(
    jobId: string,
    limitMs = 60_000
  ): Promise<VideoJobState> {
    const end = Date.now() + within(limitMs);
    for (;;) {
      const state = [...events]
        .reverse()
        .find((event) => event.state.jobId === jobId)?.state;
      if (state && ['done', 'failed', 'cancelled'].includes(state.phase)) {
        return state;
      }
      if (Date.now() > end) throw new Error('job did not finish');
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }

  it('reports the shipped ffmpeg, which writes AV1 and Opus', async () => {
    expect(await service.status()).toMatchObject({ available: true });
    const encoders = execFileSync(shippedFfmpeg, [
      '-hide_banner',
      '-encoders',
    ]).toString('utf8');
    expect(encoders).toMatch(/\blibsvtav1\b/);
    expect(encoders).toMatch(/\blibopus\b/);
    expect(encoders).not.toMatch(/\blibx264\b/);
  });

  it('converts to AV1 with SVT-AV1, in one pass, on a fine clock', async () => {
    const [clip] = await service.addFiles(OWNER, [
      { path: path.join(work, 'busy.mkv'), name: 'busy.mkv' },
    ]);
    const job = service.startJob(OWNER, {
      sourceId: clip.id,
      quality: '360',
      subtitles: [],
      sizeLimitBytes: 2 * 1024 * 1024 * 1024,
    });
    const done = await finished(job.jobId);
    expect(done.errorDetail).toBeUndefined();
    expect(done.plan).toMatchObject({ codec: 'av1' });
    expect(done.output).toMatchObject({
      codec: 'av1',
      width: 640,
      height: 360,
    });
    const video = path.join(
      work,
      'userData',
      'video-publisher-jobs',
      job.jobId,
      'video.mp4'
    );
    const info = streamsOf(video);
    expect(info.streams[0]).toMatchObject({
      codec_type: 'video',
      codec_name: 'av1',
      pix_fmt: 'yuv420p',
    });
    // Every frame its own time: none shares one with the frame before.
    const times = execFileSync(shippedFfprobe, [
      '-v',
      'error',
      '-select_streams',
      'v:0',
      '-show_entries',
      'frame=pts_time',
      '-of',
      'csv=p=0',
      video,
    ])
      .toString('utf8')
      .trim()
      .split(/\s+/)
      .map(Number);
    expect(times.length).toBeGreaterThan(60);
    expect(times.every((time, i) => i === 0 || time > times[i - 1])).toBe(true);
  });

  it('converts an MKV with AC-3 and subtitles into a faststart AV1/Opus MP4', async () => {
    const [clip, czech] = await service.addFiles(OWNER, [
      { path: path.join(work, 'clip.mkv'), name: 'clip.mkv' },
      { path: path.join(work, 'clip.cs.srt'), name: 'clip.cs.srt' },
    ]);
    const probe = await service.probe(OWNER, clip.id);
    expect(probe.video).toMatchObject({
      codec: 'mpeg4',
      displayWidth: 320,
      displayHeight: 240,
    });
    expect(probe.durationSec).toBeCloseTo(3, 0);
    expect(probe.audio).toMatchObject([{ codec: 'ac3', channels: 6 }]);
    expect(probe.subtitles).toMatchObject([
      { codec: 'subrip', kind: 'text', language: 'eng' },
    ]);
    expect(probe.playableAsIs).toBe(false);

    const job = service.startJob(OWNER, {
      sourceId: clip.id,
      quality: '360',
      subtitles: [
        { source: 'stream', index: probe.subtitles[0].index, language: 'en' },
        {
          source: 'file',
          sourceId: czech.id,
          language: 'cs',
          encoding: 'windows-1250',
        },
      ],
      sizeLimitBytes: 100 * 1024 * 1024,
    });
    const done = await finished(job.jobId);
    expect(done.errorDetail).toBeUndefined();
    expect(done).toMatchObject({
      phase: 'done',
      plan: { mode: 'encode', codec: 'av1', width: 320, height: 240 },
      output: {
        width: 320,
        height: 240,
        hasAudio: true,
        mimeType: 'video/mp4',
        failedSubtitles: [],
      },
    });
    expect(
      events.some(
        (event) =>
          event.state.jobId === job.jobId &&
          event.state.phase === 'encoding' &&
          event.state.percent > 0 &&
          event.state.percent < 100
      ) || done.output.durationSec < 5
    ).toBe(true);

    const video = path.join(
      work,
      'userData',
      'video-publisher-jobs',
      job.jobId,
      'video.mp4'
    );
    const info = streamsOf(video);
    expect(info.streams.map((stream) => stream.codec_name)).toEqual([
      'av1',
      'opus',
    ]);
    expect(info.streams[0]).toMatchObject({ pix_fmt: 'yuv420p' });
    expect(info.streams[1]).toMatchObject({
      channels: 2,
      sample_rate: '48000',
    });
    // Metadata dropped (-map_metadata -1).
    expect(info.format.tags?.title).toBeUndefined();
    const boxes = await topLevelBoxes(video);
    expect(boxes.indexOf('moov')).toBeGreaterThanOrEqual(0);
    expect(boxes.indexOf('moov')).toBeLessThan(boxes.indexOf('mdat'));

    const [english, czechTrack] = done.output.subtitles;
    expect(english).toMatchObject({ id: 's0', language: 'en' });
    expect(czechTrack).toMatchObject({ id: 's1', language: 'cs' });
    const englishText = await service.readText(OWNER, job.jobId, 's0');
    expect(englishText).toMatch(/^WEBVTT/);
    // ffmpeg moves every stream by the input's start (AC-3 starts at
    // -5 ms here), so the cues keep in step with the picture.
    const [, cueStart] = /(\d\d:\d\d\.\d{3}) -->/.exec(englishText);
    const startSec =
      Number(cueStart.slice(0, 2)) * 60 + Number(cueStart.slice(3));
    expect(startSec).toBeGreaterThanOrEqual(0.5);
    expect(startSec).toBeLessThan(0.52);
    expect(englishText).toContain('Hello <i>there</i>');
    expect(await service.readText(OWNER, job.jobId, 's1')).toContain(
      'Žluťoučký kůň'
    );

    const frames = await service.frames(
      OWNER,
      { jobId: job.jobId },
      { count: 2, width: 160 }
    );
    expect(frames).toHaveLength(2);
    expect(frames[0].dataUrl).toMatch(/^data:image\/jpeg;base64,\/9j\//);

    const preview = await service.previewResponse(
      new Request(`hub-video://job/${job.jobId}/video.mp4`, {
        headers: { range: 'bytes=0-7' },
      }),
      'app://-'
    );
    expect(preview.status).toBe(206);
    const head = Buffer.from(await preview.arrayBuffer());
    expect(head.toString('latin1', 4, 8)).toBe('ftyp');

    await service.releaseJob(OWNER, job.jobId);
    expect(existsSync(video)).toBe(false);
  });

  it('fits a tight limit in one capped encode and leaves nothing beside it', async () => {
    const [clip] = await service.addFiles(OWNER, [
      { path: path.join(work, 'busy.mkv'), name: 'busy.mkv' },
    ]);
    // 10 s at 360p: the cap would be 600 kB (480 kb/s, no sound; the source
    // has more), so 500 kB caps it to fit.
    const limit = 500_000;
    const job = service.startJob(OWNER, {
      sourceId: clip.id,
      quality: '360',
      subtitles: [],
      sizeLimitBytes: limit,
    });
    const done = await finished(job.jobId);
    expect(done.errorDetail).toBeUndefined();
    expect(done.phase).toBe('done');
    expect(done.output.size).toBeLessThanOrEqual(limit);
    const dir = path.join(work, 'userData', 'video-publisher-jobs', job.jobId);
    expect((await fs.readdir(dir)).sort()).toEqual(['subtitles', 'video.mp4']);
  });

  it('converts a busy clip under a limit its cap fits', async () => {
    const [clip] = await service.addFiles(OWNER, [
      { path: path.join(work, 'busy.mkv'), name: 'busy.mkv' },
    ]);
    // 360p's cap, 480 kb/s with no sound, is 600 kB for 10 s: inside a
    // 615 kB limit's budget (602.7 kB), so nothing is fitted. At SVT-AV1's
    // own overshoot allowance this picture came out 641 kB.
    const job = service.startJob(OWNER, {
      sourceId: clip.id,
      quality: '360',
      subtitles: [],
      sizeLimitBytes: 615_000,
    });
    const done = await finished(job.jobId);
    expect(done.errorDetail).toBeUndefined();
    expect(done.phase).toBe('done');
    expect(done.output.size).toBeLessThanOrEqual(615_000);
  });

  it('keeps a 3-minute busy clip within the "at most" size the window showed', async () => {
    make([
      '-f',
      'lavfi',
      '-i',
      'testsrc2=size=640x360:rate=25',
      '-t',
      '180',
      '-c:v',
      'mpeg4',
      '-b:v',
      '2M',
      '-minrate',
      '2M',
      '-maxrate',
      '2M',
      '-bufsize',
      '2M',
      path.join(work, 'busy180.mkv'),
    ]);
    const [clip] = await service.addFiles(OWNER, [
      { path: path.join(work, 'busy180.mkv'), name: 'busy180.mkv' },
    ]);
    // A 2 GB limit: nothing is fitted, the cap is 360p's own 480 kb/s. At
    // SVT-AV1's own overshoot allowance it came out 11.67 MB against the
    // 11.22 MB the card said it would be at most.
    const job = service.startJob(OWNER, {
      sourceId: clip.id,
      quality: '360',
      subtitles: [],
      sizeLimitBytes: 2 * 1024 * 1024 * 1024,
    });
    const done = await finished(job.jobId, 110_000);
    expect(done.errorDetail).toBeUndefined();
    expect(done.phase).toBe('done');
    // plan.estimateBytes is what the card shows as "360p, at most …".
    expect(done.output.size).toBeLessThanOrEqual(done.plan.estimateBytes);
  });

  it('estimates a CRF between the ones it encoded close to what converting comes to', async () => {
    // Ten minutes: five pieces of 30 s (a small picture: long pieces).
    make([
      '-f',
      'lavfi',
      '-i',
      'testsrc2=size=320x240:rate=25',
      '-t',
      '600',
      '-c:v',
      'mpeg4',
      '-b:v',
      '1M',
      path.join(work, 'estimate.mkv'),
    ]);
    const [clip] = await service.addFiles(OWNER, [
      { path: path.join(work, 'estimate.mkv'), name: 'estimate.mkv' },
    ]);
    const spec = {
      sourceId: clip.id,
      quality: '360' as const,
      subtitles: [],
      sizeLimitBytes: 2 * 1024 * 1024 * 1024,
    };
    const estimate = await service.estimate(OWNER, spec, [22, 28, 35]);
    if (estimate.ok !== true) throw new Error(`no estimate: ${estimate.error}`);
    // Five pieces of 30 s each (their last frame's time, a frame short).
    for (const point of estimate.points) {
      expect(point.sampledSec).toBeGreaterThan(149);
      expect(point.sampledSec).toBeLessThanOrEqual(150);
    }
    const at25 = estimateAt(estimate, 25);
    const job = service.startJob(OWNER, { ...spec, crf: 25 });
    const done = await finished(job.jobId, 120_000);
    expect(done.errorDetail).toBeUndefined();
    // Read between CRF 22 and 28, and from a quarter of the video: within a
    // fifth of the file it comes to.
    expect(at25.bytes / done.output.size).toBeGreaterThan(0.8);
    expect(at25.bytes / done.output.size).toBeLessThan(1.25);
  });

  it("writes an MP4's mov_text track and times MicroDVD at the video's rate", async () => {
    const [clip, micro] = await service.addFiles(OWNER, [
      { path: path.join(work, 'movtext.mp4'), name: 'movtext.mp4' },
      { path: path.join(work, 'movtext.sub'), name: 'movtext.sub' },
    ]);
    const probe = await service.probe(OWNER, clip.id);
    expect(probe.subtitles).toMatchObject([
      { codec: 'mov_text', kind: 'text' },
    ]);
    const job = service.startJob(OWNER, {
      sourceId: clip.id,
      quality: '360',
      subtitles: [
        { source: 'stream', index: probe.subtitles[0].index, language: 'en' },
        { source: 'file', sourceId: micro.id, language: 'de' },
      ],
      sizeLimitBytes: 100 * 1024 * 1024,
    });
    const done = await finished(job.jobId);
    expect(done.errorDetail).toBeUndefined();
    expect(done.phase).toBe('done');
    expect(done.output.failedSubtitles).toEqual([]);
    expect(await service.readText(OWNER, job.jobId, 's0')).toContain(
      'Second line'
    );
    // {25}{50} at 25 fps is 1 s to 2 s (not 1.043 s at 23.976).
    expect(await service.readText(OWNER, job.jobId, 's1')).toMatch(
      /00:01\.000 --> 00:02\.000/
    );
  });

  it('converts an H.264 picture to AV1 at its own size, and keeps H.264 + AAC as is', async () => {
    const [ac3, aac] = await service.addFiles(OWNER, [
      { path: path.join(work, 'h264-ac3.mkv'), name: 'h264-ac3.mkv' },
      { path: path.join(work, 'h264-aac.mkv'), name: 'h264-aac.mkv' },
    ]);
    const copy = service.startJob(OWNER, {
      sourceId: ac3.id,
      quality: '1080',
      subtitles: [],
      sizeLimitBytes: 100 * 1024 * 1024,
    });
    const copied = await finished(copy.jobId);
    expect(copied.errorDetail).toBeUndefined();
    expect(copied.plan.mode).toBe('encode');
    expect(copied.output).toMatchObject({ width: 320, height: 240 });
    expect((await service.probe(OWNER, aac.id)).playableAsIs).toBe(true);
    const keep = service.startJob(OWNER, {
      sourceId: aac.id,
      quality: 'keep',
      subtitles: [],
      sizeLimitBytes: 100 * 1024 * 1024,
    });
    const kept = await finished(keep.jobId);
    expect(kept.errorDetail).toBeUndefined();
    expect(kept).toMatchObject({
      phase: 'done',
      plan: { mode: 'keep' },
      output: { width: 320, height: 240, hasAudio: true },
    });
    // The converted file is AV1 and Opus; the kept one keeps its H.264
    // and AAC.
    for (const [job, picture, sound] of [
      [copy, 'av1', 'opus'],
      [keep, 'h264', 'aac'],
    ] as const) {
      const video = path.join(
        work,
        'userData',
        'video-publisher-jobs',
        job.jobId,
        'video.mp4'
      );
      const boxes = await topLevelBoxes(video);
      expect(boxes.indexOf('moov')).toBeLessThan(boxes.indexOf('mdat'));
      expect(streamsOf(video).streams.map((s) => s.codec_name)).toEqual([
        picture,
        sound,
      ]);
    }
  });

  it('deinterlaces, makes DVD pixels square and caps the frame rate', async () => {
    const [clip] = await service.addFiles(OWNER, [
      { path: path.join(work, 'interlaced.ts'), name: 'interlaced.ts' },
    ]);
    const probe = await service.probe(OWNER, clip.id);
    expect(probe.video).toMatchObject({
      codec: 'mpeg2video',
      interlaced: true,
      displayWidth: 768,
    });
    const job = service.startJob(OWNER, {
      sourceId: clip.id,
      quality: '480',
      subtitles: [],
      sizeLimitBytes: 100 * 1024 * 1024,
    });
    const done = await finished(job.jobId);
    expect(done.errorDetail).toBeUndefined();
    expect(done.output).toMatchObject({ width: 640, height: 480 });
    const [stream] = streamsOf(
      path.join(
        work,
        'userData',
        'video-publisher-jobs',
        job.jobId,
        'video.mp4'
      )
    ).streams as { avg_frame_rate?: string }[];
    // 100 fps halved twice, under 480p's cap of 30.
    expect(stream.avg_frame_rate).toBe('25/1');
  });

  it('shows a turned, anamorphic phone clip upright with square pixels', async () => {
    const [clip] = await service.addFiles(OWNER, [
      { path: path.join(work, 'turned.mp4'), name: 'turned.mp4' },
    ]);
    const probe = await service.probe(OWNER, clip.id);
    expect(probe.video).toMatchObject({
      width: 320,
      height: 240,
      displayWidth: 240,
      displayHeight: 427,
    });
    expect([90, 270]).toContain(probe.video.rotation);
    const job = service.startJob(OWNER, {
      sourceId: clip.id,
      quality: '1080',
      subtitles: [],
      sizeLimitBytes: 100 * 1024 * 1024,
    });
    const done = await finished(job.jobId);
    expect(done.errorDetail).toBeUndefined();
    expect(done.output).toMatchObject({
      width: 240,
      height: 426,
      hasAudio: false,
    });
    const video = path.join(
      work,
      'userData',
      'video-publisher-jobs',
      job.jobId,
      'video.mp4'
    );
    const [stream] = streamsOf(video).streams;
    // Turned in the pixels, not by a display matrix any more.
    expect(stream).toMatchObject({ width: 240, height: 426 });
    expect(stream.side_data_list ?? []).toEqual([]);
  });
});
