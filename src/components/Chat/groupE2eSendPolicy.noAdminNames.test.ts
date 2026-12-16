import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  GROUP_KEY_AWAIT_MS,
  GroupE2eKeyLoader,
  type GroupKeyLoaderDeps,
  type GroupKeyStates,
} from '../Group/groupE2eKeyLoader';
import { decideGroupSend } from './groupE2eSendPolicy';

let states: GroupKeyStates = {};
let now = 1_000_000;
let loader: GroupE2eKeyLoader;

const settle = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

beforeEach(() => {
  vi.useFakeTimers();
  now = 1_000_000;
  states = {};
});
afterEach(() => {
  loader?.dispose();
  vi.useRealTimers();
});

/**
 * A loader for group 5 (and `otherGroups`) whose key lists answer `first`
 * on the first load and `no_admin_names` after: no current admin has a
 * registered name, so a key file published under a name its admin no longer
 * holds can't be found.
 */
const start = async (
  first: 'no_admin_names' | 'no_file',
  recorded: () => boolean | Promise<boolean> = () => true,
  otherGroups: number[] = []
) => {
  let loads = 0;
  const mark = vi.fn<GroupKeyLoaderDeps['mark']>(async () => recorded());
  loader = new GroupE2eKeyLoader({
    account: 'QaccountOne',
    load: vi.fn<GroupKeyLoaderDeps['load']>(async (groupId, scope) => ({
      status: loads++ === 0 ? first : 'no_admin_names',
      groupId,
      scope,
      entries: [],
      collisions: [],
    })),
    sendKeys: vi.fn<GroupKeyLoaderDeps['sendKeys']>(async () => ({ ok: true })),
    getMarked: vi.fn<GroupKeyLoaderDeps['getMarked']>(async () => ({
      ok: true,
      groupIds: [],
    })),
    mark,
    onStates: (next) => {
      states = next;
    },
    random: () => 0,
    now: () => now,
  });
  loader.setGroups(
    [5, ...otherGroups].map((groupId) => ({ groupId, isAdmin: false }))
  );
  await settle();
  return mark;
};

/** The first-key notice of an admin of group 5, as main validated it. */
const firstKeyNotice = () =>
  loader.groupKeyNotice({
    groupId: 5,
    scope: 'g',
    keyNumber: 1,
    fingerprint: '0011223344556677',
    memberCount: 2,
    kind: 'f',
    signer: 'QadminTwo',
    receivedAt: 1,
  });

const decide = () =>
  decideGroupSend({
    sendSwitchOn: true,
    isPrivate: true,
    keyState: states['5'],
    wantScope: 'g',
    account: 'QaccountOne',
    groupId: 5,
    locked: false,
    now,
  });

/** Past the notice's wait, with nothing else changed. */
const endNoticeWait = async () => {
  now += GROUP_KEY_AWAIT_MS + 1;
  await vi.advanceTimersByTimeAsync(GROUP_KEY_AWAIT_MS + 1);
  await settle();
};

describe('a private group none of whose admins has a registered name', () => {
  it('is plain while no key notice was seen for it', async () => {
    await start('no_admin_names');
    expect(decide()).toEqual({ mode: 'plain' });
  });

  it('records a first-key notice at once and keeps waiting after the notice wait ends', async () => {
    const mark = await start('no_admin_names');
    firstKeyNotice();
    await settle();
    expect(decide().mode).toBe('wait');
    expect(mark).toHaveBeenCalledWith(5, 'key_notice');

    await endNoticeWait();
    expect(states['5'].g.awaitingKey).toBeUndefined();
    expect(states['5'].g.marked).toBe(true);
    expect(decide()).toEqual({ mode: 'wait', reason: 'check_failed' });
  });

  it('keeps waiting while main writes the record of a first-key notice', async () => {
    // Writing the record takes a while; meanwhile another group's list is
    // loaded, and the states go out again with this list's load half done.
    let writeRecord: (written: boolean) => void = () => {};
    const mark = await start(
      'no_admin_names',
      () =>
        new Promise<boolean>((resolve) => {
          writeRecord = resolve;
        }),
      [6]
    );
    firstKeyNotice();
    await settle();
    expect(mark).toHaveBeenCalledWith(5, 'key_notice');
    loader.reload(6);
    await settle();
    expect(decide()).toEqual({ mode: 'wait', reason: 'check_failed' });

    // Recorded: it encrypts, and waits for the key the notice named.
    writeRecord(true);
    await settle();
    expect(states['5'].g.marked).toBe(true);
    expect(decide()).toMatchObject({ mode: 'wait', reason: 'awaiting_key' });
  });

  it('records a first-key notice seen before the list found no admin with a name', async () => {
    // The first load finds no key file; the notice's load after it finds
    // that its admin no longer has a name.
    const mark = await start('no_file');
    expect(states['5'].g.state).toBe('no_key');
    firstKeyNotice();
    await settle();
    expect(states['5'].g).toMatchObject({
      errorReason: 'no_admin_names',
      marked: true,
    });
    expect(mark).toHaveBeenCalledWith(5, 'key_notice');

    await endNoticeWait();
    expect(decide()).toEqual({ mode: 'wait', reason: 'check_failed' });
  });

  it('keeps waiting when recording the notice repeatedly fails past the deadline', async () => {
    const mark = await start('no_admin_names', () => false);
    firstKeyNotice();
    await settle();
    await endNoticeWait();
    expect(mark.mock.calls.length).toBeGreaterThan(1);
    expect(states['5'].g.awaitingKey).toBeUndefined();
    expect(decide().mode).toBe('wait');
  });

  it('records a first-key notice on a later load when recording fails once', async () => {
    // Main's record can't be written once (its chat busy), then can.
    let tries = 0;
    const mark = await start('no_admin_names', () => tries++ > 0);
    firstKeyNotice();
    await settle();
    expect(mark).toHaveBeenCalledTimes(1);
    expect(states['5'].g.marked).toBe(false);

    // The list is looked at again (every 30 s while a key is waited for,
    // then every 2 minutes), well past the notice's wait.
    for (let i = 0; i < 20; i++) {
      now += 30_000;
      await vi.advanceTimersByTimeAsync(30_000);
      await settle();
    }
    expect(mark.mock.calls.length).toBeGreaterThan(1);
    expect(states['5'].g.marked).toBe(true);
    expect(decide()).toEqual({ mode: 'wait', reason: 'check_failed' });
  });
});
