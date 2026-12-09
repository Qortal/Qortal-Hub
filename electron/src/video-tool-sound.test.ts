import { describe, expect, it } from 'vitest';
import {
  AAC_BITRATE,
  MAX_TAG_LENGTH,
  keepsSoundAsIs,
  pickSoundStream,
  soundArgs,
  tagText,
} from './video-tool-sound';

const after = (args: string[], flag: string) => args[args.indexOf(flag) + 1];

describe('pickSoundStream', () => {
  it('takes the default sound track', () => {
    expect(
      pickSoundStream({
        streams: [
          { index: 0, codec_type: 'video', codec_name: 'h264' },
          { index: 1, codec_type: 'audio', codec_name: 'aac', channels: 2 },
          {
            index: 2,
            codec_type: 'audio',
            codec_name: 'ac3',
            channels: 6,
            disposition: { default: 1 },
          },
        ],
      })
    ).toEqual({ index: 2, codec: 'ac3', channels: 6 });
  });

  it('takes the first one when none is marked default', () => {
    expect(
      pickSoundStream({
        streams: [
          { index: 0, codec_type: 'video', codec_name: 'h264' },
          { index: 3, codec_type: 'audio', codec_name: 'opus', channels: 2 },
          { index: 4, codec_type: 'audio', codec_name: 'aac', channels: 2 },
        ],
      })
    ).toEqual({ index: 3, codec: 'opus', channels: 2 });
  });

  it('finds nothing in a video without sound, or in odd output', () => {
    expect(
      pickSoundStream({
        streams: [{ index: 0, codec_type: 'video', codec_name: 'h264' }],
      })
    ).toBeNull();
    expect(pickSoundStream({})).toBeNull();
    expect(pickSoundStream(null as never)).toBeNull();
    expect(
      pickSoundStream({
        streams: [{ codec_type: 'audio', codec_name: 'aac' } as never],
      })
    ).toBeNull();
    expect(
      pickSoundStream({
        streams: [{ index: -1, codec_type: 'audio', codec_name: 'aac' }],
      })
    ).toBeNull();
  });

  it('reads a missing channel count as 0', () => {
    expect(
      pickSoundStream({
        streams: [{ index: 1, codec_type: 'audio', codec_name: 'aac' }],
      })
    ).toEqual({ index: 1, codec: 'aac', channels: 0 });
  });
});

describe('tagText', () => {
  it('keeps ordinary titles, letters of any language included', () => {
    expect(tagText('Café — Ελληνικά 音楽')).toBe('Café — Ελληνικά 音楽');
  });

  it('drops control and direction characters and squeezes spaces', () => {
    expect(tagText('A\u0000B\nC\u202eD\u2066E   F\t\u200bG\ufeff')).toBe(
      'A B C D E F G'
    );
  });

  it('cuts long text and ignores anything but text', () => {
    expect([...tagText('x'.repeat(MAX_TAG_LENGTH + 50))]).toHaveLength(
      MAX_TAG_LENGTH
    );
    expect(tagText(undefined)).toBe('');
    expect(tagText(42)).toBe('');
    expect(tagText('  \u202e  ')).toBe('');
  });
});

describe('keepsSoundAsIs', () => {
  it('keeps AAC and Opus, converts the rest', () => {
    expect(keepsSoundAsIs('aac')).toBe(true);
    expect(keepsSoundAsIs('opus')).toBe(true);
    expect(keepsSoundAsIs('mp3')).toBe(false);
    expect(keepsSoundAsIs('ac3')).toBe(false);
    expect(keepsSoundAsIs('vorbis')).toBe(false);
    expect(keepsSoundAsIs('')).toBe(false);
  });
});

describe('soundArgs', () => {
  const base = {
    input: '/jobs/sound-1/source',
    output: '/jobs/sound-1/sound.m4a',
  };

  it('keeps AAC sound as it is in an M4A, surround too', () => {
    const args = soundArgs({
      ...base,
      stream: { index: 1, codec: 'aac', channels: 6 },
      title: 'Song',
      artist: 'Publisher',
    });
    expect(args).toContain(`file:${base.input}`);
    expect(args[args.length - 1]).toBe(`file:${base.output}`);
    expect(after(args, '-map')).toBe('0:1');
    expect(after(args, '-c:a')).toBe('copy');
    expect(args).not.toContain('-ac');
    expect(args).not.toContain('-b:a');
    expect(args).toEqual(expect.arrayContaining(['-vn', '-sn', '-dn']));
    expect(after(args, '-map_metadata')).toBe('-1');
    expect(after(args, '-map_chapters')).toBe('-1');
    expect(args).toContain('title=Song');
    expect(args).toContain('artist=Publisher');
  });

  it('keeps Opus sound as it is', () => {
    const args = soundArgs({
      ...base,
      stream: { index: 2, codec: 'opus', channels: 2 },
    });
    expect(after(args, '-map')).toBe('0:2');
    expect(after(args, '-c:a')).toBe('copy');
  });

  it('writes an M4A: the M4A brand, and its index at the start', () => {
    const args = soundArgs({
      ...base,
      stream: { index: 1, codec: 'aac', channels: 2 },
    });
    expect(after(args, '-f')).toBe('mp4');
    expect(after(args, '-brand')).toBe('M4A ');
    expect(after(args, '-movflags')).toBe('+faststart');
    expect(after(args, '-progress')).toBe('pipe:1');
  });

  it('converts other sound to AAC, surround mixed down to stereo', () => {
    const args = soundArgs({
      ...base,
      stream: { index: 1, codec: 'ac3', channels: 6 },
    });
    expect(after(args, '-c:a')).toBe('aac');
    expect(after(args, '-b:a')).toBe(AAC_BITRATE);
    expect(after(args, '-ac')).toBe('2');
  });

  it('leaves mono and stereo sound as many channels as it has', () => {
    const args = soundArgs({
      ...base,
      stream: { index: 1, codec: 'mp3', channels: 1 },
    });
    expect(after(args, '-c:a')).toBe('aac');
    expect(args).not.toContain('-ac');
  });

  it('writes no empty or unsafe tags', () => {
    const args = soundArgs({
      ...base,
      stream: { index: 1, codec: 'aac', channels: 2 },
      title: ' \u202e ',
      artist: '',
    });
    expect(args).not.toContain('-metadata');
    expect(args.some((arg) => arg.startsWith('title='))).toBe(false);
    expect(args.some((arg) => arg.startsWith('artist='))).toBe(false);
  });
});
