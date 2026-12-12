/**
 * Main's record of encrypting groups reaches every send decision without
 * waiting for a key load (docs/qchat-encryption.md, "When a group
 * encrypts"): a read lands in every list's state at once; a read main
 * couldn't answer yet is tried again within seconds; a group whose privacy
 * isn't known yet gets its record alone; and a sealed event, or main asking
 * for a key, reads the record again at once, so a group whose sealed events
 * were just stored here stops sending plain.
 */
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
  GROUP_KEY_ENVELOPE_RECHECK_MS,
  GROUP_KEY_MARKED_RETRY_MS,
  GROUP_KEY_RETRY_MS,
  GroupE2eKeyLoader,
  type GroupKeyLoaderDeps,
  type GroupKeyStates,
} from './groupE2eKeyLoader';
import type { GroupKeyUnionResult } from './groupKeyUnionLoader';
import type { E2eMarkedGroupsResult } from '../../lib/reticulum/e2eKeysBridge';
import { dropGroupSendingKeys } from '../../lib/reticulum/e2eGroupKeys';
import { decideGroupSend } from '../Chat/groupE2eSendPolicy';

const ACCOUNT = 'QaccountOne';

const keyFor = (groupId: number) => new Uint8Array(32).fill(groupId % 250 || 1);

/** A 3.0.x-style key file that covers the account (no recipients). */
const covered = (groupId: number, scope: 'g' | 'a'): GroupKeyUnionResult => {
  const key = keyFor(groupId);
  return {
    status: 'ok',
    groupId,
    scope,
    collisions: [],
    entries: [
      {
        keyNumber: 1,
        fingerprint: keyFingerprint(key),
        entry: { messageKey: bytesToBase64(key) },
        publisher: 'Admin One',
        publishedAt: 1,
        current: true,
      },
    ],
  };
};

const noFile = (groupId: number, scope: 'g' | 'a'): GroupKeyUnionResult => ({
  status: 'no_file',
  groupId,
  scope,
  entries: [],
  collisions: [],
});

const read = (
  groupIds: number[],
  envelopeStoredGroupIds: number[] = []
): E2eMarkedGroupsResult => ({ ok: true, groupIds, envelopeStoredGroupIds });

const NOT_RUNNING: E2eMarkedGroupsResult = { ok: false, error: 'not_running' };

let getMarked: Mock<GroupKeyLoaderDeps['getMarked']>;
let load: Mock<GroupKeyLoaderDeps['load']>;
let states: GroupKeyStates;
let loader: GroupE2eKeyLoader;
let now: number;

const settle = async () => {
  for (let i = 0; i < 30; i++) await Promise.resolve();
};

const makeLoader = () => {
  loader = new GroupE2eKeyLoader({
    account: ACCOUNT,
    load,
    sendKeys: vi.fn(async () => ({ ok: true })),
    getMarked,
    mark: vi.fn(async () => true),
    onStates: (next) => {
      states = next;
    },
    random: () => 0,
    now: () => now,
  });
  return loader;
};

/** What a send in group `groupId` would do now. */
const decide = (
  groupId: number,
  over: { sendSwitchOn?: boolean; isPrivate?: boolean | null } = {}
) => {
  const decision = decideGroupSend({
    sendSwitchOn: over.sendSwitchOn ?? false,
    isPrivate: over.isPrivate === undefined ? true : over.isPrivate,
    keyState: states[String(groupId)] ?? null,
    wantScope: 'g',
    account: ACCOUNT,
    groupId,
    locked: false,
    now,
  });
  if (decision.mode === 'seal') {
    decision.key.key.fill(0);
    return { mode: 'seal' as const, scope: decision.scope };
  }
  return decision;
};

/** A promise and the function that settles it. */
const deferred = <T>() => {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
};

beforeEach(() => {
  vi.useFakeTimers();
  now = 7_000_000;
  states = {};
  getMarked = vi.fn<GroupKeyLoaderDeps['getMarked']>(async () => read([]));
  load = vi.fn<GroupKeyLoaderDeps['load']>(async (groupId, scope) =>
    covered(groupId, scope)
  );
});

afterEach(() => {
  loader?.dispose();
  dropGroupSendingKeys();
  vi.useRealTimers();
});

describe('a record read reaches every list at once', () => {
  it('lands in a list whose key load is still running: with the switch off a group that never stored sealed events sends at once', async () => {
    const pending = deferred<GroupKeyUnionResult>();
    load.mockImplementation(() => pending.promise);
    makeLoader().setGroups([{ groupId: 5, isAdmin: false }]);
    await settle();
    expect(states['5'].g).toMatchObject({
      state: 'loading',
      marked: false,
      envelopeStored: false,
    });
    expect(decide(5)).toEqual({ mode: 'plain' });
    // With the switch on the first load still decides.
    expect(decide(5, { sendSwitchOn: true })).toEqual({
      mode: 'wait',
      reason: 'checking',
    });
    pending.resolve(covered(5, 'g'));
    await settle();
    expect(decide(5)).toEqual({ mode: 'plain' });
  });

  it("is read again within seconds when main couldn't answer yet: no wait until the next key load", async () => {
    getMarked
      .mockResolvedValueOnce(NOT_RUNNING)
      .mockResolvedValue(read([], []));
    makeLoader().setGroups([{ groupId: 5, isAdmin: false }]);
    await settle();
    expect(states['5'].g).toMatchObject({ state: 'covered', marked: null });
    expect(decide(5)).toEqual({ mode: 'wait', reason: 'check_failed' });
    await vi.advanceTimersByTimeAsync(GROUP_KEY_MARKED_RETRY_MS);
    await settle();
    expect(getMarked).toHaveBeenCalledTimes(2);
    expect(states['5'].g).toMatchObject({
      state: 'covered',
      marked: false,
      envelopeStored: false,
    });
    expect(decide(5)).toEqual({ mode: 'plain' });
    // Without another key load.
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('keeps trying, less often each time, and stops once read, locked or gone', async () => {
    getMarked.mockResolvedValue(NOT_RUNNING);
    makeLoader().setGroups([{ groupId: 5, isAdmin: false }]);
    await settle();
    expect(getMarked).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(GROUP_KEY_MARKED_RETRY_MS);
    expect(getMarked).toHaveBeenCalledTimes(2);
    // Twice as late the next time.
    await vi.advanceTimersByTimeAsync(GROUP_KEY_MARKED_RETRY_MS);
    expect(getMarked).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(GROUP_KEY_MARKED_RETRY_MS);
    expect(getMarked).toHaveBeenCalledTimes(3);
    loader.setLocked(true);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(getMarked).toHaveBeenCalledTimes(3);
  });

  it("another list's read clears an earlier list's wait", async () => {
    getMarked.mockResolvedValueOnce(NOT_RUNNING).mockResolvedValue(read([]));
    makeLoader().setGroups([{ groupId: 5, isAdmin: false }]);
    await settle();
    expect(decide(5)).toEqual({ mode: 'wait', reason: 'check_failed' });
    // A new list (the account joined a group) reads the record.
    loader.setGroups([
      { groupId: 5, isAdmin: false },
      { groupId: 6, isAdmin: false },
    ]);
    await settle();
    expect(states['6'].g).toMatchObject({ marked: false });
    expect(states['5'].g).toMatchObject({ state: 'covered', marked: false });
    expect(decide(5)).toEqual({ mode: 'plain' });
  });

  it('settles what a missing key file means once the record can be read', async () => {
    load.mockImplementation(async (groupId, scope) => noFile(groupId, scope));
    getMarked
      .mockResolvedValueOnce(NOT_RUNNING)
      .mockResolvedValueOnce(NOT_RUNNING)
      .mockResolvedValue(read([6], [6]));
    makeLoader().setGroups([
      { groupId: 5, isAdmin: false },
      { groupId: 6, isAdmin: false },
    ]);
    await settle();
    expect(states['5'].g).toMatchObject({
      state: 'error',
      errorReason: 'marker',
      marked: null,
    });
    await vi.advanceTimersByTimeAsync(GROUP_KEY_MARKED_RETRY_MS);
    await settle();
    // Not recorded: no key, nothing waits on it.
    expect(states['5'].g).toEqual({
      state: 'no_key',
      marked: false,
      envelopeStored: false,
    });
    expect(decide(5)).toEqual({ mode: 'plain' });
    // Recorded, sealed events stored here: the file is waited for.
    expect(states['6'].g).toMatchObject({
      state: 'error',
      errorReason: 'no_file',
      marked: true,
      envelopeStored: true,
    });
    expect(decide(6)).toEqual({ mode: 'wait', reason: 'no_file' });
  });
});

describe('a list with no key file that becomes recorded', () => {
  it('waits for its file from then on, and looks for it every 2 minutes', async () => {
    load.mockImplementation(async (groupId, scope) => noFile(groupId, scope));
    getMarked.mockResolvedValue(read([]));
    makeLoader().setGroups([{ groupId: 5, isAdmin: false }]);
    await settle();
    expect(states['5'].g).toEqual({
      state: 'no_key',
      marked: false,
      envelopeStored: false,
    });
    expect(load).toHaveBeenCalledTimes(1);
    // Main stored a sealed event of the group.
    getMarked.mockResolvedValue(read([5], [5]));
    loader.envelopeSeen(5);
    await settle();
    expect(states['5'].g).toEqual({
      state: 'error',
      errorReason: 'no_file',
      marked: true,
      envelopeStored: true,
    });
    expect(decide(5)).toEqual({ mode: 'wait', reason: 'no_file' });
    await vi.advanceTimersByTimeAsync(GROUP_KEY_RETRY_MS);
    await settle();
    expect(load).toHaveBeenCalledTimes(2);
  });
});

describe("a group whose privacy isn't known yet", () => {
  it('gets the record alone, read with no key list to load: sealed events stored here mean waiting, never plain', async () => {
    getMarked.mockResolvedValue(read([7, 8], [7]));
    makeLoader().setGroups([]);
    await settle();
    expect(getMarked).toHaveBeenCalledTimes(1);
    expect(load).not.toHaveBeenCalled();
    expect(states['7']).toEqual({
      g: {
        state: 'loading',
        recordOnly: true,
        marked: true,
        envelopeStored: true,
      },
    });
    expect(states['8'].g).toMatchObject({
      recordOnly: true,
      envelopeStored: false,
    });
    expect(states['9']).toBeUndefined();
    expect(decide(7, { isPrivate: null })).toEqual({
      mode: 'wait',
      reason: 'privacy_unknown',
    });
    // Recorded only from a key, or not recorded: as before, plain.
    expect(decide(8, { isPrivate: null })).toEqual({ mode: 'plain' });
    expect(decide(9, { isPrivate: null })).toEqual({ mode: 'plain' });
    // Once it is known private the same state still waits (its list is
    // created next): it encrypts.
    expect(decide(7)).toEqual({ mode: 'wait', reason: 'checking' });
  });

  it("is replaced by the group's own list once it is one of the account's private groups", async () => {
    getMarked.mockResolvedValue(read([7], [7]));
    makeLoader().setGroups([]);
    await settle();
    loader.setGroups([{ groupId: 7, isAdmin: false }]);
    await settle();
    expect(states['7'].g).toMatchObject({
      state: 'covered',
      marked: true,
      envelopeStored: true,
    });
    expect(states['7'].g?.recordOnly).toBeUndefined();
    expect(decide(7)).toEqual({ mode: 'seal', scope: 'g' });
  });
});

describe('a record that changes is read again at once', () => {
  const coveredRecordedFromKey = async () => {
    getMarked.mockResolvedValue(read([5], []));
    makeLoader().setGroups([{ groupId: 5, isAdmin: false }]);
    await settle();
    expect(states['5'].g).toMatchObject({
      state: 'covered',
      marked: true,
      envelopeStored: false,
    });
    expect(decide(5)).toEqual({ mode: 'plain' });
  };

  it('on a sealed event of the group: with the switch off it seals from then on', async () => {
    await coveredRecordedFromKey();
    // Main stored a sealed event and upgraded its record.
    getMarked.mockResolvedValue(read([5], [5]));
    now += 1_000;
    loader.envelopeSeen(5);
    await settle();
    expect(getMarked).toHaveBeenCalledTimes(2);
    expect(states['5'].g).toMatchObject({ envelopeStored: true });
    expect(decide(5)).toEqual({ mode: 'seal', scope: 'g' });
    // Known now: later sealed events read nothing.
    loader.envelopeSeen(5);
    await settle();
    expect(getMarked).toHaveBeenCalledTimes(2);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('at most once per group every few seconds while the record says otherwise', async () => {
    await coveredRecordedFromKey();
    loader.envelopeSeen(5);
    loader.envelopeSeen(5);
    await settle();
    expect(getMarked).toHaveBeenCalledTimes(2);
    now += GROUP_KEY_ENVELOPE_RECHECK_MS - 1;
    loader.envelopeSeen(5);
    await settle();
    expect(getMarked).toHaveBeenCalledTimes(2);
    now += 1;
    loader.envelopeSeen(5);
    await settle();
    expect(getMarked).toHaveBeenCalledTimes(3);
  });

  it('after a read that was already running when the event came', async () => {
    await coveredRecordedFromKey();
    // A read starts (another list's load) before main stores the event.
    const running = deferred<E2eMarkedGroupsResult>();
    getMarked.mockImplementationOnce(() => running.promise);
    now += 60_000;
    loader.setGroups([
      { groupId: 5, isAdmin: false },
      { groupId: 6, isAdmin: false },
    ]);
    await settle();
    expect(getMarked).toHaveBeenCalledTimes(2);
    getMarked.mockResolvedValue(read([5], [5]));
    loader.envelopeSeen(5);
    await settle();
    // The running read answers with what main had before.
    running.resolve(read([5], []));
    await settle();
    expect(getMarked).toHaveBeenCalledTimes(3);
    expect(states['5'].g).toMatchObject({ envelopeStored: true });
    expect(decide(5)).toEqual({ mode: 'seal', scope: 'g' });
  });

  it('when main asks for a key it stored a sealed event for, whatever the age of the last read', async () => {
    // A member the newest file leaves out, in a group this PC doesn't record
    // yet: with the switch off it sends plain (an older Hub's file only);
    // with the switch on it already waits for the key...
    load.mockImplementation(async (groupId, scope) => ({
      status: 'not_in_file',
      groupId,
      scope,
      entries: [],
      collisions: [],
    }));
    makeLoader().setGroups([{ groupId: 5, isAdmin: false }]);
    await settle();
    expect(states['5'].g).toMatchObject({
      state: 'not_covered',
      marked: false,
    });
    expect(decide(5)).toEqual({ mode: 'plain' });
    expect(decide(5, { sendSwitchOn: true })).toEqual({
      mode: 'wait',
      reason: 'not_covered',
    });
    // ...until a sealed event comes: main records it and asks for its key.
    const pending = deferred<GroupKeyUnionResult>();
    load.mockImplementation(() => pending.promise);
    getMarked.mockResolvedValue(read([5], [5]));
    now += 20_000;
    loader.keysNeeded({ groupId: 5, scope: 'g', keyNumber: 2 });
    await settle();
    expect(getMarked).toHaveBeenCalledTimes(2);
    expect(states['5'].g).toMatchObject({ marked: true, envelopeStored: true });
    // Waits at once, also with the switch off, before the key load finishes.
    for (const sendSwitchOn of [false, true]) {
      expect(decide(5, { sendSwitchOn })).toEqual({
        mode: 'wait',
        reason: 'not_covered',
      });
    }
  });
});

describe('a member the newest key file leaves out, in a group this PC has not recorded', () => {
  const notInFile = async (
    groupId: number,
    scope: 'g' | 'a'
  ): Promise<GroupKeyUnionResult> => ({
    status: 'not_in_file',
    groupId,
    scope,
    entries: [],
    collisions: [],
  });

  /** The loader, with or without the send switch, on a not_in_file load. */
  const start = async (sendSwitchOn: boolean) => {
    load.mockImplementation(notInFile);
    loader = new GroupE2eKeyLoader({
      account: ACCOUNT,
      load,
      sendKeys: vi.fn(async () => ({ ok: true })),
      getMarked,
      mark: vi.fn(async () => true),
      onStates: (next) => {
        states = next;
      },
      sendSwitchOn,
      random: () => 0.999,
      now: () => now,
    });
    loader.setGroups([{ groupId: 77, isAdmin: false }]);
    await settle();
    expect(states['77'].g).toMatchObject({
      state: 'not_covered',
      marked: false,
    });
    expect(load).toHaveBeenCalledTimes(1);
    // An admin on an older Hub adds this account: no key notice comes.
    load.mockImplementation(async (groupId, scope) => covered(groupId, scope));
  };

  it('looks for the key again as often as in a group that encrypts, with the switch on', async () => {
    await start(true);
    expect(decide(77, { sendSwitchOn: true })).toEqual({
      mode: 'wait',
      reason: 'not_covered',
    });
    await vi.advanceTimersByTimeAsync(GROUP_KEY_RETRY_MS - 1);
    expect(load).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await settle();
    expect(load).toHaveBeenCalledTimes(2);
    expect(states['77'].g).toMatchObject({ state: 'covered' });
    // An older Hub's file: the group still doesn't encrypt, so plain.
    expect(decide(77, { sendSwitchOn: true })).toEqual({ mode: 'plain' });
  });

  it('keeps the long reload with the switch off, where nothing waits for the key', async () => {
    await start(false);
    expect(decide(77)).toEqual({ mode: 'plain' });
    await vi.advanceTimersByTimeAsync(GROUP_KEY_RETRY_MS * 4);
    await settle();
    expect(load).toHaveBeenCalledTimes(1);
  });
});
