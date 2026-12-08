import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getNotifyOnAccessRequests,
  migrateNotificationSettings,
  setHideMutedChannels,
  setNotifyOnAccessRequests,
} from './qChatNotificationSettings';

let stored: Record<string, unknown>;

beforeEach(() => {
  stored = {};
  (window as any).sendMessage = vi.fn(
    async (
      type: string,
      opts: { key?: string; keyValue?: { key: string; value: unknown } }
    ) => {
      if (type === 'getUserSettings' && opts?.key) {
        return stored[opts.key] ?? null;
      }
      if (type === 'addUserSettings' && opts?.keyValue) {
        stored[opts.keyValue.key] = JSON.parse(
          JSON.stringify(opts.keyValue.value)
        );
        return true;
      }
      return null;
    }
  );
});

afterEach(() => {
  delete (window as any).sendMessage;
});

describe('join and group key request notifications, per group', () => {
  it('are on unless switched off', async () => {
    await expect(getNotifyOnAccessRequests(7)).resolves.toBe(true);
    await setNotifyOnAccessRequests(7, false);
    await expect(getNotifyOnAccessRequests(7)).resolves.toBe(false);
    await expect(getNotifyOnAccessRequests(8)).resolves.toBe(true);
    await setNotifyOnAccessRequests(7, true);
    await expect(getNotifyOnAccessRequests(7)).resolves.toBe(true);
  });

  it('stay off when another setting of the group is saved', async () => {
    await setNotifyOnAccessRequests(7, false);
    await setHideMutedChannels(7, true);
    await expect(getNotifyOnAccessRequests(7)).resolves.toBe(false);
  });

  it('stay off when the legacy settings pass rewrites the group', async () => {
    // A group with no migration marker yet, as after an earlier pass that
    // couldn't finish, and with the flag set or not.
    for (const flag of [true, null]) {
      stored = flag ? { 'q-chat-notification-settings-migrated': true } : {};
      await setNotifyOnAccessRequests(7, false);
      await migrateNotificationSettings([7]);
      await expect(getNotifyOnAccessRequests(7)).resolves.toBe(false);
    }
  });

  it('fail loudly when the setting is not saved', async () => {
    (window as any).sendMessage = vi.fn(async () => false);
    await expect(setNotifyOnAccessRequests(7, false)).rejects.toThrow();
  });
});
