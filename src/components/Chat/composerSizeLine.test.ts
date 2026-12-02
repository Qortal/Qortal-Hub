import { describe, expect, it } from 'vitest';
import i18n from '../../i18n/i18n';
import {
  MAX_SIZE_MESSAGE,
  MAX_SPLIT_MESSAGE_PARTS,
} from '../../constants/constants';
import { getComposerSizeLine } from './composerSizeLine';

describe('getComposerSizeLine', () => {
  const maximum = MAX_SIZE_MESSAGE;

  it('shows the byte count while within the limit', () => {
    expect(getComposerSizeLine({ maximum, size: 3500 })).toEqual({
      key: 'core:message.error.message_size',
      options: { maximum, size: 3500, postProcess: 'capitalizeFirstChar' },
      tone: 'neutral',
    });
  });

  it('announces the split once the text is over the limit', () => {
    expect(getComposerSizeLine({ maximum, size: 9000, splitParts: 3 })).toEqual(
      {
        key: 'core:message.generic.long_message_split',
        options: { count: 3 },
        tone: 'notice',
      }
    );
  });

  it('says nothing when trimming blank lines was enough', () => {
    expect(
      getComposerSizeLine({ maximum, size: 4100, splitParts: 1 })
    ).toBeNull();
  });

  it('explains why an over-limit text cannot be sent', () => {
    expect(
      getComposerSizeLine({
        maximum,
        size: 90000,
        splitError: 'too_many_parts',
        splitParts: 3,
      })
    ).toEqual({
      key: 'core:message.error.long_message_too_many_parts',
      options: { maximum: MAX_SPLIT_MESSAGE_PARTS },
      tone: 'error',
    });
    expect(
      getComposerSizeLine({ maximum, size: 5000, splitError: 'unsplittable' })
    ).toMatchObject({
      key: 'core:message.error.long_message_unsplittable',
      tone: 'error',
    });
    expect(
      getComposerSizeLine({ maximum, size: 5000, splitError: 'edit' })
    ).toEqual({
      key: 'core:message.error.edit_message_too_long',
      options: { maximum, size: 5000 },
      tone: 'error',
    });
  });

  it('says how big an edit over the limit is', () => {
    const line = getComposerSizeLine({
      maximum,
      size: 4085,
      splitError: 'edit',
    });
    expect(i18n.t(line!.key, line!.options)).toBe(
      `Edited messages cannot be split. This one is 4085 bytes out of a maximum of ${maximum}.`
    );
  });

  it('falls back to the size error while the split is not known yet', () => {
    expect(getComposerSizeLine({ maximum, size: 4500 })).toMatchObject({
      key: 'core:message.error.message_size',
      tone: 'error',
    });
  });

  it('ignores a stale split error once back within the limit', () => {
    expect(
      getComposerSizeLine({ maximum, size: 3900, splitError: 'edit' })
    ).toMatchObject({
      key: 'core:message.error.message_size',
      tone: 'neutral',
    });
  });
});
