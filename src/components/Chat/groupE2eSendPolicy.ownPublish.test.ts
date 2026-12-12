// Messages right after this window publishes the group key ("Turn on
// encryption"): the real key loader (GroupE2eKeyLoader, told of the publish
// as useGroupE2eKeyLoader tells it) and the real send policy
// (decideGroupSend), with the send switch on (an input of the policy; it
// ships off) unless a test says otherwise.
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
  GROUP_KEY_AWAIT_MS,
  GroupE2eKeyLoader,
  type GroupKeyLoaderDeps,
  type GroupKeyStates,
} from '../Group/groupE2eKeyLoader';
import type { GroupKeyUnionResult } from '../Group/groupKeyUnionLoader';
import type { GroupKeyUnionEntry } from '../Group/groupKeyUnion';
import { dropGroupSendingKeys } from '../../lib/reticulum/e2eGroupKeys';
import { previewGroupSend } from './groupE2eSend';
import { decideGroupSend, groupEncrypts } from './groupE2eSendPolicy';

const ACCOUNT = 'QadminAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const GROUP = 77;

const keyBytes = (fill: number) => new Uint8Array(32).fill(fill);
// A key file from an older Hub: no `recipients`.
const olderEntry = (keyNumber: number, fill: number): GroupKeyUnionEntry => ({
  keyNumber,
  fingerprint: keyFingerprint(keyBytes(fill)),
  entry: { messageKey: bytesToBase64(keyBytes(fill)) },
  publisher: 'Admin One',
  publishedAt: 100,
  current: true,
});
// The key this window published, once its file is found: it lists its
// recipients, as every updated Hub's key does.
const publishedEntry = (
  keyNumber: number,
  fill: number
): GroupKeyUnionEntry => ({
  keyNumber,
  fingerprint: keyFingerprint(keyBytes(fill)),
  entry: { messageKey: bytesToBase64(keyBytes(fill)), recipients: [ACCOUNT] },
  publisher: 'Admin Two',
  publishedAt: 200,
  current: true,
});

const result = (
  status: GroupKeyUnionResult['status'],
  entries: GroupKeyUnionEntry[] = []
): GroupKeyUnionResult => ({
  status,
  groupId: GROUP,
  scope: 'g',
  entries,
  collisions: [],
});

let states: GroupKeyStates;
let loader: GroupE2eKeyLoader;
let answer: GroupKeyUnionResult;
let mark: Mock<GroupKeyLoaderDeps['mark']>;
let now: number;

const makeLoader = (sendSwitchOn = true) => {
  mark = vi.fn<GroupKeyLoaderDeps['mark']>(async () => true);
  loader = new GroupE2eKeyLoader({
    account: ACCOUNT,
    load: vi.fn<GroupKeyLoaderDeps['load']>(async (_groupId, scope) => ({
      ...answer,
      scope,
    })),
    sendKeys: vi.fn(async () => ({ ok: true })),
    getMarked: vi.fn(async () => ({ ok: true as const, groupIds: [] })),
    mark,
    onStates: (next) => {
      states = next;
    },
    sendSwitchOn,
    random: () => 0,
    now: () => now,
  });
  loader.setGroups([{ groupId: GROUP, isAdmin: true }]);
  return loader;
};

const settle = async () => {
  for (let i = 0; i < 40; i++) await Promise.resolve();
};

const decide = (sendSwitchOn = true) =>
  previewGroupSend(
    decideGroupSend({
      sendSwitchOn,
      isPrivate: true,
      keyState: states[String(GROUP)] ?? null,
      wantScope: 'g',
      account: ACCOUNT,
      groupId: GROUP,
      locked: false,
      now,
    })
  );

beforeEach(() => {
  vi.useFakeTimers();
  now = 1_000_000;
  states = {};
});

afterEach(() => {
  loader?.dispose();
  dropGroupSendingKeys();
  vi.useRealTimers();
});

describe('messages right after this window publishes the group key', () => {
  it.each([
    ['no key file yet (first key)', () => result('no_file')],
    ['only an older Hub key file', () => result('ok', [olderEntry(2, 2)])],
  ])(
    '%s: wait for the published key, never plain, and nothing is recorded before its file is found',
    async (_label, make) => {
      answer = make();
      makeLoader();
      await settle();
      // Before: the group doesn't encrypt here, so messages are plain (and
      // the header offers "Turn on encryption").
      expect(decide().mode).toBe('plain');

      // "Turn on encryption" succeeded: the publish names its key, and the
      // file isn't found yet (the load right after still finds the old
      // state).
      const keyNumber = (states[String(GROUP)].g?.currentKeyNumber ?? 0) + 1;
      loader.ownPublish({ groupId: GROUP, scope: 'g', keyNumber });
      // At once, before anything async: new messages wait for that key, as
      // in a group that encrypts, rather than go out plain in the group
      // encryption was just turned on for.
      const waiting = {
        mode: 'wait',
        reason: 'awaiting_key',
        until: now + GROUP_KEY_AWAIT_MS,
      };
      expect(decide()).toEqual(waiting);
      expect(states[String(GROUP)].g?.awaitingKey).toEqual({
        keyNumber,
        until: now + GROUP_KEY_AWAIT_MS,
        own: true,
      });
      await settle();
      expect(decide()).toEqual(waiting);
      // Nothing records the group before a load finds the file: a publish
      // that never lands leaves no record on this PC.
      expect(mark).not.toHaveBeenCalled();
      expect(states[String(GROUP)].g?.marked).toBe(false);

      // Once the wait's time is up, it no longer counts, even before the
      // loader ends it.
      expect(
        groupEncrypts({
          sendSwitchOn: true,
          isPrivate: true,
          keyState: states[String(GROUP)],
          now: now + GROUP_KEY_AWAIT_MS,
        })
      ).toBe(false);

      // The wait ends without the file: the publish didn't land (yet), so
      // the group is as it was, and nothing was recorded.
      now += GROUP_KEY_AWAIT_MS;
      await vi.advanceTimersByTimeAsync(GROUP_KEY_AWAIT_MS);
      await settle();
      expect(states[String(GROUP)].g?.awaitingKey).toBeUndefined();
      expect(decide().mode).toBe('plain');
      expect(mark).not.toHaveBeenCalled();
    }
  );

  it('once a load finds the file, the group is recorded and messages are sealed with the new key', async () => {
    answer = result('ok', [olderEntry(2, 2)]);
    makeLoader();
    await settle();
    loader.ownPublish({ groupId: GROUP, scope: 'g', keyNumber: 3 });
    expect(decide().mode).toBe('wait');
    await settle();
    // The next load finds the published file.
    answer = result('ok', [publishedEntry(3, 3), olderEntry(2, 2)]);
    loader.reload(GROUP, 'g');
    await settle();
    expect(mark).toHaveBeenCalledWith(GROUP, 'recipients');
    expect(states[String(GROUP)].g).toMatchObject({ marked: true });
    expect(states[String(GROUP)].g?.awaitingKey).toBeUndefined();
    expect(decide()).toEqual({ mode: 'seal', scope: 'g', keyNumber: 3 });
  });

  it('with the send switch off, a published key starts no encryption', async () => {
    answer = result('ok', [olderEntry(2, 2)]);
    makeLoader(false);
    await settle();
    loader.ownPublish({ groupId: GROUP, scope: 'g', keyNumber: 3 });
    await settle();
    expect(states[String(GROUP)].g?.awaitingKey?.own).toBe(true);
    expect(decide(false)).toEqual({ mode: 'plain' });
  });

  it('an admin key publish waits for that key, and changes nothing for group key messages', async () => {
    answer = result('ok', [olderEntry(2, 2)]);
    makeLoader();
    await settle();
    loader.ownPublish({ groupId: GROUP, scope: 'a', keyNumber: 3 });
    await settle();
    expect(mark).not.toHaveBeenCalled();
    expect(states[String(GROUP)].a?.awaitingKey?.keyNumber).toBe(3);
    expect(decide().mode).toBe('plain');
  });

  it("another admin's first key notice isn't this window's publish: its file is waited for as before", async () => {
    answer = result('no_file');
    makeLoader();
    await settle();
    loader.groupKeyNotice({
      groupId: GROUP,
      scope: 'g',
      keyNumber: 1,
      fingerprint: '0011223344556677',
      memberCount: 2,
      kind: 'f',
      signer: 'QadminTwo',
      receivedAt: 1,
    });
    await settle();
    expect(states[String(GROUP)].g?.awaitingKey).toEqual({
      keyNumber: 1,
      until: now + GROUP_KEY_AWAIT_MS,
    });
    expect(mark).not.toHaveBeenCalled();
    expect(decide().mode).toBe('plain');
  });
});
