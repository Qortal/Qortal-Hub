import { describe, expect, it } from 'vitest';
import {
  fpsRational,
  planVideoJob,
  retryUnderLimitKbps,
  retryUnderOriginalKbps,
  sampleArgs,
  samplePieces,
  SAMPLE_PIECES,
  sourceVideoKbps,
  subtitleFileArgs,
  subtitleStreamArgs,
  withMuxOverhead,
  withVideoCap,
  type VideoPlan,
  type VideoPlanError,
  type VideoJobPaths,
} from './video-tool-plan';
import {
  VIDEO_CRF_DEFAULT,
  VIDEO_CRF_MAX,
  VIDEO_CRF_MIN,
  type VideoJobSpec,
  type VideoProbe,
} from './video-tool-types';

const GB = 1024 * 1024 * 1024;

type VideoOverrides = Partial<NonNullable<VideoProbe['video']>>;

function makeProbe(
  video: VideoOverrides = {},
  rest: Partial<Omit<VideoProbe, 'video'>> = {}
): VideoProbe {
  const width = video.width ?? 1920;
  const height = video.height ?? 1080;
  return {
    sourceId: 'src',
    name: 'film.mkv',
    size: 500 * 1024 * 1024,
    durationSec: 600,
    container: 'matroska,webm',
    video: {
      index: 0,
      codec: 'hevc',
      width,
      height,
      displayWidth: width,
      displayHeight: height,
      fps: 25,
      bitDepth: 8,
      pixFmt: 'yuv420p',
      hdr: false,
      interlaced: false,
      rotation: 0,
      ...video,
    },
    audio: [
      { index: 1, codec: 'ac3', channels: 6, isDefault: true, bitrate: 448000 },
    ],
    subtitles: [],
    playableAsIs: false,
    ...rest,
  };
}

const spec = (overrides: Partial<VideoJobSpec> = {}): VideoJobSpec => ({
  sourceId: 'src',
  quality: '720',
  subtitles: [],
  sizeLimitBytes: 2 * GB,
  ...overrides,
});

const paths: VideoJobPaths = {
  input: '/in/film.mkv',
  video: '/job/video.mp4',
  subtitle: (id) => `/job/subtitles/${id}.vtt`,
};

function ok(result: VideoPlan | VideoPlanError): VideoPlan {
  if (result.ok === false) {
    throw new Error(`expected a plan, got ${result.error}`);
  }
  return result;
}

function fail(result: VideoPlan | VideoPlanError): VideoPlanError {
  if (result.ok !== false) throw new Error('expected a plan error');
  return result;
}

const argAfter = (args: string[], flag: string) => args[args.indexOf(flag) + 1];
const graphOf = (plan: VideoPlan) => argAfter(plan.args, '-filter_complex');

describe('planVideoJob: sizes', () => {
  it('fits a portrait video in the turned box', () => {
    const plan = ok(
      planVideoJob(makeProbe({ width: 1080, height: 1920 }), spec(), paths)
    );
    expect([plan.width, plan.height]).toEqual([720, 1280]);
    expect(graphOf(plan)).toContain('scale=720:1280');
    expect(plan.quality).toBe('720');
  });

  it('keeps a 2.40:1 film its shape', () => {
    const probe = makeProbe({ width: 1920, height: 800 });
    const at1080 = ok(planVideoJob(probe, spec({ quality: '1080' }), paths));
    expect([at1080.width, at1080.height]).toEqual([1920, 800]);
    expect(graphOf(at1080)).not.toContain('scale=');
    const at720 = ok(planVideoJob(probe, spec(), paths));
    expect([at720.width, at720.height]).toEqual([1280, 532]);
  });

  it('makes anamorphic pixels square', () => {
    const probe = makeProbe({
      codec: 'mpeg2video',
      width: 720,
      height: 576,
      displayWidth: 1024,
      displayHeight: 576,
    });
    const plan = ok(planVideoJob(probe, spec({ quality: '1080' }), paths));
    expect([plan.width, plan.height]).toEqual([1024, 576]);
    expect(graphOf(plan)).toContain('scale=1024:576,setsar=1');
    // 576 lines sit between 540p and 720p: its own size, with 720p's
    // settings (its cap under the source's 3,926 kb/s in AV1's worth).
    expect(plan.quality).toBe('720');
    expect(argAfter(plan.args, '-crf')).toBe(String(VIDEO_CRF_DEFAULT));
    expect(argAfter(plan.args, '-maxrate')).toBe('1680k');
  });

  it('uses the display size of a rotated phone video', () => {
    const probe = makeProbe({
      codec: 'hevc',
      width: 1920,
      height: 1080,
      displayWidth: 1080,
      displayHeight: 1920,
      rotation: 90,
    });
    const plan = ok(planVideoJob(probe, spec(), paths));
    expect([plan.width, plan.height]).toEqual([720, 1280]);
    expect(graphOf(plan)).toContain('scale=720:1280');
  });

  it('resamples a turned anamorphic clip even when its width matches', () => {
    // 320×240 at 4:3 pixels, turned: shown 240×427, coded height 320.
    const probe = makeProbe({
      width: 320,
      height: 240,
      displayWidth: 240,
      displayHeight: 427,
      rotation: 270,
    });
    const plan = ok(planVideoJob(probe, spec({ quality: '1080' }), paths));
    expect([plan.width, plan.height]).toEqual([240, 426]);
    expect(graphOf(plan)).toContain('scale=240:426,setsar=1');
    expect(graphOf(plan)).not.toContain('crop=');
  });

  it("shrinks 4K into the 1080 box, also at the user's own CRF", () => {
    const probe = makeProbe({ width: 3840, height: 2160 });
    for (const crf of [undefined, VIDEO_CRF_MIN]) {
      const plan = ok(
        planVideoJob(probe, spec({ quality: '1080', crf }), paths)
      );
      expect([plan.width, plan.height]).toEqual([1920, 1080]);
      expect(plan.quality).toBe('1080');
    }
  });

  it('never enlarges a source smaller than the chosen quality', () => {
    const probe = makeProbe({ width: 640, height: 360 });
    const plan = ok(planVideoJob(probe, spec({ quality: '1080' }), paths));
    expect([plan.width, plan.height]).toEqual([640, 360]);
    expect(graphOf(plan)).not.toContain('scale=');
    // The caps of what actually comes out, at the one CRF of every size.
    expect(plan.quality).toBe('360');
    expect(argAfter(plan.args, '-crf')).toBe(String(VIDEO_CRF_DEFAULT));
  });

  it('keeps a size between steps at the larger one', () => {
    const probe = makeProbe({ width: 1024, height: 576 });
    const plan = ok(planVideoJob(probe, spec({ quality: '1080' }), paths));
    expect([plan.width, plan.height]).toEqual([1024, 576]);
    expect(graphOf(plan)).not.toContain('scale=');
    expect(plan.quality).toBe('720');
  });

  it('trims odd dimensions rather than resampling', () => {
    const probe = makeProbe({ width: 1281, height: 721 });
    const plan = ok(planVideoJob(probe, spec({ quality: '1080' }), paths));
    expect([plan.width, plan.height]).toEqual([1280, 720]);
    expect(graphOf(plan)).toContain('crop=1280:720:0:0');
    expect(graphOf(plan)).not.toContain('scale=');
  });
});

describe('planVideoJob: encoding settings', () => {
  it('writes the common AV1/Opus/MP4 settings and the input/output paths', () => {
    const plan = ok(planVideoJob(makeProbe(), spec(), paths));
    expect(plan.mode).toBe('encode');
    expect(plan.codec).toBe('av1');
    const args = plan.args;
    expect(args).toEqual(
      expect.arrayContaining(['-progress', 'pipe:1', '-nostats'])
    );
    expect(argAfter(args, '-i')).toBe('file:/in/film.mkv');
    expect(argAfter(args, '-c:v')).toBe('libsvtav1');
    expect(argAfter(args, '-preset')).toBe('8');
    expect(argAfter(args, '-pix_fmt')).toBe('yuv420p');
    expect(argAfter(args, '-crf')).toBe('28');
    expect(argAfter(args, '-maxrate')).toBe('1680k');
    expect(argAfter(args, '-bufsize')).toBe('3360k');
    // The cap holds on a hard picture too (50 % over by default).
    expect(argAfter(args, '-svtav1-params')).toBe('mbr-overshoot-pct=10');
    // One run, nothing of x264's or its two passes.
    expect(args).not.toContain('libx264');
    expect(args).not.toContain('-pass');
    expect(args).not.toContain('-b:v');
    expect(argAfter(args, '-c:a')).toBe('libopus');
    expect(argAfter(args, '-b:a')).toBe('96k');
    expect(argAfter(args, '-ac')).toBe('2');
    expect(argAfter(args, '-ar')).toBe('48000');
    expect(argAfter(args, '-map_metadata')).toBe('-1');
    expect(argAfter(args, '-map_chapters')).toBe('-1');
    expect(argAfter(args, '-movflags')).toBe('+faststart');
    expect(argAfter(args, '-fps_mode')).toBe('passthrough');
    expect(args[args.length - 1]).toBe('file:/job/video.mp4');
    expect(graphOf(plan)).toBe(
      '[0:0]scale=1280:720,setsar=1,format=yuv420p[vout]'
    );
    expect(plan.estimateBytes).toBe(
      withMuxOverhead(((1680 + 96) * 1000 * 600) / 8)
    );
  });

  it('deinterlaces first', () => {
    const plan = ok(
      planVideoJob(makeProbe({ interlaced: true }), spec(), paths)
    );
    expect(graphOf(plan)).toMatch(/^\[0:0\]bwdif=mode=send_frame,/);
  });

  it('keeps a variable frame rate when under the cap', () => {
    const plan = ok(planVideoJob(makeProbe({ fps: 29.3 }), spec(), paths));
    expect(argAfter(plan.args, '-fps_mode')).toBe('passthrough');
    expect(graphOf(plan)).not.toContain('fps=');
  });

  it('halves frame rates above the cap, exactly for NTSC rates', () => {
    const fast = ok(planVideoJob(makeProbe({ fps: 120 }), spec(), paths));
    expect(graphOf(fast)).toContain('fps=120000/2000');
    expect(fast.args).not.toContain('-fps_mode');

    const ntsc = ok(
      planVideoJob(
        makeProbe({ fps: 60000 / 1001 }),
        spec({ quality: '480' }),
        paths
      )
    );
    expect(graphOf(ntsc)).toContain('fps=60000/2002');
    // 1080p at 60 is kept (its cap is 60).
    const sixty = ok(
      planVideoJob(makeProbe({ fps: 60 }), spec({ quality: '1080' }), paths)
    );
    expect(graphOf(sixty)).not.toContain('fps=');
  });

  it('maps no sound when the source has none, or when asked', () => {
    const silent = ok(
      planVideoJob(makeProbe({}, { audio: [] }), spec(), paths)
    );
    expect(silent.hasAudio).toBe(false);
    expect(silent.audioIndex).toBeNull();
    expect(silent.args).toContain('-an');
    const muted = ok(
      planVideoJob(makeProbe(), spec({ audioIndex: null }), paths)
    );
    expect(muted.hasAudio).toBe(false);
    expect(muted.estimateBytes).toBe(withMuxOverhead((1680 * 1000 * 600) / 8));
  });

  it('picks the default sound, else the first, else the chosen one', () => {
    const audio = [
      { index: 1, codec: 'ac3', channels: 6, isDefault: false },
      { index: 2, codec: 'dts', channels: 6, isDefault: true },
      { index: 3, codec: 'aac', channels: 2, isDefault: false },
    ];
    const byDefault = ok(planVideoJob(makeProbe({}, { audio }), spec(), paths));
    expect(byDefault.audioIndex).toBe(2);
    expect(byDefault.args).toContain('0:2');
    const first = ok(
      planVideoJob(
        makeProbe(
          {},
          { audio: audio.map((stream) => ({ ...stream, isDefault: false })) }
        ),
        spec(),
        paths
      )
    );
    expect(first.audioIndex).toBe(1);
    const chosen = ok(
      planVideoJob(makeProbe({}, { audio }), spec({ audioIndex: 3 }), paths)
    );
    expect(chosen.audioIndex).toBe(3);
    expect(
      fail(planVideoJob(makeProbe({}, { audio }), spec({ audioIndex: 9 })))
        .error
    ).toBe('invalid-spec');
  });

  it('copies stereo AAC sound that is close to the planned rate', () => {
    const plan = ok(
      planVideoJob(
        makeProbe(
          {},
          {
            audio: [
              {
                index: 1,
                codec: 'aac',
                channels: 2,
                isDefault: true,
                bitrate: 160000,
              },
            ],
          }
        ),
        spec(),
        paths
      )
    );
    expect(argAfter(plan.args, '-c:a')).toBe('copy');
    expect(plan.audioKbps).toBe(160);
  });

  it('treats HDR like any other source (flagged by the probe only)', () => {
    const plan = ok(
      planVideoJob(
        makeProbe({ hdr: true, bitDepth: 10, pixFmt: 'yuv420p10le' }),
        spec(),
        paths
      )
    );
    expect(argAfter(plan.args, '-pix_fmt')).toBe('yuv420p');
  });
});

describe('planVideoJob: subtitles', () => {
  const subtitles: VideoProbe['subtitles'] = [
    {
      index: 2,
      codec: 'subrip',
      kind: 'text',
      isDefault: true,
      isForced: false,
      language: 'eng',
    },
    {
      index: 3,
      codec: 'hdmv_pgs_subtitle',
      kind: 'picture',
      isDefault: false,
      isForced: true,
      language: 'eng',
    },
  ];

  it('leaves subtitles out of the video passes and skips pictures', () => {
    const plan = ok(
      planVideoJob(
        makeProbe({}, { subtitles }),
        spec({
          subtitles: [
            { source: 'stream', index: 2, language: 'en', label: 'English' },
            { source: 'stream', index: 3, language: 'en' },
            {
              source: 'file',
              sourceId: 'cs-srt',
              language: 'cs',
              encoding: 'windows-1250',
            },
          ],
        }),
        paths
      )
    );
    const args = plan.args;
    // A track ffmpeg can't convert must not fail the video: subtitles are
    // written in their own runs afterwards.
    expect(args[args.length - 1]).toBe('file:/job/video.mp4');
    expect(args).not.toContain('webvtt');
    expect(plan.subtitles).toEqual([
      {
        id: 's0',
        specIndex: 0,
        language: 'en',
        label: 'English',
        source: 'stream',
        streamIndex: 2,
      },
      {
        id: 's2',
        specIndex: 2,
        language: 'cs',
        source: 'file',
        sourceId: 'cs-srt',
        encoding: 'windows-1250',
      },
    ]);
    expect(plan.skippedSubtitles).toEqual([
      { specIndex: 1, language: 'en', reason: 'picture' },
    ]);
  });

  it('skips text tracks this build cannot decode', () => {
    const plan = ok(
      planVideoJob(
        makeProbe(
          {},
          {
            subtitles: [
              {
                index: 4,
                codec: 'dvb_teletext',
                kind: 'unsupported',
                isDefault: false,
                isForced: false,
                language: 'ger',
              },
            ],
          }
        ),
        spec({ subtitles: [{ source: 'stream', index: 4, language: 'de' }] }),
        paths
      )
    );
    expect(plan.subtitles).toEqual([]);
    expect(plan.skippedSubtitles).toEqual([
      { specIndex: 0, language: 'de', reason: 'unsupported' },
    ]);
  });

  it("writes a video's own tracks in one run of their own", () => {
    expect(
      subtitleStreamArgs('/in.mkv', [
        { streamIndex: 2, output: '/job/subtitles/s0.vtt' },
        { streamIndex: 5, output: '/job/subtitles/s1.vtt' },
      ])
    ).toEqual([
      '-hide_banner',
      '-nostdin',
      '-loglevel',
      'error',
      '-y',
      '-i',
      'file:/in.mkv',
      '-map',
      '0:2',
      '-c:s',
      'webvtt',
      '-f',
      'webvtt',
      'file:/job/subtitles/s0.vtt',
      '-map',
      '0:5',
      '-c:s',
      'webvtt',
      '-f',
      'webvtt',
      'file:/job/subtitles/s1.vtt',
    ]);
  });

  it('burns a picture subtitle in with overlay', () => {
    const plan = ok(
      planVideoJob(
        makeProbe({ interlaced: true }, { subtitles }),
        spec({ burnSubtitleIndex: 3 }),
        paths
      )
    );
    expect(graphOf(plan)).toBe(
      '[0:0]bwdif=mode=send_frame[base];[base][0:3]' +
        'overlay=x=(W-w)/2:y=H-h:eof_action=pass,' +
        'scale=1280:720,setsar=1,format=yuv420p[vout]'
    );
  });

  it('refuses to burn in text (no libass) and unknown streams', () => {
    expect(
      fail(
        planVideoJob(
          makeProbe({}, { subtitles }),
          spec({ burnSubtitleIndex: 2 })
        )
      ).error
    ).toBe('burn-in-not-supported');
    expect(
      fail(
        planVideoJob(
          makeProbe({}, { subtitles }),
          spec({ subtitles: [{ source: 'stream', index: 7, language: 'en' }] })
        )
      ).error
    ).toBe('invalid-spec');
  });

  it('builds the external file conversion', () => {
    expect(subtitleFileArgs('/job/a.srt', '/job/a.vtt')).toEqual([
      '-hide_banner',
      '-nostdin',
      '-loglevel',
      'error',
      '-y',
      '-i',
      'file:/job/a.srt',
      '-map',
      '0:s:0',
      '-c:s',
      'webvtt',
      '-f',
      'webvtt',
      'file:/job/a.vtt',
    ]);
    expect(
      subtitleFileArgs('/job/a.sub', '/job/a.vtt', ['-subfps', '25000/1000'])
    ).toEqual(expect.arrayContaining(['-subfps', '25000/1000', '-i']));
    const args = subtitleFileArgs('/job/a.sub', '/job/a.vtt', [
      '-subfps',
      '25',
    ]);
    expect(args.indexOf('-subfps')).toBeLessThan(args.indexOf('-i'));
  });

  it('writes NTSC rates exactly', () => {
    expect(fpsRational(23.976)).toBe('24000/1001');
    expect(fpsRational(25)).toBe('25000/1000');
  });
});

describe('planVideoJob: fast paths', () => {
  const playable = (overrides: VideoOverrides = {}) =>
    makeProbe(
      {
        codec: 'h264',
        bitrate: 2_000_000,
        width: 1280,
        height: 720,
        ...overrides,
      },
      {
        playableAsIs: true,
        audio: [
          {
            index: 1,
            codec: 'aac',
            channels: 2,
            isDefault: true,
            bitrate: 128000,
          },
        ],
      }
    );

  it('repackages with keep', () => {
    const plan = ok(planVideoJob(playable(), spec({ quality: 'keep' }), paths));
    expect(plan.mode).toBe('keep');
    expect(plan.args).toEqual(
      expect.arrayContaining(['-map', '0:0', '-map', '0:1', '-c', 'copy'])
    );
    expect(plan.args).not.toContain('libx264');
    expect(argAfter(plan.args, '-movflags')).toBe('+faststart');
    expect(plan.estimateBytes).toBe(
      withMuxOverhead(((2000 + 128) * 1000 * 600) / 8)
    );
  });

  it('keeps an AV1 file as it is, named AV1', () => {
    const probe = playable({ codec: 'av1' });
    const plan = ok(planVideoJob(probe, spec({ quality: 'keep' }), paths));
    expect(plan.mode).toBe('keep');
    expect(plan.codec).toBe('av1');
    expect(argAfter(plan.args, '-c')).toBe('copy');
    // H.264 stays H.264.
    expect(
      ok(planVideoJob(playable(), spec({ quality: 'keep' }), paths)).codec
    ).toBe('h264');
  });

  it('refuses keep when the source is not playable or too big', () => {
    expect(fail(planVideoJob(makeProbe(), spec({ quality: 'keep' })))).toEqual({
      ok: false,
      error: 'keep-not-allowed',
      detail: 'not-playable',
    });
    expect(
      fail(
        planVideoJob(
          playable(),
          spec({ quality: 'keep', sizeLimitBytes: 50 * 1024 * 1024 })
        )
      )
    ).toEqual({ ok: false, error: 'keep-not-allowed', detail: 'too-big' });
  });

  it('copies an AV1 picture that fits and converts only the sound', () => {
    const probe = playable({ codec: 'av1' });
    probe.audio = [
      { index: 1, codec: 'ac3', channels: 6, isDefault: true, bitrate: 384000 },
    ];
    const plan = ok(planVideoJob(probe, spec(), paths));
    expect(plan.mode).toBe('copy-video');
    expect(argAfter(plan.args, '-c:v')).toBe('copy');
    expect(argAfter(plan.args, '-c:a')).toBe('libopus');
    expect(argAfter(plan.args, '-b:a')).toBe('96k');
    expect(plan.args).not.toContain('-filter_complex');
  });

  it('re-encodes a picture bigger than the box, over the cap or too fast, and H.264 at a step', () => {
    const av1 = (overrides: VideoOverrides = {}) =>
      playable({ codec: 'av1', ...overrides });
    expect(
      ok(planVideoJob(av1({ width: 1920, height: 1080 }), spec(), paths)).mode
    ).toBe('encode');
    expect(
      ok(planVideoJob(av1({ bitrate: 9_000_000 }), spec(), paths)).mode
    ).toBe('encode');
    expect(ok(planVideoJob(av1({ fps: 120 }), spec(), paths)).mode).toBe(
      'encode'
    );
    // AV1 plays at 10 bits as it is; H.264 at a step becomes AV1 (smaller).
    expect(
      ok(
        planVideoJob(
          av1({ bitDepth: 10, pixFmt: 'yuv420p10le' }),
          spec(),
          paths
        )
      ).mode
    ).toBe('copy-video');
    const h264 = ok(planVideoJob(playable(), spec(), paths));
    expect(h264.mode).toBe('encode');
    expect(h264.codec).toBe('av1');
  });
});

describe('planVideoJob: the size budget', () => {
  it('counts the MP4 overhead in its estimate, so it is an upper bound', () => {
    // A 2-minute 1080p encode once came out 74.1 MB against an estimate of
    // 73.8 MB: the streams' bytes without the container's own.
    const probe = makeProbe(
      { width: 1920, height: 1080, codec: 'hevc' },
      { durationSec: 120 }
    );
    const plan = ok(planVideoJob(probe, spec({ quality: '1080' }), paths));
    const streams = Math.ceil(((plan.audioKbps + 3000) * 1000 * 120) / 8);
    expect(plan.mode).toBe('encode');
    expect(plan.estimateBytes).toBe(Math.ceil(streams * 1.015) + 256 * 1024);
    expect(withMuxOverhead(73.8 * 1024 * 1024)).toBeGreaterThan(
      74.1 * 1024 * 1024
    );
  });

  it('caps the encode to fit when its cap would overflow the limit', () => {
    // 1 hour at 720p: the cap would be (1680+96) kb/s × 3600 s ≈ 799 MB.
    // The source has bits to spare (4 GB), so its own bitrate isn't the cap.
    const probe = makeProbe({}, { durationSec: 3600, size: 4 * GB });
    const plan = ok(
      planVideoJob(probe, spec({ sizeLimitBytes: 500 * 1000 * 1000 }), paths)
    );
    const budget = Math.floor(500e6 * 0.98);
    const videoKbps = Math.floor((budget * 8) / 3600 / 1000 - 96);
    expect(plan.capFit).toBe(true);
    expect(plan.maxrateKbps).toBe(videoKbps);
    // CRF, capped: SVT-AV1 has no two-pass in ffmpeg.
    expect(argAfter(plan.args, '-crf')).toBe('28');
    expect(argAfter(plan.args, '-maxrate')).toBe(`${videoKbps}k`);
    expect(argAfter(plan.args, '-bufsize')).toBe(`${videoKbps * 2}k`);
    expect(plan.args).not.toContain('-pass');
    // The streams fill the budget; with the MP4's overhead the estimate
    // stays an upper bound within the limit.
    expect(plan.estimateBytes).toBeGreaterThan(budget);
    expect(plan.estimateBytes).toBeLessThanOrEqual(500e6);
  });

  it('refuses before encoding when even the floor is too big', () => {
    // 3 hours at 720p in 500 MB is far below its floor, 660 kb/s.
    const error = fail(
      planVideoJob(
        makeProbe({}, { durationSec: 3 * 3600 }),
        spec({ sizeLimitBytes: 500 * 1024 * 1024 })
      )
    );
    expect(error.error).toBe('too-long-for-limit');
    const budget = Math.floor(500 * 1024 * 1024 * 0.98);
    expect(error.maxDurationSec).toBe(
      Math.floor((budget * 8) / ((660 + 96) * 1000))
    );
  });

  it("keeps the quality's cap when the duration is unknown", () => {
    const plan = ok(
      planVideoJob(makeProbe({}, { durationSec: 0 }), spec(), paths)
    );
    expect(plan.capFit).toBeUndefined();
    expect(argAfter(plan.args, '-maxrate')).toBe('1680k');
  });

  it('rejects a missing size limit or an unknown quality', () => {
    expect(
      fail(planVideoJob(makeProbe(), spec({ sizeLimitBytes: 0 }))).error
    ).toBe('invalid-spec');
    expect(
      fail(planVideoJob(makeProbe(), spec({ quality: '4k' as never }))).error
    ).toBe('invalid-spec');
    expect(
      fail(planVideoJob({ ...makeProbe(), video: null }, spec())).error
    ).toBe('no-video');
  });
});

describe("planVideoJob: the source's own bitrate", () => {
  const LIMIT = 2000 * 1024 * 1024;
  /**
   * A film seen in practice: a 1080p H.264 MKV of 1.5 GB whose BPS tag says
   * 5.98 Mb/s, where the file holds 1.62 at most beside its 320 kb/s sound.
   */
  const film = () =>
    makeProbe(
      { codec: 'h264', width: 1920, height: 804, bitrate: 5_981_973 },
      {
        size: 1_505_029_098,
        durationSec: 6209.041,
        audio: [
          {
            index: 1,
            codec: 'ac3',
            channels: 6,
            isDefault: true,
            bitrate: 320_000,
          },
        ],
      }
    );

  it('trusts what the file can hold over a stream tag that says more', () => {
    expect(sourceVideoKbps(film())).toBeCloseTo(1619.1, 1);
    // A tag the file can hold stands; without one, the file's own share.
    expect(sourceVideoKbps(makeProbe({ bitrate: 1_200_000 }))).toBe(1200);
    expect(
      sourceVideoKbps(makeProbe({}, { size: 600_000_000, durationSec: 600 }))
    ).toBeCloseTo(8000 - 448, 6);
    expect(
      sourceVideoKbps(makeProbe({ bitrate: 1_200_000 }, { durationSec: 0 }))
    ).toBe(1200);
    expect(sourceVideoKbps(makeProbe({}, { durationSec: 0 }))).toBeUndefined();
  });

  it('never gives a smaller picture more bits than the source had', () => {
    // It used to fill the limit at 720p (x264 two-pass, 2.5 Mb/s of video):
    // 2.06 GB out of the 1.5 GB file. Now the source's 1.62 Mb/s of H.264
    // in AV1's worth, 0.6 of it.
    const plan = ok(
      planVideoJob(film(), spec({ sizeLimitBytes: LIMIT }), paths)
    );
    expect(plan.mode).toBe('encode');
    expect(plan.capFit).toBeUndefined();
    expect(argAfter(plan.args, '-maxrate')).toBe('971k');
    expect(argAfter(plan.args, '-bufsize')).toBe('1942k');
    expect(plan.estimateBytes).toBe(
      withMuxOverhead(Math.ceil(((971 + 96) * 1000 * 6209.041) / 8))
    );
    expect(plan.estimateBytes).toBeLessThan(0.9e9);
  });

  it('converts the film to AV1 at its own size rather than copying it', () => {
    // An H.264 picture is smaller as AV1 (Keep as is takes it as it is).
    const plan = ok(
      planVideoJob(
        film(),
        spec({ quality: '1080', sizeLimitBytes: LIMIT }),
        paths
      )
    );
    expect(plan.mode).toBe('encode');
    expect(plan.codec).toBe('av1');
    expect([plan.width, plan.height]).toEqual([1920, 804]);
    expect(argAfter(plan.args, '-maxrate')).toBe('971k');
    expect(plan.estimateBytes).toBeLessThan(0.9e9);
  });

  it('lets a newer codec keep more: H.264 needs more bits for its picture', () => {
    const maxrate = (codec: string) =>
      argAfter(
        ok(
          planVideoJob(makeProbe({ codec, bitrate: 1_200_000 }), spec(), paths)
        ).args,
        '-maxrate'
      );
    // 1.2 Mb/s in H.264's worth (× 1, 1.5, 1.4, 1.8), in AV1's (× 0.6).
    expect(maxrate('h264')).toBe('720k');
    expect(maxrate('mpeg2video')).toBe('720k');
    expect(maxrate('hevc')).toBe('1080k');
    expect(maxrate('vp9')).toBe('1008k');
    expect(maxrate('av1')).toBe('1296k');
  });

  it("keeps the quality's own cap when the source has more, or is unknown", () => {
    const maxrate = (probe: VideoProbe) =>
      argAfter(ok(planVideoJob(probe, spec(), paths)).args, '-maxrate');
    expect(maxrate(makeProbe({ codec: 'h264', bitrate: 6_000_000 }))).toBe(
      '1680k'
    );
    expect(maxrate(makeProbe({}, { durationSec: 0 }))).toBe('1680k');
    // A near-still picture: never under 200 kb/s, while its original has
    // room for that.
    expect(maxrate(makeProbe({ codec: 'h264', bitrate: 50_000 }))).toBe('200k');
  });

  it('lowers the near-still floor to what keeps the file within the original', () => {
    // 10 minutes of a still picture at 50 kb/s with 48 kb/s AAC: 7.35 MB.
    const still = makeProbe(
      { codec: 'h264', width: 1280, height: 720, bitrate: 50_000 },
      {
        size: ((50 + 48) * 1000 * 600) / 8,
        audio: [
          {
            index: 1,
            codec: 'aac',
            channels: 2,
            isDefault: true,
            bitrate: 48_000,
          },
        ],
      }
    );
    const plan = ok(planVideoJob(still, spec({ quality: '480' }), paths));
    expect(plan.mode).toBe('encode');
    const maxrate = Number.parseInt(argAfter(plan.args, '-maxrate'));
    expect(maxrate).toBeLessThan(200);
    expect(maxrate).toBeGreaterThan(0);
    expect(plan.estimateBytes).toBeLessThanOrEqual(still.size);
  });

  it('no longer refuses a long video that fits at its own bitrate', () => {
    // 4 hours of 720p MPEG-4 at 700 kb/s: x264's 720p cap (2.8 Mb/s)
    // overflowed the limit and the two-pass rate fell under the floor: "too
    // long".
    const lecture = makeProbe(
      { codec: 'mpeg4', width: 1280, height: 720, bitrate: 700_000 },
      {
        durationSec: 4 * 3600,
        size: ((700 + 128) * 1000 * 4 * 3600) / 8,
        audio: [
          {
            index: 1,
            codec: 'mp3',
            channels: 2,
            isDefault: true,
            bitrate: 128_000,
          },
        ],
      }
    );
    const plan = ok(
      planVideoJob(lecture, spec({ sizeLimitBytes: LIMIT }), paths)
    );
    expect(plan.capFit).toBeUndefined();
    // Its own 700 kb/s in AV1's worth: 0.6 of it.
    expect(argAfter(plan.args, '-maxrate')).toBe('420k');
    expect(plan.estimateBytes).toBeLessThanOrEqual(lecture.size);
  });

  /**
   * A film like one tried in practice: HEVC 1620×1080 in 1.6 GB for
   * 1 h 49 min, AAC 5.1 sound. 1080p and 720p were offered at 2 GB.
   */
  const hevcFilm = () =>
    makeProbe(
      { codec: 'hevc', width: 1620, height: 1080 },
      {
        size: Math.round(1.6 * GB),
        durationSec: 6533,
        audio: [
          {
            index: 1,
            codec: 'aac',
            channels: 6,
            isDefault: true,
            bitrate: 384_000,
          },
        ],
      }
    );

  it('never plans a file bigger than the original', () => {
    const film = hevcFilm();
    for (const quality of ['1080', '720'] as const) {
      for (const crf of [undefined, VIDEO_CRF_MIN]) {
        const plan = ok(
          planVideoJob(
            film,
            spec({ quality, crf, sizeLimitBytes: LIMIT }),
            paths
          )
        );
        expect(plan.estimateBytes).toBeLessThanOrEqual(film.size);
      }
    }
    // The cap says so too: the streams fit the original, overhead and all.
    const plan = ok(planVideoJob(film, spec({ sizeLimitBytes: LIMIT }), paths));
    const maxrate = Number.parseInt(argAfter(plan.args, '-maxrate'));
    expect(
      withMuxOverhead(Math.ceil(((maxrate + plan.audioKbps) * 1000 * 6533) / 8))
    ).toBeLessThanOrEqual(film.size);
  });
});

/**
 * The window says no quality comes out bigger than the original
 * (quality.never_bigger): also when the 200 kb/s floor would lift the cap,
 * and when a copied picture's sound is converted.
 */
describe('planVideoJob: never bigger than the original, low bitrates', () => {
  const sizeOf = (videoKbps: number, audioKbps: number, seconds: number) =>
    Math.round(((videoKbps + audioKbps) * 1000 * seconds) / 8);

  it('holds for a low-bitrate video that is encoded again', () => {
    // An hour of a 720p screen recording: H.264 at 120 kb/s, AAC at 64.
    const probe = makeProbe(
      { codec: 'h264', width: 1280, height: 720, bitrate: 120_000 },
      {
        size: sizeOf(120, 64, 3600),
        durationSec: 3600,
        audio: [
          {
            index: 1,
            codec: 'aac',
            channels: 2,
            isDefault: true,
            bitrate: 64_000,
          },
        ],
      }
    );
    const plan = ok(planVideoJob(probe, spec()));
    expect(plan.mode).toBe('encode');
    expect(plan.estimateBytes).toBeLessThanOrEqual(probe.size);
  });

  it('holds for a copied picture whose sound is converted', () => {
    // 20 minutes of 720p AV1 at 500 kb/s with Vorbis sound at 32 kb/s.
    const probe = makeProbe(
      { codec: 'av1', width: 1280, height: 720, bitrate: 500_000 },
      {
        size: sizeOf(500, 32, 1200),
        durationSec: 1200,
        audio: [
          {
            index: 1,
            codec: 'vorbis',
            channels: 2,
            isDefault: true,
            bitrate: 32_000,
          },
        ],
      }
    );
    const plan = ok(planVideoJob(probe, spec()));
    expect(plan.mode).toBe('copy-video');
    expect(plan.estimateBytes).toBeLessThanOrEqual(probe.size);
    // Its sound at no more than the original's own rate.
    expect(plan.audioKbps).toBeLessThanOrEqual(32);
    expect(argAfter(plan.args, '-b:a')).toBe(`${plan.audioKbps}k`);
  });

  it('converts sound at no more than its own rate, nor under 64 kb/s', () => {
    // An HEVC picture is encoded; its Vorbis sound at 32 kb/s becomes Opus at
    // 64, not at the step's 96.
    const probe = makeProbe(
      { codec: 'hevc', width: 1280, height: 720, bitrate: 600_000 },
      {
        size: sizeOf(600, 32, 1200),
        durationSec: 1200,
        audio: [
          {
            index: 1,
            codec: 'vorbis',
            channels: 2,
            isDefault: true,
            bitrate: 32_000,
          },
        ],
      }
    );
    const plan = ok(planVideoJob(probe, spec(), paths));
    expect(plan.audioKbps).toBe(64);
    expect(argAfter(plan.args, '-b:a')).toBe('64k');
    expect(plan.estimateBytes).toBeLessThanOrEqual(probe.size);
  });

  it("holds on every path: sizes, the user's own CRF and Keep as is", () => {
    const aac = (kbps: number, channels = 2) => [
      {
        index: 1,
        codec: 'aac',
        channels,
        isDefault: true,
        bitrate: kbps * 1000,
      },
    ];
    const probes: VideoProbe[] = [
      // Low bitrates, as in the two cases above.
      makeProbe(
        { codec: 'h264', width: 1280, height: 720, bitrate: 120_000 },
        { size: sizeOf(120, 64, 3600), durationSec: 3600, audio: aac(64) }
      ),
      makeProbe(
        { codec: 'h264', width: 1280, height: 720, bitrate: 500_000 },
        {
          size: sizeOf(500, 32, 1200),
          durationSec: 1200,
          audio: [
            {
              index: 1,
              codec: 'opus',
              channels: 2,
              isDefault: true,
              bitrate: 32_000,
            },
          ],
        }
      ),
      // A playable MP4 (Keep as is), its streams filling the file.
      makeProbe(
        { codec: 'h264', width: 1920, height: 1080, bitrate: 2_000_000 },
        {
          size: sizeOf(2000, 128, 600),
          playableAsIs: true,
          audio: aac(128),
        }
      ),
      // 5.1 AAC beside a copied picture, and a busy picture of 8 Mb/s.
      makeProbe(
        { codec: 'h264', width: 1920, height: 1080, bitrate: 8_000_000 },
        { size: sizeOf(8000, 192, 1800), durationSec: 1800, audio: aac(192, 6) }
      ),
      // An AV1 picture (copied), and a long one capped to fit under a tight
      // limit.
      makeProbe(
        { codec: 'av1', width: 1920, height: 1080, bitrate: 1_000_000 },
        { size: sizeOf(1000, 96, 1200), durationSec: 1200, audio: aac(96) }
      ),
      makeProbe(
        { codec: 'hevc', width: 1920, height: 1080, bitrate: 3_000_000 },
        { size: sizeOf(3000, 448, 7200), durationSec: 7200 }
      ),
    ];
    const qualities = ['1080', '720', '480', '360', 'keep'] as const;
    for (const [index, probe] of probes.entries()) {
      for (const quality of qualities) {
        for (const crf of [undefined, VIDEO_CRF_MIN, VIDEO_CRF_MAX]) {
          for (const sizeLimitBytes of [2 * GB, 500 * 1024 * 1024]) {
            const plan = planVideoJob(
              probe,
              spec({ quality, crf, sizeLimitBytes }),
              paths
            );
            if (plan.ok === false) continue;
            expect(
              plan.estimateBytes,
              `probe ${index}, ${quality}, CRF ${crf}, ${plan.mode}`
            ).toBeLessThanOrEqual(probe.size);
          }
        }
      }
    }
  });
});

describe("planVideoJob: the user's own CRF", () => {
  const LIMIT = 2000 * 1024 * 1024;
  // HEVC at 6 Mb/s for 10 minutes: 1080p's cap is 3 Mb/s, the source's own
  // 5.4 in AV1's worth.
  const busy = () =>
    makeProbe(
      { codec: 'hevc', bitrate: 6_000_000 },
      { size: Math.ceil(((6000 + 448) * 1000 * 600) / 8) }
    );

  it("encodes at it, without the size's or the source's cap, within the original", () => {
    const probe = busy();
    const own = ok(
      planVideoJob(probe, spec({ quality: '1080', crf: 22 }), paths)
    );
    expect(own.crf).toBe(22);
    expect(argAfter(own.args, '-crf')).toBe('22');
    // Only the original's size holds it: more than 3,000 and 5,400 kb/s.
    expect(own.maxrateKbps).toBeGreaterThan(5400);
    expect(own.estimateBytes).toBeLessThanOrEqual(probe.size);
    const usual = ok(planVideoJob(probe, spec({ quality: '1080' }), paths));
    expect(usual.crf).toBe(VIDEO_CRF_DEFAULT);
    expect(argAfter(usual.args, '-maxrate')).toBe('3000k');
  });

  it('converts an AV1 picture at it, which would otherwise be copied', () => {
    const av1 = makeProbe(
      { codec: 'av1', width: 1280, height: 720, bitrate: 900_000 },
      { size: 200 * 1024 * 1024 }
    );
    expect(ok(planVideoJob(av1, spec(), paths)).mode).toBe('copy-video');
    const own = ok(planVideoJob(av1, spec({ crf: 30 }), paths));
    expect(own.mode).toBe('encode');
    expect(argAfter(own.args, '-crf')).toBe('30');
  });

  it('still fits the limit, and still steps down from a size too long for it', () => {
    // 2 hours of it: 5.8 GB at the original's rate, over the limit.
    const long = makeProbe(
      { codec: 'hevc', bitrate: 6_000_000 },
      {
        durationSec: 7200,
        size: Math.ceil(((6000 + 448) * 1000 * 7200) / 8),
      }
    );
    const plan = ok(
      planVideoJob(
        long,
        spec({ quality: '1080', crf: 22, sizeLimitBytes: LIMIT }),
        paths
      )
    );
    expect(plan.capFit).toBe(true);
    expect(plan.estimateBytes).toBeLessThanOrEqual(LIMIT);
    // 6 hours can't keep 1080p's floor under the limit, whatever the CRF.
    const longer = makeProbe(
      { codec: 'hevc', bitrate: 6_000_000 },
      {
        durationSec: 6 * 3600,
        size: Math.ceil(((6000 + 448) * 1000 * 6 * 3600) / 8),
      }
    );
    expect(
      fail(
        planVideoJob(
          longer,
          spec({ quality: '1080', crf: 22, sizeLimitBytes: LIMIT }),
          paths
        )
      ).error
    ).toBe('too-long-for-limit');
  });

  it("fits a long video its source's cap fits, at any CRF", () => {
    // An hour of 1080p H.264 at 1.37 Mb/s in 500 MiB: the default CRF's cap
    // (its source's, 823 kb/s) fits; the user's own CRF, without that cap,
    // is fitted to the limit at 1,014 kb/s, under 1080p's floor of 1,200
    // but over what its source has: no "too long".
    const hour = makeProbe(
      { codec: 'h264', bitrate: 1_372_000 },
      {
        durationSec: 3600,
        size: 675_000_000,
        audio: [
          {
            index: 1,
            codec: 'aac',
            channels: 2,
            isDefault: true,
            bitrate: 128_000,
          },
        ],
      }
    );
    const limit = 500 * 1024 * 1024;
    const usual = ok(
      planVideoJob(
        hour,
        spec({ quality: '1080', sizeLimitBytes: limit }),
        paths
      )
    );
    expect(usual.capFit).toBeUndefined();
    const own = ok(
      planVideoJob(
        hour,
        spec({ quality: '1080', crf: 22, sizeLimitBytes: limit }),
        paths
      )
    );
    expect(own.capFit).toBe(true);
    expect(own.maxrateKbps).toBeGreaterThan(usual.maxrateKbps);
    expect(own.estimateBytes).toBeLessThanOrEqual(limit);
  });

  it('refuses a CRF the slider has not', () => {
    for (const crf of [VIDEO_CRF_MIN - 1, VIDEO_CRF_MAX + 1, 28.5, NaN]) {
      expect(fail(planVideoJob(makeProbe(), spec({ crf }), paths))).toEqual({
        ok: false,
        error: 'invalid-spec',
        detail: 'crf',
      });
    }
  });

  it("keeps the size's cap when nothing is known of the source", () => {
    const plan = ok(
      planVideoJob(
        makeProbe({}, { durationSec: 0 }),
        spec({ quality: '1080', crf: 25 }),
        paths
      )
    );
    expect(argAfter(plan.args, '-maxrate')).toBe('3000k');
    expect(argAfter(plan.args, '-crf')).toBe('25');
  });
});

describe('planVideoJob: frame timing', () => {
  it('keeps the source timing on a fine clock, unless the rate is capped', () => {
    // On the frame rate's own clock a film's millisecond timestamps landed
    // two frames on one tick (one film: 419 of its first 1,439 frames).
    const args = ok(planVideoJob(makeProbe(), spec(), paths)).args;
    expect(argAfter(args, '-fps_mode')).toBe('passthrough');
    expect(argAfter(args, '-enc_time_base:v')).toBe('1:90000');
    const capped = ok(
      planVideoJob(makeProbe({ fps: 120 }), spec(), paths)
    ).args;
    expect(capped).not.toContain('-enc_time_base:v');
    expect(capped).not.toContain('passthrough');
  });
});

describe('planVideoJob: a frame rate that averages just over the cap', () => {
  const fpsOf = (fps: number, quality: VideoJobSpec['quality']) =>
    ok(planVideoJob(makeProbe({ codec: 'hevc', fps }), spec({ quality })))
      .outputFps;

  it('keeps a phone clip shot at 30 its 30 frames a second', () => {
    // 157 frames in 5.2 s average 30.19: ffprobe counts frames over time.
    expect(fpsOf(157 / 5.2, '480')).toBeGreaterThan(29);
    expect(fpsOf(30.08, '360')).toBeGreaterThan(29);
  });

  it('halves a clip shot at 60, rather than cutting it to a third', () => {
    expect(fpsOf(60.2, '480')).toBeGreaterThan(29);
    expect(fpsOf(60.2, '720')).toBeGreaterThan(59);
  });

  it('still halves real 50 and 60 for the small sizes', () => {
    expect(fpsOf(50, '480')).toBe(25);
    expect(fpsOf(60, '480')).toBe(30);
    expect(fpsOf(60000 / 1001, '540')).toBeCloseTo(29.97, 2);
    expect(fpsOf(120, '720')).toBe(60);
    expect(fpsOf(120, '360')).toBe(30);
  });

  it('treats an average a little off a real rate as that rate', () => {
    // [shot at, divided by at 480p (30 at most), at 720p (60 at most)]
    const rates: [number, number, number][] = [
      [24000 / 1001, 1, 1],
      [24, 1, 1],
      [25, 1, 1],
      [30000 / 1001, 1, 1],
      [30, 1, 1],
      [48, 2, 1],
      [50, 2, 1],
      [60000 / 1001, 2, 1],
      [60, 2, 1],
      [120, 4, 2],
    ];
    for (const [shot, small, large] of rates) {
      for (const off of [0.97, 0.995, 1, 1.005, 1.03]) {
        const fps = shot * off;
        expect(fpsOf(fps, '480'), `${fps} at 480p`).toBeCloseTo(fps / small, 6);
        expect(fpsOf(fps, '720'), `${fps} at 720p`).toBeCloseTo(fps / large, 6);
      }
    }
  });
});

describe('planVideoJob: AV1 and H.264 pictures', () => {
  it('copies an AV1 picture, and re-encodes H.264 at every size', () => {
    const av1Source = makeProbe(
      { codec: 'av1', width: 1280, height: 720, bitrate: 900_000 },
      { size: 200 * 1024 * 1024 }
    );
    expect(ok(planVideoJob(av1Source, spec(), paths)).mode).toBe('copy-video');
    const tenBit = makeProbe(
      {
        codec: 'av1',
        width: 1280,
        height: 720,
        bitrate: 900_000,
        bitDepth: 10,
        pixFmt: 'yuv420p10le',
      },
      { size: 200 * 1024 * 1024 }
    );
    expect(ok(planVideoJob(tenBit, spec(), paths)).mode).toBe('copy-video');
    // An H.264 picture is written as AV1 (smaller) at any size: only Keep
    // as is takes it as it is.
    const h264Source = makeProbe(
      { codec: 'h264', width: 1280, height: 720, bitrate: 2_000_000 },
      { size: 200 * 1024 * 1024 }
    );
    for (const quality of ['1080', '720'] as const) {
      const plan = ok(planVideoJob(h264Source, spec({ quality }), paths));
      expect(plan.mode).toBe('encode');
      expect(plan.codec).toBe('av1');
    }
  });
});

describe('never bigger than the original', () => {
  // 20 minutes of a dense 1 GB 1080p file at 720p: CRF capped at the source.
  const capped = () =>
    ok(
      planVideoJob(
        makeProbe({}, { durationSec: 1200, size: 1e9 }),
        spec({ sizeLimitBytes: 2e9 }),
        paths
      )
    );

  it('runs an encode that came out bigger again, with a lower cap', () => {
    const plan = capped();
    expect(plan.capFit).toBeUndefined();
    expect(plan.maxrateKbps).toBeGreaterThan(0);
    expect(argAfter(plan.args, '-maxrate')).toBe(`${plan.maxrateKbps}k`);
    const kbps = retryUnderOriginalKbps(plan, 1.1e9, 1e9, 1200);
    const audioBytes = (plan.audioKbps * 1000 * 1200) / 8;
    expect(kbps).toBe(
      Math.floor(
        (plan.maxrateKbps * (1e9 * 0.9 - audioBytes)) / (1.1e9 - audioBytes)
      )
    );
    const again = withVideoCap(plan.args, kbps);
    expect(argAfter(again, '-maxrate')).toBe(`${kbps}k`);
    expect(argAfter(again, '-crf')).toBe(argAfter(plan.args, '-crf'));
  });

  it('leaves alone a result that is not bigger, and copies', () => {
    const plan = capped();
    expect(retryUnderOriginalKbps(plan, 1e9, 1e9, 1200)).toBeNull();
    expect(retryUnderOriginalKbps(plan, 0.8e9, 1e9, 1200)).toBeNull();
    const keep = ok(
      planVideoJob(
        makeProbe(
          { codec: 'h264', bitrate: 2_000_000, width: 1280, height: 720 },
          {
            playableAsIs: true,
            audio: [
              {
                index: 1,
                codec: 'aac',
                channels: 2,
                isDefault: true,
                bitrate: 128000,
              },
            ],
          }
        ),
        spec({ quality: 'keep' }),
        paths
      )
    );
    expect(retryUnderOriginalKbps(keep, 2e9, 1e9, 1200)).toBeNull();
  });
});

describe('retrying an overshoot', () => {
  // An hour with bits to spare (4 GB): the limit, not the source, decides.
  const fitted = () =>
    ok(
      planVideoJob(
        makeProbe({}, { durationSec: 3600, size: 4 * GB }),
        spec({ sizeLimitBytes: 500e6 }),
        paths
      )
    );

  it('lowers only the cap of a fitted result that came out over the limit', () => {
    const plan = fitted();
    expect(plan.capFit).toBe(true);
    const kbps = retryUnderLimitKbps(plan, 505e6, 500e6, 3600);
    const audioBytes = (96 * 1000 * 3600) / 8;
    expect(kbps).toBe(
      Math.floor(
        (plan.maxrateKbps * (500e6 * 0.9 - audioBytes)) / (505e6 - audioBytes)
      )
    );
    expect(kbps).toBeLessThan(plan.maxrateKbps);
    const retried = withVideoCap(plan.args, kbps);
    expect(argAfter(retried, '-maxrate')).toBe(`${kbps}k`);
    expect(argAfter(retried, '-bufsize')).toBe(`${kbps * 2}k`);
    expect(argAfter(retried, '-crf')).toBe(argAfter(plan.args, '-crf'));
    expect(argAfter(retried, '-b:a')).toBe('96k');
    expect(retried).toHaveLength(plan.args.length);
  });

  it('lowers an encode whose cap was within the limit, when it came out over', () => {
    // 10 minutes at 720p: (1680 + 96) kb/s is 133 MB, inside 140 MB.
    const plan = ok(
      planVideoJob(makeProbe(), spec({ sizeLimitBytes: 140e6 }), paths)
    );
    expect(plan.capFit).toBeUndefined();
    expect(plan.maxrateKbps).toBe(1680);
    const kbps = retryUnderLimitKbps(plan, 141e6, 140e6, 600);
    const audioBytes = (96 * 1000 * 600) / 8;
    expect(kbps).toBe(
      Math.floor((1680 * (140e6 * 0.9 - audioBytes)) / (141e6 - audioBytes))
    );
  });

  it('does not retry copies, results within the limit, or hopeless cases', () => {
    const plain = ok(planVideoJob(makeProbe(), spec(), paths));
    expect(retryUnderLimitKbps(plain, 2e9, 2e9, 600)).toBeNull();
    expect(retryUnderLimitKbps(fitted(), 505e6, 500e6, 0)).toBeNull();
    expect(retryUnderLimitKbps(fitted(), 505e6, 1000, 3600)).toBeNull();
    const copy = ok(
      planVideoJob(
        makeProbe(
          { codec: 'av1', width: 1280, height: 720, bitrate: 900_000 },
          { size: 200 * 1024 * 1024 }
        ),
        spec(),
        paths
      )
    );
    expect(copy.mode).toBe('copy-video');
    expect(retryUnderLimitKbps(copy, 3e9, 2e9, 600)).toBeNull();
  });
});

describe('planVideoJob: the sound beside a picture fitted to the limit', () => {
  // Two hours of 1080p H.264 with its own bitrate to spare, stereo sound at
  // 192 kb/s, on a public node's 500 MiB at 540p.
  const film = (codec: string) =>
    makeProbe(
      { codec: 'h264', width: 1920, height: 1080, bitrate: 3_000_000 },
      {
        size: 3 * GB,
        durationSec: 7200,
        audio: [
          { index: 1, codec, channels: 2, isDefault: true, bitrate: 192_000 },
        ],
      }
    );
  const at540 = (sizeLimitBytes: number) =>
    spec({ quality: '540', sizeLimitBytes });

  it('converts AAC that would take bits from the picture, as AC-3 is', () => {
    // Copied at 192 kb/s the picture would get 378 kb/s, under 540p's 420.
    for (const codec of ['ac3', 'aac', 'opus']) {
      const plan = ok(planVideoJob(film(codec), at540(500 * 1024 * 1024)));
      expect(plan.capFit, codec).toBe(true);
      expect(plan.audioKbps, codec).toBe(96);
      expect(argAfter(plan.args, '-c:a'), codec).toBe('libopus');
      expect(plan.maxrateKbps, codec).toBeGreaterThanOrEqual(420);
    }
  });

  it('copies it while the picture keeps its own cap', () => {
    const plan = ok(planVideoJob(film('aac'), at540(2 * GB)));
    expect(plan.capFit).toBeUndefined();
    expect(argAfter(plan.args, '-c:a')).toBe('copy');
    expect(plan.audioKbps).toBe(192);
  });
});

describe('estimates: the pieces of a video', () => {
  it('spreads its pieces evenly over a long video, 4 s each at 1080p', () => {
    const pieces = samplePieces(600, 1920, 1080);
    expect(pieces).toHaveLength(SAMPLE_PIECES);
    expect(pieces.map((piece) => piece.lengthSec)).toEqual([4, 4, 4, 4, 4]);
    // Centred on a tenth, three tenths… of it: none at the very start.
    expect(pieces.map((piece) => piece.startSec)).toEqual([
      58, 178, 298, 418, 538,
    ]);
  });

  it('takes longer pieces of a smaller picture, up to 30 s', () => {
    expect(samplePieces(3600, 1280, 720)[0].lengthSec).toBe(9);
    expect(samplePieces(3600, 854, 480)[0].lengthSec).toBe(20);
    expect(samplePieces(3600, 640, 360)[0].lengthSec).toBe(30);
    expect(samplePieces(3600, 320, 240)[0].lengthSec).toBe(30);
  });

  it('takes the whole video when its pieces would cover most of it', () => {
    expect(samplePieces(25, 1920, 1080)).toEqual([
      { startSec: 0, lengthSec: 25 },
    ]);
    expect(samplePieces(31, 1920, 1080)).toHaveLength(SAMPLE_PIECES);
    expect(samplePieces(0, 1920, 1080)).toEqual([]);
  });

  it("encodes a piece as the job would, without sound, into the piece's file", () => {
    const plan = ok(planVideoJob(makeProbe(), spec({ crf: 25 }), paths));
    const args = sampleArgs(plan, '/in/film.mkv', '/est/piece.mp4', {
      startSec: 58,
      lengthSec: 4,
    });
    // The seek and the length come before the input: only that part is read.
    expect(args.indexOf('-ss')).toBeLessThan(args.indexOf('-i'));
    expect(argAfter(args, '-ss')).toBe('58.000');
    expect(argAfter(args, '-t')).toBe('4.000');
    expect(argAfter(args, '-i')).toBe('file:/in/film.mkv');
    // The job's picture: its graph, encoder, CRF and cap.
    expect(argAfter(args, '-filter_complex')).toBe(graphOf(plan));
    for (const flag of ['-c:v', '-preset', '-crf', '-maxrate', '-bufsize']) {
      expect(argAfter(args, flag)).toBe(argAfter(plan.args, flag));
    }
    expect(argAfter(args, '-crf')).toBe('25');
    expect(args).toContain('-an');
    expect(args).not.toContain('-c:a');
    expect(args).not.toContain('+faststart');
    expect(argAfter(args, '-stats_period')).toBe('0.1');
    expect(args[args.length - 1]).toBe('file:/est/piece.mp4');
  });

  it('has nothing to encode for a copy or Keep as is', () => {
    const av1 = makeProbe(
      { codec: 'av1', width: 1280, height: 720, bitrate: 900_000 },
      { size: 200 * 1024 * 1024 }
    );
    const copy = ok(planVideoJob(av1, spec(), paths));
    expect(copy.mode).toBe('copy-video');
    expect(
      sampleArgs(copy, '/in', '/out', { startSec: 0, lengthSec: 4 })
    ).toBeNull();
  });
});
