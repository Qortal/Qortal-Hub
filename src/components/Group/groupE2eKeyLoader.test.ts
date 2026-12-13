import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
} from 'vitest';
import {
  bytesToBase64,
  keyFingerprint,
} from '../../../electron/src/reticulum-e2e';
import {
  GROUP_KEY_AWAIT_LOOK_MS,
  GROUP_KEY_AWAIT_MS,
  GROUP_KEY_HANDOVER_RETRY_MS,
  GROUP_KEY_MAX_CONCURRENT_LOADS,
  GROUP_KEY_MAX_PER_LIST,
  GROUP_KEY_NEEDED_INTERVAL_MS,
  GROUP_KEY_NOTICE_MAX_AHEAD,
  GROUP_KEY_NOTICE_RELOAD_INTERVAL_MS,
  GROUP_KEY_RELOAD_JITTER_MS,
  GROUP_KEY_RELOAD_MIN_MS,
  GROUP_KEY_RETRY_MS,
  GroupE2eKeyLoader,
  groupKeysForMain,
  privateGroupIdsFromProperties,
  type GroupKeyLoaderDeps,
  type GroupKeyStates,
} from './groupE2eKeyLoader';
import type { GroupKeyUnionResult } from './groupKeyUnionLoader';
import {
  dropGroupSendingKeys,
  getGroupSendingKey,
} from '../../lib/reticulum/e2eGroupKeys';
import type { GroupKeyUnionEntry } from './groupKeyUnion';

const ACCOUNT = 'QaccountOne';
const keyBytes = (fill: number) => new Uint8Array(32).fill(fill);

const entry = (
  keyNumber: number,
  fill: number,
  extra: Record<string, unknown> = {}
): GroupKeyUnionEntry => ({
  keyNumber,
  fingerprint: keyFingerprint(keyBytes(fill)),
  entry: { messageKey: bytesToBase64(keyBytes(fill)), ...extra },
  publisher: 'Admin One',
  publishedAt: 100,
  current: false,
});

const result = (
  groupId: number,
  scope: 'g' | 'a',
  status: GroupKeyUnionResult['status'],
  entries: GroupKeyUnionEntry[] = []
): GroupKeyUnionResult => ({
  status,
  groupId,
  scope,
  entries,
  collisions: [],
});

type Answer = GroupKeyUnionResult | (() => Promise<GroupKeyUnionResult>);

let answers: Map<string, Answer>;
let load: Mock<GroupKeyLoaderDeps['load']>;
let sendKeys: Mock<GroupKeyLoaderDeps['sendKeys']>;
let getMarked: Mock<GroupKeyLoaderDeps['getMarked']>;
let mark: Mock<GroupKeyLoaderDeps['mark']>;
let states: GroupKeyStates;
let loader: GroupE2eKeyLoader;
let now: number;

const answer = (groupId: number, scope: 'g' | 'a', value: Answer) =>
  answers.set(`${groupId}:${scope}`, value);

const makeLoader = (random = 0) => {
  loader = new GroupE2eKeyLoader({
    account: ACCOUNT,
    load,
    sendKeys,
    getMarked,
    mark,
    onStates: (next) => {
      states = next;
    },
    random: () => random,
    now: () => now,
  });
  return loader;
};

const settle = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

const loadsOf = (groupId: number, scope: 'g' | 'a') =>
  load.mock.calls.filter(([id, s]) => id === groupId && s === scope).length;

beforeEach(() => {
  vi.useFakeTimers();
  now = 1_000_000;
  answers = new Map();
  states = {};
  load = vi.fn<GroupKeyLoaderDeps['load']>(async (groupId, scope) => {
    const value = answers.get(`${groupId}:${scope}`);
    if (typeof value === 'function') return value();
    return value ?? result(groupId, scope, 'no_file');
  });
  sendKeys = vi.fn<GroupKeyLoaderDeps['sendKeys']>(async () => ({ ok: true }));
  getMarked = vi.fn<GroupKeyLoaderDeps['getMarked']>(async () => ({
    ok: true,
    groupIds: [],
  }));
  mark = vi.fn<GroupKeyLoaderDeps['mark']>(async () => true);
});

afterEach(() => {
  loader?.dispose();
  vi.useRealTimers();
});

describe('key states', () => {
  it.each([
    ['ok', 'covered', undefined],
    ['not_in_file', 'not_covered', undefined],
    ['no_file', 'no_key', undefined],
    ['no_admin_names', 'error', 'no_admin_names'],
    ['network', 'error', 'network'],
  ] as const)('%s → %s', async (status, state, reason) => {
    answer(
      5,
      'g',
      result(5, 'g', status, status === 'ok' ? [entry(1, 1)] : [])
    );
    makeLoader().setGroups([{ groupId: 5, isAdmin: false }]);
    await settle();
    expect(states['5'].g?.state).toBe(state);
    expect(states['5'].g?.errorReason).toBe(reason);
  });

  it("no admin names with a kept file that didn't open: couldn't check", async () => {
    answer(5, 'g', {
      ...result(5, 'g', 'no_admin_names'),
      keptUnread: true,
    });
    makeLoader().setGroups([{ groupId: 5, isAdmin: false }]);
    await settle();
    expect(states['5'].g).toMatchObject({
      state: 'error',
      errorReason: 'network',
    });
  });

  it('is loading until the first load ends', async () => {
    answer(5, 'g', () => new Promise(() => undefined));
    makeLoader().setGroups([{ groupId: 5, isAdmin: false }]);
    await settle();
    expect(states['5'].g?.state).toBe('loading');
  });

  it("no file in a group that encrypts: couldn't check, never no key", async () => {
    getMarked.mockResolvedValue({ ok: true, groupIds: [5] });
    makeLoader().setGroups([{ groupId: 5, isAdmin: false }]);
    await settle();
    expect(states['5'].g).toMatchObject({
      state: 'error',
      errorReason: 'no_file',
      marked: true,
    });
  });

  it("no file while the encrypting record can't be read: couldn't check", async () => {
    getMarked.mockResolvedValue({ ok: false, error: 'ipc_failed' });
    makeLoader().setGroups([{ groupId: 5, isAdmin: false }]);
    await settle();
    expect(states['5'].g).toMatchObject({
      state: 'error',
      errorReason: 'marker',
      marked: null,
    });
  });

  it('a failed reload keeps what an earlier load found', async () => {
    answer(5, 'g', result(5, 'g', 'ok', [entry(1, 1)]));
    makeLoader().setGroups([{ groupId: 5, isAdmin: false }]);
    await settle();
    answer(5, 'g', result(5, 'g', 'network'));
    loader.reload(5);
    await settle();
    expect(states['5'].g?.state).toBe('covered');
  });
});

describe('keys to main', () => {
  it("hands main every key in main's form, a 2024 entry's nonce kept", async () => {
    answer(
      5,
      'g',
      result(5, 'g', 'ok', [entry(2, 2), entry(1, 1, { nonce: 'old-nonce' })])
    );
    makeLoader().setGroups([{ groupId: 5, isAdmin: false }]);
    await settle();
    expect(sendKeys).toHaveBeenCalledWith({
      account: ACCOUNT,
      group: [
        {
          groupId: 5,
          scope: 'g',
          keyNumber: 2,
          fingerprint: keyFingerprint(keyBytes(2)),
          key: bytesToBase64(keyBytes(2)),
        },
        {
          groupId: 5,
          scope: 'g',
          keyNumber: 1,
          fingerprint: keyFingerprint(keyBytes(1)),
          key: bytesToBase64(keyBytes(1)),
          nonce: 'old-nonce',
        },
      ],
    });
  });

  it('turns a loosely written key into canonical base64', () => {
    const loose = bytesToBase64(keyBytes(3)).replace(/=+$/, '');
    const [forMain] = groupKeysForMain(9, 'a', [
      { ...entry(1, 3), entry: { messageKey: loose } },
    ]);
    expect(forMain.key).toBe(bytesToBase64(keyBytes(3)));
  });

  it('hands main the keys of a member not in the newest file too', async () => {
    answer(5, 'g', result(5, 'g', 'not_in_file', [entry(1, 1)]));
    makeLoader().setGroups([{ groupId: 5, isAdmin: false }]);
    await settle();
    expect(sendKeys).toHaveBeenCalledTimes(1);
    expect(states['5'].g?.state).toBe('not_covered');
  });

  it('loads the admin key only where the account is an admin', async () => {
    answer(6, 'a', result(6, 'a', 'ok', [entry(1, 6)]));
    makeLoader().setGroups([
      { groupId: 5, isAdmin: false },
      { groupId: 6, isAdmin: true },
    ]);
    await settle();
    expect(loadsOf(5, 'a')).toBe(0);
    expect(loadsOf(6, 'a')).toBe(1);
    expect(states['6'].a?.state).toBe('covered');
  });

  it("stops a list that isn't wanted any more", async () => {
    makeLoader().setGroups([{ groupId: 6, isAdmin: true }]);
    await settle();
    loader.setGroups([{ groupId: 6, isAdmin: false }]);
    await settle();
    expect(states['6'].a).toBeUndefined();
    await vi.advanceTimersByTimeAsync(GROUP_KEY_RELOAD_MIN_MS * 2);
    expect(loadsOf(6, 'a')).toBe(1);
  });
});

describe('the group marker', () => {
  it('records a group as encrypting when a key entry lists its recipients', async () => {
    answer(5, 'g', result(5, 'g', 'ok', [entry(2, 2, { recipients: ['Qa'] })]));
    makeLoader().setGroups([{ groupId: 5, isAdmin: false }]);
    await settle();
    expect(mark).toHaveBeenCalledWith(5, 'recipients');
    expect(states['5'].g?.marked).toBe(true);
    // Once recorded, not again.
    loader.reload(5);
    await settle();
    expect(mark).toHaveBeenCalledTimes(1);
  });

  it('does not record it from older entries without recipients', async () => {
    answer(5, 'g', result(5, 'g', 'ok', [entry(1, 1)]));
    makeLoader().setGroups([{ groupId: 5, isAdmin: false }]);
    await settle();
    expect(mark).not.toHaveBeenCalled();
  });

  it('does not record it from the admin key', async () => {
    answer(6, 'a', result(6, 'a', 'ok', [entry(1, 6, { recipients: ['Qa'] })]));
    makeLoader().setGroups([{ groupId: 6, isAdmin: true }]);
    await settle();
    expect(mark).not.toHaveBeenCalled();
  });

  it('records it on a validated key notice and loads the keys again', async () => {
    makeLoader().setGroups([{ groupId: 5, isAdmin: false }]);
    await settle();
    await loader.keyNotice(5);
    await settle();
    expect(mark).toHaveBeenCalledWith(5, 'key_notice');
    expect(loadsOf(5, 'g')).toBe(2);
    expect(states['5'].g?.marked).toBe(true);
  });

  it('ignores a key notice for a group the account is not in', async () => {
    makeLoader().setGroups([{ groupId: 5, isAdmin: false }]);
    await settle();
    await loader.keyNotice(8);
    expect(mark).not.toHaveBeenCalled();
  });
});

describe('when keys are loaded again', () => {
  it('every 10 to 15 minutes for a covered list', async () => {
    answer(5, 'g', result(5, 'g', 'ok', [entry(1, 1)]));
    makeLoader(0.5).setGroups([{ groupId: 5, isAdmin: false }]);
    await settle();
    const wait = GROUP_KEY_RELOAD_MIN_MS + GROUP_KEY_RELOAD_JITTER_MS * 0.5;
    await vi.advanceTimersByTimeAsync(wait - 1);
    expect(loadsOf(5, 'g')).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(loadsOf(5, 'g')).toBe(2);
  });

  it.each(['not_in_file', 'network'] as const)(
    'every 2 minutes after %s in a group that encrypts',
    async (status) => {
      getMarked.mockResolvedValue({ ok: true, groupIds: [5] });
      answer(5, 'g', result(5, 'g', status));
      makeLoader().setGroups([{ groupId: 5, isAdmin: false }]);
      await settle();
      await vi.advanceTimersByTimeAsync(GROUP_KEY_RETRY_MS);
      expect(loadsOf(5, 'g')).toBe(2);
    }
  );

  it.each(['not_in_file', 'network', 'no_admin_names'] as const)(
    "every 10 to 15 minutes after %s in a group that doesn't encrypt",
    async (status) => {
      answer(5, 'g', result(5, 'g', status));
      makeLoader().setGroups([{ groupId: 5, isAdmin: false }]);
      await settle();
      await vi.advanceTimersByTimeAsync(GROUP_KEY_RELOAD_MIN_MS - 1);
      expect(loadsOf(5, 'g')).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(loadsOf(5, 'g')).toBe(2);
    }
  );

  it('every 2 minutes while a group that encrypts has no key file', async () => {
    getMarked.mockResolvedValue({ ok: true, groupIds: [5] });
    makeLoader().setGroups([{ groupId: 5, isAdmin: false }]);
    await settle();
    await vi.advanceTimersByTimeAsync(GROUP_KEY_RETRY_MS);
    expect(loadsOf(5, 'g')).toBe(2);
  });

  it('when main needs a newer key, at most once per group every 3 minutes', async () => {
    answer(5, 'g', result(5, 'g', 'ok', [entry(1, 1)]));
    makeLoader().setGroups([{ groupId: 5, isAdmin: false }]);
    await settle();
    loader.keysNeeded({ groupId: 5, scope: 'g', keyNumber: 2 });
    await settle();
    expect(loadsOf(5, 'g')).toBe(2);
    now += GROUP_KEY_NEEDED_INTERVAL_MS - 1;
    loader.keysNeeded({ groupId: 5, scope: 'g', keyNumber: 3 });
    await settle();
    expect(loadsOf(5, 'g')).toBe(2);
    now += 1;
    loader.keysNeeded({ groupId: 5, scope: 'g', keyNumber: 3 });
    await settle();
    expect(loadsOf(5, 'g')).toBe(3);
  });

  it("never loads the admin key for main's request when the account isn't an admin", async () => {
    makeLoader().setGroups([{ groupId: 5, isAdmin: false }]);
    await settle();
    loader.keysNeeded({ groupId: 5, scope: 'a', keyNumber: 1 });
    await settle();
    expect(loadsOf(5, 'a')).toBe(0);
  });

  it('hands main a key it already holds again instead of downloading', async () => {
    answer(5, 'g', result(5, 'g', 'ok', [entry(2, 2)]));
    makeLoader().setGroups([{ groupId: 5, isAdmin: false }]);
    await settle();
    sendKeys.mockClear();
    loader.keysNeeded({ groupId: 5, scope: 'g', keyNumber: 2 });
    await settle();
    expect(loadsOf(5, 'g')).toBe(1);
    expect(sendKeys).toHaveBeenCalledTimes(1);
  });

  it('runs one load per list at a time', async () => {
    let finish: (value: GroupKeyUnionResult) => void = () => undefined;
    answer(
      5,
      'g',
      () =>
        new Promise((resolve) => {
          finish = resolve;
        })
    );
    makeLoader().setGroups([{ groupId: 5, isAdmin: false }]);
    await settle();
    loader.reload(5);
    loader.reload(5);
    await settle();
    expect(loadsOf(5, 'g')).toBe(1);
    answer(5, 'g', result(5, 'g', 'ok', [entry(1, 1)]));
    finish(result(5, 'g', 'ok', [entry(1, 1)]));
    await settle();
    // The reloads asked meanwhile run once after it.
    expect(loadsOf(5, 'g')).toBe(2);
  });
});

describe('lock, sign-out and another account', () => {
  it('pauses while locked, drops the opened keys, and loads again on unlock', async () => {
    answer(5, 'g', result(5, 'g', 'ok', [entry(1, 1)]));
    makeLoader().setGroups([{ groupId: 5, isAdmin: false }]);
    await settle();
    loader.setLocked(true);
    sendKeys.mockClear();
    // Nothing held is handed over while locked, or after it.
    await loader.resendKeys();
    expect(sendKeys).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(GROUP_KEY_RELOAD_MIN_MS * 3);
    loader.reload(5);
    loader.keysNeeded({ groupId: 5, scope: 'g', keyNumber: 9 });
    await settle();
    expect(loadsOf(5, 'g')).toBe(1);

    loader.setLocked(false);
    await settle();
    expect(loadsOf(5, 'g')).toBe(2);
    expect(sendKeys).toHaveBeenCalledTimes(1);
  });

  it('after an unlock whose first load fails, no key seals until the load 2 minutes later opens the list', async () => {
    getMarked.mockResolvedValue({ ok: true, groupIds: [5] });
    answer(5, 'g', result(5, 'g', 'ok', [{ ...entry(4, 4), current: true }]));
    makeLoader(0).setGroups([{ groupId: 5, isAdmin: false }]);
    await settle();
    const sendingKey = () =>
      getGroupSendingKey({ account: ACCOUNT, groupId: 5, scope: 'g' });
    expect(sendingKey()?.keyNumber).toBe(4);
    loader.setLocked(true);
    answer(5, 'g', result(5, 'g', 'network'));
    loader.setLocked(false);
    await settle();
    expect(loadsOf(5, 'g')).toBe(2);
    // The list couldn't be checked; its keys went with the lock.
    expect(states['5'].g).toMatchObject({
      state: 'error',
      errorReason: 'network',
    });
    expect(sendingKey()).toBeNull();
    answer(5, 'g', result(5, 'g', 'ok', [{ ...entry(4, 4), current: true }]));
    await vi.advanceTimersByTimeAsync(GROUP_KEY_RETRY_MS);
    expect(loadsOf(5, 'g')).toBe(3);
    expect(sendingKey()?.keyNumber).toBe(4);
  });

  it('drops a load that ends after Hub locked', async () => {
    let finish: (value: GroupKeyUnionResult) => void = () => undefined;
    answer(
      5,
      'g',
      () =>
        new Promise((resolve) => {
          finish = resolve;
        })
    );
    makeLoader().setGroups([{ groupId: 5, isAdmin: false }]);
    await settle();
    loader.setLocked(true);
    finish(result(5, 'g', 'ok', [entry(1, 1)]));
    await settle();
    expect(sendKeys).not.toHaveBeenCalled();
    expect(states['5'].g?.state).toBe('loading');
  });

  it('drops a load from before a lock even when Hub is unlocked before it ends', async () => {
    let finish: (value: GroupKeyUnionResult) => void = () => undefined;
    load.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        })
    );
    load.mockImplementation(() => new Promise(() => undefined));
    makeLoader().setGroups([{ groupId: 5, isAdmin: false }]);
    await settle();
    loader.setLocked(true);
    loader.setLocked(false);
    await settle();
    finish(result(5, 'g', 'ok', [entry(1, 1)]));
    await settle();
    expect(sendKeys).not.toHaveBeenCalled();
  });

  it('holds no key from before a lock after Hub is unlocked', async () => {
    answer(5, 'g', result(5, 'g', 'ok', [entry(1, 1)]));
    makeLoader().setGroups([{ groupId: 5, isAdmin: false }]);
    await settle();
    // After unlocking, the keys come only from a new load.
    load.mockImplementation(() => new Promise(() => undefined));
    loader.setLocked(true);
    loader.setLocked(false);
    sendKeys.mockClear();
    await loader.resendKeys();
    expect(sendKeys).not.toHaveBeenCalled();
  });

  it('tells the running load to give up when Hub locks', async () => {
    let isCurrent: () => boolean = () => true;
    load.mockImplementationOnce(async (_id, _scope, options) => {
      isCurrent = options.isCurrent;
      return new Promise(() => undefined);
    });
    makeLoader().setGroups([{ groupId: 5, isAdmin: false }]);
    await settle();
    expect(isCurrent()).toBe(true);
    loader.setLocked(true);
    expect(isCurrent()).toBe(false);
  });

  it('forgets the opened files on lock', async () => {
    let cache: Map<string, unknown> | undefined;
    load.mockImplementation(async (groupId, scope, options) => {
      cache = options.cache;
      cache?.set('file', { kind: 'opened' });
      return result(groupId, scope, 'ok', [entry(1, 1)]);
    });
    makeLoader().setGroups([{ groupId: 5, isAdmin: false }]);
    await settle();
    expect(cache?.size).toBe(1);
    loader.setLocked(true);
    expect(cache?.size).toBe(0);
  });

  it('after sign-out or another account, loads nothing and sends nothing', async () => {
    let finish: (value: GroupKeyUnionResult) => void = () => undefined;
    answer(
      5,
      'g',
      () =>
        new Promise((resolve) => {
          finish = resolve;
        })
    );
    makeLoader().setGroups([{ groupId: 5, isAdmin: false }]);
    await settle();
    loader.dispose();
    finish(result(5, 'g', 'ok', [entry(1, 1)]));
    await settle();
    await vi.advanceTimersByTimeAsync(GROUP_KEY_RELOAD_MIN_MS * 3);
    loader.setGroups([{ groupId: 5, isAdmin: false }]);
    loader.reload(5);
    await settle();
    expect(loadsOf(5, 'g')).toBe(1);
    expect(sendKeys).not.toHaveBeenCalled();
  });

  it('hands every held key over again when main starts again', async () => {
    answer(5, 'g', result(5, 'g', 'ok', [entry(1, 1)]));
    answer(6, 'g', result(6, 'g', 'ok', [entry(1, 6)]));
    makeLoader().setGroups([
      { groupId: 5, isAdmin: false },
      { groupId: 6, isAdmin: false },
    ]);
    await settle();
    sendKeys.mockClear();
    await loader.resendKeys();
    // One call per list, so no call outgrows what main takes at once.
    expect(sendKeys).toHaveBeenCalledTimes(2);
    expect(
      sendKeys.mock.calls.map(([input]) =>
        input.group.map((key: { groupId: number }) => key.groupId)
      )
    ).toEqual([[5], [6]]);
  });
});

describe('after a key update', () => {
  it("a newer key file that can't be read yet: couldn't check, not covered at the old key", async () => {
    getMarked.mockResolvedValue({ ok: true, groupIds: [5] });
    answer(5, 'g', {
      ...result(5, 'g', 'ok', [entry(3, 3)]),
      newestPublishedAt: 1000,
      publisher: 'Admin One',
    });
    makeLoader().setGroups([{ groupId: 5, isAdmin: false }]);
    await settle();
    expect(states['5'].g?.state).toBe('covered');
    answer(5, 'g', {
      ...result(5, 'g', 'network', [entry(3, 3)]),
      newestPublishedAt: 2000,
      publisher: 'Admin One',
    });
    loader.reload(5);
    await settle();
    expect(states['5'].g?.state).toBe('error');
    expect(states['5'].g?.errorReason).toBe('network');
    expect(states['5'].g?.newestPublishedAt).toBe(2000);
    await vi.advanceTimersByTimeAsync(GROUP_KEY_RETRY_MS);
    expect(loadsOf(5, 'g')).toBe(3);
  });

  it('a failed reload that saw the same newest file keeps covered', async () => {
    answer(5, 'g', {
      ...result(5, 'g', 'ok', [entry(3, 3)]),
      newestPublishedAt: 1000,
    });
    makeLoader().setGroups([{ groupId: 5, isAdmin: false }]);
    await settle();
    answer(5, 'g', {
      ...result(5, 'g', 'network', [entry(3, 3)]),
      newestPublishedAt: 1000,
    });
    loader.reload(5);
    await settle();
    expect(states['5'].g?.state).toBe('covered');
  });

  it("main's request for one list right after one for the other list waits, it isn't dropped", async () => {
    answer(5, 'g', result(5, 'g', 'ok', [entry(3, 3)]));
    answer(5, 'a', result(5, 'a', 'ok', [entry(3, 30)]));
    makeLoader().setGroups([{ groupId: 5, isAdmin: true }]);
    await settle();
    loader.keysNeeded({ groupId: 5, scope: 'a', keyNumber: 4 });
    await settle();
    expect(loadsOf(5, 'a')).toBe(2);
    now += 5_000;
    loader.keysNeeded({ groupId: 5, scope: 'g', keyNumber: 4 });
    await settle();
    expect(loadsOf(5, 'g')).toBe(1);
    now += GROUP_KEY_NEEDED_INTERVAL_MS - 5_000;
    await vi.advanceTimersByTimeAsync(GROUP_KEY_NEEDED_INTERVAL_MS - 5_000);
    expect(loadsOf(5, 'g')).toBe(2);
  });

  it('looks for a key main asked for every 2 minutes until it is held', async () => {
    // Keys a current admin's file holds (the key looked for counts as held
    // only there).
    const current = (keyNumber: number, fill: number) => ({
      ...entry(keyNumber, fill),
      current: true,
    });
    answer(5, 'g', result(5, 'g', 'ok', [current(3, 3)]));
    makeLoader().setGroups([{ groupId: 5, isAdmin: false }]);
    await settle();
    loader.keysNeeded({ groupId: 5, scope: 'g', keyNumber: 4 });
    await settle();
    expect(loadsOf(5, 'g')).toBe(2);
    await vi.advanceTimersByTimeAsync(GROUP_KEY_RETRY_MS);
    expect(loadsOf(5, 'g')).toBe(3);
    answer(5, 'g', result(5, 'g', 'ok', [current(4, 4), current(3, 3)]));
    await vi.advanceTimersByTimeAsync(GROUP_KEY_RETRY_MS);
    expect(loadsOf(5, 'g')).toBe(4);
    // Held now: back to the long interval.
    await vi.advanceTimersByTimeAsync(GROUP_KEY_RELOAD_MIN_MS - 1);
    expect(loadsOf(5, 'g')).toBe(4);
  });

  it('the admin key without a file in a group that encrypts is never "no key"', async () => {
    getMarked.mockResolvedValue({ ok: true, groupIds: [5] });
    answer(5, 'g', result(5, 'g', 'ok', [entry(1, 1)]));
    answer(5, 'a', result(5, 'a', 'no_file'));
    makeLoader().setGroups([{ groupId: 5, isAdmin: true }]);
    await settle();
    expect(states['5'].a?.state).toBe('error');
    expect(states['5'].a?.errorReason).toBe('no_file');
  });

  it("no file and a failed fresh read of the record: couldn't check, even if an older read didn't list it", async () => {
    getMarked
      .mockResolvedValueOnce({ ok: true, groupIds: [] })
      .mockResolvedValue({ ok: false, error: 'not_running' });
    answer(5, 'g', result(5, 'g', 'no_file'));
    makeLoader().setGroups([{ groupId: 5, isAdmin: false }]);
    await settle();
    expect(states['5'].g?.state).toBe('error');
    expect(states['5'].g?.errorReason).toBe('marker');
  });
});

describe('handing keys to main', () => {
  it('tries again shortly when main refuses them', async () => {
    sendKeys.mockResolvedValueOnce({ ok: false, error: 'no_account' });
    answer(5, 'g', result(5, 'g', 'ok', [entry(1, 1)]));
    makeLoader().setGroups([{ groupId: 5, isAdmin: false }]);
    await settle();
    expect(sendKeys).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(GROUP_KEY_HANDOVER_RETRY_MS);
    expect(sendKeys).toHaveBeenCalledTimes(2);
    // Taken: not sent again.
    await vi.advanceTimersByTimeAsync(GROUP_KEY_HANDOVER_RETRY_MS * 3);
    expect(sendKeys).toHaveBeenCalledTimes(2);
    expect(loadsOf(5, 'g')).toBe(1);
  });

  it('sends only the highest keys main keeps, so a list fits one call', () => {
    const many = Array.from({ length: GROUP_KEY_MAX_PER_LIST + 10 }, (_, i) =>
      entry(GROUP_KEY_MAX_PER_LIST + 10 - i, (i % 250) + 1)
    );
    const keys = groupKeysForMain(5, 'g', many);
    expect(keys).toHaveLength(GROUP_KEY_MAX_PER_LIST);
    expect(keys[0].keyNumber).toBe(GROUP_KEY_MAX_PER_LIST + 10);
    expect(keys[keys.length - 1].keyNumber).toBe(11);
  });
});

describe('the load on the node', () => {
  it('runs only a few loads at a time', async () => {
    const pending: (() => void)[] = [];
    let running = 0;
    let most = 0;
    load.mockImplementation(async (groupId, scope) => {
      running++;
      most = Math.max(most, running);
      await new Promise<void>((resolve) => pending.push(resolve));
      running--;
      return result(groupId, scope, 'ok', [entry(1, 1)]);
    });
    makeLoader().setGroups(
      Array.from({ length: 10 }, (_, i) => ({ groupId: i + 1, isAdmin: true }))
    );
    await settle();
    expect(running).toBe(GROUP_KEY_MAX_CONCURRENT_LOADS);
    while (pending.length > 0) {
      pending.shift()?.();
      await settle();
    }
    expect(most).toBe(GROUP_KEY_MAX_CONCURRENT_LOADS);
    expect(load).toHaveBeenCalledTimes(20);
  });
});

describe('the private groups', () => {
  it("are the account's groups that aren't open", () => {
    expect(
      privateGroupIdsFromProperties({
        '5': { groupId: 5, isOpen: false },
        '6': { groupId: 6, isOpen: true },
        '7': { groupId: 7 },
        '8': { groupId: 8, isOpen: false },
      })
    ).toEqual([5, 8]);
    expect(privateGroupIdsFromProperties(null)).toEqual([]);
  });
});

describe('validated key notices', () => {
  const current = (
    keyNumber: number,
    fill: number,
    extra: Record<string, unknown> = {}
  ) => ({ ...entry(keyNumber, fill, extra), current: true });
  const notice = (over: Record<string, unknown> = {}) => ({
    groupId: 5,
    scope: 'g' as const,
    keyNumber: 3,
    fingerprint: '0011223344556677',
    memberCount: 2,
    kind: 'n' as const,
    signer: 'QadminTwo',
    receivedAt: 1,
    ...over,
  });
  const advance = async (ms: number) => {
    now += ms;
    await vi.advanceTimersByTimeAsync(ms);
    await settle();
  };

  it('records the group as encrypting and loads its list again', async () => {
    answer(5, 'g', result(5, 'g', 'ok', [current(3, 3)]));
    makeLoader().setGroups([{ groupId: 5, isAdmin: false }]);
    await settle();
    const before = loadsOf(5, 'g');
    loader.groupKeyNotice(notice());
    await settle();
    expect(mark).toHaveBeenCalledWith(5, 'key_notice');
    expect(states['5'].g?.marked).toBe(true);
    expect(loadsOf(5, 'g')).toBe(before + 1);
  });

  it('makes new messages wait for a newer key it names, until that key is held', async () => {
    answer(5, 'g', result(5, 'g', 'ok', [current(2, 2)]));
    makeLoader().setGroups([{ groupId: 5, isAdmin: false }]);
    await settle();
    expect(loader.groupKeyNotice(notice())).toBe(true);
    await settle();
    expect(states['5'].g?.awaitingKey).toEqual({
      keyNumber: 3,
      until: now + GROUP_KEY_AWAIT_MS,
    });
    // Still not held at the 2-minute retry.
    await advance(GROUP_KEY_RETRY_MS - 30_000);
    expect(states['5'].g?.awaitingKey?.keyNumber).toBe(3);
    // QDN has the new file 90 seconds in: the wait ends with the load that
    // holds it, before its 2 minutes are up.
    answer(5, 'g', result(5, 'g', 'ok', [current(3, 3), current(2, 2)]));
    loader.reload(5);
    await settle();
    expect(states['5'].g?.keyNumber).toBe(3);
    expect(states['5'].g?.awaitingKey).toBeUndefined();
  });

  it('looks again every 2 minutes for the newer key a notice named', async () => {
    answer(5, 'g', result(5, 'g', 'ok', [current(2, 2)]));
    makeLoader().setGroups([{ groupId: 5, isAdmin: false }]);
    await settle();
    loader.groupKeyNotice(notice());
    await settle();
    answer(5, 'g', result(5, 'g', 'ok', [current(3, 3), current(2, 2)]));
    await advance(GROUP_KEY_RETRY_MS);
    expect(states['5'].g?.keyNumber).toBe(3);
  });

  it('stops waiting after 2 minutes when the newer key never comes', async () => {
    answer(5, 'g', result(5, 'g', 'ok', [current(2, 2)]));
    makeLoader().setGroups([{ groupId: 5, isAdmin: false }]);
    await settle();
    loader.groupKeyNotice(notice());
    await settle();
    expect(states['5'].g?.awaitingKey?.keyNumber).toBe(3);
    await advance(GROUP_KEY_AWAIT_MS - 1);
    expect(states['5'].g?.awaitingKey?.keyNumber).toBe(3);
    await advance(1);
    expect(states['5'].g?.awaitingKey).toBeUndefined();
    expect(states['5'].g?.state).toBe('covered');
  });

  it("doesn't make a running wait longer with another notice for that key", async () => {
    answer(5, 'g', result(5, 'g', 'ok', [current(2, 2)]));
    makeLoader().setGroups([{ groupId: 5, isAdmin: false }]);
    await settle();
    loader.groupKeyNotice(notice());
    await settle();
    const until = states['5'].g?.awaitingKey?.until;
    await advance(60_000);
    // Another notice for that key (another admin's) is acted on once only:
    // no new wait, nothing held again.
    expect(loader.groupKeyNotice(notice({ signer: 'QadminThree' }))).toBe(
      false
    );
    await settle();
    expect(states['5'].g?.awaitingKey?.until).toBe(until);
    // A newer key starts its own wait.
    loader.groupKeyNotice(notice({ keyNumber: 4 }));
    await settle();
    expect(states['5'].g?.awaitingKey).toEqual({
      keyNumber: 4,
      until: now + GROUP_KEY_AWAIT_MS,
    });
  });

  it("doesn't wait for a key already held", async () => {
    answer(5, 'g', result(5, 'g', 'ok', [current(3, 3)]));
    makeLoader().setGroups([{ groupId: 5, isAdmin: false }]);
    await settle();
    expect(loader.groupKeyNotice(notice())).toBe(false);
    await settle();
    expect(states['5'].g?.awaitingKey).toBeUndefined();
  });

  it('loads a group at most once every 3 minutes for notices', async () => {
    answer(5, 'g', result(5, 'g', 'ok', [current(2, 2)]));
    makeLoader().setGroups([{ groupId: 5, isAdmin: false }]);
    await settle();
    const before = loadsOf(5, 'g');
    loader.groupKeyNotice(notice({ keyNumber: 2 }));
    await settle();
    loader.groupKeyNotice(notice({ keyNumber: 2, signer: 'QadminThree' }));
    loader.groupKeyNotice(notice({ keyNumber: 2 }));
    await settle();
    expect(loadsOf(5, 'g')).toBe(before + 1);
    await advance(GROUP_KEY_NOTICE_RELOAD_INTERVAL_MS);
    expect(loadsOf(5, 'g')).toBe(before + 2);
  });

  it("ignores an admin key notice where the account isn't an admin", async () => {
    answer(5, 'g', result(5, 'g', 'ok', [current(2, 2)]));
    makeLoader().setGroups([{ groupId: 5, isAdmin: false }]);
    await settle();
    expect(loader.groupKeyNotice(notice({ scope: 'a' }))).toBe(false);
    await settle();
    expect(mark).not.toHaveBeenCalled();
    expect(loadsOf(5, 'a')).toBe(0);
  });

  it("loads an admin's admin key list on its notice, without recording the group from it", async () => {
    answer(5, 'g', result(5, 'g', 'ok', [current(2, 2)]));
    answer(5, 'a', result(5, 'a', 'ok', [current(1, 1)]));
    makeLoader().setGroups([{ groupId: 5, isAdmin: true }]);
    await settle();
    expect(loader.groupKeyNotice(notice({ scope: 'a', keyNumber: 2 }))).toBe(
      true
    );
    await settle();
    expect(mark).not.toHaveBeenCalled();
    expect(states['5'].a?.awaitingKey?.keyNumber).toBe(2);
    expect(states['5'].g?.awaitingKey).toBeUndefined();
  });

  it('ignores a notice for a group the account is not in', async () => {
    makeLoader().setGroups([{ groupId: 5, isAdmin: false }]);
    await settle();
    expect(loader.groupKeyNotice(notice({ groupId: 8 }))).toBe(false);
    await settle();
    expect(mark).not.toHaveBeenCalled();
    expect(loadsOf(8, 'g')).toBe(0);
  });

  it("waits for a newer key above the key that seals, though a former admin's kept key is higher", async () => {
    // Key 12 is known only from a former admin's kept file; the key that
    // seals is 10. A notice for 11 still makes new messages wait.
    answer(5, 'g', result(5, 'g', 'ok', [entry(12, 12), current(10, 10)]));
    makeLoader().setGroups([{ groupId: 5, isAdmin: false }]);
    await settle();
    expect(loader.groupKeyNotice(notice({ keyNumber: 11 }))).toBe(true);
    await settle();
    expect(states['5'].g?.awaitingKey?.keyNumber).toBe(11);
    // A reload that still seals with 10 doesn't end the wait.
    loader.reload(5);
    await settle();
    expect(states['5'].g?.awaitingKey?.keyNumber).toBe(11);
    answer(
      5,
      'g',
      result(5, 'g', 'ok', [entry(12, 12), current(11, 11), current(10, 10)])
    );
    loader.reload(5);
    await settle();
    expect(states['5'].g?.awaitingKey).toBeUndefined();
  });

  it("records a group from a first key's notice only once its key file is found", async () => {
    makeLoader().setGroups([{ groupId: 5, isAdmin: false }]);
    await settle();
    expect(states['5'].g?.state).toBe('no_key');
    loader.groupKeyNotice(notice({ kind: 'f', keyNumber: 1 }));
    await settle();
    // The file isn't on QDN yet (or its publish never lands): not recorded.
    expect(mark).not.toHaveBeenCalled();
    expect(states['5'].g?.marked).toBe(false);
    // It appears, sealed for others only: recorded now.
    answer(5, 'g', result(5, 'g', 'not_in_file'));
    await advance(GROUP_KEY_RETRY_MS);
    expect(mark).toHaveBeenCalledWith(5, 'key_notice');
    expect(states['5'].g?.marked).toBe(true);
  });

  it("records a group from a first key's notice at once when a key file was found already", async () => {
    answer(5, 'g', result(5, 'g', 'not_in_file'));
    makeLoader().setGroups([{ groupId: 5, isAdmin: false }]);
    await settle();
    loader.groupKeyNotice(notice({ kind: 'f', keyNumber: 1 }));
    await settle();
    expect(mark).toHaveBeenCalledWith(5, 'key_notice');
  });

  it("says which key seals: the highest a current admin's file holds, not a former admin's", async () => {
    answer(
      5,
      'g',
      result(5, 'g', 'ok', [entry(5, 5), current(4, 4, { recipients: ['Qa'] })])
    );
    makeLoader().setGroups([{ groupId: 5, isAdmin: false }]);
    await settle();
    expect(states['5'].g).toMatchObject({
      keyNumber: 5,
      currentKeyNumber: 4,
      currentFingerprint: keyFingerprint(keyBytes(4)),
    });
  });

  describe('notices that keep coming', () => {
    /** The share of samples, one every 10 s over `ms`, with a wait running. */
    const waitingShare = async (
      ms: number,
      every: number,
      next: (i: number) => Record<string, unknown>
    ) => {
      let waiting = 0;
      let samples = 0;
      for (let t = 0, i = 0; t < ms; t += 10_000) {
        if (t % every === 0) loader.groupKeyNotice(notice(next(i++)));
        await advance(10_000);
        samples++;
        const awaiting = states['5'].g?.awaitingKey;
        if (awaiting && awaiting.until > now) waiting++;
      }
      return waiting / samples;
    };

    it('rising key numbers every 100 s keep a list waiting at most 4 minutes in 10', async () => {
      answer(5, 'g', result(5, 'g', 'ok', [current(2, 2)]));
      makeLoader().setGroups([{ groupId: 5, isAdmin: false }]);
      await settle();
      const share = await waitingShare(20 * 60_000, 100_000, (i) => ({
        keyNumber: 3 + i,
      }));
      expect(share).toBeLessThanOrEqual(0.45);
      // The budget still lets a real key update wait: the first notice did.
      expect(share).toBeGreaterThan(0);
    });

    it('waits for one key number once, however often it is sent again', async () => {
      answer(5, 'g', result(5, 'g', 'ok', [current(2, 2)]));
      makeLoader().setGroups([{ groupId: 5, isAdmin: false }]);
      await settle();
      expect(loader.groupKeyNotice(notice())).toBe(true);
      await advance(GROUP_KEY_AWAIT_MS + 10_000);
      expect(states['5'].g?.awaitingKey).toBeUndefined();
      // Sent again after its wait ran out (a fresh signature each time).
      for (let i = 0; i < 5; i++) {
        expect(
          loader.groupKeyNotice(notice({ fingerprint: `00112233445566${i}0` }))
        ).toBe(false);
        await advance(181_000);
        expect(states['5'].g?.awaitingKey).toBeUndefined();
      }
    });

    it('takes no wait for a key number far above the highest known', async () => {
      answer(5, 'g', result(5, 'g', 'ok', [current(2, 2)]));
      makeLoader().setGroups([{ groupId: 5, isAdmin: false }]);
      await settle();
      expect(
        loader.groupKeyNotice(
          notice({ keyNumber: 2 + GROUP_KEY_NOTICE_MAX_AHEAD + 1 })
        )
      ).toBe(false);
      await settle();
      expect(states['5'].g?.awaitingKey).toBeUndefined();
      expect(
        loader.groupKeyNotice(
          notice({ keyNumber: 2 + GROUP_KEY_NOTICE_MAX_AHEAD })
        )
      ).toBe(true);
    });

    it('gives two real key updates in a row each their wait', async () => {
      answer(5, 'g', result(5, 'g', 'ok', [current(2, 2)]));
      makeLoader().setGroups([{ groupId: 5, isAdmin: false }]);
      await settle();
      expect(loader.groupKeyNotice(notice({ keyNumber: 3 }))).toBe(true);
      await advance(60_000);
      expect(loader.groupKeyNotice(notice({ keyNumber: 4 }))).toBe(true);
      expect(states['5'].g?.awaitingKey).toEqual({
        keyNumber: 4,
        until: now + GROUP_KEY_AWAIT_MS,
      });
    });
  });

  describe("this window's own publish", () => {
    it('waits for the key it published until a load holds it, and loads at once', async () => {
      answer(5, 'g', result(5, 'g', 'ok', [current(2, 2)]));
      makeLoader().setGroups([{ groupId: 5, isAdmin: false }]);
      await settle();
      const before = loadsOf(5, 'g');
      expect(loader.ownPublish({ groupId: 5, scope: 'g', keyNumber: 3 })).toBe(
        true
      );
      expect(states['5'].g?.awaitingKey).toEqual({
        keyNumber: 3,
        until: now + GROUP_KEY_AWAIT_MS,
        own: true,
      });
      await settle();
      expect(loadsOf(5, 'g')).toBe(before + 1);
      // The load didn't find it yet: still waiting.
      expect(states['5'].g?.awaitingKey?.keyNumber).toBe(3);
      expect(
        getGroupSendingKey({ account: ACCOUNT, groupId: 5, scope: 'g' })
      ).toMatchObject({ keyNumber: 2 });
      // Once a load holds it, the wait ends and it seals.
      answer(5, 'g', result(5, 'g', 'ok', [current(3, 3), current(2, 2)]));
      await advance(GROUP_KEY_RETRY_MS);
      expect(states['5'].g?.awaitingKey).toBeUndefined();
      expect(
        getGroupSendingKey({ account: ACCOUNT, groupId: 5, scope: 'g' })
      ).toMatchObject({ keyNumber: 3 });
    });

    it('a second publish 60 s after the first loads at once and waits for its key', async () => {
      answer(5, 'g', result(5, 'g', 'ok', [current(2, 2)]));
      makeLoader().setGroups([{ groupId: 5, isAdmin: false }]);
      await settle();
      answer(5, 'g', result(5, 'g', 'ok', [current(3, 3), current(2, 2)]));
      loader.ownPublish({ groupId: 5, scope: 'g', keyNumber: 3 });
      await settle();
      expect(states['5'].g?.currentKeyNumber).toBe(3);
      await advance(60_000);
      const before = loadsOf(5, 'g');
      answer(
        5,
        'g',
        result(5, 'g', 'ok', [current(4, 4), current(3, 3), current(2, 2)])
      );
      expect(loader.ownPublish({ groupId: 5, scope: 'g', keyNumber: 4 })).toBe(
        true
      );
      expect(states['5'].g?.awaitingKey?.keyNumber).toBe(4);
      await settle();
      expect(loadsOf(5, 'g')).toBe(before + 1);
      expect(states['5'].g?.currentKeyNumber).toBe(4);
      expect(states['5'].g?.awaitingKey).toBeUndefined();
    });

    it('takes no wait for a list this account has no part in', async () => {
      answer(5, 'g', result(5, 'g', 'ok', [current(2, 2)]));
      makeLoader().setGroups([{ groupId: 5, isAdmin: false }]);
      await settle();
      expect(loader.ownPublish({ groupId: 5, scope: 'a', keyNumber: 3 })).toBe(
        false
      );
      expect(loader.ownPublish({ groupId: 6, scope: 'g', keyNumber: 3 })).toBe(
        false
      );
    });
  });

  it("says when a newer kept file holds every key this account isn't covered for", async () => {
    answer(5, 'g', {
      ...result(5, 'g', 'not_in_file', [entry(9, 9)]),
      newerKeptFile: true,
    });
    makeLoader().setGroups([{ groupId: 5, isAdmin: true }]);
    await settle();
    expect(states['5'].g).toMatchObject({
      state: 'not_covered',
      keyNumber: 9,
      newerKeptFile: true,
    });
    // Never a sending key from it: a kept file never seals, and no key seals
    // while this account isn't in the newest current admin's file.
    expect(states['5'].g?.currentKeyNumber).toBeUndefined();
    expect(
      getGroupSendingKey({ account: ACCOUNT, groupId: 5, scope: 'g' })
    ).toBeNull();
  });
});

describe('the looks while a list waits for a newer key', () => {
  // Each load takes a few seconds, as a real one does, and each new key's
  // file is on the node only from its time on (the fake clock).
  const LOAD_MS = 3_000;
  let files: Record<'g' | 'a', { keyNumber: number; at: number }[]>;
  let starts: { scope: 'g' | 'a'; at: number }[];
  const current = (keyNumber: number) => ({
    ...entry(keyNumber, keyNumber),
    current: true,
  });
  const notice = (scope: 'g' | 'a', keyNumber = 3) => ({
    groupId: 5,
    scope,
    keyNumber,
    fingerprint: keyFingerprint(keyBytes(keyNumber)),
    memberCount: 2,
    kind: 'n' as const,
    signer: 'QadminTwo',
    receivedAt: 1,
  });
  const advance = async (ms: number) => {
    await vi.advanceTimersByTimeAsync(ms);
    await settle();
  };
  /** The loads of a list that started after `from` and before `to`. */
  const looks = (scope: 'g' | 'a', from: number, to: number) =>
    starts.filter(
      (item) => item.scope === scope && item.at > from && item.at < to
    ).length;
  const sending = (scope: 'g' | 'a') =>
    getGroupSendingKey({ account: ACCOUNT, groupId: 5, scope })?.keyNumber;

  beforeEach(() => {
    vi.setSystemTime(1_000_000);
    files = { g: [], a: [] };
    starts = [];
    getMarked.mockResolvedValue({ ok: true, groupIds: [5] });
    for (const scope of ['g', 'a'] as const)
      answer(5, scope, () => {
        starts.push({ scope, at: Date.now() });
        return new Promise((resolve) =>
          setTimeout(() => {
            const onNode = files[scope]
              .filter((file) => file.at <= Date.now())
              .map((file) => current(file.keyNumber))
              .sort((a, b) => b.keyNumber - a.keyNumber);
            resolve(result(5, scope, 'ok', [...onNode, current(2)]));
          }, LOAD_MS)
        );
      });
    loader = new GroupE2eKeyLoader({
      account: ACCOUNT,
      load,
      sendKeys,
      getMarked,
      mark,
      onStates: (next) => {
        states = next;
      },
      random: () => 0,
      now: () => Date.now(),
    });
  });
  afterEach(() => dropGroupSendingKeys());

  it("reads the list again while the wait runs, when the first look didn't find the new file", async () => {
    loader.setGroups([{ groupId: 5, isAdmin: false }]);
    await advance(LOAD_MS);
    expect(states['5'].g?.currentKeyNumber).toBe(2);

    const t0 = Date.now();
    files.g.push({ keyNumber: 3, at: t0 + 60_000 });
    expect(loader.groupKeyNotice(notice('g'))).toBe(true);
    await settle();
    expect(states['5'].g?.awaitingKey).toEqual({
      keyNumber: 3,
      until: t0 + GROUP_KEY_AWAIT_MS,
    });

    await advance(GROUP_KEY_AWAIT_MS);
    // A look after the first one found the file: when the wait is over, new
    // messages seal with key 3, not with key 2.
    expect(looks('g', t0, t0 + GROUP_KEY_AWAIT_MS)).toBeGreaterThan(0);
    expect(states['5'].g?.awaitingKey).toBeUndefined();
    expect(states['5'].g?.currentKeyNumber).toBe(3);
    expect(sending('g')).toBe(3);
  });

  it("reads the publisher's own list again while the wait for its new key runs", async () => {
    loader.setGroups([{ groupId: 5, isAdmin: true }]);
    await advance(LOAD_MS);
    expect(states['5'].g?.currentKeyNumber).toBe(2);

    // This window published key 3; its file is on the node 30 s on.
    const t0 = Date.now();
    files.g.push({ keyNumber: 3, at: t0 + 30_000 });
    expect(loader.ownPublish({ groupId: 5, scope: 'g', keyNumber: 3 })).toBe(
      true
    );
    await settle();
    expect(states['5'].g?.awaitingKey?.until).toBe(t0 + GROUP_KEY_AWAIT_MS);

    await advance(GROUP_KEY_AWAIT_MS);
    expect(looks('g', t0, t0 + GROUP_KEY_AWAIT_MS)).toBeGreaterThan(0);
    expect(states['5'].g?.awaitingKey).toBeUndefined();
    expect(sending('g')).toBe(3);
  });

  it("reads an admin's group key list at once on its notice, though the admin key's notice came just before", async () => {
    loader.setGroups([{ groupId: 5, isAdmin: true }]);
    await advance(LOAD_MS);
    expect(states['5'].a?.currentKeyNumber).toBe(2);

    // Another admin renews both keys: the admin key's notice first, the
    // group key's 10 s later; both files are on the node already.
    files.a.push({ keyNumber: 3, at: Date.now() });
    files.g.push({ keyNumber: 3, at: Date.now() });
    expect(loader.groupKeyNotice(notice('a'))).toBe(true);
    await advance(10_000);
    const t0 = Date.now();
    expect(loader.groupKeyNotice(notice('g'))).toBe(true);
    await advance(LOAD_MS);

    expect(looks('g', t0 - 1, t0 + LOAD_MS)).toBe(1);
    expect(states['5'].g?.awaitingKey).toBeUndefined();
    expect(sending('g')).toBe(3);
    expect(sending('a')).toBe(3);
  });

  it('reads the list inside the wait for a second key noticed within 3 minutes of the first', async () => {
    loader.setGroups([{ groupId: 5, isAdmin: false }]);
    await advance(LOAD_MS);

    // Key 3's file is there at once and ends its wait at the first look.
    files.g.push({ keyNumber: 3, at: Date.now() });
    expect(loader.groupKeyNotice(notice('g', 3))).toBe(true);
    await advance(LOAD_MS);
    expect(states['5'].g?.currentKeyNumber).toBe(3);

    // Key 4 is noticed 30 s later; its file comes 30 s after that.
    await advance(30_000);
    const t0 = Date.now();
    files.g.push({ keyNumber: 4, at: t0 + 30_000 });
    expect(loader.groupKeyNotice(notice('g', 4))).toBe(true);
    const until = states['5'].g?.awaitingKey?.until ?? 0;
    expect(until).toBeGreaterThan(t0);

    await advance(until - t0);
    expect(looks('g', t0 - 1, until)).toBeGreaterThan(0);
    expect(states['5'].g?.awaitingKey).toBeUndefined();
    expect(sending('g')).toBe(4);
  });

  it('looks every 30 seconds at most while the wait runs, and every 2 minutes after it', async () => {
    loader.setGroups([{ groupId: 5, isAdmin: false }]);
    await advance(LOAD_MS);

    // The key noticed never comes.
    const t0 = Date.now();
    expect(loader.groupKeyNotice(notice('g'))).toBe(true);
    await advance(10 * 60_000);

    const times = starts
      .filter((item) => item.scope === 'g' && item.at >= t0)
      .map((item) => item.at);
    for (let i = 1; i < times.length; i++) {
      const gap = times[i] - times[i - 1];
      expect(gap).toBeGreaterThanOrEqual(GROUP_KEY_AWAIT_LOOK_MS);
      if (times[i - 1] >= t0 + GROUP_KEY_AWAIT_MS)
        expect(gap).toBeGreaterThanOrEqual(GROUP_KEY_RETRY_MS);
    }
    expect(looks('g', t0 - 1, t0 + GROUP_KEY_AWAIT_MS)).toBeLessThanOrEqual(
      GROUP_KEY_AWAIT_MS / GROUP_KEY_AWAIT_LOOK_MS
    );
    expect(states['5'].g?.currentKeyNumber).toBe(2);
  });
});

describe("the sending key each load sets, from a current admin's file", () => {
  const current = (keyNumber: number, fill: number) => ({
    ...entry(keyNumber, fill),
    current: true,
  });
  const sending = (groupId = 5, scope: 'g' | 'a' = 'g') =>
    getGroupSendingKey({ account: ACCOUNT, groupId, scope });

  afterEach(() => dropGroupSendingKeys());

  it("is the highest key a current admin's file holds, never a former admin's kept one", async () => {
    answer(
      5,
      'g',
      result(5, 'g', 'ok', [current(6, 6), entry(5, 5), current(4, 4)])
    );
    makeLoader().setGroups([{ groupId: 5, isAdmin: false }]);
    await settle();
    expect(sending()).toEqual({
      keyNumber: 6,
      fingerprint: keyFingerprint(keyBytes(6)),
      key: keyBytes(6),
    });
  });

  it('is none when no current admin file holds a key', async () => {
    answer(5, 'g', result(5, 'g', 'ok', [entry(5, 5)]));
    makeLoader().setGroups([{ groupId: 5, isAdmin: false }]);
    await settle();
    expect(sending()).toBeNull();
  });

  it('follows the next load', async () => {
    answer(5, 'g', result(5, 'g', 'ok', [current(2, 2)]));
    makeLoader().setGroups([{ groupId: 5, isAdmin: false }]);
    await settle();
    expect(sending()?.keyNumber).toBe(2);
    answer(5, 'g', result(5, 'g', 'ok', [current(3, 3), current(2, 2)]));
    loader.reload(5);
    await settle();
    expect(sending()?.keyNumber).toBe(3);
  });

  it('is set for the admin key list too', async () => {
    answer(5, 'g', result(5, 'g', 'ok', [current(2, 2)]));
    answer(5, 'a', result(5, 'a', 'ok', [current(1, 9)]));
    makeLoader().setGroups([{ groupId: 5, isAdmin: true }]);
    await settle();
    expect(sending(5, 'a')?.fingerprint).toBe(keyFingerprint(keyBytes(9)));
  });

  it.each([
    ['locked', () => loader.setLocked(true)],
    ['signed out', () => loader.dispose()],
    [
      'no longer in the group',
      () => loader.setGroups([{ groupId: 6, isAdmin: false }]),
    ],
  ])('is dropped when %s', async (_name, act) => {
    answer(5, 'g', result(5, 'g', 'ok', [current(2, 2)]));
    makeLoader().setGroups([{ groupId: 5, isAdmin: false }]);
    await settle();
    expect(sending()).not.toBeNull();
    act();
    await settle();
    expect(sending()).toBeNull();
  });

  it("is none when the newest current admin's file doesn't cover this account, though an older one does", async () => {
    // Admin B's older file (keys up to 10) still opens; admin A's newer file
    // (key 11) wasn't sealed for this account. Key 10 may have been replaced
    // to keep someone out: it never seals.
    answer(5, 'g', result(5, 'g', 'ok', [current(10, 10)]));
    makeLoader().setGroups([{ groupId: 5, isAdmin: false }]);
    await settle();
    expect(sending()?.keyNumber).toBe(10);
    answer(5, 'g', result(5, 'g', 'not_in_file', [current(10, 10)]));
    loader.reload(5);
    await settle();
    expect(states['5'].g).toMatchObject({
      state: 'not_covered',
      keyNumber: 10,
    });
    expect(states['5'].g?.currentKeyNumber).toBeUndefined();
    expect(states['5'].g?.currentFingerprint).toBeUndefined();
    expect(sending()).toBeNull();
  });

  it("is none after a reload that saw a newer file it couldn't read", async () => {
    answer(5, 'g', result(5, 'g', 'ok', [current(2, 2)]));
    makeLoader().setGroups([{ groupId: 5, isAdmin: false }]);
    await settle();
    answer(5, 'g', {
      ...result(5, 'g', 'network', [current(2, 2)]),
      newestPublishedAt: 900,
    });
    loader.reload(5);
    await settle();
    expect(states['5'].g?.state).toBe('error');
    expect(sending()).toBeNull();
  });

  it('keeps the last one through a failed reload that found nothing', async () => {
    answer(5, 'g', result(5, 'g', 'ok', [current(2, 2)]));
    makeLoader().setGroups([{ groupId: 5, isAdmin: false }]);
    await settle();
    answer(5, 'g', result(5, 'g', 'network'));
    loader.reload(5);
    await settle();
    expect(sending()?.keyNumber).toBe(2);
  });
});

describe("a newest key held only in a former admin's kept file", () => {
  const current = (keyNumber: number, fill: number) => ({
    ...entry(keyNumber, fill),
    current: true,
  });
  const sending = (groupId = 5, scope: 'g' | 'a' = 'g') =>
    getGroupSendingKey({ account: ACCOUNT, groupId, scope });
  const notice = (keyNumber: number) => ({
    groupId: 5,
    scope: 'g' as const,
    keyNumber,
    fingerprint: '0011223344556677',
    memberCount: 2,
    kind: 'n' as const,
    signer: 'QadminTwo',
    receivedAt: 1,
  });

  afterEach(() => dropGroupSendingKeys());

  it('gives the list no sending key, says why, and drops the key held before', async () => {
    answer(5, 'g', result(5, 'g', 'ok', [current(4, 4)]));
    makeLoader().setGroups([{ groupId: 5, isAdmin: false }]);
    await settle();
    expect(sending()?.keyNumber).toBe(4);
    // A former admin's file this account kept holds key 5; the current
    // admins' files go up to 4.
    answer(5, 'g', result(5, 'g', 'ok', [entry(5, 5), current(4, 4)]));
    loader.reload(5);
    await settle();
    expect(states['5'].g).toMatchObject({
      state: 'covered',
      keyNumber: 5,
      currentKeyNumber: 4,
      sendingKeyWithheld: 'newest_key_not_current',
    });
    // Neither the kept key nor the lower current one seals.
    expect(sending()).toBeNull();
  });

  it('withholds it for the admin key list too', async () => {
    answer(5, 'g', result(5, 'g', 'ok', [current(2, 2)]));
    answer(5, 'a', result(5, 'a', 'ok', [entry(3, 3), current(1, 9)]));
    makeLoader().setGroups([{ groupId: 5, isAdmin: true }]);
    await settle();
    expect(states['5'].a?.sendingKeyWithheld).toBe('newest_key_not_current');
    expect(sending(5, 'a')).toBeNull();
    expect(states['5'].g?.sendingKeyWithheld).toBeUndefined();
    expect(sending(5, 'g')?.keyNumber).toBe(2);
  });

  it('withholds it when only kept keys are known (no current admin has a file)', async () => {
    answer(5, 'g', result(5, 'g', 'ok', [entry(3, 3), entry(2, 2)]));
    makeLoader().setGroups([{ groupId: 5, isAdmin: false }]);
    await settle();
    expect(states['5'].g).toMatchObject({
      state: 'covered',
      keyNumber: 3,
      sendingKeyWithheld: 'newest_key_not_current',
    });
    expect(states['5'].g?.currentKeyNumber).toBeUndefined();
    expect(sending()).toBeNull();
  });

  it('withholds it when a newer kept file holds the highest key and the newest current file leaves this account out', async () => {
    answer(5, 'g', {
      ...result(5, 'g', 'not_in_file', [entry(9, 9), current(3, 3)]),
      newerKeptFile: true,
    });
    makeLoader().setGroups([{ groupId: 5, isAdmin: false }]);
    await settle();
    expect(states['5'].g).toMatchObject({
      state: 'not_covered',
      newerKeptFile: true,
      sendingKeyWithheld: 'newest_key_not_current',
    });
    expect(sending()).toBeNull();
  });

  it('says nothing of it for a list a current admin’s key tops', async () => {
    answer(5, 'g', result(5, 'g', 'ok', [current(4, 4), entry(3, 3)]));
    makeLoader().setGroups([{ groupId: 5, isAdmin: false }]);
    await settle();
    expect(states['5'].g?.state).toBe('covered');
    expect(states['5'].g).not.toHaveProperty('sendingKeyWithheld');
    expect(sending()?.keyNumber).toBe(4);
  });

  it('says nothing of it when a current admin’s key shares the top number, both first seen in one load', async () => {
    // Two keys under 5: the kept one listed first; the current one seals.
    answer(
      5,
      'g',
      result(5, 'g', 'ok', [
        { ...entry(5, 5), firstSeen: 1 },
        { ...current(5, 6), firstSeen: 1 },
      ])
    );
    makeLoader().setGroups([{ groupId: 5, isAdmin: false }]);
    await settle();
    expect(states['5'].g).not.toHaveProperty('sendingKeyWithheld');
    expect(sending()?.fingerprint).toBe(keyFingerprint(keyBytes(6)));
  });

  it('says nothing of it for a key a notice named that is still awaiting its file', async () => {
    answer(5, 'g', result(5, 'g', 'ok', [current(4, 4)]));
    makeLoader().setGroups([{ groupId: 5, isAdmin: false }]);
    await settle();
    expect(loader.groupKeyNotice(notice(5))).toBe(true);
    await settle();
    expect(states['5'].g?.awaitingKey?.keyNumber).toBe(5);
    expect(states['5'].g).not.toHaveProperty('sendingKeyWithheld');
    expect(sending()?.keyNumber).toBe(4);
  });

  it("is lifted once a current admin's newer key lands", async () => {
    answer(5, 'g', result(5, 'g', 'ok', [entry(5, 5), current(4, 4)]));
    makeLoader().setGroups([{ groupId: 5, isAdmin: false }]);
    await settle();
    expect(sending()).toBeNull();
    answer(
      5,
      'g',
      result(5, 'g', 'ok', [current(6, 6), entry(5, 5), current(4, 4)])
    );
    loader.reload(5);
    await settle();
    expect(states['5'].g).not.toHaveProperty('sendingKeyWithheld');
    expect(states['5'].g?.currentKeyNumber).toBe(6);
    expect(sending()?.keyNumber).toBe(6);
  });

  it("is looked at again every 2 minutes in a group that encrypts, so a current admin's new key seals without a notice", async () => {
    getMarked.mockResolvedValue({ ok: true, groupIds: [5] });
    answer(5, 'g', result(5, 'g', 'ok', [entry(5, 5), current(4, 4)]));
    makeLoader(0).setGroups([{ groupId: 5, isAdmin: false }]);
    await settle();
    expect(states['5'].g?.sendingKeyWithheld).toBe('newest_key_not_current');
    // A current admin makes key 6; no notice reaches this Hub.
    answer(
      5,
      'g',
      result(5, 'g', 'ok', [current(6, 6), entry(5, 5), current(4, 4)])
    );
    await vi.advanceTimersByTimeAsync(GROUP_KEY_RETRY_MS);
    expect(loadsOf(5, 'g')).toBe(2);
    expect(states['5'].g).not.toHaveProperty('sendingKeyWithheld');
    expect(sending()?.keyNumber).toBe(6);
  });

  it('stays through a failed reload, with no key', async () => {
    answer(5, 'g', result(5, 'g', 'ok', [entry(5, 5), current(4, 4)]));
    makeLoader().setGroups([{ groupId: 5, isAdmin: false }]);
    await settle();
    answer(5, 'g', result(5, 'g', 'network'));
    loader.reload(5);
    await settle();
    expect(states['5'].g?.sendingKeyWithheld).toBe('newest_key_not_current');
    expect(sending()).toBeNull();
  });

  it("isn't said where this account can't open the newest current file and no newer kept file holds the keys (not covered)", async () => {
    // The newest current admin's file (unreadable here) may hold a key above
    // the kept one: this is "not covered", with no sending key either.
    answer(5, 'g', result(5, 'g', 'not_in_file', [entry(9, 9), current(3, 3)]));
    makeLoader().setGroups([{ groupId: 5, isAdmin: false }]);
    await settle();
    expect(states['5'].g?.state).toBe('not_covered');
    expect(states['5'].g).not.toHaveProperty('sendingKeyWithheld');
    expect(sending()).toBeNull();
  });

  describe("a current admin's newer key ends the wait, whatever its number", () => {
    // This Hub first saw each key when its file was published (it was
    // running all along): `firstSeen` follows the publish time, and the file
    // that first brought it is its own.
    const at = (
      item: GroupKeyUnionEntry,
      publishedAt: number,
      current: boolean
    ): GroupKeyUnionEntry => ({
      ...item,
      publishedAt,
      current,
      heldIn: [{ publisher: item.publisher, publishedAt, current }],
      firstSeen: publishedAt,
      firstPublishedAt: publishedAt,
    });
    // The former admin's key 10 (kept, time 200) is above Oscar's 4 (100).
    const exAdminKey = at(entry(10, 10), 200, false);
    const oscarKey = at(entry(4, 4), 100, true);

    it('seals with the new key numbered below the kept one, and says nothing of a wait', async () => {
      answer(5, 'g', result(5, 'g', 'ok', [exAdminKey, oscarKey]));
      makeLoader().setGroups([{ groupId: 5, isAdmin: false }]);
      await settle();
      expect(states['5'].g?.sendingKeyWithheld).toBe('newest_key_not_current');
      expect(sending()).toBeNull();
      answer(
        5,
        'g',
        result(5, 'g', 'ok', [
          exAdminKey,
          at(entry(5, 55), 300, true),
          oscarKey,
        ])
      );
      loader.reload(5);
      await settle();
      expect(states['5'].g).not.toHaveProperty('sendingKeyWithheld');
      expect(states['5'].g).toMatchObject({
        state: 'covered',
        keyNumber: 10,
        currentKeyNumber: 5,
      });
      expect(sending()).toMatchObject({
        keyNumber: 5,
        fingerprint: keyFingerprint(keyBytes(55)),
      });
    });

    it('seals with the key that ended it, not a higher current key the kept file holds', async () => {
      // Dave sent the former admin's key 8 again (newer file): it ends
      // nothing. Bob's new key 6 does.
      const dave = (item: GroupKeyUnionEntry) => ({
        ...item,
        publisher: 'Dave',
        publishedAt: 300,
        current: true,
        heldIn: [
          { publisher: 'Dave', publishedAt: 300, current: true },
          { publisher: 'Ex Admin', publishedAt: 200, current: false },
        ],
      });
      answer(
        5,
        'g',
        result(5, 'g', 'ok', [
          {
            ...exAdminKey,
            publisher: 'Ex Admin',
            heldIn: [
              { publisher: 'Ex Admin', publishedAt: 200, current: false },
            ],
          },
          dave(entry(8, 8)),
          at(entry(6, 66), 310, true),
          oscarKey,
        ])
      );
      makeLoader().setGroups([{ groupId: 5, isAdmin: false }]);
      await settle();
      expect(states['5'].g).not.toHaveProperty('sendingKeyWithheld');
      // The state still names the highest current key (Q-Apps' key).
      expect(states['5'].g?.currentKeyNumber).toBe(8);
      expect(sending()).toMatchObject({
        keyNumber: 6,
        fingerprint: keyFingerprint(keyBytes(66)),
      });
    });

    it('keeps waiting for a new key in a file no newer than the kept one', async () => {
      answer(
        5,
        'g',
        result(5, 'g', 'ok', [
          exAdminKey,
          at(entry(5, 55), 200, true),
          oscarKey,
        ])
      );
      makeLoader().setGroups([{ groupId: 5, isAdmin: false }]);
      await settle();
      expect(states['5'].g?.sendingKeyWithheld).toBe('newest_key_not_current');
      expect(sending()).toBeNull();
    });

    // The wait ended with Bob's key 5 (time 300), below the kept key 10.
    const bobKey = at(entry(5, 55), 300, true);
    const carolKey = at(entry(6, 66), 400, true);

    it("looks every 2 minutes for a notice's key numbered below the kept key, until a current admin's file holds it", async () => {
      getMarked.mockResolvedValue({ ok: true, groupIds: [5] });
      answer(5, 'g', result(5, 'g', 'ok', [exAdminKey, bobKey, oscarKey]));
      makeLoader(0).setGroups([{ groupId: 5, isAdmin: false }]);
      await settle();
      expect(sending()?.keyNumber).toBe(5);
      // Carol's notice names key 6; her file reaches the node only after
      // the load the notice starts.
      expect(loader.groupKeyNotice(notice(6))).toBe(true);
      await settle();
      expect(loadsOf(5, 'g')).toBe(2);
      answer(
        5,
        'g',
        result(5, 'g', 'ok', [exAdminKey, carolKey, bobKey, oscarKey])
      );
      now += GROUP_KEY_RETRY_MS;
      await vi.advanceTimersByTimeAsync(GROUP_KEY_RETRY_MS);
      await settle();
      expect(loadsOf(5, 'g')).toBe(3);
      expect(sending()).toMatchObject({
        keyNumber: 6,
        fingerprint: keyFingerprint(keyBytes(66)),
      });
      // Held now (found by a look inside the wait): back to the long
      // interval from that look.
      await vi.advanceTimersByTimeAsync(
        GROUP_KEY_RELOAD_MIN_MS - GROUP_KEY_RETRY_MS - 1
      );
      expect(loadsOf(5, 'g')).toBe(3);
    });

    it('looks for a number below the kept key that no entry holds when main asks for it, and hands the keys over again', async () => {
      answer(5, 'g', result(5, 'g', 'ok', [exAdminKey, bobKey, oscarKey]));
      makeLoader(0).setGroups([{ groupId: 5, isAdmin: false }]);
      await settle();
      sendKeys.mockClear();
      loader.keysNeeded({ groupId: 5, scope: 'g', keyNumber: 6 });
      await settle();
      expect(sendKeys).toHaveBeenCalled();
      expect(loadsOf(5, 'g')).toBe(2);
      answer(
        5,
        'g',
        result(5, 'g', 'ok', [exAdminKey, carolKey, bobKey, oscarKey])
      );
      now += GROUP_KEY_RETRY_MS;
      await vi.advanceTimersByTimeAsync(GROUP_KEY_RETRY_MS);
      await settle();
      expect(loadsOf(5, 'g')).toBe(3);
      expect(sending()?.keyNumber).toBe(6);
      // A number an entry holds is only handed over again.
      sendKeys.mockClear();
      loader.keysNeeded({ groupId: 5, scope: 'g', keyNumber: 10 });
      await settle();
      expect(sendKeys).toHaveBeenCalledTimes(1);
      expect(loadsOf(5, 'g')).toBe(3);
    });
  });

  it.each(['network', 'no_admin_names'] as const)(
    "isn't said when the list couldn't be checked (%s), kept keys or not",
    async (status) => {
      answer(5, 'g', result(5, 'g', status, [entry(3, 3)]));
      makeLoader().setGroups([{ groupId: 5, isAdmin: false }]);
      await settle();
      expect(states['5'].g?.state).toBe('error');
      expect(states['5'].g).not.toHaveProperty('sendingKeyWithheld');
    }
  );
});

describe("main's request for a key by its fingerprint", () => {
  const current = (keyNumber: number, fill: number) => ({
    ...entry(keyNumber, fill),
    current: true,
  });
  const fp = (fill: number) => keyFingerprint(keyBytes(fill));
  const wantedKeys = (): Map<string, number> =>
    (loader as any).slots.get('5:g').wantedKeys;

  it("looks every 2 minutes for a key main names under a number it holds, until a current admin's file holds that key", async () => {
    answer(5, 'g', result(5, 'g', 'ok', [current(10, 10), current(9, 9)]));
    makeLoader(0).setGroups([{ groupId: 5, isAdmin: false }]);
    await settle();
    sendKeys.mockClear();
    // Another admin's new key 10, which this Hub doesn't hold.
    loader.keysNeeded({
      groupId: 5,
      scope: 'g',
      keyNumber: 10,
      fingerprint: fp(11),
    });
    await settle();
    // Handed over again at once (main may have started again).
    expect(sendKeys).toHaveBeenCalled();
    expect(loadsOf(5, 'g')).toBe(2);
    await vi.advanceTimersByTimeAsync(GROUP_KEY_RETRY_MS);
    expect(loadsOf(5, 'g')).toBe(3);
    answer(
      5,
      'g',
      result(5, 'g', 'ok', [current(10, 11), current(10, 10), current(9, 9)])
    );
    await vi.advanceTimersByTimeAsync(GROUP_KEY_RETRY_MS);
    expect(loadsOf(5, 'g')).toBe(4);
    // Held now: back to the long interval.
    await vi.advanceTimersByTimeAsync(GROUP_KEY_RELOAD_MIN_MS - 1);
    expect(loadsOf(5, 'g')).toBe(4);
  });

  it("still looks for a key held only in a former admin's kept file, after handing it over again", async () => {
    answer(5, 'g', result(5, 'g', 'ok', [entry(10, 11), current(9, 9)]));
    makeLoader(0).setGroups([{ groupId: 5, isAdmin: false }]);
    await settle();
    sendKeys.mockClear();
    loader.keysNeeded({
      groupId: 5,
      scope: 'g',
      keyNumber: 10,
      fingerprint: fp(11),
    });
    await settle();
    // Handed over again at once (main may have started again).
    expect(sendKeys).toHaveBeenCalled();
    expect(loadsOf(5, 'g')).toBe(2);
    await vi.advanceTimersByTimeAsync(GROUP_KEY_RETRY_MS);
    expect(loadsOf(5, 'g')).toBe(3);
    answer(5, 'g', result(5, 'g', 'ok', [current(10, 11), current(9, 9)]));
    await vi.advanceTimersByTimeAsync(GROUP_KEY_RETRY_MS);
    await vi.advanceTimersByTimeAsync(GROUP_KEY_RELOAD_MIN_MS - 1);
    expect(loadsOf(5, 'g')).toBe(4);
  });

  it("only hands a key over again when a current admin's file here holds it", async () => {
    answer(5, 'g', result(5, 'g', 'ok', [current(10, 11), current(10, 10)]));
    makeLoader(0).setGroups([{ groupId: 5, isAdmin: false }]);
    await settle();
    sendKeys.mockClear();
    loader.keysNeeded({
      groupId: 5,
      scope: 'g',
      keyNumber: 10,
      fingerprint: fp(11),
    });
    await settle();
    expect(sendKeys).toHaveBeenCalledTimes(1);
    expect(loadsOf(5, 'g')).toBe(1);
    await vi.advanceTimersByTimeAsync(GROUP_KEY_RELOAD_MIN_MS - 1);
    expect(loadsOf(5, 'g')).toBe(1);
  });

  it("looks for an admin key main names by fingerprint on an admin's Hub, as for the group key", async () => {
    answer(5, 'g', result(5, 'g', 'ok', [current(2, 2)]));
    answer(5, 'a', result(5, 'a', 'ok', [current(10, 10)]));
    makeLoader(0).setGroups([{ groupId: 5, isAdmin: true }]);
    await settle();
    expect(loadsOf(5, 'a')).toBe(1);
    // Another admin's admin key under the number this Hub holds.
    loader.keysNeeded({
      groupId: 5,
      scope: 'a',
      keyNumber: 10,
      fingerprint: fp(11),
    });
    await settle();
    expect(loadsOf(5, 'a')).toBe(2);
    // Only the admin key list was loaded again for it.
    expect(loadsOf(5, 'g')).toBe(1);
    await vi.advanceTimersByTimeAsync(GROUP_KEY_RETRY_MS);
    expect(loadsOf(5, 'a')).toBe(3);
    answer(5, 'a', result(5, 'a', 'ok', [current(10, 11), current(10, 10)]));
    await vi.advanceTimersByTimeAsync(GROUP_KEY_RETRY_MS);
    expect(loadsOf(5, 'a')).toBe(4);
    // Held now: back to the long interval.
    await vi.advanceTimersByTimeAsync(GROUP_KEY_RELOAD_MIN_MS - 1);
    expect(loadsOf(5, 'a')).toBe(4);
  });

  it('stops looking for a key by fingerprint once Hub is locked, also after unlocking', async () => {
    answer(5, 'g', result(5, 'g', 'ok', [current(10, 10)]));
    makeLoader(0).setGroups([{ groupId: 5, isAdmin: false }]);
    await settle();
    loader.keysNeeded({
      groupId: 5,
      scope: 'g',
      keyNumber: 10,
      fingerprint: fp(11),
    });
    await settle();
    expect(wantedKeys().size).toBe(1);
    loader.setLocked(true);
    expect(wantedKeys().size).toBe(0);
    loader.setLocked(false);
    await settle();
    const loads = loadsOf(5, 'g');
    await vi.advanceTimersByTimeAsync(GROUP_KEY_RELOAD_MIN_MS - 1);
    expect(loadsOf(5, 'g')).toBe(loads);
  });

  it('looks for at most 16 keys by fingerprint, and gives up on each after 30 minutes', async () => {
    answer(5, 'g', result(5, 'g', 'ok', [current(10, 10)]));
    makeLoader(0).setGroups([{ groupId: 5, isAdmin: false }]);
    await settle();
    for (let fill = 100; fill < 120; fill++) {
      loader.keysNeeded({
        groupId: 5,
        scope: 'g',
        keyNumber: 3,
        fingerprint: fp(fill),
      });
    }
    expect(wantedKeys().size).toBe(16);
    expect(wantedKeys().has(`3:${fp(100)}`)).toBe(false);
    expect(wantedKeys().has(`3:${fp(119)}`)).toBe(true);
    // The load main's first request started ends 30 minutes later: none is
    // looked for any more, and the next load is the usual one.
    now += 30 * 60_000;
    await vi.advanceTimersByTimeAsync(GROUP_KEY_RETRY_MS);
    expect(wantedKeys().size).toBe(0);
    expect(loadsOf(5, 'g')).toBe(2);
  });
});

describe('the keys handed to main, the key that seals first', () => {
  /** A distinct key per number (fills give only 256). */
  const numbered = (
    keyNumber: number,
    holders: { publisher: string; publishedAt: number; current: boolean }[],
    firstSeen: number
  ): GroupKeyUnionEntry => {
    const bytes = new Uint8Array(32).fill(0x5a);
    new DataView(bytes.buffer).setUint32(0, keyNumber);
    return {
      keyNumber,
      fingerprint: keyFingerprint(bytes),
      entry: { messageKey: bytesToBase64(bytes) },
      publisher: holders[0].publisher,
      publishedAt: holders[0].publishedAt,
      current: holders.some((holder) => holder.current),
      heldIn: holders,
      firstSeen,
      // First brought here by the earliest of its files.
      firstPublishedAt: Math.min(
        ...holders.map((holder) => holder.publishedAt)
      ),
    };
  };
  const oscar = { publisher: 'Oscar', publishedAt: 100, current: true };
  const exAdmin = { publisher: 'Ex Admin', publishedAt: 200, current: false };
  const bob = { publisher: 'Bob', publishedAt: 300, current: true };

  it("puts the keys a current admin's file holds first and says so, the key that seals first of all", () => {
    // A former admin's kept key 10 withholds; Oscar sends its key 8 again
    // (that ends nothing); Bob's new key 5 ends the wait and seals.
    const entries = [
      numbered(10, [exAdmin], 2),
      numbered(8, [oscar, exAdmin], 1),
      numbered(5, [bob], 3),
      numbered(4, [oscar], 1),
    ];
    const keys = groupKeysForMain(5, 'g', entries);
    expect(
      keys.map((key) => [key.keyNumber, key.heldByCurrentAdmin ?? false])
    ).toEqual([
      [5, true],
      [8, true],
      [4, true],
      [10, false],
    ]);
  });

  it('hands the key that seals over whatever is above it, also with more than 1,024 current keys', () => {
    // 1,030 keys the kept file holds too, sent again by Oscar: above Bob's 5.
    const resent = Array.from({ length: 1_030 }, (_, i) =>
      numbered(1_035 - i, [oscar, exAdmin], 1)
    );
    const entries = [
      numbered(2_000, [exAdmin], 2),
      ...resent,
      numbered(5, [bob], 3),
      numbered(4, [oscar], 1),
    ];
    const keys = groupKeysForMain(5, 'g', entries);
    expect(keys).toHaveLength(GROUP_KEY_MAX_PER_LIST);
    expect(keys[0]).toMatchObject({ keyNumber: 5, heldByCurrentAdmin: true });
    expect(keys[1].keyNumber).toBe(1_035);
    expect(keys.every((key) => key.heldByCurrentAdmin === true)).toBe(true);
  });
});
