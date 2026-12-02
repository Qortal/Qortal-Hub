import { render, screen, within } from '@testing-library/react';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
// Initialises the shared i18n instance so useTranslation resolves real strings.
import i18n, { supportedLanguages } from '../../i18n/i18n';

// The send switches, as a build sets them (both off by default).
const switches = vi.hoisted(() => ({
  qchatE2eDmSend: 'off' as string,
  qchatE2eGroupSend: false,
}));
vi.mock('../../constants/featureFlags', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../constants/featureFlags')>();
  return {
    ...actual,
    get qchatE2eDmSend() {
      return switches.qchatE2eDmSend;
    },
    get qchatE2eGroupSend() {
      return switches.qchatE2eGroupSend;
    },
  };
});

import {
  QChatWhatsNewDialog,
  encryptionHighlightDescriptionKey,
} from './QChatWhatsNewDialog';

const LANGUAGES = Object.keys(supportedLanguages);
const text = (lng: string, key: string) =>
  i18n.getResource(lng, 'group', `whats_new.highlights.encryption.${key}`);

const renderDialog = () => {
  render(<QChatWhatsNewDialog onClose={vi.fn()} open />);
  return screen.getByRole('dialog');
};

beforeAll(async () => {
  await i18n.changeLanguage('en');
});

beforeEach(() => {
  switches.qchatE2eDmSend = 'off';
  switches.qchatE2eGroupSend = false;
});

describe("What's New: the encryption card", () => {
  it('is not shown while both send switches are off (a build that only reads encrypted messages)', () => {
    const dialog = renderDialog();
    expect(within(dialog).queryByTestId('whats-new-encryption')).toBeNull();
    expect(dialog.textContent).not.toContain(text('en', 'title'));
    expect(dialog.textContent).not.toMatch(/encrypt/i);
  });

  it('comes first, across both columns, with the lock of the encrypted chat header, when both switches are on', () => {
    switches.qchatE2eDmSend = 'when_ready';
    switches.qchatE2eGroupSend = true;
    const dialog = renderDialog();
    const card = within(dialog).getByTestId('whats-new-encryption');
    // Across both columns: the card's own rule says so.
    const cardRules = Array.from(document.querySelectorAll('style'))
      .map((style) => style.textContent ?? '')
      .join('\n')
      .split('}')
      .filter((rule) =>
        card.classList.contains(
          rule.split('{')[0].trim().replace(/^\./, '') || '-'
        )
      )
      .join('}');
    expect(cardRules.replace(/\s+/g, '')).toContain('grid-column:1/-1');
    // The first card of the highlights grid.
    expect(card.parentElement?.firstElementChild).toBe(card);
    expect(card.querySelector('[data-testid="LockRoundedIcon"]')).not.toBe(
      null
    );
    expect(within(card).getByText(text('en', 'title'))).toBeInTheDocument();
    expect(
      within(card).getByText(text('en', 'description'))
    ).toBeInTheDocument();
    expect(text('en', 'title')).toBe('Private conversations, encrypted');
    expect(text('en', 'description')).toBe(
      "DMs and private groups can now be end-to-end encrypted: messages are encrypted on your device, and only the people in the conversation can read them. A DM switches over once the other person's Hub can read encrypted messages, and a private group once an admin turns it on. Photos and files aren't encrypted yet."
    );
  });

  it('says only what DMs do when only the DM switch is on', () => {
    switches.qchatE2eDmSend = 'when_ready';
    const card = within(renderDialog()).getByTestId('whats-new-encryption');
    expect(
      within(card).getByText(text('en', 'description_dm_only'))
    ).toBeInTheDocument();
    expect(card.textContent).not.toMatch(/group|admin/i);
  });

  it('says only what private groups do when only the group switch is on', () => {
    switches.qchatE2eGroupSend = true;
    const card = within(renderDialog()).getByTestId('whats-new-encryption');
    expect(
      within(card).getByText(text('en', 'description_group_only'))
    ).toBeInTheDocument();
    expect(card.textContent).not.toMatch(/\bDMs?\b|other person/);
  });

  it('ties each part to its own switch', () => {
    expect(
      encryptionHighlightDescriptionKey({ dmSend: 'off', groupSend: false })
    ).toBeNull();
    for (const dmSend of ['when_ready', 'always']) {
      expect(
        encryptionHighlightDescriptionKey({ dmSend, groupSend: false })
      ).toBe('group:whats_new.highlights.encryption.description_dm_only');
      expect(
        encryptionHighlightDescriptionKey({ dmSend, groupSend: true })
      ).toBe('group:whats_new.highlights.encryption.description');
    }
    expect(
      encryptionHighlightDescriptionKey({ dmSend: 'off', groupSend: true })
    ).toBe('group:whats_new.highlights.encryption.description_group_only');
  });

  it('claims nothing the fact check rules out, in English', () => {
    for (const key of [
      'description',
      'description_dm_only',
      'description_group_only',
    ]) {
      const value = text('en', key);
      // Photos and files aren't sealed; nothing says everything is, or that
      // conversations encrypt by themselves or always.
      expect(value).toContain("Photos and files aren't encrypted yet.");
      expect(value).not.toMatch(
        /\b(all|every|always|automatic|audited|unbreakable|metadata|typing|receipts|older Hubs|GO)\b/i
      );
    }
  });

  it('is in every language, translated', () => {
    for (const key of [
      'title',
      'description',
      'description_dm_only',
      'description_group_only',
    ]) {
      const english = text('en', key);
      for (const lng of LANGUAGES) {
        const value = text(lng, key);
        expect(typeof value, `${lng} ${key}`).toBe('string');
        expect(value.trim(), `${lng} ${key}`).not.toBe('');
        if (lng !== 'en') expect(value, `${lng} ${key}`).not.toBe(english);
      }
    }
  });
});
