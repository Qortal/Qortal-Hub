import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
// Initialises the shared i18n instance so useTranslation resolves real strings.
import i18n, { supportedLanguages } from '../../i18n/i18n';
import {
  TIME_DAYS_1_IN_MILLISECONDS,
  TIME_MONTHS_1_IN_MILLISECONDS,
} from '../../constants/constants';
import {
  qchatE2eDmSend,
  qchatE2eGroupSend,
} from '../../constants/featureFlags';
import { RETICULUM_MESSAGE_EXPIRY_OPTIONS } from '../Chat/reticulumMessageExpiry';
import {
  encryptionHighlightDescriptionKey,
  QChatWhatsNewDialog,
} from './QChatWhatsNewDialog';

const LANGUAGES = Object.keys(supportedLanguages);

// The main process refuses a group call's next joiner at this number.
const MAX_GROUP_CALL_PEOPLE = Number(
  /export const MAX_QORTAL_GROUP_CALL_PARTICIPANTS = (\d+);/.exec(
    readFileSync(
      resolve(__dirname, '../../../electron/src/group-call.ts'),
      'utf8'
    )
  )?.[1]
);

const text = (lng: string, key: string) =>
  i18n.getResource(lng, 'group', `whats_new.${key}`);

// The encryption card's text for the send switches this build ships (none
// with both off).
const shippedEncryptionDescription = (): string | null => {
  const key = encryptionHighlightDescriptionKey({
    dmSend: qchatE2eDmSend,
    groupSend: qchatE2eGroupSend,
  });
  return key === null
    ? null
    : i18n.getResource('en', 'group', key.replace(/^group:/, ''));
};

const renderDialog = (onClose = vi.fn()) => {
  render(<QChatWhatsNewDialog onClose={onClose} open />);
  return { dialog: screen.getByRole('dialog'), onClose };
};

beforeAll(async () => {
  await i18n.changeLanguage('en');
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('QChatWhatsNewDialog', () => {
  it('shows no photos and none of the photo text', () => {
    const { dialog } = renderDialog();

    expect(document.querySelectorAll('img')).toHaveLength(0);
    expect(dialog.textContent).not.toMatch(
      /coming soon|\(2022\)|\(2026\)|gallery/i
    );
    const labels = Array.from(dialog.querySelectorAll('[aria-label]')).map(
      (element) => element.getAttribute('aria-label')
    );
    expect(labels.join('\n')).not.toMatch(/gallery|placeholder|celebrating/i);
  });

  it('renders every highlight card and every comparison row', () => {
    const { dialog } = renderDialog();

    for (const id of [
      'network',
      'channels',
      'expiry',
      'calls',
      'qortalland',
      'discovery',
    ]) {
      expect(
        within(dialog).getByText(text('en', `highlights.${id}.title`))
      ).toBeInTheDocument();
      expect(
        within(dialog).getByText(text('en', `highlights.${id}.description`))
      ).toBeInTheDocument();
    }
    // The encryption card, worded for the switches this build ships.
    const encryption = shippedEncryptionDescription();
    const encryptionTitle = text('en', 'highlights.encryption.title');
    if (encryption === null) {
      expect(within(dialog).queryByText(encryptionTitle)).toBeNull();
    } else {
      expect(within(dialog).getByText(encryptionTitle)).toBeInTheDocument();
      expect(within(dialog).getByText(encryption)).toBeInTheDocument();
    }

    const table = within(dialog).getByRole('table', {
      name: text('en', 'comparison.aria_label'),
    });
    expect(within(table).getAllByRole('columnheader')).toHaveLength(3);
    expect(within(table).getAllByRole('row')).toHaveLength(5);
    expect(within(table).getAllByRole('cell')).toHaveLength(12);
    for (const row of ['transport', 'organization', 'live', 'discovery']) {
      for (const column of ['area', 'legacy', 'reticulum']) {
        expect(
          within(table).getByText(text('en', `comparison.${row}.${column}`))
        ).toBeInTheDocument();
      }
    }
  });

  it('shows the version line', () => {
    const { dialog } = renderDialog();

    expect(within(dialog).getByText(/^Version \d+\.\d+\.\d+$/)).toBeVisible();
  });

  it('calls onClose from the close button', () => {
    const { onClose } = renderDialog();

    fireEvent.click(screen.getByRole('button', { name: "Close What's New" }));

    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('gives the group call limit the main process keeps, in every language', () => {
    expect(MAX_GROUP_CALL_PEOPLE).toBeGreaterThan(0);
    expect(text('en', 'highlights.calls.description')).toContain(
      `Group calls take up to ${MAX_GROUP_CALL_PEOPLE} people`
    );
    for (const lng of LANGUAGES) {
      expect(text(lng, 'highlights.calls.description')).toContain(
        String(MAX_GROUP_CALL_PEOPLE)
      );
    }
  });

  it('gives the expiry range the expiry menu offers, in every language', () => {
    const durations = RETICULUM_MESSAGE_EXPIRY_OPTIONS.map(
      (option) => option.durationMs
    );
    expect(Math.min(...durations)).toBe(TIME_DAYS_1_IN_MILLISECONDS);
    expect(Math.max(...durations)).toBe(TIME_MONTHS_1_IN_MILLISECONDS);
    expect(text('en', 'highlights.expiry.description')).toContain(
      'from one day to one month, or keep them with no expiry'
    );
    for (const lng of LANGUAGES) {
      // The old text said "24 hours to one week" in every language.
      expect(text(lng, 'highlights.expiry.description')).not.toContain('24');
    }
  });

  it('has no card, intro or closing note that only holds for one release', () => {
    const stale = /\bnew\b|this release|introducing|dependable/i;

    for (const key of ['intro_title', 'intro_body', 'closing_note']) {
      expect(text('en', key)).not.toMatch(stale);
    }
    for (const id of [
      'network',
      'channels',
      'expiry',
      'calls',
      'qortalland',
      'discovery',
    ]) {
      expect(text('en', `highlights.${id}.title`)).not.toMatch(stale);
      expect(text('en', `highlights.${id}.description`)).not.toMatch(stale);
    }
    expect(text('en', 'highlights.encryption.title')).not.toMatch(stale);
    expect(shippedEncryptionDescription() ?? '').not.toMatch(stale);
  });

  it('does not call Q-Chat new in the intro heading or closing note, in any language', () => {
    // Each language's word for "new", as the old heading and note used it.
    const newWord: Record<string, RegExp> = {
      ar: /جديد/,
      de: /\bneu/i,
      en: /\bnew\b/i,
      es: /\bnuev/i,
      et: /\buu[est]\b/i,
      fi: /\buu(si|den|tta)\b/i,
      fr: /\bnouv/i,
      it: /\bnuov/i,
      ja: /新/,
      pt: /\bnov[ao]s?\b/i,
      ru: /(?<!\p{L})нов/iu,
      zh: /新/,
    };

    expect(Object.keys(newWord).sort()).toEqual([...LANGUAGES].sort());
    for (const lng of LANGUAGES) {
      for (const key of ['intro_title', 'closing_note']) {
        expect({ lng, key, value: text(lng, key) }).toEqual({
          lng,
          key,
          value: expect.not.stringMatching(newWord[lng]),
        });
      }
    }
  });

  it('keeps the reworded intro and cards in every language', () => {
    for (const lng of LANGUAGES) {
      expect({ lng, title: text(lng, 'highlights.qortalland.title') }).toEqual({
        lng,
        title: 'QortalLand',
      });
      // The intro names the real gain: messages go from Hub to Hub.
      expect({ lng, intro: text(lng, 'intro_body') }).toEqual({
        lng,
        intro: expect.stringContaining('Hub'),
      });
      // Group Score's holdings are the QORT its members hold, not group funds.
      expect({
        lng,
        score: text(lng, 'highlights.discovery.description'),
      }).toEqual({ lng, score: expect.stringContaining('QORT') });
    }
  });

  it('has every string it shows in all 12 languages, and no photo strings', () => {
    const translate = vi.spyOn(i18n, 't');
    renderDialog();
    const keys = new Set(translate.mock.calls.map(([key]) => String(key)));
    translate.mockRestore();

    expect(LANGUAGES).toHaveLength(12);
    expect(keys.size).toBeGreaterThan(30);
    for (const key of keys) {
      expect(key).toMatch(/^group:whats_new\./);
      const path = key.replace(/^group:/, '');
      for (const lng of LANGUAGES) {
        const value = i18n.getResource(lng, 'group', path);
        expect({ lng, path, ok: typeof value === 'string' && !!value }).toEqual(
          { lng, path, ok: true }
        );
      }
    }
    for (const lng of LANGUAGES) {
      expect({
        lng,
        gallery: i18n.getResource(lng, 'group', 'whats_new.gallery'),
      }).toEqual({ lng, gallery: undefined });
    }
  });
});
