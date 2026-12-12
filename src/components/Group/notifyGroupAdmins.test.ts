import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../App', () => ({ getBaseApiReact: () => 'http://node' }));

import {
  NOTIFY_ADMINS_COOLDOWN_MS,
  NULL_GROUP_OWNER_ADDRESS,
  notifyGroupAdmins,
  readGroupAdminAddresses,
  resetNotifyAdminsCooldowns,
} from './notifyGroupAdmins';

const ME = 'QMemberPlaceholder000000000000000';
const OWNER = 'QOwnerPlaceholder0000000000000000';
const ADMIN = 'QAdminPlaceholder0000000000000000';

let adminsAnswer: unknown;
let groupAnswer: unknown;
let sendGroupAccessPing: ReturnType<typeof vi.fn>;
let sendMessage: ReturnType<typeof vi.fn>;

function respond(body: unknown) {
  if (body instanceof Error) return Promise.reject(body);
  return Promise.resolve({ ok: true, status: 200, json: async () => body });
}

beforeEach(() => {
  resetNotifyAdminsCooldowns();
  adminsAnswer = { members: [{ member: ADMIN }, { member: OWNER }] };
  groupAnswer = { owner: OWNER };
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string) =>
      String(url).includes('onlyAdmins=true')
        ? respond(adminsAnswer)
        : respond(groupAnswer)
    )
  );
  sendGroupAccessPing = vi.fn(async () => ({
    ok: true,
    reachedAdmins: 2,
    routed: false,
  }));
  sendMessage = vi.fn(async () => true);
  (window as any).reticulumChat = { sendGroupAccessPing };
  (window as any).sendMessage = sendMessage;
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  delete (window as any).reticulumChat;
});

const notify = (reason: 'j' | 'r', reticulumChatEnabled = true) =>
  notifyGroupAdmins({
    account: ME,
    groupId: 7,
    groupName: 'Group Seven',
    reason,
    reticulumChatEnabled,
  });

describe('readGroupAdminAddresses', () => {
  it('lists the owner first, once', async () => {
    await expect(readGroupAdminAddresses(7)).resolves.toEqual([OWNER, ADMIN]);
  });

  it("leaves out Core's null owner, which owns groups such as MINTER", async () => {
    // As Core answers for group 694: the null owner is also listed as admin.
    groupAnswer = { owner: NULL_GROUP_OWNER_ADDRESS };
    adminsAnswer = {
      members: [{ member: ADMIN }, { member: NULL_GROUP_OWNER_ADDRESS }],
    };
    await expect(readGroupAdminAddresses(7)).resolves.toEqual([ADMIN]);
  });

  it('is unknown, not empty, when Core answers neither question', async () => {
    adminsAnswer = new Error('down');
    groupAnswer = new Error('down');
    await expect(readGroupAdminAddresses(7)).resolves.toBeNull();
  });
});

describe('notifyGroupAdmins', () => {
  it("reports how many admins' Hubs took the note", async () => {
    await expect(notify('r')).resolves.toEqual({ kind: 'sent', count: 2 });
    expect(sendGroupAccessPing).toHaveBeenCalledWith(7, 'r', [OWNER, ADMIN]);
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it('never sends the note to its own account', async () => {
    adminsAnswer = { members: [{ member: ME }, { member: ADMIN }] };
    groupAnswer = { owner: ME };
    await notify('j');
    expect(sendGroupAccessPing).toHaveBeenCalledWith(7, 'j', [ADMIN]);
  });

  it('says so when it was sent a few minutes ago', async () => {
    sendGroupAccessPing.mockResolvedValue({
      ok: false,
      reason: 'cooldown',
      retryAfterMs: 60_000,
    });
    await expect(notify('j')).resolves.toEqual({ kind: 'cooldown' });
  });

  it('falls back to the direct message to the owner for a key request no admin took', async () => {
    sendGroupAccessPing.mockResolvedValue({
      ok: true,
      reachedAdmins: 0,
      routed: true,
    });
    await expect(notify('r')).resolves.toEqual({ kind: 'offline' });
    expect(sendMessage).toHaveBeenCalledWith(
      'notifyAdminRegenerateSecretKey',
      { adminAddress: OWNER, groupName: 'Group Seven' },
      60_000
    );
    // A second press soon after sends no second message.
    await expect(notify('r')).resolves.toEqual({ kind: 'cooldown' });
    expect(sendMessage).toHaveBeenCalledTimes(1);
  });

  it('lets the direct message go again after its cooldown', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    sendGroupAccessPing.mockResolvedValue({ ok: false, reason: 'unsent' });
    await notify('r');
    vi.setSystemTime(Date.now() + NOTIFY_ADMINS_COOLDOWN_MS);
    await notify('r');
    expect(sendMessage).toHaveBeenCalledTimes(2);
  });

  it('sends no direct message for a join request: Core already lists it', async () => {
    sendGroupAccessPing.mockResolvedValue({
      ok: true,
      reachedAdmins: 0,
      routed: true,
    });
    await expect(notify('j')).resolves.toEqual({ kind: 'offline' });
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it("says a join note failed when it didn't go out", async () => {
    sendGroupAccessPing.mockResolvedValue({
      ok: false,
      reason: 'signing-failed',
    });
    await expect(notify('j')).resolves.toEqual({ kind: 'failed' });
    sendGroupAccessPing.mockRejectedValue(new Error('no main'));
    await expect(notify('j')).resolves.toEqual({ kind: 'failed' });
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it('says a key request failed when only a routed copy went, and tries the message again', async () => {
    sendGroupAccessPing.mockResolvedValue({
      ok: true,
      reachedAdmins: 0,
      routed: true,
    });
    sendMessage.mockResolvedValue({ error: 'wallet locked' });
    // Nothing lasting waits for the admins: not "they'll see it".
    await expect(notify('r')).resolves.toEqual({ kind: 'failed' });
    // Main holds the note back now, but the direct message is still owed.
    sendGroupAccessPing.mockResolvedValue({
      ok: false,
      reason: 'cooldown',
      retryAfterMs: 60_000,
    });
    sendMessage.mockResolvedValue(true);
    await expect(notify('r')).resolves.toEqual({ kind: 'offline' });
    expect(sendMessage).toHaveBeenCalledTimes(2);
  });

  it('sends the direct message for a null-owned group to a real admin', async () => {
    groupAnswer = { owner: NULL_GROUP_OWNER_ADDRESS };
    adminsAnswer = {
      members: [{ member: NULL_GROUP_OWNER_ADDRESS }, { member: ADMIN }],
    };
    await expect(notify('r', false)).resolves.toEqual({
      kind: 'sent',
      count: 1,
    });
    expect(sendMessage).toHaveBeenCalledWith(
      'notifyAdminRegenerateSecretKey',
      { adminAddress: ADMIN, groupName: 'Group Seven' },
      60_000
    );
  });

  it('sends only the direct message with Reticulum chat off', async () => {
    await expect(notify('r', false)).resolves.toEqual({
      kind: 'sent',
      count: 1,
    });
    expect(sendGroupAccessPing).not.toHaveBeenCalled();
    expect(sendMessage).toHaveBeenCalledTimes(1);
  });

  it('fails when nothing went anywhere', async () => {
    sendGroupAccessPing.mockResolvedValue({ ok: false, reason: 'unsent' });
    sendMessage.mockResolvedValue({ error: 'no route' });
    await expect(notify('r')).resolves.toEqual({ kind: 'failed' });
  });

  it("fails without sending when the admins can't be read", async () => {
    adminsAnswer = new Error('down');
    groupAnswer = new Error('down');
    await expect(notify('r')).resolves.toEqual({ kind: 'failed' });
    expect(sendGroupAccessPing).not.toHaveBeenCalled();
    expect(sendMessage).not.toHaveBeenCalled();
  });
});
