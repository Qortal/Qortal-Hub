#!/usr/bin/env node
/**
 * Builds the ffmpeg and ffprobe that Home's Video publisher runs, from pinned
 * and checksummed sources, with only the parts it needs:
 *
 * - readers for MKV/WebM, MP4/MOV/3GP, AVI, WMV/ASF, FLV, MPEG-TS/PS, Ogg,
 *   MXF, DV and the usual sound and subtitle files;
 * - the common video, sound and subtitle decoders (AV1 through dav1d);
 * - SVT-AV1 (video), Opus (libopus) and AAC (sound), WebVTT/SRT and JPEG
 *   writers, and the MP4 muxer;
 * - scaling, deinterlacing, rotation and overlay filters.
 *
 * Nothing GPL-only is built in, so ffmpeg is LGPL-2.1-or-later, which fits
 * Hub's GPL-3.0; SVT-AV1 is BSD-3-Clause-Clear with the AOMedia patent
 * licence, libopus BSD-3-Clause and dav1d BSD-2-Clause. The licences and
 * BUILD_INFO.json (versions, hashes, configure line) go next to the
 * binaries, in resources/ffmpeg/<platform>-<arch>/. No path of the machine
 * that built it is written into them (configure's paths are relative).
 * Linux's are linked statically (glibc, zlib and libgcc inside, named in
 * NOTICE.txt), so they start on any Linux whatever its glibc.
 *
 *   node scripts/build-ffmpeg.mjs [--target linux-x64|linux-arm64|win-x64|
 *     darwin-x64|darwin-arm64] [--release] [--if-needed] [--work <dir>]
 *     [--jobs <n>]
 *
 * It builds this machine's own target (Linux, macOS), or win-x64 on Linux
 * (cross-built with the x86_64-w64-mingw32 toolchain); see canBuildHere.
 * Needs a C toolchain and make. nasm and pkgconf are built here when they
 * are missing; SVT-AV1 needs cmake and dav1d meson and ninja (taken from
 * `uv` when present). Without cmake it stops: SVT-AV1 is the only video
 * writer. Without meson AV1 decoding is left out with a warning, and
 * --release (packaging) stops instead. --if-needed keeps a folder this same
 * script built (its BUILD_INFO.json's recipe).
 */
import { spawnSync } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import {
  canBuildHere,
  hostTarget,
  isFolderCurrent,
  isStaticElf,
  recipeOf,
} from './ffmpeg-release.mjs';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const electronRoot = path.resolve(scriptDir, '..');

export const SOURCES = {
  nasm: {
    version: '2.16.03',
    url: 'https://www.nasm.us/pub/nasm/releasebuilds/2.16.03/nasm-2.16.03.tar.xz',
    sha256: '1412a1c760bbd05db026b6c0d1657affd6631cd0a63cddb6f73cc6d4aa616148',
  },
  pkgconf: {
    version: '2.3.0',
    url: 'https://distfiles.ariadne.space/pkgconf/pkgconf-2.3.0.tar.xz',
    sha256: '3a9080ac51d03615e7c1910a0a2a8df08424892b5f13b0628a204d3fcce0ea8b',
  },
  opus: {
    version: '1.6.1',
    url: 'https://downloads.xiph.org/releases/opus/opus-1.6.1.tar.gz',
    sha256: '6ffcb593207be92584df15b32466ed64bbec99109f007c82205f0194572411a1',
  },
  // GitLab's archive routes (gitlab.com, code.videolan.org) answer this
  // script with HTTP 406, so these two come from elsewhere. SVT-AV1 lives on
  // GitHub now: its archive of the tag (commit 6e69def4), named after the
  // folder in it.
  svtav1: {
    version: '2.3.0',
    url: 'https://github.com/AOMediaCodec/SVT-AV1/archive/v2.3.0/SVT-AV1-2.3.0.tar.gz',
    sha256: 'cb5332146a5b407b79c254279053ebbe21c0cabe2141c469e45da1a9f0e6d924',
  },
  // VideoLAN's release archive; it publishes this SHA-256 beside it.
  dav1d: {
    version: '1.5.1',
    url: 'https://downloads.videolan.org/pub/videolan/dav1d/1.5.1/dav1d-1.5.1.tar.xz',
    sha256: '401813f1f89fa8fd4295805aa5284d9aed9bc7fc1fdbe554af4292f64cbabe21',
  },
  ffmpeg: {
    version: '8.0.1',
    url: 'https://ffmpeg.org/releases/ffmpeg-8.0.1.tar.xz',
    sha256: '05ee0b03119b45c0bdb4df654b96802e909e0a752f72e4fe3794f487229e5a41',
  },
};

const list = (text) => text.trim().split(/\s+/).join(',');

/**
 * configure's own names (the source's ff_<name>_<type>), which aren't always
 * the names ffmpeg prints: the MP4 text decoder is `movtext` here and
 * `mov_text` in -decoders. configure drops a name it doesn't know without a
 * word, so checkComponents fails the build on one.
 */
export const COMPONENTS = {
  demuxer: list(`
    matroska mov avi asf flv live_flv mpegts mpegps mpegvideo m4v h264 hevc
    ogg wav mp3 aac ac3 eac3 dts dtshd truehd flac mxf dv amr
    srt ass webvtt subviewer subviewer1 microdvd sami mpl2 realtext vplayer
    pjs stl jacosub vobsub sup`),
  decoder: list(`
    h264 hevc vp8 vp9 mpeg4 msmpeg4v1 msmpeg4v2 msmpeg4v3 mpeg1video
    mpeg2video mjpeg prores dnxhd vc1 wmv1 wmv2 wmv3 theora flv h263 h263p
    dvvideo rawvideo png svq3
    aac aac_latm ac3 eac3 dca truehd mlp mp1 mp2 mp3 mp1float mp2float
    mp3float opus vorbis flac alac wmav1 wmav2 wmapro amrnb amrwb
    pcm_s16le pcm_s16be pcm_s24le pcm_s24be pcm_s32le pcm_f32le pcm_f64le
    pcm_u8 pcm_alaw pcm_mulaw pcm_dvd pcm_bluray adpcm_ima_wav adpcm_ms
    adpcm_ima_qt
    ssa ass subrip srt webvtt movtext text microdvd subviewer subviewer1
    sami mpl2 realtext vplayer pjs stl jacosub dvdsub pgssub dvbsub xsub`),
  encoder: list(`libsvtav1 libopus aac webvtt subrip srt mjpeg`),
  muxer: list(`mp4 webvtt srt image2 null`),
  parser: list(`
    h264 hevc vp8 vp9 av1 mpeg4video mpegvideo mpegaudio aac aac_latm ac3
    dca flac opus vorbis mjpeg vc1 dvdsub dvbsub png h263 dvd_nav`),
  bsf: list(`
    aac_adtstoasc h264_mp4toannexb hevc_mp4toannexb extract_extradata
    vp9_superframe_split av1_frame_split av1_frame_merge null`),
  protocol: list(`file pipe`),
  // buffer, buffersink, abuffer and abuffersink are always built in.
  filter: list(`
    format aformat scale aresample pan
    overlay yadif bwdif idet fps setsar setdar pad crop null anull copy acopy
    trim atrim select thumbnail transpose hflip vflip split asplit volume
    setpts asetpts colorspace`),
};

/**
 * The listed components configure didn't enable (an unknown name, or one
 * whose dependencies are missing), from its config_components.h.
 */
export function missingComponents(configComponentsH, components = COMPONENTS) {
  const enabled = new Set(
    [...configComponentsH.matchAll(/^#define CONFIG_(\w+) 1$/gm)].map(
      (match) => match[1]
    )
  );
  const missing = [];
  for (const [type, names] of Object.entries(components)) {
    for (const name of names.split(',').filter(Boolean)) {
      const define = `${name}_${type}`.toUpperCase();
      if (!enabled.has(define)) missing.push(`${type} ${name}`);
    }
  }
  return missing;
}

function checkComponents(ffmpegDir, extra = {}) {
  const header = path.join(ffmpegDir, 'config_components.h');
  const missing = missingComponents(fs.readFileSync(header, 'utf8'), {
    ...COMPONENTS,
    ...extra,
  });
  if (missing.length) {
    throw new Error(
      `configure left out listed components (misspelt, or missing a dependency): ${missing.join(', ')}`
    );
  }
}

function parseArgs(argv) {
  const out = {};
  for (let index = 0; index < argv.length; index += 1) {
    const key = argv[index];
    if (key === '--target') out.target = argv[++index];
    else if (key === '--work') out.work = argv[++index];
    else if (key === '--jobs') out.jobs = Number(argv[++index]);
    else if (key === '--release') out.release = true;
    else if (key === '--if-needed') out.ifNeeded = true;
  }
  return out;
}

/** The oldest macOS the programs run on: the first with Apple silicon. */
const MACOS_DEPLOYMENT_TARGET = '11.0';

const TARGETS = [
  'linux-x64',
  'linux-arm64',
  'win-x64',
  'darwin-x64',
  'darwin-arm64',
];

function run(command, args, options = {}) {
  console.info(`$ ${command} ${args.join(' ')}`);
  const result = spawnSync(command, args, {
    stdio: 'inherit',
    windowsHide: true,
    ...options,
  });
  if (result.status !== 0) {
    throw new Error(`${command} failed (${result.status ?? result.error})`);
  }
}

function has(command) {
  const result = spawnSync(command, ['--version'], { stdio: 'ignore' });
  return result.status === 0;
}

async function fetchSource(name, srcDir) {
  const source = SOURCES[name];
  const file = path.join(srcDir, path.basename(new URL(source.url).pathname));
  if (!fs.existsSync(file)) {
    console.info(`Downloading ${source.url}`);
    const response = await fetch(source.url);
    if (!response.ok) throw new Error(`${source.url}: HTTP ${response.status}`);
    fs.writeFileSync(file, Buffer.from(await response.arrayBuffer()));
  }
  const hash = crypto
    .createHash('sha256')
    .update(fs.readFileSync(file))
    .digest('hex');
  if (hash !== source.sha256) {
    fs.rmSync(file, { force: true });
    throw new Error(`${name}: checksum mismatch (${hash})`);
  }
  return file;
}

function unpack(archive, buildDir) {
  const before = new Set(fs.readdirSync(buildDir));
  run('tar', ['-xf', archive, '-C', buildDir]);
  const added = fs.readdirSync(buildDir).filter((entry) => !before.has(entry));
  if (added.length !== 1) {
    // Already unpacked by an earlier run: find it by its archive name.
    const stem = path.basename(archive).replace(/\.tar\.(xz|bz2|gz)$/, '');
    const existing = path.join(buildDir, stem);
    if (fs.existsSync(existing)) return existing;
    throw new Error(`Could not find the unpacked ${archive}`);
  }
  return path.join(buildDir, added[0]);
}

/**
 * The configure flags that make a target's programs static. Linux's are
 * linked with -static (glibc, libm, zlib and libgcc inside), so they start
 * on any Linux of their processor whatever its glibc: built on a new
 * distribution, they'd otherwise need its glibc, and Home would show no
 * Video publisher on older ones. iconv stays out: a static glibc's iconv
 * loads the PC's own gconv modules, which crash it when that glibc differs
 * (the MPEG-TS reader converts service names with it; Hub reads subtitle
 * encodings itself). Here, not in ffmpeg-release.mjs, so the recipe covers
 * them. Windows' cross build adds its own static flag; macOS can't link
 * statically and targets macOS 11 instead.
 */
export function staticFlagsFor(target) {
  return target.startsWith('linux-')
    ? ['--disable-iconv', '--extra-ldflags=-static']
    : [];
}

/**
 * What a static Linux build takes in, for its NOTICE: the glibc version
 * (getconf), zlib's (the compiler's zlib.h), and on Debian or Ubuntu the
 * exact packages (dpkg-query), whose source is what the LGPL asks to go
 * with the programs: a distribution's glibc carries its own patches.
 * 'unknown' / null when one can't be read.
 */
function linkedLibraryVersions(env) {
  const read = (command, args, input) =>
    String(
      spawnSync(command, args, { encoding: 'utf8', env, input }).stdout || ''
    ).trim();
  const packageVersion = (name) =>
    read('dpkg-query', ['-W', '-f=${Version}', name]) || null;
  return {
    glibc:
      /^glibc\s+(\S+)/.exec(read('getconf', ['GNU_LIBC_VERSION']))?.[1] ||
      'unknown',
    glibcPackage: packageVersion('libc6-dev'),
    zlib:
      /#define ZLIB_VERSION "([^"]+)"/.exec(
        read('cc', ['-E', '-dM', '-include', 'zlib.h', '-x', 'c', '-'], '')
      )?.[1] || 'unknown',
    zlibPackage: packageVersion('zlib1g-dev'),
  };
}

function freshUnpack(archive, buildDir) {
  const stem = path.basename(archive).replace(/\.tar\.(xz|bz2|gz)$/, '');
  fs.rmSync(path.join(buildDir, stem), { recursive: true, force: true });
  return unpack(archive, buildDir);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const target = args.target || hostTarget();
  if (!TARGETS.includes(target)) {
    throw new Error(`Unknown target ${target}: one of ${TARGETS.join(', ')}`);
  }
  if (!canBuildHere(target)) {
    throw new Error(
      `ffmpeg for ${target} can't be built on ${hostTarget()}: build it on ` +
        (target === 'win-x64'
          ? 'Linux (with the mingw-w64 cross compilers)'
          : `a ${target} machine`) +
        ` and copy electron/resources/ffmpeg/${target} here.`
    );
  }
  const [platform] = target.split('-');
  const outDir = path.join(electronRoot, 'resources', 'ffmpeg', target);
  const recipe = recipeOf(
    fs.readFileSync(fileURLToPath(import.meta.url), 'utf8')
  );
  if (args.ifNeeded && isFolderCurrent(outDir, target, recipe)) {
    console.info(`ffmpeg for ${target} is up to date in ${outDir}`);
    return;
  }
  const jobs = String(args.jobs || Math.max(1, os.cpus().length));
  // make can't handle spaces in paths, so the default lives in ~/.cache.
  const work = path.resolve(
    args.work || path.join(os.homedir(), '.cache', 'qortal-hub-ffmpeg-build')
  );
  if (/\s/.test(work)) {
    throw new Error(`The build folder can't contain spaces: ${work}`);
  }
  const srcDir = path.join(work, 'src');
  const buildDir = path.join(work, `build-${target}`);
  const prefix = path.join(work, `prefix-${target}`);
  const tools = path.join(work, 'tools');
  for (const dir of [srcDir, buildDir, prefix, tools]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const env = {
    ...process.env,
    PATH: `${path.join(tools, 'bin')}${path.delimiter}${process.env.PATH}`,
    PKG_CONFIG_PATH: path.join(prefix, 'lib', 'pkgconfig'),
    PKG_CONFIG_LIBDIR: path.join(prefix, 'lib', 'pkgconfig'),
    // Without it, clang builds for the building Mac's own macOS, and the
    // programs may not start on older ones. clang, CMake and meson read it.
    ...(platform === 'darwin'
      ? { MACOSX_DEPLOYMENT_TARGET: MACOS_DEPLOYMENT_TARGET }
      : {}),
  };
  const make = 'make';
  const cross =
    platform === 'win' && process.platform !== 'win32'
      ? 'x86_64-w64-mingw32-'
      : '';

  // Tools: nasm (SVT-AV1's and dav1d's assembly), pkgconf (ffmpeg finds
  // libs).
  if (spawnSync('nasm', ['-v'], { env, stdio: 'ignore' }).status !== 0) {
    const dir = freshUnpack(await fetchSource('nasm', srcDir), buildDir);
    run('./configure', [`--prefix=${tools}`], { cwd: dir, env });
    run(make, ['-j', jobs], { cwd: dir, env });
    run(make, ['install'], { cwd: dir, env });
  }
  let pkgConfig = 'pkg-config';
  if (
    spawnSync('pkg-config', ['--version'], { env, stdio: 'ignore' }).status !==
    0
  ) {
    if (
      spawnSync('pkgconf', ['--version'], { env, stdio: 'ignore' }).status !== 0
    ) {
      const dir = freshUnpack(await fetchSource('pkgconf', srcDir), buildDir);
      run('./configure', [`--prefix=${tools}`, '--disable-shared'], {
        cwd: dir,
        env,
      });
      run(make, ['-j', jobs], { cwd: dir, env });
      run(make, ['install'], { cwd: dir, env });
    }
    pkgConfig = 'pkgconf';
  }

  // Where each part's source was unpacked, for its licence files.
  const sourceDirs = {};

  // libopus (the Opus writer: ffmpeg's own is experimental). Its neural
  // extras (DRED, deep PLC, OSCE) stay off, as by default.
  {
    const dir = freshUnpack(await fetchSource('opus', srcDir), buildDir);
    sourceDirs.opus = dir;
    const flags = [
      `--prefix=${prefix}`,
      '--enable-static',
      '--disable-shared',
      '--with-pic',
      '--disable-doc',
      '--disable-extra-programs',
    ];
    if (cross) flags.push('--host=x86_64-w64-mingw32');
    run('./configure', flags, {
      cwd: dir,
      // Its own flags come on top; only the source's folder is renamed.
      // For MinGW it also gets no _FORTIFY_SOURCE (libopus adds it for any
      // GCC, and its checks would need libssp at ffmpeg's link), as
      // SVT-AV1 leaves it out there.
      env: {
        ...env,
        CFLAGS: `-O2 -ffile-prefix-map=${dir}=opus${
          cross ? ' -D_FORTIFY_SOURCE=0' : ''
        }`,
      },
    });
    run(make, ['-j', jobs], { cwd: dir, env });
    run(make, ['install'], { cwd: dir, env });
  }

  // dav1d (AV1), needs meson + ninja.
  let withDav1d = false;
  const venv = path.join(tools, 'pyenv');
  {
    let meson = has('meson') ? ['meson'] : null;
    let ninjaDir = has('ninja') ? null : undefined;
    if ((!meson || ninjaDir === undefined) && has('uv')) {
      if (!fs.existsSync(path.join(venv, 'bin', 'meson'))) {
        if (!fs.existsSync(venv)) run('uv', ['venv', venv], { env });
        run('uv', ['pip', 'install', '--python', venv, 'meson', 'ninja'], {
          env,
        });
      }
      meson = [path.join(venv, 'bin', 'meson')];
      ninjaDir = path.join(venv, 'bin');
    }
    if (meson && ninjaDir !== undefined) {
      const dav1dEnv = ninjaDir
        ? { ...env, PATH: `${ninjaDir}${path.delimiter}${env.PATH}` }
        : env;
      const dir = freshUnpack(await fetchSource('dav1d', srcDir), buildDir);
      sourceDirs.dav1d = dir;
      const setup = [
        'setup',
        'build',
        `--prefix=${prefix}`,
        '--libdir=lib',
        '--default-library=static',
        '--buildtype=release',
        '-Denable_tools=false',
        '-Denable_tests=false',
      ];
      if (cross) {
        const crossFile = path.join(
          dir,
          'package',
          'crossfiles',
          'x86_64-w64-mingw32.meson'
        );
        setup.push(`--cross-file=${crossFile}`);
      }
      run(meson[0], setup, { cwd: dir, env: dav1dEnv });
      run('ninja', ['-C', 'build', '-j', jobs, 'install'], {
        cwd: dir,
        env: dav1dEnv,
      });
      withDav1d = true;
    } else if (args.release) {
      throw new Error(
        'meson and ninja (or uv) are needed for AV1 decoding (dav1d).'
      );
    } else {
      console.warn('meson/ninja not found: building without AV1 decoding.');
    }
  }

  // SVT-AV1 (the video writer), needs cmake.
  {
    let cmake = has('cmake') ? 'cmake' : null;
    if (!cmake && has('uv')) {
      if (!fs.existsSync(path.join(venv, 'bin', 'cmake'))) {
        if (!fs.existsSync(venv)) run('uv', ['venv', venv], { env });
        run('uv', ['pip', 'install', '--python', venv, 'cmake'], { env });
      }
      cmake = path.join(venv, 'bin', 'cmake');
    }
    if (!cmake) {
      throw new Error(
        'cmake (or uv) is needed for the video writer (SVT-AV1).'
      );
    }
    const dir = freshUnpack(await fetchSource('svtav1', srcDir), buildDir);
    sourceDirs.svtav1 = dir;
    const flags = [
      '-S',
      '.',
      '-B',
      'build-hub',
      '-DCMAKE_BUILD_TYPE=Release',
      `-DCMAKE_INSTALL_PREFIX=${prefix}`,
      '-DCMAKE_INSTALL_LIBDIR=lib',
      '-DBUILD_SHARED_LIBS=OFF',
      '-DBUILD_APPS=OFF',
      '-DBUILD_TESTING=OFF',
      // CMake 4 refuses the old minimum of SVT-AV1's bundled cpuinfo.
      '-DCMAKE_POLICY_VERSION_MINIMUM=3.5',
      // Its messages quote their source files: by name in SVT-AV1, not by
      // the build machine's path.
      `-DCMAKE_C_FLAGS=-ffile-prefix-map=${dir}=SVT-AV1`,
      `-DCMAKE_CXX_FLAGS=-ffile-prefix-map=${dir}=SVT-AV1`,
    ];
    if (cross) {
      flags.push(
        '-DCMAKE_SYSTEM_NAME=Windows',
        // CMake leaves it empty when cross-building, and then SVT-AV1's
        // bundled cpuinfo builds none of its x86 code: ffmpeg can't link.
        '-DCMAKE_SYSTEM_PROCESSOR=x86_64',
        `-DCMAKE_C_COMPILER=${cross}gcc`,
        `-DCMAKE_CXX_COMPILER=${cross}g++`,
        `-DCMAKE_RC_COMPILER=${cross}windres`
      );
    }
    run(cmake, flags, { cwd: dir, env });
    run(cmake, ['--build', 'build-hub', '-j', jobs], { cwd: dir, env });
    run(cmake, ['--install', 'build-hub'], { cwd: dir, env });
  }

  // ffmpeg
  const ffmpegArchive = await fetchSource('ffmpeg', srcDir);
  const dir = freshUnpack(ffmpegArchive, buildDir);
  const decoders = withDav1d
    ? `${COMPONENTS.decoder},libdav1d`
    : COMPONENTS.decoder;
  // ffmpeg keeps its configure line in the binary (-buildconf): relative
  // paths and a placeholder prefix (never installed to) leave the build
  // machine's folders out of it.
  const fromFfmpeg = (to) => path.relative(dir, to);
  const configure = [
    '--prefix=/opt/qortal-hub-ffmpeg',
    `--pkg-config=${pkgConfig}`,
    '--pkg-config-flags=--static',
    `--extra-cflags=-I${fromFfmpeg(path.join(prefix, 'include'))}`,
    `--extra-ldflags=-L${fromFfmpeg(path.join(prefix, 'lib'))}`,
    '--enable-static',
    '--disable-shared',
    '--disable-autodetect',
    '--disable-debug',
    '--disable-doc',
    '--disable-ffplay',
    '--disable-network',
    '--disable-everything',
    '--enable-ffmpeg',
    '--enable-ffprobe',
    '--enable-avfilter',
    '--enable-swscale',
    '--enable-swresample',
    '--enable-libsvtav1',
    '--enable-libopus',
    `--enable-demuxer=${COMPONENTS.demuxer}`,
    `--enable-decoder=${decoders}`,
    `--enable-encoder=${COMPONENTS.encoder}`,
    `--enable-muxer=${COMPONENTS.muxer}`,
    `--enable-parser=${COMPONENTS.parser}`,
    `--enable-bsf=${COMPONENTS.bsf}`,
    `--enable-protocol=${COMPONENTS.protocol}`,
    `--enable-filter=${COMPONENTS.filter}`,
  ];
  if (withDav1d) configure.push('--enable-libdav1d');
  // MKV's compressed headers and PNG need zlib on every platform.
  configure.push('--enable-zlib');
  configure.push(...staticFlagsFor(target));
  if (cross) {
    configure.push(
      '--target-os=mingw32',
      '--arch=x86_64',
      `--cross-prefix=${cross}`,
      '--extra-ldflags=-static'
    );
  }
  run('./configure', configure, { cwd: dir, env });
  checkComponents(dir);
  run(make, ['-j', jobs], { cwd: dir, env });

  // ffprobe on its own, with readers only: from the build above it would
  // carry every writer too (SVT-AV1 alone is ~8 MB).
  const probeBuildDir = path.join(buildDir, 'probe');
  fs.mkdirSync(probeBuildDir, { recursive: true });
  const probeDir = freshUnpack(ffmpegArchive, probeBuildDir);
  const fromProbe = (to) => path.relative(probeDir, to);
  const probeConfigure = [
    '--prefix=/opt/qortal-hub-ffmpeg',
    `--pkg-config=${pkgConfig}`,
    '--pkg-config-flags=--static',
    `--extra-cflags=-I${fromProbe(path.join(prefix, 'include'))}`,
    `--extra-ldflags=-L${fromProbe(path.join(prefix, 'lib'))}`,
    '--enable-static',
    '--disable-shared',
    '--disable-autodetect',
    '--disable-debug',
    '--disable-doc',
    '--disable-network',
    '--disable-everything',
    '--disable-ffmpeg',
    '--disable-ffplay',
    '--enable-ffprobe',
    '--disable-avfilter',
    '--disable-swscale',
    // The Opus decoder needs swresample.
    '--enable-swresample',
    `--enable-demuxer=${COMPONENTS.demuxer}`,
    `--enable-decoder=${decoders}`,
    `--enable-parser=${COMPONENTS.parser}`,
    `--enable-bsf=${COMPONENTS.bsf}`,
    `--enable-protocol=${COMPONENTS.protocol}`,
    '--enable-zlib',
  ];
  if (withDav1d) probeConfigure.push('--enable-libdav1d');
  probeConfigure.push(...staticFlagsFor(target));
  if (cross) {
    probeConfigure.push(
      '--target-os=mingw32',
      '--arch=x86_64',
      `--cross-prefix=${cross}`,
      '--extra-ldflags=-static'
    );
  }
  run('./configure', probeConfigure, { cwd: probeDir, env });
  const { demuxer, decoder, parser, bsf, protocol } = COMPONENTS;
  const missingInProbe = missingComponents(
    fs.readFileSync(path.join(probeDir, 'config_components.h'), 'utf8'),
    { demuxer, decoder, parser, bsf, protocol }
  );
  if (missingInProbe.length) {
    throw new Error(`ffprobe left out: ${missingInProbe.join(', ')}`);
  }
  run(make, ['-j', jobs, `ffprobe${platform === 'win' ? '.exe' : ''}`], {
    cwd: probeDir,
    env,
  });

  const exe = platform === 'win' ? '.exe' : '';
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });
  for (const [program, from] of [
    ['ffmpeg', dir],
    ['ffprobe', probeDir],
  ]) {
    const out = path.join(outDir, program + exe);
    fs.copyFileSync(path.join(from, program + exe), out);
    fs.chmodSync(out, 0o755);
    const strip = cross ? `${cross}strip` : 'strip';
    spawnSync(strip, [out], { stdio: 'inherit' });
    if (platform === 'linux' && !isStaticElf(fs.readFileSync(out))) {
      throw new Error(
        `${program} for ${target} needs a loader: it would start only on ` +
          'a Linux with this glibc or a newer one.'
      );
    }
  }
  // What the Linux programs carry from the build machine (statically).
  const linkedIn = platform === 'linux' ? linkedLibraryVersions(env) : null;
  // Each part's licence goes beside the programs (a missing one stops the
  // build), with a NOTICE.txt saying what they are and where the source is.
  const parts = [
    {
      name: 'ffmpeg',
      title: `ffmpeg ${SOURCES.ffmpeg.version}`,
      licence: 'LGPL-2.1-or-later (built without GPL-only parts)',
      files: [
        [dir, 'COPYING.LGPLv2.1', 'ffmpeg-COPYING.LGPLv2.1'],
        [dir, 'LICENSE.md', 'ffmpeg-LICENSE.md'],
      ],
    },
    {
      name: 'svtav1',
      title: `SVT-AV1 ${SOURCES.svtav1.version}`,
      licence:
        'BSD-3-Clause-Clear, with the Alliance for Open Media Patent License 1.0',
      files: [
        [sourceDirs.svtav1, 'LICENSE.md', 'svtav1-LICENSE.md'],
        [sourceDirs.svtav1, 'PATENTS.md', 'svtav1-PATENTS.md'],
      ],
    },
    {
      name: 'opus',
      title: `Opus ${SOURCES.opus.version} (libopus)`,
      licence: 'BSD-3-Clause',
      files: [[sourceDirs.opus, 'COPYING', 'opus-COPYING']],
    },
    ...(withDav1d
      ? [
          {
            name: 'dav1d',
            title: `dav1d ${SOURCES.dav1d.version}`,
            licence: 'BSD-2-Clause',
            files: [[sourceDirs.dav1d, 'COPYING', 'dav1d-COPYING']],
          },
        ]
      : []),
  ];
  for (const part of parts) {
    for (const [from, file, to] of part.files) {
      fs.copyFileSync(path.join(from, file), path.join(outDir, to));
    }
  }
  fs.writeFileSync(
    path.join(outDir, 'NOTICE.txt'),
    [
      `ffmpeg and ffprobe for Qortal Hub's Video publisher (${target})`,
      '',
      'Qortal Hub (GPL-3.0) runs these two programs to convert videos. They',
      "were built by electron/scripts/build-ffmpeg.mjs, in Qortal Hub's source",
      'code, from the source archives below, each checked against the SHA-256',
      'in BUILD_INFO.json, which also holds both configure lines.',
      ...parts.flatMap((part) => [
        '',
        part.title,
        `  Licence: ${part.licence}`,
        `  Licence files: ${part.files.map(([, , to]) => to).join(', ')}`,
        `  Source: ${SOURCES[part.name].url}`,
      ]),
      ...(cross
        ? [
            '',
            'Also linked in: zlib (zlib licence) and parts of the mingw-w64',
            "runtime, from the build machine's mingw-w64 packages.",
          ]
        : []),
      ...(linkedIn
        ? [
            '',
            "Also linked in, statically, from the build machine's packages:",
            `- the GNU C Library ${linkedIn.glibc} (libc and libm)` +
              (linkedIn.glibcPackage
                ? `, package libc6-dev ${linkedIn.glibcPackage}:`
                : ':'),
            '  LGPL-2.1-or-later, the licence text in ffmpeg-COPYING.LGPLv2.1.',
            linkedIn.glibcPackage
              ? `  Source: that package's (apt-get source glibc=${linkedIn.glibcPackage}),`
              : `  Source: glibc-${linkedIn.glibc} and the distribution's changes,`,
            '  to be passed on with these programs.',
            `- zlib ${linkedIn.zlib}` +
              (linkedIn.zlibPackage
                ? ` (zlib1g-dev ${linkedIn.zlibPackage})`
                : '') +
              ': zlib licence.',
            '- libgcc: GPL-3.0 with the GCC Runtime Library Exception.',
            'To link them with other versions, build again with',
            'build-ffmpeg.mjs.',
          ]
        : []),
      '',
    ].join('\n')
  );
  fs.writeFileSync(
    path.join(outDir, 'BUILD_INFO.json'),
    `${JSON.stringify(
      {
        target,
        // build-ffmpeg.mjs's own hash: --if-needed keeps only what it built.
        recipe,
        sources: Object.fromEntries(
          Object.entries(SOURCES)
            .filter(([name]) => name !== 'dav1d' || withDav1d)
            .map(([name, source]) => [name, source])
        ),
        configure,
        ffprobeConfigure: probeConfigure,
        ...(linkedIn ? { linkedIn } : {}),
      },
      null,
      2
    )}\n`
  );
  console.info(`ffmpeg and ffprobe for ${target} are in ${outDir}`);
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main().catch((error) => {
    console.error(error.message || error);
    process.exit(1);
  });
}
