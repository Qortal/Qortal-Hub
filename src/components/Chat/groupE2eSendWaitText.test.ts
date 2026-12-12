/**
 * What the group chat says when an admins-only send is refused for want of
 * the admin key (`group:chat_e2e.send_wait.no_admin_key`, ChatGroup's snack
 * on a delete, reaction, thread reply or settings change in admins-only
 * scope). One reason covers an admin key that doesn't exist yet and one
 * that leaves this admin out, so the text must be true for both
 * (docs/qchat-encryption.md, "What people see").
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import i18n from '../../i18n/i18n';
import { dropGroupSendingKeys } from '../../lib/reticulum/e2eGroupKeys';
import type { GroupKeyStateInfo } from '../Group/groupE2eKeyLoader';
import { decideGroupSend } from './groupE2eSendPolicy';
import { canCreateAdminKey } from './groupE2eUi';

const KEY = 'chat_e2e.send_wait.no_admin_key';
const LANGUAGES = [
  'ar',
  'de',
  'en',
  'es',
  'et',
  'fi',
  'fr',
  'it',
  'ja',
  'pt',
  'ru',
  'zh',
];

const covered: GroupKeyStateInfo = {
  state: 'covered',
  marked: true,
  envelopeStored: true,
  keyNumber: 3,
};

const valueIn = (language: string) => {
  const file = join(
    process.cwd(),
    'src',
    'i18n',
    'locales',
    language,
    'group.json'
  );
  let node: unknown = JSON.parse(readFileSync(file, 'utf8'));
  for (const part of KEY.split('.'))
    node = (node as Record<string, unknown>)?.[part];
  return node;
};

afterEach(() => dropGroupSendingKeys());

describe('the refusal of an admins-only send without the admin key', () => {
  it.each([
    [
      'an admin key that leaves this admin out',
      { state: 'not_covered', marked: true, keyNumber: 2 },
    ],
    ['no admin key yet', { state: 'no_key', marked: true }],
    [
      'no admin key file found',
      { state: 'error', errorReason: 'no_file', marked: true },
    ],
  ] as const)('is true for %s', (_, a) => {
    const decision = decideGroupSend({
      sendSwitchOn: true,
      isPrivate: true,
      keyState: { g: covered, a: a as GroupKeyStateInfo },
      wantScope: 'a',
      account: 'QaccountAAAAAAAAAAAAAAAAAAAAAAAAAA',
      groupId: 1224,
      locked: false,
      now: Date.now(),
    });
    expect(decision).toEqual({ mode: 'wait', reason: 'no_admin_key' });
    const text = i18n.t(`group:${KEY}`, { lng: 'en' });
    // Not "hasn't been created": an admin key may exist that leaves this
    // admin out (canCreateAdminKey says no new one may be made then).
    expect(text).not.toMatch(/creat/i);
    expect(text).toBe("You don't have the admin key yet, so nothing was sent.");
  });

  it('says the same in every language, translated', () => {
    expect(
      canCreateAdminKey({
        g: covered,
        a: { state: 'not_covered', marked: true, keyNumber: 2 },
      })
    ).toBe(false);
    const english = valueIn('en');
    for (const language of LANGUAGES) {
      const value = valueIn(language);
      expect(typeof value, language).toBe('string');
      expect((value as string).trim(), language).not.toBe('');
      if (language !== 'en') expect(value, language).not.toBe(english);
    }
  });
});

describe('the texts of the no-key-file, left-out and former-admin waits', () => {
  // Each reason a send waits has its refusal text (ChatGroup's snack), and
  // the new waits' notices, header and Q-Land lines are in every language,
  // translated.
  const KEYS = [
    'chat_e2e.send_wait.newest_key_not_current',
    'chat_e2e_ui.header.no_file',
    'chat_e2e_ui.header.no_file_tooltip',
    'chat_e2e_ui.header.not_covered',
    'chat_e2e_ui.header.not_covered_tooltip',
    'chat_e2e_ui.notice.newest_key_not_current_admin',
    'chat_e2e_ui.notice.newest_key_not_current_admin_key',
    'chat_e2e_ui.notice.newest_key_not_current_member',
    'chat_e2e_ui.notice.no_file',
    'chat_e2e_ui.notice.no_file_member',
    'qland_e2e.waiting.newest_key_not_current',
    'qland_e2e.waiting.newest_key_not_current_admin',
    'qland_e2e.waiting.no_file',
    'qland_e2e.waiting.no_file_member',
  ];
  const valueAt = (language: string, key: string) => {
    const file = join(
      process.cwd(),
      'src',
      'i18n',
      'locales',
      language,
      'group.json'
    );
    let node: unknown = JSON.parse(readFileSync(file, 'utf8'));
    for (const part of key.split('.'))
      node = (node as Record<string, unknown>)?.[part];
    return node;
  };

  it.each(KEYS)('%s is in every language, translated', (key) => {
    const english = valueAt('en', key);
    expect(typeof english, key).toBe('string');
    for (const language of LANGUAGES) {
      const value = valueAt(language, key);
      expect(typeof value, `${language} ${key}`).toBe('string');
      expect((value as string).trim(), `${language} ${key}`).not.toBe('');
      if (language !== 'en')
        expect(value, `${language} ${key}`).not.toBe(english);
    }
  });

  it('has a refusal text for every reason a send waits', () => {
    for (const reason of [
      'privacy_unknown',
      'checking',
      'check_failed',
      'no_file',
      'not_covered',
      'awaiting_key',
      'no_admin_key',
      'newest_key_not_current',
      'locked',
    ]) {
      expect(typeof valueAt('en', `chat_e2e.send_wait.${reason}`), reason).toBe(
        'string'
      );
    }
  });
});

describe("the wait while the newest key is a former admin's", () => {
  // Only a current admin's new key ends it (a key sent again never does),
  // and where no admin's Hub kept the former admin's file no admin is
  // prompted: members are told where an admin makes the key, and so is
  // the admin a member's "Notify the admins" reaches.
  const english = (key: string) => i18n.t(`group:${key}`, { lng: 'en' });
  const MEMBERS_WAIT = [
    'chat_e2e.send_wait.newest_key_not_current',
    'chat_e2e_ui.notice.newest_key_not_current_member',
    'qland_e2e.waiting.newest_key_not_current',
  ];

  it.each(MEMBERS_WAIT)(
    '%s says that a current admin makes a new key, in the admin panel',
    (key) => {
      const text = english(key);
      expect(text).toMatch(/a current admin (needs to make|makes) a new key/i);
      expect(text).toContain("in the group's admin panel");
      // Nobody is said to be asked: no prompt shows where no admin's Hub
      // kept the former admin's file.
      expect(text).not.toMatch(/\basked\b|\bprompt/i);
    }
  );

  it("the admins' notice from Notify the admins says where a new key is made, in every language", () => {
    const key = 'access_requests.waiting_for_key';
    expect(
      i18n.t(`group:${key}`, { lng: 'en', name: 'Ann', group: 'Seven' })
    ).toBe(
      "Ann is waiting for the group key in Seven. You can make a new key in the group's admin panel."
    );
    const translations = new Set<string>();
    for (const language of LANGUAGES) {
      const file = join(
        process.cwd(),
        'src',
        'i18n',
        'locales',
        language,
        'group.json'
      );
      const value = JSON.parse(readFileSync(file, 'utf8')).access_requests
        ?.waiting_for_key;
      expect(typeof value, language).toBe('string');
      expect(value, language).toContain('{{name}}');
      expect(value, language).toContain('{{group}}');
      translations.add(value);
    }
    expect(translations.size).toBe(LANGUAGES.length);
  });
});

describe("the notices of a message that must be sealed, and of the admin key's wait", () => {
  const KEYS = [
    'chat_e2e.send_wait.awaiting_admin_key',
    'chat_e2e_ui.notice.awaiting_admin_key',
    'chat_e2e_ui.notice.not_encrypted_admins_only',
    'chat_e2e_ui.notice.not_encrypted_target',
  ];
  const valueAt = (language: string, key: string) => {
    const file = join(
      process.cwd(),
      'src',
      'i18n',
      'locales',
      language,
      'group.json'
    );
    let node: unknown = JSON.parse(readFileSync(file, 'utf8'));
    for (const part of key.split('.'))
      node = (node as Record<string, unknown>)?.[part];
    return node;
  };

  it.each(KEYS)('%s is in every language, translated', (key) => {
    const english = valueAt('en', key);
    expect(typeof english, key).toBe('string');
    for (const language of LANGUAGES) {
      const value = valueAt(language, key);
      expect(typeof value, `${language} ${key}`).toBe('string');
      expect((value as string).trim(), `${language} ${key}`).not.toBe('');
      if (language !== 'en')
        expect(value, `${language} ${key}`).not.toBe(english);
    }
  });
});
