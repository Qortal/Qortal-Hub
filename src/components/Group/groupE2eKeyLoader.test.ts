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
  GROUP_KEY_HANDOVER_RETRY_MS,
  GROUP_KEY_MAX_CONCURRENT_LOADS,
  GROUP_KEY_MAX_PER_LIST,
  GROUP_KEY_NEEDED_INTERVAL_MS,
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
    answer(5, 'g', result(5, 'g', 'ok', [entry(3, 3)]));
    makeLoader().setGroups([{ groupId: 5, isAdmin: false }]);
    await settle();
    loader.keysNeeded({ groupId: 5, scope: 'g', keyNumber: 4 });
    await settle();
    expect(loadsOf(5, 'g')).toBe(2);
    await vi.advanceTimersByTimeAsync(GROUP_KEY_RETRY_MS);
    expect(loadsOf(5, 'g')).toBe(3);
    answer(5, 'g', result(5, 'g', 'ok', [entry(4, 4), entry(3, 3)]));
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
