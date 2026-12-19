# Video publisher (Home window)

A built-in Home window that turns any video into an MP4 that plays well in
Q-Apps (AV1 + Opus, `+faststart`), keeps it under the node's publish limit,
and publishes it, in one go, to Q-Tube, Subscreen (films and TV series),
Torq or Q-Share — or saves it to this PC. Several files at a time, or a whole
folder (a series).

Desktop (Electron) only: ffmpeg ships inside Hub and runs in the main
process. Where `window.videoTool` is missing the window and its Home switch
don't show: the browser build, Android, and a desktop build made without
ffmpeg (main gives the Hub page the bridge only when both programs are
there: `VideoToolService.hasBinaries`, passed to the preload as
`--hub-video-tool`).

## Parts

| Part                                                                                      | Where                                                                                    |
| ----------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| IPC contract (types, channel names)                                                       | `electron/src/video-tool-types.ts`                                                       |
| ffmpeg build (pinned sources)                                                             | `electron/scripts/build-ffmpeg.mjs` → `electron/resources/ffmpeg/<platform>-<arch>/`     |
| Engine: sources, ffprobe summary, ffmpeg plan, jobs, frames, chunk upload, preview scheme | `electron/src/video-tool*.ts`, wired in `electron/src/index.ts` and `preload.ts`         |
| Publishing: each app's resources, subtitles, removal, the step runner                     | `src/lib/videoPublisher/`                                                                |
| The window, its queue and forms                                                           | `src/components/VideoPublisher/`, Home grid files in `src/components/Group/HomeDesktop/` |

## Engine (Electron main)

### The bundled ffmpeg

`electron/scripts/build-ffmpeg.mjs` builds ffmpeg 8.0.1 from pinned,
checksummed sources: SVT-AV1 2.3.0 (the only video writer; cmake from
`uv`), libopus 1.6.1 (the Opus writer: ffmpeg's own is experimental) and
dav1d 1.5.1 (AV1 reading; meson/ninja from `uv`). The AAC writer stays for
sound saved as M4A. ffmpeg (readers, the writers, filters) is 25.5 MB on
linux-x64; ffprobe is built apart, from its own copy of the source with
readers only (no writers, filters or swscale), 13.8 MB (from the same build
it would carry every encoder): 39.3 MB in all. No path of the build
machine is written into them: configure gets relative `-I`/`-L` paths and a
placeholder prefix (ffmpeg keeps its configure line, `-buildconf`), and
SVT-AV1 and libopus are compiled with `-ffile-prefix-map` (their messages
quote their source files). The licences (ffmpeg LGPL-2.1+, SVT-AV1's
BSD-3-Clause-Clear and AOM patent licence, libopus BSD-3-Clause, dav1d
BSD-2-Clause), a NOTICE.txt (each part, its licence and its source archive)
and BUILD_INFO.json (sources, both configure lines, and the script's own
hash, `recipe`) go beside them. A part's licence that can't be copied stops
the build, and so does a missing cmake (without SVT-AV1 nothing could be
converted).

On Linux both programs are linked statically (glibc, libm, zlib and libgcc
inside), so they start on any Linux of their processor whatever its glibc,
also when they were built on a new distribution: linked dynamically there,
they'd need its glibc, and on an older Linux Home would show no Video
publisher. iconv is left out (`--disable-iconv`): a static glibc's iconv
loads the PC's own gconv modules, and those crash it when that glibc
differs; ffmpeg used it only for MPEG-TS service names (Hub reads subtitle
encodings itself), so a .ts with them would otherwise fail on most PCs. The
flags are in `staticFlagsFor`, in build-ffmpeg.mjs so the recipe covers
them. The build stops if one still names a loader (`isStaticElf`), and
NOTICE.txt and BUILD_INFO.json (`linkedIn`) say which glibc and zlib went
in, with their Debian/Ubuntu package versions.

#### In release builds

`resources/ffmpeg/*/` is git-ignored: the packaging scripts make it.

- `electron:make-lin-docker` (and `-appimage`, `make-arm-docker`) builds it
  inside the Debian 11 image every time, with `--release`: no AV1 reading,
  no package. The 2.31 glibc baseline check (as for better-sqlite3) finds no
  glibc symbols in it, as it's static. The image has the tools (nasm, pkg-config, cmake, meson, ninja).
  Under QEMU (arm64 from an x64 host) the build takes much longer.
- `electron:make-*` (`run-electron-package.mjs`) builds each folder the
  package carries (`ffmpegTargetsFor`: the platform's, both processors' for
  a universal macOS app) when it's missing or was built by another version
  of the script, where this machine can (`canBuildHere`: Linux and macOS
  their own processor's, Linux also Windows'). Where it can't, packaging
  stops and says how to get it: from the ffmpeg workflow (below), or
  - Windows: on Linux with the mingw-w64 cross compilers and their zlib
    (Debian/Ubuntu: `mingw-w64`, `libz-mingw-w64-dev`),
    `npm run build:ffmpeg -- --target win-x64 --release`, then copy
    `electron/resources/ffmpeg/win-x64` to the Windows machine;
  - macOS universal: build the other processor's on a Mac of that kind
    (`npm run build:ffmpeg -- --release`) and copy its folder.
- `QORTAL_SKIP_FFMPEG=1` packages without it: that Hub shows no Video
  publisher, nothing else changes. Packaging stops while a folder it would
  carry is still in `resources/ffmpeg` (electron-builder would copy it in
  unchecked).
- A folder is current only when this version of the script built it, with
  both programs and every part (SVT-AV1, Opus, dav1d; `isFolderCurrent`):
  one built without `--release` and without meson, so without AV1
  reading, is built again.
- macOS builds target macOS 11 (`MACOSX_DEPLOYMENT_TARGET`), so a build
  made on a newer Mac still starts on older ones.
- Built and tested so far: linux-x64 here (statically, and in test
  builds), and all five folders by the ffmpeg workflow (below) on
  2026-12-08, each tested on its own system. Not tried yet: the Docker
  builds, and a Windows or macOS release packaged with them.
- The licences: nothing GPL-only is built in (no `--enable-gpl`), so the
  two programs are LGPL-2.1-or-later; SVT-AV1 is BSD-3-Clause-Clear with
  the AOMedia patent licence, libopus BSD-3-Clause, dav1d BSD-2-Clause. On
  Linux, glibc (LGPL-2.1-or-later), zlib (zlib licence) and libgcc (GPL-3.0
  with the GCC Runtime Library Exception) are linked in too; building again
  with the script links other versions of them. The LGPL asks for that
  glibc's own source with the programs: NOTICE.txt names the package
  (`apt-get source glibc=<version>` on Debian/Ubuntu), and a release can
  attach it with the other archives. Hub
  runs them as separate programs. Their source is the pinned archives (URLs and SHA-256 in
  BUILD_INFO.json and NOTICE.txt) plus this script; a release can attach
  those archives (kept in the build folder's `src/`) to be sure they stay
  available.

#### The ffmpeg workflow (Windows and macOS releases)

`.github/workflows/ffmpeg.yml`, "ffmpeg for releases", builds every folder
on GitHub's machines and tests each on its own system. It runs only when
started: Actions → ffmpeg for releases → Run workflow, on the branch or tag
the release is made from.

- Builds: win-x64 (cross-built on Ubuntu 24.04 with mingw-w64),
  darwin-arm64 (macOS 15 on Apple silicon), darwin-x64 (macOS 15 on Intel:
  GitHub says it drops Intel Macs once that image retires, in fall 2027),
  linux-x64 and linux-arm64 (Ubuntu 24.04). Each run also checks that the programs need
  nothing a user's system lacks: on Windows only Windows' own DLLs (no
  MinGW runtime DLL), on macOS only macOS's own libraries (none from
  Homebrew).
- Tests, each folder on its own system (Windows Server 2025, both Macs,
  Linux on x64 and arm64): ffmpeg and ffprobe start (on Windows with only
  Windows' own folders on PATH) and have the SVT-AV1 and Opus writers, then
  `electron/src/video-tool.integration.test.ts` runs the video tool on
  them: probe, plan, convert to AV1 and Opus, check the MP4s. On the Macs
  they're signed first as the release signs them (ad hoc here, with the
  hardened runtime and the release's entitlements). The linux-x64 test
  makes the clips with Ubuntu's ffmpeg and saves them
  (`QORTAL_VIDEO_TEST_SAVE_CLIPS`); the others read them
  (`QORTAL_VIDEO_TEST_CLIPS`): Homebrew no longer has a ready-built ffmpeg
  for Intel Macs, and Windows has none. The test's time limits are four
  times as long there (`QORTAL_VIDEO_TEST_TIME_SCALE`): those machines have
  3 or 4 cores.
- GitHub is sometimes short of Apple silicon Macs, and says so on the
  job: a darwin-arm64 job that waited about 15 minutes for one ends
  cancelled ("not acquired"). Once the run has ended, re-run it (Re-run
  jobs → Re-run failed jobs): the folders already built are kept, and the
  tests run again with the new one.
- Each folder is an artifact, `ffmpeg-<target>`. It fits a checkout whose
  `build-ffmpeg.mjs` is the run's (`recipe`); packaging builds again, or
  refuses, a folder made by another version.
- Unzip each artifact into an empty folder: delete
  `electron/resources/ffmpeg/<target>` first if it's there (one built by
  another version of the script is what packaging turns down). Neither
  `Expand-Archive` nor `gh run download` overwrites a file that's there.
- Windows: unzip `ffmpeg-win-x64` into `electron\resources\ffmpeg\win-x64`
  (PowerShell, from the repository:
  `Expand-Archive ffmpeg-win-x64.zip electron\resources\ffmpeg\win-x64`),
  then, in `electron`, `npm run electron:make-win`.
- macOS: `electron:make-mac` (run in `electron`) packages the Mac's own
  processor and builds its folder (it needs cmake, meson and ninja:
  `brew install cmake meson ninja`), unless that processor's artifact is
  unzipped there first. `electron:make-mac-universal` needs both:
  `ffmpeg-darwin-arm64` into `electron/resources/ffmpeg/darwin-arm64` and
  `ffmpeg-darwin-x64` into `electron/resources/ffmpeg/darwin-x64` (or one
  of them built on the Mac). A zip saved by a browser marks what it holds
  as downloaded; `xattr -cr electron/resources/ffmpeg` clears that, so
  they also run from the checkout (`electron:start`).
- From a terminal, one artifact at a time (so its files land in that
  folder):
  `gh run download <run id> -n ffmpeg-<target> -D electron/resources/ffmpeg/<target>`.
- Artifact zips keep no file modes: packaging gives ffmpeg and ffprobe
  their executable bit back (`makeProgramsRunnable`). To run them from the
  checkout (`electron:start`) on macOS or Linux,
  `chmod +x electron/resources/ffmpeg/*/ffmpeg electron/resources/ffmpeg/*/ffprobe`
  first.
- electron-builder signs them with the app as notarization asks (every
  program in it, with the hardened runtime, a timestamp and
  `entitlementsInherit`), and a universal app keeps both folders as they
  are (`x64ArchFiles`). The workflow runs them signed that way, ad hoc; a
  notarized release with them hasn't been made yet. On Windows, with a
  signing certificate set, electron-builder signs each `.exe` it copies
  into `resources`: these two like Reticulum's.

### Sources

`videoTool.addFiles(files, relativePaths?)`: preload maps each `File` to its path with
`webUtils.getPathForFile` (files without a path are skipped) and main keeps
`{ id → path, name, size, relativePath }` per webContents (cleared when that
page navigates or dies, like `main-window-files.ts`). The renderer never sees
or sends a path. `kind` comes from the extension: video
(`mp4 m4v mov qt 3gp 3g2 mkv webm avi wmv asf flv f4v ts m2ts mts mpg mpeg vob
ogv mxf dv divx xvid`), subtitle (`srt vtt ass ssa sub sup`), else other.
Folder picks (`<input webkitdirectory>`) pass `webkitRelativePath` as
`relativePath`. A file from a dropped folder has none, so the window passes
where it sat (its drop entry's `fullPath`, `Show/Season 1/E01.mkv`) in
`relativePaths`, which wins.

### Probe

`ffprobe -v error -print_format json -show_format -show_streams` →
`VideoProbe` (pure `summarizeProbe(json, source)`):

- video: the first stream that isn't `attached_pic` (cover art); `bitDepth`
  from `bits_per_raw_sample` or the pixel format; `hdr` when
  `color_transfer` is `smpte2084` or `arib-std-b67`; `interlaced` when
  `field_order` is not `progressive`/unknown; `rotation` from the display
  matrix side data; display size applies the sample aspect ratio and rotation.
- `fps` from `avg_frame_rate` (else `r_frame_rate`).
- subtitles: `kind: 'picture'` for `hdmv_pgs_subtitle`, `dvd_subtitle`,
  `dvb_subtitle`, `xsub`; everything else text.
- languages: ISO 639-2 tags as given (the renderer maps them).
- `playableAsIs`: video `h264` with `yuv420p`/`yuvj420p` 8-bit, or `av1`
  4:2:0 at 8 or 10 bits, and the main audio stream `aac` or `opus` (or no
  audio).
- `no-video` error when there is no video stream; `probe-failed` when ffprobe
  fails.

### Qualities and the plan

Pure `planVideoJob(probe, spec)` → ffmpeg argument lists (never a shell
line). Each quality is a box the picture must fit in, **in the video's own
orientation** (a portrait video's 720p box is 720×1280), never enlarged:

| Quality | Box       | Cap (maxrate) | Floor | Audio     |
| ------- | --------- | ------------- | ----- | --------- |
| 1080    | 1920×1080 | 3000 kb/s     | 1200  | Opus 128k |
| 720     | 1280×720  | 1680          | 660   | Opus 96k  |
| 540     | 960×540   | 1080          | 420   | Opus 96k  |
| 480     | 854×480   | 840           | 330   | Opus 96k  |
| 360     | 640×360   | 480           | 180   | Opus 64k  |

The caps and floors are the x264 steps the publisher had before (5000–800
kb/s) at 0.6 × the bitrate, from the measurements under "AV1" below. The
sound is Opus at 32 kb/s less than the AAC it replaced (160/128/96), which
sounds as good or better. A video smaller than the box keeps its own size
(one between two boxes, 1366×768, at the larger one) and gets the settings
of the smallest box that holds it.

- **The CRF**: every size encodes at CRF 28 (`VIDEO_CRF_DEFAULT`) under its
  caps: on the 2-minute film scene below, CRF 28 came out at 674 kb/s and
  39.92 dB XPSNR against CRF 31's 584 and 39.67 (2026-11-29).
- **The user's own CRF** (`spec.crf`, 22–35, the window's Advanced): the
  picture is encoded at it (an AV1 one too, which is otherwise copied),
  held only under the limit and the original's size: no cap of its size
  or its source. Under those caps a CRF of 25 came out at 774 kb/s on that
  scene, 1,516 without them: the caps decided the size more than the CRF
  did. Nothing else changes: the floors still step a video too long for
  the limit down.
- Common output settings: `-c:v libsvtav1 -preset 8 -pix_fmt yuv420p`,
  frame rate kept up to 60 (30 for 540/480/360; a rate up to 5 % over
  counts as at the cap, as a phone's 30.2 does) with `-fps_mode`
  passthrough when below the cap, on a fine clock (`-enc_time_base:v
1:90000`: on the frame rate's own clock, a film's millisecond timestamps
  landed two frames on one tick and played back jerkily: one film had 419
  of its first 1,439 frames so; 0 with it), CRF capped with `-maxrate`,
  `bufsize = 2 × maxrate`, `-svtav1-params mbr-overshoot-pct=10` (see
  "Budget"); `-c:a libopus -ac 2 -ar 48000`;
  `-map_metadata -1 -map_chapters -1`; `-movflags +faststart`; scale with
  `scale=w:h:force_original_aspect_ratio=decrease:force_divisible_by=2,setsar=1`
  (non-square pixels made square first).
- Interlaced: `bwdif` first. HDR: no tone-mapping in this build (zimg not
  included yet); the probe flags it so the window can say colours may look
  flat.
- Burn-in (`burnSubtitleIndex`): `overlay` for picture subtitles; text burn-in
  is not supported (no libass): picture only.
- **The source's own bitrate** (`sourceVideoKbps`): its stream's figure, but
  never more than the file holds (`size × 8 / duration` less the sound's
  known bitrates). A Matroska `BPS` tag can be left over from before a
  re-encode: a 1.5 GB film of 1 h 43 min said 5.98 Mb/s, where the
  file holds 1.62. Without a figure, the file's share is used. The copy path,
  `keep`'s estimate and the cap below all use it.
- **Never more bits than the source had**: a re-encode's cap is the quality's
  maxrate, but at most the source's bitrate in H.264's worth (× 1.5 for HEVC,
  × 1.4 for VP9, × 1.8 for AV1, × 1 for H.264 and older codecs) times AV1's
  0.6, and never under 200 kb/s. A smaller picture gains no detail from more
  bits, only size: the film above came out of 720p at 2.06 GB (x264 at
  2.5 Mb/s of video), from a 1.5 GB file; capped, it plans at most 0.84 GB.
  A long video that fits at its own bitrate is no longer refused as too
  long.
- **Never bigger than the original**: the cap is also at most what keeps the
  file within the original's size, the MP4's own bytes counted
  (`(size − 256 KiB) / 1.015 × 8 / duration − audio`). An HEVC film of
  1.6 GB was offered 2 GB at 1080p and 720p (H.264's 1.5× of HEVC's
  bitrate); now every estimate is at most 1.6 GB. Copies (`keep`, a copied
  picture) keep the original's own picture bits. The cap binds only on a
  hard picture (grain, noise), and the encoder could overshoot it: a
  2-minute noisy HEVC clip of 50.2 MB came out 56.5 MB in AV1 at SVT-AV1's
  own overshoot allowance. An encode that comes out bigger than its
  original runs again once, its cap scaled to land under 90 % of the
  original (`retryUnderOriginalKbps`; the plan keeps its cap as
  `maxrateKbps`).
- **Budget**: `budget = floor(sizeLimitBytes × 0.98)`. `cap_total = (maxrate +
audio) × duration / 8`. If `cap_total ≤ budget`: CRF with the cap. Else
  the cap drops to `budget × 8 / duration − audio`; if that is below the
  floor → `too-long-for-limit` (before encoding), else CRF with that cap
  (`capFit`). The floor is the size's, or the source's own cap when that's
  lower (what the default CRF's caps give it anyway), so the user's own
  CRF fits every video the default does. ffmpeg's SVT-AV1 wrapper has no two-pass. A copied sound
  bigger than its conversion would take those bits from a picture fitted
  this way, so then it's converted (AAC at 192 kb/s beside a 2-hour 1080p
  film on 500 MiB left the picture under 540p's floor).
- **The cap holds**: SVT-AV1's capped CRF may go over its cap by
  `mbr-overshoot-pct` before it reins in, 50 % by default. Measured with
  the bundled ffmpeg (share of the cap's size):

  | Allowance    | Busy 10 s clip, 392k | Same, 300k | Film scene, 400k | Same, 250k |
  | ------------ | -------------------- | ---------- | ---------------- | ---------- |
  | 50 (default) | 117 %                | 128 %      | 77 %             | 95 %       |
  | 25           | 107 %                | 109 %      | 71 %             | 90 %       |
  | **10**       | 94 %                 | 98 %       | 66 %             | 79 %       |
  | 0            | 86 %                 | 91 %       | 62 %             | 75 %       |

  At 10 the cap holds on the hardest picture, where 50 broke the window's
  "at most" (a 3-minute busy clip: 11.67 MB against 11.22) and a limit the
  cap fitted (641 kB for 615 kB); a picture that wants more than its cap
  gives up a little more than at 50. Over the limit anyway, any encode
  runs again, once, its cap scaled to land under 90 % of the limit
  (`retryUnderLimitKbps`, `withVideoCap`): even within its cap a hard
  picture lands closer to a lower one, so 96 % could still land over.
  One-pass VBR (`-b:v`) was no better (80 % of the scene's target, about
  twice it on a short busy clip). With the 2 GB and 500 MiB limits a fit
  only happens from about 22 minutes on.

- **Estimate** (`estimateBytes`, the window's "at most"): the streams' bytes
  plus the MP4's own (`withMuxOverhead`: + 1.5 % + 256 KiB), so it is an
  upper bound (a 2-minute 1080p encode estimated at 73.8 MB without it came
  out 74.1 MB). The budget checks above still compare the streams alone with
  98 % of the limit; the window caps what it shows at the limit.
- `keep`: `-c copy` of the video and the chosen audio, same metadata/
  faststart flags; refused unless `playableAsIs` and it fits.
  `playableAsIs` is H.264 8-bit 4:2:0, or AV1 4:2:0 at 8 or 10 bits (it
  plays wherever AV1 plays: Chromium, Hub and GO's WebView included,
  Firefox, Safari on Apple devices that decode AV1), with AAC, Opus or
  no sound. The plan names the kept picture's own codec (`codec: 'av1'` for an
  AV1 file).
- AV1 video that fits the chosen box (no scaling needed, 8- or 10-bit 4:2:0,
  under the step's cap × 1.25), or H.264 (8-bit 4:2:0) for Original
  quality: video `-c:v copy`, only the audio encoded unless it is AAC or
  Opus (stereo at most) within twice the planned Opus rate (AAC takes about
  a third more for the same sound, so AAC keeps the copies it had at 1.5 ×
  its own rates). Beside an encoded picture the same, unless the picture
  is fitted to the limit (see "Budget"). H.264 at a step is encoded to AV1:
  smaller.
- One audio stream: `audioIndex` or the default-flagged or the first.
- Subtitles: after the video, never in its run, so a track ffmpeg can't
  convert leaves the video fine. The chosen text streams go in one run of
  their own (`-map 0:<index> -c:s webvtt subtitles/<n>.vtt` each, the file
  read once); if it fails, each runs alone and only the ones that fail are
  left out (`failedSubtitles`, reason `failed`). If it ran out of time (a
  file too slow to read), all of them are left out without running each
  alone. Text streams are the codecs
  this build decodes (`TEXT_SUBTITLE_CODECS` in `video-tool-probe.ts`);
  others (teletext, Blu-ray text, broadcast captions) are `unsupported` and
  can't be ticked. An external file goes through its own small ffmpeg run
  (decoded to UTF-8 first: a file that isn't UTF-8 is read in its track
  language's usual older encoding, e.g. Windows-1251 for Russian, else
  Windows-1252) to `.vtt`; a MicroDVD `.sub` without its own
  `{1}{1}<fps>` line is timed at the video's frame rate (`-subfps`), and a
  binary VobSub `.sub` is reported as pictures. Cap 2 MiB each
  (Q-Tube's/Subscreen's limit); bigger ones fail that track only.
- After encoding, `output-too-big` if the result exceeds `sizeLimitBytes`.

### AV1 (SVT-AV1 preset 8)

Every conversion is AV1; the window has no format to choose (until
2026-11-29 it offered H.264 too, and picked it on a PC with fewer than 8
logical processors). Measured on a 2-minute scene of a 1620×1080 HEVC film
with ffmpeg 8.0.1 and SVT-AV1 2.3.0, against x264 medium (which the
publisher used before):

On 16 threads (Ubuntu's ffmpeg, 2026-11-16):

| Encoder                  | Time | Bitrate   | XPSNR (Y) | SSIM   |
| ------------------------ | ---- | --------- | --------- | ------ |
| x264 medium CRF 22       | 24 s | 1546 kb/s | 40.29     | 0.9923 |
| x264 medium CRF 18       | 30 s | 3009 kb/s | 42.09     | 0.9946 |
| SVT-AV1 preset 10 CRF 30 | 13 s | 930 kb/s  | 39.15     | 0.9918 |
| SVT-AV1 preset 8 CRF 30  | 24 s | 960 kb/s  | 39.99     | 0.9935 |
| SVT-AV1 preset 8 CRF 36  | 24 s | 581 kb/s  | 39.20     | 0.9924 |
| SVT-AV1 preset 6 CRF 36  | 45 s | 568 kb/s  | 39.43     | 0.9929 |
| SVT-AV1 p8 CRF 36 10-bit | 31 s | 572 kb/s  | 39.75     | 0.9914 |

On 4 threads (two 3.5 GHz cores and their second threads, the bundled
ffmpeg, SVT-AV1 at the parallelism it picks on a 4-core PC, 2026-11-29):

| Encoder                  | Time   | Bitrate   | Peak RAM | XPSNR (Y) | SSIM   |
| ------------------------ | ------ | --------- | -------- | --------- | ------ |
| x264 medium CRF 22       | 55.0 s | 1607 kb/s | 563 MB   | 40.42     | 0.9921 |
| SVT-AV1 preset 8 CRF 31  | 47.7 s | 614 kb/s  | 962 MB   | 39.72     | 0.9926 |
| the same, AVX2 only      | 49.7 s | 662 kb/s  |          |           |        |
| the same, SSE4.1 only    | 85.7 s | 660 kb/s  |          |           |        |
| SVT-AV1 preset 10 CRF 31 | 25.5 s | 560 kb/s  | 679 MB   | 38.86     | 0.9906 |
| SVT-AV1 preset 12 CRF 31 | 18.7 s | 581 kb/s  | 665 MB   | 38.33     | 0.9900 |

Preset 8 takes x264 medium's time or less (on a PC from before 2013,
without AVX2, about 1.6 times it) and lands 35–60 % smaller at the same
look (XPSNR and SSIM disagree on how much); presets 10 and 12 are faster
but visibly worse, preset 6 twice as slow for little; 10-bit costs 29 %
more time for a mixed result, so 8-bit. So one preset on every PC.

- Copies: an AV1 picture (8- or 10-bit 4:2:0) is copied (not at the
  user's own CRF); H.264 is re-encoded to AV1 (smaller), or kept by Keep as
  is.
- AV1 plays in Hub, Chrome, Firefox, Edge and Android; not in Safari on
  Apple devices without AV1 hardware (before the iPhone 15 Pro and M3
  Macs). Opus plays wherever AV1 does here. Save to this PC says where a
  converted (AV1) video plays: a saved file goes beyond the Q-Apps.
- The card's Converted line names the format (`output.codec`: AV1, or
  H.264 for a picture kept as it was).

### Jobs

- One encode at a time; others `queued`. Job folder:
  `<userData>/video-publisher-jobs/<jobId>/` (not the OS temp dir, which can
  be a small tmpfs). Stale folders are removed at startup and on
  `releaseJob`. Free space is checked before starting (estimate × 1.1 +
  64 MiB) → `disk-full`; a disk that fills up during the encode (ENOSPC) is
  `disk-full` too.
- On quit, `shutdown()` cancels the queued jobs, kills the running ones and
  starts nothing more. A job its page releases before it ends (stopped and
  removed at once) says `cancelled` first, so the window's run goes on.
- Pause (`pauseJob` / `resumeJob`): the job's ffmpeg gets SIGSTOP and
  SIGCONT, so the PC's power comes back at once and the encode goes on
  from where it stood. A short step with a timeout (subtitles, frames)
  isn't stopped: it finishes, and a paused job starts no new process until
  it's resumed (`run` waits). The state says `paused` (no ETA meanwhile).
  ffmpeg's own `speed` counts the paused minutes, so after a pause the ETA
  comes from the media written over the time it really ran (`pausedMs`).
  Cancel kills a paused job too (SIGKILL ends a stopped process). Windows
  has no such signals: `status().canPause` is false there and `pauseJob`
  says `not-supported`.
- `remakeSubtitles(jobId, subtitles)`: a finished job's subtitles written
  again as the list now says (added during the conversion, taken out,
  another language or label), the picture untouched. New names each time
  (`g<n>s<index>`: a preview may be reading the old files, which go once
  the new ones are listed); a source already written (same stream, or same
  file and encoding) is copied, not converted again, so a language change
  doesn't read a big video through again. One list at a time per job.
- `-progress pipe:1 -nostats` parsed into percent (`out_time_us /
duration`), `speed` and ETA. Events go to the renderer that started the
  job (`videoTool:jobEvent`).
- ffmpeg runs at low priority (`os.setPriority(pid, 10)`, below-normal on
  Windows), `windowsHide`. Cancel kills it and deletes partial files.
- Binary: `process.resourcesPath/ffmpeg/<platform>-<arch>/` when packaged,
  `electron/resources/ffmpeg/<platform>-<arch>/` in development
  (`QORTAL_HUB_FFMPEG_DIR` overrides). Missing → `status()` says
  `missing-binary` (and the page never gets the bridge). So does an ffmpeg
  without both writers, libsvtav1 and libopus (an older build left in
  place), from `ffmpeg -encoders`; a look-up that failed is asked again
  next time, not kept.

### Sound saved from a Q-App's menu

`saveSound({ inputPath, outputPath, title, artist, onStart, onProgress,
signal })` saves a video's sound as M4A for the right-click menu in Q-Apps
("Save the sound…", [docs/qapp-right-click-menu.md](qapp-right-click-menu.md#a-videos-sound)).
Only main calls it, with a video the menu fetched into
`video-publisher-jobs/sound-<id>/` and the path the Save dialog gave; the
renderer has no bridge to it. ffprobe picks the default sound track (else
the first); AAC and Opus are copied (`-c:a copy`), anything else becomes AAC
at 192 kb/s (stereo at most). `onStart` says whether the sound is converted
and whether the video's length is known; `onProgress` comes only then. The
file is written in its own `sound-<id>/` folder, then copied next to the
chosen path as `.qortal-hub-sound-<id>.part` and renamed into place, so a
file being replaced stays until the new one is whole; a failed or cancelled
copy removes the passing file. No room (`ENOSPC`, `EDQUOT`, or ffmpeg's
words for them) ends as `disk-full`. It runs outside the job queue (two at
a time, low priority), so a conversion the publisher is running goes on.
`canSaveSound()` reads `ffmpeg -encoders` and `-muxers` for the AAC encoder
and the MP4 muxer; a look-up that failed isn't kept. Cancel (the signal)
and quitting kill its ffmpeg or ffprobe, and the save ends once that has
exited, as the publisher's jobs do, so the files it had open can go (Windows
can't remove an open file). A save still waiting for its turn ends at once.
`build-ffmpeg.mjs` is unchanged: it already builds both.

### Frames

`frames(target, { count | times, width })`: `-ss <t> -i <file> -frames:v 1
-vf scale=<width>:-2 -c:v mjpeg -q:v 3 -f image2pipe pipe:1` per frame, as
`data:image/jpeg;base64,…`. Default times: evenly inside the video avoiding
the first/last 3 %. The renderer turns them into WebP.

### Chunk upload

`uploadChunk({ jobId, file, start, end, index, endpoint })`: main checks the
job and file exist, `0 ≤ start < end ≤ size`, `end − start ≤ 5 MiB`, and that
`endpoint` is `http(s)://…/arbitrary/<SERVICE>/<name>[/<identifier>]/chunk`
(query allowed; a node reached under a path of its own, such as
`https://host/qortal`, keeps that path before `/arbitrary`) on an origin the main window's CSP connects to (localhost
and the node addresses Hub knows, `isAllowedNodeEndpoint`), reads that range and POSTs `multipart/form-data` with fields
`chunk` (the bytes, filename = the output's name) and `index`, through
`net.fetch` (Chromium's network stack, so Hub's certificate rules apply).
The node's answer is read to the end, never cancelled: a cancelled
`net.fetch` answer keeps its `ClientRequest` alive in main, and with it both
copies of the chunk (measured in a bare Electron: 1 GB of 5 MiB chunks left
3 GB that garbage collection couldn't free; read instead, 36 MB). A 2 GB
video once took the main process to 6 GB that way.
Returns `{ ok: false, status }` on an HTTP error; status 0 for a network
failure. The renderer wraps the output in a `QAppFileReference`
(`src/qortal/qapp-file-reference.ts`) whose `upload()` calls this and throws
`QAppFileUploadError(status)` on failure, so `publishData` uploads it with its
existing chunk loop and retry rules, without the bytes entering the renderer.
When main turns the request down itself (`[video-tool:<code>]`, such as
`job-missing`), it throws an answer that isn't retried, and the runner reports
`publish-failed` rather than a network failure.

### A node on this PC reads the file itself

`buildOnNode({ jobId, file, endpoint, filename })`: when the node runs on
this PC (`localhost`, `127.x.x.x` or `[::1]`), it builds the transaction
from the converted file itself, through Core's publish-from-path route:
`POST /arbitrary/<SERVICE>/<name>[/<identifier>]` with the file's path as
the body (`text/plain`), which answers the unsigned transaction (Base58).
Nothing is uploaded, and Core makes none of an upload's copies. An upload
saves its chunks in Core's `uploads-temp` folder, then `finalize` joins
them into one file in the system's temporary folder (Java's
`java.io.tmpdir`, `/tmp`). Some Linux systems keep `/tmp` in memory with a
per-user quota, so a big video could fail there ("Disk quota exceeded"), or
fill memory. Core's own space check (`/arbitrary/check/tmp`) measures
`uploads-temp`'s disk, not `/tmp`, so it doesn't catch it. From the path,
Core works only in its data folder (`<data>/_temp/writer/…`, on disk) and
never moves or changes the file (Core 6.1.9's `ArbitraryResource.upload`
and `ArbitraryDataWriter`).

Core names the published file after the file it reads (as it names a
joined upload after `filename`), so main gives the node a hard link in a
`node-*` folder inside the job's folder, named after the last part of
`filename` (else the output's own name; on Windows `<>:"|?*` become `_`).
The link goes once the node has answered. Main checks the job, the file
and the endpoint as for a chunk (the route itself, not `…/chunk`,
`/base64`, `/string`, `/zip` or `/finalize`, which would take the body as
the data), and reads the node's answer to the end. It returns
`{ ok: false, status, reason }` for a node elsewhere (`not-local`, nothing
asked), no link (`link`), a refusal (`refused`), an answer that isn't a
transaction (`answer`) or no answer (`network`).

`publishData` asks first for a file that offers `buildOnNode`
(`src/qdn/publish/nodeBuildable.ts`) and isn't encrypted, after the space
check, then signs what the node built. Null, or anything but a missing API
key (401/403 stops as an upload would), and it uploads the file in chunks
as before: a node in Docker, or one running as another user, can't read
Hub's files. Everything before the signature, so a fallback costs nothing.
The card says "Your node is preparing the video" with a moving bar while
it waits (`PublishProgress.onNode`, from `createJobFileReference`'s
`onNodeBuild`).

### Preview scheme

`hub-video://job/<jobId>/video.mp4` (and `subtitles/<id>.vtt`), registered as
privileged (`standard`, `secure`, `stream`, `supportFetchAPI`) in the same
`protocol.registerSchemesAsPrivileged` call as Hub's other schemes; served
from the job folder with Range support; only for existing jobs; added to the
main window's CSP `media-src` if the CSP restricts it.

## Publishing (`src/lib/videoPublisher/`)

Everything here is pure apart from the step runner. All publishes go through
Hub's own `publishOnQDN` (`src/encryption/encryption.ts`), extended with
`filename` and an optional `onProgress(done, total)` (chunk progress from
`publishData`). Publish starts converting at once, without asking. Right
before each video goes up, Hub's own approval (the one Q-Apps get, through
`getUserPermission`: "Do you give this application permission to publish to
QDN?", the resources with service, name, identifier and file name, and the
fee) asks for what's left of it (`publishApproval.ts`,
`VideoPublisherController.askApproval`). The request is marked as Hub's own
Q-App requests are (`isFromExtension: true`): App's message handler opens its
window only for those, and an unmarked one times out unanswered
(`publishApproval.window.test.tsx` goes through the real route). It goes
with `HUB_REQUEST` as its app, so the window names no app (as for Minting or
the Torq composer), never "Unknown Q-App". With "Preview each converted video
first" it comes after Publish it; without, as soon as the video is
converted. A series' playlist asks the same way. Declined, or not answered
within the minute Hub waits (as for a Q-App): "Not published"
(`approval-declined`), the converted file kept, and Retry asks again. A fee
the node doesn't give: `fee-unknown`, nothing asked or sent. Before asking,
the balance must cover the whole fee, less what the account's transactions
not confirmed yet take: their fees and the QORT they pay (payments, QORT
transfers, name purchases, AT deployments; `checkPublishBalance` with its
public key). The node checks each new transaction against the confirmed
balance alone, so it would take them all and never confirm the last ones
(the listing). Short: `balance`, nothing asked or sent, and the run stops.
A node that can't list them: `fee-unknown`, never "nothing pending".
Without the public key they can't be asked for, so only the confirmed
balance is compared; the window passes the signed-in account's key.

### Order and safety

Per video: the VIDEO (or FILE) first, then its subtitles, then the listing
(metadata DOCUMENT, playlist, Torq post) last, and only if everything it
points at went through (`dependsOn`; a Q-Tube-format listing depends on its
VIDEO and its subtitles, which it lists; a Q-Share share names every file,
so it depends on all of them, and its thumbnail waits for the shared
file). A failed upload never leaves a
listing that can't play. Before each publish the runner can wait while the
account has many unconfirmed transactions (`waitForPublishSlot`, Subscreen's
rule: at most `25 − batch`, counted by the account's public key, which is
what Core's `creator` parameter takes; all of them are read, since Core
lists them oldest first and a day of chat messages would fill a page). It
retries a step twice on network errors and busy answers (5xx, 408, 429,
also to the balance, fee and name look-ups before anything goes up; then
it skips what depends on it and goes on), and stops the whole run
on a refusal or an unknown error, since the next publish would most likely
fail the same way and each try can cost a fee. A retry passes the keys that
went through as `completed`. A cancel stops an upload between chunks and
always before the transaction is signed (`publishData`'s `signal`), so
nothing is paid for after it. When the node's answer to a publish is lost,
`publishData` asks the node for the transaction by its signature before
calling it failed, so a retry doesn't pay twice. Core's answer for a
transaction it couldn't take its blockchain lock for within its minute
(400, `NO_BLOCKCHAIN_LOCK`) is busy, not a refusal: the same signed
transaction is sent again (`nodeAnswer.ts`, for every publish in Hub).

#### The library (`src/lib/videoPublisher/`)

Each builder returns ordered `PublishStep`s (one resource, one fee each) and
a `PublishedRecord` (link, the Hub tab to open, every resource) to keep with
the results; `buildRemovalSteps(record)` turns that into the removal.
Errors are `VideoPublishError` with a `code`, never English text. Real
records the formats are checked against are in
`src/lib/videoPublisher/__fixtures__/real-records.json`.

`publishData` (`src/qdn/publish/publish.ts`) takes an optional
`onProgress(chunksDone, totalChunks)`, and now rethrows an `Error` as it is
(a `NodeAnswerError` keeps its status, so a refusal can be told from a
network failure; the message is unchanged). `publishOnQDN` passes
`filename` and `onProgress` through.

The converted file goes to `publishData` as a `QAppFileReference`
(`createJobFileReference`): `upload()` calls `videoTool.uploadChunk` and
throws `QAppFileUploadError(status)` on the node's answer; status 0 (a
network failure) is thrown as a plain `Error` instead, which publishData's
chunk loop retries (`QAppFileUploadError(0)` would count as a refusal there).
With a bridge that has `buildOnNode`, it's a `JobFileReference`, whose
`buildOnNode` has a node on this PC read the file itself first (see "A node
on this PC reads the file itself").

Images are drawn on a canvas (`createImageBitmap` + `toBlob('image/webp')`)
rather than through `compressImageFile`, which hands back the original
(a JPEG, uncropped) whenever its WebP comes out bigger.

### Q-Tube (deployed Q-Tube, 2026-08-01)

- VIDEO `qtube_vid_<slug>_<id6>` (file), DOCUMENT
  `qtube_vid_<slug>_<id6>_metadata` (`data64`, filename
  `video_metadata.json`). Both: `title` (≤ 50, no `\r\n`), `description`
  `**category:<c>;subcategory:<s>;code:<code5>**` + 150 chars of plain text,
  `tag1: "qtube_vid_"`.
- slug: title without `[^a-zA-Z0-9\s-]`, spaces → `-`, repeats collapsed,
  lowercase, ≤ 30. ids: random alphanumeric (6), code (5). ≤ 64 chars total.
- Metadata JSON (key order):
  `{ title, version: 1, fullDescription, htmlDescription, videoImage,
videoReference: { name, identifier, service: "VIDEO" }, extracts,
commentsId: "qtube_vid__cm_<id>", category, subcategory, code, videoType:
"video/mp4", filename, fileSize, duration }`.
  - `htmlDescription`: paragraphs on blank lines as escaped `<p>…</p>`,
    single newlines `<br />`; `fullDescription`: its plain text,
    whitespace-collapsed, ≤ 150 (Subscreen keeps it whole).
  - `category`/`subcategory` numeric (`""` when no subcategory).
  - `videoImage`: cover, WebP q0.6, ≤ 1200 px wide, data URL (required).
  - `extracts`: 4 WebP (q0.8, ≤ 750 px) data URLs, one from each quarter.
  - `filename`: Subscreen's rule, the title with only `[A-Za-z0-9_]` (accents
    folded first; `-` goes too, as Subscreen's own file names show), ≤ 40,
    `video` when nothing is left, + `.mp4`; the VIDEO resource uses the same
    filename. (Q-Tube itself stores the picked file's own name there; the
    converted file has none worth keeping.)
  - The metadata DOCUMENT must stay under 5 MiB.
- Categories (`Qortal/q-tube` `src/constants/Categories.ts`): 1 Movies,
  2 Series, 3 Music … 29 Privacy, 99 Other; subcategories under 1, 2, 4, 24.
- Link: `qortal://APP/Q-Tube/video/<name>/<metadata identifier>`.
- Removal: publish `RA==` (base64) to the DOCUMENT and the VIDEO, without a
  title or file name (qapp-core's `deleteResource`), the DOCUMENT first.

### Subtitles (Q-Tube, Subscreen and Torq players: qapp-core's records)

- One FILE per track: identifier
  `GYDXhZ-<h14("VIDEO-<name>-<VIDEO identifier>")>-<15 random alnum>-v1`,
  where `hN(s)` = SHA-256 of `s`, base64, `+`→`.`, `/`→`~`, `=` removed, first N
  chars (`GYDXhZ` = h6 of `ENTITY_SUBTITLE`).
- `title`: the ISO 639-1 code (required). `filename`: `<base>.<lang>.vtt`.
- Data (base64 of JSON): `{ subtitleData: <base64 of the .vtt text>, language,
filename, type: "text/vtt" }`. ≤ 2 MiB per file. Published under the same
  name as the video, after the VIDEO, before the metadata.
- Removal: `RA==` to the same identifier.

### Subscreen (1.1.3) — films and series, in Q-Tube's format

- Film: Q-Tube's two resources with `category: 1`, a genre subcategory
  (101–115, and Other as **199**: Subscreen lists Other as 116 but reads 199
  the same way, and Q-Tube only knows 199, so 199 shows in both), plus `year` (optional) and `quality` in the metadata, keys as Subscreen orders
  them. `quality` follows Subscreen's rule (since 2026-11-16): the largest
  16:9 frame (7680×4320 … 640×360) the video fills on either side, 97 %
  allowed, so 1280×536 is 720 and 1920×804 is 1080; 960×540 and 720×576
  are 480 (no 540 or 576 step); under 240 lines, none. Subscreen shows it
  unless its own bitrate guess is 2+ steps away. It used the shorter side
  before, which put widescreen films a step low. The card names the
  original's and the converted file's size by the same rule ("1080p"). Subscreen hides films shorter than 600 s (they still show in Q-Tube):
  the window warns.
- Series: every episode is a Q-Tube video with `category: 2`, the series
  genre (201–215, Other as 299 for the same reason), the series description,
  and `quality`, no `year` (Subscreen gives only films and the playlist one);
  an episode's title is the one given, else `<series> S01E02` (`<series> —
Episode N` without a number, N its place among the run's episodes when the
  run started (`episodePlace`, kept when another is taken off the list, so
  no two get one number), as its card shows it), its cover the series
  poster;
  then one PLAYLIST `qtube_playlist_<slug>_<id6>`, filename
  `playlist.json`, `tag1: "qtube_vid_"`, description
  `**category:2;subcategory:<g>;c:<code1>;c:<code2>;…**` (≤ 10 codes) + 120
  chars, JSON `{ title, version: 1, description, htmlDescription, image,
videos: [{ name, identifier: "<id>_metadata", service: "DOCUMENT", code,
season, episode, episodeKind, episodeTitle, label, order, duration,
quality }], commentsId: "qtube_playlist__cm_<id>", category: 2,
subcategory, year }`. Episodes come from the file names (`S01E02`, `1x02`,
  `Season 1/Episode 2`, `E02`, a leading number), editable.
- Exact shapes: Subscreen's bundle (pretty copies) in the research folder,
  `PublishPage-*.js` around lines 1834–1974 and `UserAvatar-*.js`.

### Subscreen's cast & crew

A Subscreen film's fields and a series' form have "Cast & crew"
(`CreditsEditor.tsx`): one field per role in Subscreen's order (Directors,
Cast with an optional character, Writers, Producers, Music, Cinematography,
Editing). Enter or + adds a chip and × removes it; a person once per role,
200 names, 80 characters each. It is kept as `credits` in the film's
`fields` and in `settings.series` (fixed at Publish).

People aren't keys in the metadata or playlist, because Subscreen's readers
drop unknown keys (`subscreenCredits.ts`, checked against Subscreen 1.1.3
and real records):

- **Credits:** `subscreen_credits_<pn>`, where `pn` is Subscreen's two
  FNV-1a-style 32-bit hashes over the UTF-16 units of
  `<service>:<name>:<identifier>`. The title is a film's metadata DOCUMENT
  or a series' PLAYLIST, never an episode. JSON `{ titleRef, people:
[{ personRef, role, displayName, character? (actors), at }], version: 2 }`,
  every entry with one `at`. Title `Credits <identifier>` (50), no tag,
  `credits.json`. The description is the names in lower case, newest first,
  as many as fit in 240 bytes; Subscreen's person pages search it.
- **A person:** `subscreen_person_<slug ≤ 20>_<5 random>` (a slug reading
  "profile…" gets `p-`; none gives `person`), `{ displayName }`, title and
  description the name, `person.json`. It is shared by every title that
  names them. Before publishing a new one, Hub looks the name up as
  Subscreen's form does (`subscreenPeople.ts`) and points at the newest
  match from any publisher. A person published this session is reused too.
  A failed lookup makes a new person, as in Subscreen.

The title's resources go first, then each new person, then the credits;
people and credits wait for the title's listing. A film's go in its own plan
and approval, with the lookups before the approval. A series' go with its
playlist, planned once, so a retry sends the same people. No names, no
credits DOCUMENT. The credits are in the record (`kind: 'credits'`) and
removed first; a person never is. A series whose playlist went up without its
credits is failed with its record (partly on the list), and Retry sends the
rest. Once a Remove has started, Retry doesn't. A Cancel while the people are
looked up, or while the approval is open, leaves it cancelled (nothing went
up), with its file kept for Retry.

### Torq (2026-11-14)

- A post with a video: VIDEO + metadata in Q-Tube's format (Torq: id of 8,
  title ≤ 100 in its dialog, category required, no description: one typed
  for another app isn't sent), then the post DOCUMENT with
  the identifier Hub's composer builds (`buildQuitterPostIdentifier`), JSON
  `{ text, timestamp, name, videos: [{ identifier: "<id>_metadata", service:
"DOCUMENT", name, mimeType: "video/mp4", source: "upload", display: "card"
}] }`, with the mention/hashtag description from `torqPublish.ts` /
  `quitterPublish.ts`. The post stays under 5 MiB.
- A video already on Q-Tube: post only, `videos: [{ name, identifier:
"<id>_metadata", service: "DOCUMENT", display: "card" }]`, and its Q-Tube
  link appended to the text for Quitter readers (Torq adds an attached
  link's source URL the same way).
- Removal: the post first, then (for an uploaded video) its metadata and
  VIDEO, all `RA==`, as Torq's delete does; a linked video is left alone.

### Q-Share (2.1.0)

- FILE `qshare_file_<slug>_<id6>` (title ≤ 50, description
  `**cat:4;sub:<4xx>**` + 150, `tag1: "qshare_file_"`, the file name),
  optional THUMBNAIL `qshare_thumb_<slug>_<id6>` (`thumbnail.webp`, ≤ 640 px,
  ≤ 200 KB), DOCUMENT `qshare_file_<slug>_<other id6>_metadata` (`data64`,
  filename `video_metadata.json`): `{ title, version: 1, fullDescription,
htmlDescription, commentsId: "qshare_file__cm_<id>", category: "4",
subcategory: "<4xx>", subcategory2: "", files: [{ filename, identifier,
name, service: "FILE", mimetype, size }], thumbnail: { service:
"THUMBNAIL", name, identifier } }`. Subtitles can go in as extra FILEs in
  `files`.
- Titles: Q-Share's form keeps only `[a-zA-Z0-9\s-_!?()&'",.;:|—~@#$%^*+=<>]`
  (accents are folded first, so "café" stays "cafe").
- Removal: as Q-Share's `buildShareRemoval` (title, description and `tag1`
  `deleted`, files keeping their names, data `RA==`), but the DOCUMENT goes
  first, like every other listing here, so a stopped removal never leaves a
  share whose file is gone.
- Link: `qortal://APP/Q-Share/share/<name>/<metadata identifier>`.

## The window

- Drop files or a folder, or Choose videos / Choose a folder. The buttons
  open the system's dialog through main (`pickFiles`), worded by the window
  ("Add for publishing" / "Add for converting": Chromium's own picker says
  "Upload"); main reads a folder like Chromium's folder picker (relativePath
  "<folder>/<sub>/<file>", sorted by name, no hidden files or links, 6
  levels, 2000 files). The hidden `<input type=file>` / `webkitdirectory`
  stay for an older main. Each file becomes a
  queue item with a 16:9 thumbnail (112×63, 144×81 in a window wider than
  760 px) and the original's line: its file type (from ffprobe's
  `format_name`, the file name telling apart one family: MP4/MOV, MKV/WebM,
  VOB), size, resolution, length and probe summary (sound as "AAC stereo",
  "AC-3 mono", "E-AC-3 5.1"). Once converted, a second line says what it
  became: MP4, its size and resolution, and how much smaller. What was left out shows under the list, named (three at
  most, then "and N more") with why: audio only (a sound file's extension),
  no video named like it (a subtitle file), or not a video. A subtitle file
  goes with the video it's named after, added with it or already queued
  (one in a run was planned without it: left out); named after none, with
  the one video added with it. A suggested series sorts the queue, but an
  order set by hand stays when more files come (the series form's Sort
  sorts again).
- Destination: Q-Tube · Subscreen (Film / TV series) · Torq · Q-Share · Save
  to this PC. It's where the next Publish goes, and stays open during a
  run: published then, videos join it with their own app (a series can't
  join or be joined: its playlist is planned at the start). Each card in a
  run shows its app (`DestinationTag`).
- With two or more ready videos each has a tick; the main button takes the
  ticked ones, the others stay for a later one ("Ticked: N of M"). It says
  what happens now: with "Preview each converted video first", "Convert for
  <app> (N)", "Convert the series (N)" or "Convert (N)" (each video is then
  published or saved from its card); without, "Convert and publish to <app>
  (N)", "Convert and publish the series (N)" or "Convert and save (N)".
  When every one keeps its file (Keep as is), nothing is converted, so it
  says "Prepare for <app> (N)" / "Prepare the series (N)" / "Prepare (N)",
  or "Publish to <app> (N)" / "Publish the series (N)" / "Save (N)".
- A ready video whose file already plays in the apps and fits the limit
  (Keep as is is open for it: `readyAsIs`) says so in green on its card:
  "Ready to publish as it is: AV1 and AAC, under the 2 GB limit. Choose
  “Keep as is” under Advanced to skip converting.", or, kept, "It goes up
  without converting." Not for Save to this PC.
- Quality, in the settings column (`QualitySettings`): by default nothing
  to choose: each video keeps its own size up to 1080p at CRF 28, one too
  long for the limit getting the next size down. **Advanced** (a switch;
  its choices are kept while it's off, but only used while it's on) shows
  Max resolution (a ceiling: the five sizes, greyed when no ticked video
  comes out differently than at the one below, `windowQualityChoices`;
  "Your videos go up to 720p…"), Keep as is when a video can keep its file
  (others then get the largest size), and Picture quality: a CRF slider
  from 22 to 35, named by bands (Best 22–24, Better 25–27, Good 28–30,
  Medium 31–32, Low 33–35) with the CRF in brackets, "Good (CRF 28)".
  The card shows only what its video converts at.
- **Estimates** (Advanced only): each ready video's size and conversion
  time at the slider's CRF, "1080p, about 640 MB, about 25 min to convert",
  and the ticked videos' total under the slider. Main encodes a few short
  pieces of the video as its job would (`estimate()`, `samplePieces`: five
  pieces spread over it, 4 s each at 1080p and longer for smaller pictures
  up to 30 s, the whole video when they'd cover most of it), without sound,
  at the CRFs asked: first the slider's (so each card gets a number soon),
  then 22, 28 and 35, between which the slider reads (`estimateAt`: bytes
  on a log scale, time on a straight line), so moving it asks for nothing
  more. The size is the pieces' bytes per second times the video's length,
  with its sound and the MP4's overhead, never over the plan's upper
  bound; the time is how fast the pieces encoded once the encoder was
  going (not its start, once per piece), times the length. Another size,
  sound or burned-in track is estimated afresh (each kept, so going back is
  instant). An answer that can give no number (a video too long for the
  limit, one whose length isn't known) ends the estimating: the card shows
  its size alone, and there's no total. Estimates run one at a time, at low
  priority like jobs, and never during a run: a job starting stops the one
  going (`cancelled`), as do its page going and Hub quitting; one asked
  while a job runs or waits is refused (`busy`) and asked again 3 s later,
  or when the run ends. A new node limit asks again. A piece that wrote no
  picture (past a picture's real end) isn't counted. A 10-minute clip read between CRF 22 and 28 came within a
  fifth of its conversion's size (`video-tool.integration.test.ts`).
- "Preview each converted video first" (on by default): a converted video
  waits with its preview, then Publish it / Save it or Discard.
- Each item has the chosen app's fields, prefilled (title from the file name
  without dots/underscores/release tags, cover from the video's frames), and
  a "same for all" row for the shared ones (category, genre, description,
  post text).
- Posters: a Subscreen film, and a Q-Tube or Torq video in Movies or Series
  (Subscreen lists those too), asks for its real poster (`posterWanted`):
  until an image is chosen, the cover section says why (Subscreen shows it
  upright, 2:3; a frame gets cut to fit) and offers "Choose a poster", and
  the card notes that a frame of the video goes in its place. The series
  form asks for the series' poster the same way. A Q-Tube or Torq cover
  isn't cut (a chosen poster stays upright); a Subscreen one is cut to 2:3.
  A chosen image shows whole in its tile.
- Look: the window wraps itself in `publisherTheme` (Hub's blue pill surface
  for a picked choice, segmented groups for Max resolution, rounded
  fields, blue progress bars), its two columns are soft panes (`paneSx`),
  and a card's notes are tinted callouts with their tone's icon; a card that
  still needs something has a warning stripe down its edge. Where to: five
  equal tiles in one row (`destinationTileSx`), each app's picture on a
  round backdrop of its own (`avatarSocketSx`), so a light picture (Q-Share's)
  shows on the blue picked tile too.
- Sizes (Home lets the window go down to a third of Home's width, and as
  tall as wanted): wide (from 860 px), the videos on the left and the
  settings with their bar on the right, each column scrolling on its own;
  wide but under 560 px tall, the whole window scrolls instead (rows at
  their content's height: `max-content max-content 1fr`), so neither column
  is squeezed under the bar. Narrow, a tall slim window too: one column,
  the videos, the settings, then the bar, scrolling together; from 640 px
  tall the bar stays in view at the bottom (sticky). The videos pane is a
  container (`vp-queue`): in a slim pane a card's picture shrinks to 84×47
  and subtitle rows give the file's name more room; the "Where to" tiles
  shrink their names under 440 px, so all five stay in one row.
- The main button starts converting at once (the approval comes right
  before each upload) → conversion and publishing run as a pipeline (item 2 converts while item 1
  is published), cancel, retry. Progress shows in one place, each card's
  bar: converting, its % and time left ("42 % · 3 min left", seconds under
  a minute); publishing, the share of its bytes up (the video is nearly all
  of it, its thumbnail and listing a sliver), with "Publishing the video"
  beside it. A converting card has Pause beside Cancel (where main can
  pause): the bar stands dimmed, the status says Paused, and Resume goes on
  from there. Nothing else converts meanwhile; uploads of videos already
  converted go on. The run pane only counts ("Converted: 1 of 2", "Published:
  0 of 2", "Saved", each for its own videos) and says how many wait to be
  checked. Pressed during a run, the main button puts those videos after
  the ones in it (`start` → `joinRun`), with the app, quality and
  shared fields chosen then. A converted video waiting to be checked can be
  minimized (its preview hidden, Save it / Publish it kept). Results with Open in the app
  and "Remove from <app>" (replaces what was published there, after a
  confirmation with the fee). The queue survives leaving Home.
- Published (collapsed, with a count): every video this account published
  from here, newest first, with Open, Copy link and "Remove from <app>" (the
  same confirmation with the fee), after Clear finished and a restart too.
  Clear finished takes off the queue what's over (published, discarded,
  not a video, cancelled before converting); a cancelled video that kept
  its converted file stays, since Retry would still publish it
  (`isClearable`), and so does an episode its series still holds; the
  button counts only what it takes.
  × takes an entry off the list ("Take off this list. It stays on <app>.")
  when it went up whole or was removed; not one only partly up, or with a
  removal running or failed, which Remove cleans up (`canDismissPublished`).
- Subtitles and fields after the start: the title, description and the
  other fields can change until the video goes up. So can its text
  subtitles (add a file, tick, language, label): one still waiting takes
  them into its job, one converting gets them written when it's done
  (`syncSubtitles` compares the list with `madeSubtitles`), a converted
  one gets them written again once the edits stop (400 ms), and publishing
  waits for that. The sound and a burned-in track are part of the picture,
  fixed once it starts converting. Cancelled (or failed) before it was
  converted, everything can change again, and Retry builds its job anew
  with the choices as they are then.
- Subtitle files: the language comes from the tags at the end of the name
  (`languageFromFileName`): `movie.en.srt`, `movie.pt-BR.forced.srt`, and
  names of tags only, as subtitle folders have them (`English.srt`,
  `Forced.eng.srt`, `SDH.eng.HI.srt`). "hi" alone is Hindi; beside another
  language it means hearing impaired (`movie.en.hi.srt`). The players list a
  track per language, so one per language goes (`chosenSubtitles`): of the
  ticked ones, a full track before one for the hearing impaired, and that
  before a forced one (the first of equals). The others say another track
  of their language goes instead.
- Subtitles: Q-Share has no subtitle player, so the card says ticked tracks
  go into the share as .vtt files to download (the library publishes them
  as FILEs the share names). Save to this PC writes the MP4 alone
  (`saveOutput`): the card says so and offers only picture tracks to burn
  in; text tracks aren't extracted for it. The save dialog asks before
  overwriting. Once saved, the card shows the path, Play (the system's
  player) and Show in folder (`openSaved`): main keeps the paths it saved
  per page and opens only those, by an id it gave out, never a path from the
  page; a file moved or deleted since gives `saved-missing`.
- Limits from `MAX_SIZE_PUBLISH` / `MAX_SIZE_PUBLIC_NODE` and
  `isRunningGateway()`. Needs a registered name for publishing (Save works
  without).
- All text through i18next (`core:video_publisher.*`), both themes via
  `theme.palette`.

### How the window is built (`src/components/VideoPublisher/`)

- State lives in Jotai's default store (`videoPublisherAtoms.ts`), driven by
  one controller (`videoPublisherController.ts`) outside React, so a run goes
  on while Home is hidden. It listens to `videoTool.onJobEvent` only while a
  run is going.
- The pipeline: the engine converts one video at a time; the next conversion
  starts once the converted video before it has begun uploading. Uploads go
  in queue order, the first converted video first: one further up that
  isn't converted yet (a retry) doesn't hold the converted ones after it.
  With "Let me check each video first", videos waiting for the check don't
  hold the next conversions, up to `MAX_CONVERTED_HELD` (3) converted files
  waiting at once, to be checked or uploaded (then, while one waits for its
  check, the window says the next converts once one goes up or is
  discarded), and an approved video uploads even while one before it still
  waits for its check: they can be checked in any order. A series' playlist
  still goes last, its episodes in the queue's order. A refusal, a balance
  too short for a video's fees, a missing API key or an unknown error stops the
  run; converted videos keep their files for Retry, which skips what went
  up, and videos being saved to this PC go on. Cancel all stops a series'
  playlist too, unless its upload started (it ends failed, with Retry). A series' playlist goes once every episode is up (or on "Publish the
  series without them"). While it still owes its playlist to an episode
  that went up, no other run starts (`seriesOwesPlaylist`; the main button
  says to finish the series first): a new run would drop it.
- A video keeps the run it went into (`QueueItem.context`: destination,
  name, account, and the shared and series fields as they were at
  Publish): a later run doesn't change its card, its Retry (which publishes
  where its plan was made for) or its Remove. A run's progress counts only
  its own videos (`run.itemIds`); a video of an earlier run that's retried
  counts in the run it goes on in (not in a series' run, whose videos are
  its episodes). A series that's done doesn't hold the window's settings
  while such a video goes (`seriesBusy`), though nothing joins its run. Retry isn't offered once a Remove started.
- Retry never publishes unasked: it converts again (or goes back to be
  checked, when its run wanted that and it wasn't), and the upload asks for
  approval again, with what's left of it and its fee. The same holds for a
  series' playlist (its Retry and "Publish the series without them").
- What went up of a video that failed or was cancelled keeps a record, so
  Remove can replace it; an episode keeps its own until the series'
  playlist takes it in (and stays on the list until then), and an episode
  that finishes after the playlist went up publishes the playlist again (so
  the series' card can't be closed while an episode can be retried, or is
  on its way after a Retry). The
  series' poster is picked from the episodes of the series it goes with;
  one picked from another video stays shown, as picked.
  While the playlist goes up, neither the series nor an episode it lists
  can be removed (`removalBlocked`), and a series whose Remove started isn't
  published again (no Retry). Remove's confirmation counts, and its fee
  covers, only what is left of a Remove that stopped half way. Its balance
  check (`quote`) takes off what the account's unconfirmed transactions
  take too, and a balance the node can't check keeps Remove off, as for a
  publish.
- Another account signing in (or signing out) stops the run and clears the
  queue: nothing is published as an account other than the run's own.
- The published list (`publishedHistory.ts`, `videoPublishedAtom`) is per
  account in `localStorage['video-publisher-published-v1:<address>']`, the
  200 newest (an entry lists up to 10,000 resources: a long series with
  many subtitle languages lists hundreds), read and written in try/catch (blocked storage: it lasts until
  Hub closes). An entry is the library's `PublishedRecord` with its kind
  (`qtube`, `film`, `series`, `episode`, `torq`, `qshare`), `publishedAt`,
  `partial` (what a failed, cancelled or still running upload put on QDN,
  written as each part goes up, so closing Hub mid-upload keeps it) and its
  removal
  state, plus the removal steps that went through (`removedKeys`), so a
  Remove stopped by a restart (`removal-interrupted`) skips them. A video is
  `item:<id>`, rewritten when a retry finishes it. It goes on the list of
  the account that ran it, even when another signed in meanwhile (an upload
  that started can't be stopped), as is what a removal replaced after a
  switch; a series'
  `series:<playlist identifier>` takes its episodes' place once the
  playlist is up. Stored entries are checked field by field on reading.
  Remove from the list of a video still on the queue goes through its
  card's removal, so both show the same; a removed entry can be taken off
  the list. Its card's details (which are open) live in the store too
  (`videoExpandedAtom`), and the Details button is there while the file is
  read, so a click then isn't lost; the adding bar and the left-out note
  don't move the cards (the note, under them, is scrolled into view). On
  the empty screen the published list scrolls on its own, within 45% of
  the window, so the drop zone and its buttons stay in view.
- Qualities use the engine's own `planVideoJob` (`qualityOptions.ts`),
  with Keep as is only when `playableAsIs` and no track is burned in. A
  size is greyed when the video, evened as the plan evens it (1281×721 is
  1280×720), already fits the next smaller box. The window's size steps down
  per video when it doesn't fit, from the size it would have had (its own
  when smaller: "Too long for 720p within the limit: converts at 540p");
  a video between two sizes keeps its own at the larger one. Under the
  choices: "No video comes out bigger than its original".
- Save to this PC isn't held to the node's limit (64 GiB, only the disk).
- Error codes from the engine, the library and the window share one set of
  sentences, `core:video_publisher.error.<code with "_">`.
