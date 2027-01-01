import { describe, expect, it } from 'vitest';
import {
  RETICULUM_CHAT_ADMIN_NOTICE_UNDELIVERED_ERROR,
  RETICULUM_CHAT_CHANNEL_ADMINS_ONLY_ERROR,
} from '../../../electron/src/reticulum-chat';
import { RETICULUM_CHAT_DATABASE_BUSY_ERROR } from '../../../electron/src/reticulum-chat-shared';
import {
  ADMIN_NOTICE_UNDELIVERED_ERROR,
  CHANNEL_ADMINS_ONLY_ERROR,
  groupPublishErrorMessage,
} from './groupE2eUi';

// The message a group send shows when main refuses it: main's codes get a
// message of their own, never shown as they are.

const t = (key: string) => `t:${key}`;

describe('groupPublishErrorMessage', () => {
  it("uses main's codes as main spells them", () => {
    expect(CHANNEL_ADMINS_ONLY_ERROR).toBe(
      RETICULUM_CHAT_CHANNEL_ADMINS_ONLY_ERROR
    );
    expect(ADMIN_NOTICE_UNDELIVERED_ERROR).toBe(
      RETICULUM_CHAT_ADMIN_NOTICE_UNDELIVERED_ERROR
    );
  });

  it('shows the generic failure for an admin notice no Hub took', () => {
    for (const result of [
      { error: ADMIN_NOTICE_UNDELIVERED_ERROR },
      { code: ADMIN_NOTICE_UNDELIVERED_ERROR },
    ]) {
      expect(groupPublishErrorMessage(result, t)).toBe(
        't:reticulum:chat_group.publish_failed'
      );
    }
  });

  it('says that another Hub on this computer is still saving', () => {
    expect(
      groupPublishErrorMessage({ error: RETICULUM_CHAT_DATABASE_BUSY_ERROR }, t)
    ).toBe('t:core:message.error.chat_database_busy');
    // As `invoke` hands over what main threw.
    const thrown = new Error(
      `Error invoking remote method 'reticulumChat:reserveAuthorSequence': Error: ${RETICULUM_CHAT_DATABASE_BUSY_ERROR}`
    );
    expect(groupPublishErrorMessage({ error: thrown }, t)).toBe(
      't:core:message.error.chat_database_busy'
    );
  });

  it('keeps the other answers as before', () => {
    expect(
      groupPublishErrorMessage({ error: CHANNEL_ADMINS_ONLY_ERROR }, t)
    ).toBe('t:group:chat_e2e.channel_unavailable');
    expect(groupPublishErrorMessage({ error: 'Invalid event' }, t)).toBe(
      'Invalid event'
    );
    expect(groupPublishErrorMessage(null, t)).toBe(
      't:reticulum:chat_group.publish_failed'
    );
  });
});
