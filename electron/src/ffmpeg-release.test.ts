import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  canBuildHere,
  ffmpegTargetsFor,
  hostTarget,
  isFolderCurrent,
  isStaticElf,
  makeProgramsRunnable,
  recipeOf,
} from '../scripts/ffmpeg-release.mjs';
import { SOURCES, staticFlagsFor } from '../scripts/build-ffmpeg.mjs';

describe('the ffmpeg folders a package carries', () => {
  it('is the platform of the package', () => {
    expect(ffmpegTargetsFor('lin', 'linux', 'x64')).toEqual(['linux-x64']);
    expect(ffmpegTargetsFor('arm', 'linux', 'arm64')).toEqual(['linux-arm64']);
    expect(ffmpegTargetsFor('win', 'win32', 'x64')).toEqual(['win-x64']);
    expect(ffmpegTargetsFor('mac', 'darwin', 'arm64')).toEqual([
      'darwin-arm64',
    ]);
  });

  it('is both processors for a universal macOS app', () => {
    for (const mode of ['mac-universal', 'mac-universal-unsigned']) {
      expect(ffmpegTargetsFor(mode, 'darwin', 'arm64')).toEqual([
        'darwin-arm64',
        'darwin-x64',
      ]);
    }
  });

  it("is this machine's own for a package of this machine", () => {
    expect(ffmpegTargetsFor('local', 'linux', 'arm64')).toEqual([
      'linux-arm64',
    ]);
    expect(ffmpegTargetsFor('pack', 'win32', 'x64')).toEqual(['win-x64']);
    expect(hostTarget('darwin', 'x64')).toBe('darwin-x64');
  });
});

describe('what this machine can build', () => {
  it("is its own processor's, on Linux and macOS", () => {
    expect(canBuildHere('linux-x64', 'linux', 'x64')).toBe(true);
    expect(canBuildHere('linux-arm64', 'linux', 'arm64')).toBe(true);
    expect(canBuildHere('darwin-arm64', 'darwin', 'arm64')).toBe(true);
    // No cross compilers for these: they'd be the wrong processor's.
    expect(canBuildHere('linux-arm64', 'linux', 'x64')).toBe(false);
    expect(canBuildHere('darwin-x64', 'darwin', 'arm64')).toBe(false);
  });

  it("is Windows' on Linux only, never on Windows itself", () => {
    expect(canBuildHere('win-x64', 'linux', 'x64')).toBe(true);
    expect(canBuildHere('win-x64', 'win32', 'x64')).toBe(false);
    expect(canBuildHere('win-x64', 'darwin', 'arm64')).toBe(false);
  });
});

describe('a folder built earlier', () => {
  let root: string;
  const recipe = recipeOf('script text\n');

  const folder = (target: string, info: object, programs: string[]) => {
    const dir = path.join(root, target);
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'BUILD_INFO.json'), JSON.stringify(info));
    for (const program of programs) {
      writeFileSync(path.join(dir, program), '');
    }
    return dir;
  };

  beforeEach(() => {
    root = mkdtempSync(path.join(os.tmpdir(), 'ffmpeg-release-'));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('goes in when this script built it, with both programs', () => {
    const dir = folder('linux-x64', { target: 'linux-x64', recipe }, [
      'ffmpeg',
      'ffprobe',
    ]);
    expect(isFolderCurrent(dir, 'linux-x64', recipe)).toBe(true);
  });

  it('is built again when another version of the script built it', () => {
    const dir = folder(
      'linux-x64',
      { target: 'linux-x64', recipe: recipeOf('older script\n') },
      ['ffmpeg', 'ffprobe']
    );
    expect(isFolderCurrent(dir, 'linux-x64', recipe)).toBe(false);
    // One from before recipes were kept, too.
    const old = folder('linux-arm64', { target: 'linux-arm64' }, [
      'ffmpeg',
      'ffprobe',
    ]);
    expect(isFolderCurrent(old, 'linux-arm64', recipe)).toBe(false);
  });

  it('is built again when a program is missing, or the folder is for another platform', () => {
    const half = folder('linux-x64', { target: 'linux-x64', recipe }, [
      'ffmpeg',
    ]);
    expect(isFolderCurrent(half, 'linux-x64', recipe)).toBe(false);
    const other = folder('darwin-x64', { target: 'linux-x64', recipe }, [
      'ffmpeg',
      'ffprobe',
    ]);
    expect(isFolderCurrent(other, 'darwin-x64', recipe)).toBe(false);
    expect(isFolderCurrent(path.join(root, 'none'), 'linux-x64', recipe)).toBe(
      false
    );
  });

  it('needs every part in a folder a package carries', () => {
    const whole = folder(
      'linux-x64',
      {
        target: 'linux-x64',
        recipe,
        sources: { svtav1: {}, opus: {}, dav1d: {} },
      },
      ['ffmpeg', 'ffprobe']
    );
    expect(isFolderCurrent(whole, 'linux-x64', recipe, { release: true })).toBe(
      true
    );
    // Built without meson: no AV1 reading.
    const noAv1Reading = folder(
      'linux-arm64',
      {
        target: 'linux-arm64',
        recipe,
        sources: { svtav1: {}, opus: {}, ffmpeg: {} },
      },
      ['ffmpeg', 'ffprobe']
    );
    expect(isFolderCurrent(noAv1Reading, 'linux-arm64', recipe)).toBe(true);
    expect(
      isFolderCurrent(noAv1Reading, 'linux-arm64', recipe, { release: true })
    ).toBe(false);
    // One from before Opus (and with x264) isn't one a package carries.
    const older = folder(
      'darwin-arm64',
      {
        target: 'darwin-arm64',
        recipe,
        sources: { x264: {}, svtav1: {}, dav1d: {} },
      },
      ['ffmpeg', 'ffprobe']
    );
    expect(
      isFolderCurrent(older, 'darwin-arm64', recipe, { release: true })
    ).toBe(false);
  });

  it("looks for Windows' .exe programs", () => {
    const plain = folder('win-x64', { target: 'win-x64', recipe }, [
      'ffmpeg',
      'ffprobe',
    ]);
    expect(isFolderCurrent(plain, 'win-x64', recipe)).toBe(false);
    writeFileSync(path.join(plain, 'ffmpeg.exe'), '');
    writeFileSync(path.join(plain, 'ffprobe.exe'), '');
    expect(isFolderCurrent(plain, 'win-x64', recipe)).toBe(true);
  });

  it('gives a Windows checkout of the script the same recipe', () => {
    expect(recipeOf('one\r\ntwo\r\n')).toBe(recipeOf('one\ntwo\n'));
    expect(recipeOf('one\ntwo\n')).not.toBe(recipeOf('one\ntwo!\n'));
  });
});

describe('a folder unzipped from an artifact', () => {
  let root: string;
  const modeOf = (file: string) => statSync(file).mode & 0o777;

  /** Both programs as an artifact zip leaves them: no executable bit. */
  const unzipped = (target: string) => {
    const dir = path.join(root, target);
    mkdirSync(dir, { recursive: true });
    const exe = target.startsWith('win-') ? '.exe' : '';
    for (const program of ['ffmpeg', 'ffprobe']) {
      writeFileSync(path.join(dir, program + exe), '', { mode: 0o644 });
    }
    return dir;
  };

  beforeEach(() => {
    root = mkdtempSync(path.join(os.tmpdir(), 'ffmpeg-release-'));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it.skipIf(process.platform === 'win32')(
    'gets its programs back their executable bit on Linux and macOS',
    () => {
      for (const target of ['darwin-x64', 'darwin-arm64', 'linux-arm64']) {
        const dir = unzipped(target);
        makeProgramsRunnable(dir, target);
        expect(modeOf(path.join(dir, 'ffmpeg'))).toBe(0o755);
        expect(modeOf(path.join(dir, 'ffprobe'))).toBe(0o755);
      }
    }
  );

  it("leaves Windows' programs as they are", () => {
    const dir = unzipped('win-x64');
    const before = modeOf(path.join(dir, 'ffmpeg.exe'));
    makeProgramsRunnable(dir, 'win-x64');
    expect(modeOf(path.join(dir, 'ffmpeg.exe'))).toBe(before);
  });
});

describe('how the programs are built', () => {
  it('statically on Linux, so they start whatever the glibc of the PC', () => {
    for (const target of ['linux-x64', 'linux-arm64']) {
      expect(staticFlagsFor(target)).toContain('--extra-ldflags=-static');
    }
  });

  it("without iconv on Linux, whose static glibc would load the PC's own modules", () => {
    for (const target of ['linux-x64', 'linux-arm64']) {
      expect(staticFlagsFor(target)).toContain('--disable-iconv');
    }
  });

  it("leaves macOS's and Windows' to their own flags", () => {
    for (const target of ['darwin-x64', 'darwin-arm64', 'win-x64']) {
      expect(staticFlagsFor(target)).toEqual([]);
    }
  });

  it('is part of the recipe, so a folder built with other flags is built again', () => {
    const script = readFileSync(
      path.resolve(__dirname, '..', 'scripts', 'build-ffmpeg.mjs'),
      'utf8'
    );
    expect(script).toContain('export function staticFlagsFor(');
    expect(
      recipeOf(script.replace('--disable-iconv', '--enable-iconv'))
    ).not.toBe(recipeOf(script));
  });
});

describe('the sources the build downloads', () => {
  it('come from no GitLab archive route, which answers the script with HTTP 406', () => {
    for (const source of Object.values(SOURCES)) {
      expect(new URL(source.url).pathname).not.toContain('/-/archive/');
    }
  });
});

/** A 64-bit little-endian ELF header and program headers of these types. */
function elfWith(types: number[]): Buffer {
  const entrySize = 56;
  const buffer = Buffer.alloc(64 + entrySize * types.length);
  buffer.writeUInt32BE(0x7f454c46, 0);
  buffer[4] = 2;
  buffer[5] = 1;
  buffer.writeBigUInt64LE(64n, 0x20);
  buffer.writeUInt16LE(entrySize, 0x36);
  buffer.writeUInt16LE(types.length, 0x38);
  types.forEach((type, index) => {
    buffer.writeUInt32LE(type, 64 + index * entrySize);
  });
  return buffer;
}

describe('a Linux program the build made', () => {
  const PT_LOAD = 1;
  const PT_DYNAMIC = 2;
  const PT_INTERP = 3;

  it('is static without a loader, also as a static PIE', () => {
    expect(isStaticElf(elfWith([PT_LOAD, PT_LOAD]))).toBe(true);
    expect(isStaticElf(elfWith([PT_LOAD, PT_DYNAMIC]))).toBe(true);
  });

  it('is not static when it names a loader', () => {
    expect(isStaticElf(elfWith([PT_LOAD, PT_INTERP, PT_DYNAMIC]))).toBe(false);
  });

  it('is not static when it is not a whole 64-bit little-endian ELF', () => {
    expect(isStaticElf(Buffer.from('#!/bin/sh\n'))).toBe(false);
    expect(isStaticElf(elfWith([]))).toBe(false);
    const big = elfWith([PT_LOAD]);
    big[5] = 2;
    expect(isStaticElf(big)).toBe(false);
    const cut = elfWith([PT_LOAD, PT_LOAD]);
    expect(isStaticElf(cut.subarray(0, cut.length - 10))).toBe(false);
  });

  it.runIf(process.platform === 'linux')(
    'is not static when it is a dynamic program, as node is',
    () => {
      expect(isStaticElf(readFileSync(process.execPath))).toBe(false);
    }
  );
});
