/**
 * Saving a video's sound as M4A: the parts that need no process or file.
 * VideoToolService.saveSound runs them; the right-click menu in a Q-App calls
 * that from main, so none of it needs the Video publisher window to be open,
 * or even shown on Home.
 *
 * AAC sound (most videos on QDN) and Opus sound (every video the Video
 * publisher makes) go into the M4A as they are: the original sound, done in
 * a moment. Any other sound is converted to AAC.
 */
import type { FfprobeJson } from './video-tool-probe';

/** The sound an M4A holds as it is. */
const KEPT_CODECS = new Set(['aac', 'opus']);

/** AAC's bitrate when the sound has to be converted. */
export const AAC_BITRATE = '192k';

/** Text written into the file's tags is cut to this many characters. */
export const MAX_TAG_LENGTH = 200;

export type SoundStream = {
  /** The stream's index in the file (ffprobe's numbering, as -map takes). */
  index: number;
  codec: string;
  channels: number;
};

/** VideoToolService.saveSound's request: main's own, never a page's. */
export type SoundSaveRequest = {
  /** A file main fetched itself (the menu's download), never a page's path. */
  inputPath: string;
  /** Where the sound goes: what the Save dialog gave. */
  outputPath: string;
  title?: string;
  artist?: string;
  /**
   * Once the file is read: whether its sound is converted or kept, and
   * whether its length is known (a percent follows only then).
   */
  onStart?: (start: { converts: boolean; knowsLength: boolean }) => void;
  onProgress?: (progress: { percent: number }) => void;
  /** Stops the save (it ends as cancelled). */
  signal?: AbortSignal;
};

/** The sound track to save: the default one, else the first. */
export function pickSoundStream(json: FfprobeJson): SoundStream | null {
  const streams = Array.isArray(json?.streams) ? json.streams : [];
  const sounds = streams.filter(
    (stream) =>
      stream?.codec_type === 'audio' &&
      Number.isInteger(stream.index) &&
      stream.index >= 0
  );
  const chosen =
    sounds.find((stream) => stream.disposition?.default === 1) ?? sounds[0];
  if (!chosen) return null;
  const channels = Number(chosen.channels);
  return {
    index: chosen.index,
    codec: typeof chosen.codec_name === 'string' ? chosen.codec_name : '',
    channels: Number.isFinite(channels) && channels > 0 ? channels : 0,
  };
}

// Control characters, hidden ones, and the ones that turn text around (a
// title could otherwise show reversed in a player): as the menu's own.
const UNSAFE_TAG_CHARACTERS =
  // eslint-disable-next-line no-control-regex
  /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g;

/** A title or name for the file's tags, cleaned; '' when there's none. */
export function tagText(value: unknown): string {
  if (typeof value !== 'string') return '';
  const clean = value
    .replace(UNSAFE_TAG_CHARACTERS, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return [...clean].slice(0, MAX_TAG_LENGTH).join('').trim();
}

/** Whether the sound goes into the M4A as it is, with no conversion. */
export function keepsSoundAsIs(codec: string): boolean {
  return KEPT_CODECS.has(codec);
}

/**
 * ffmpeg's arguments: the chosen sound only, kept as it is when it is AAC or
 * Opus, else converted to AAC with surround mixed down to stereo; the
 * source's own tags left out and Hub's title and artist written instead.
 */
export function soundArgs({
  input,
  output,
  stream,
  title,
  artist,
}: {
  input: string;
  output: string;
  stream: SoundStream;
  title?: string;
  artist?: string;
}): string[] {
  const args = [
    '-hide_banner',
    '-nostdin',
    '-v',
    'error',
    '-y',
    '-i',
    `file:${input}`,
    '-map',
    `0:${stream.index}`,
    '-vn',
    '-sn',
    '-dn',
    '-map_metadata',
    '-1',
    '-map_chapters',
    '-1',
  ];
  if (keepsSoundAsIs(stream.codec)) {
    args.push('-c:a', 'copy');
  } else {
    args.push('-c:a', 'aac', '-b:a', AAC_BITRATE);
    // Players expect stereo from a sound file.
    if (stream.channels > 2) args.push('-ac', '2');
  }
  const cleanTitle = tagText(title);
  const cleanArtist = tagText(artist);
  if (cleanTitle) args.push('-metadata', `title=${cleanTitle}`);
  if (cleanArtist) args.push('-metadata', `artist=${cleanArtist}`);
  args.push(
    '-progress',
    'pipe:1',
    '-nostats',
    // The M4A brand players look for, and the index at the start.
    '-f',
    'mp4',
    '-brand',
    'M4A ',
    '-movflags',
    '+faststart',
    `file:${output}`
  );
  return args;
}
