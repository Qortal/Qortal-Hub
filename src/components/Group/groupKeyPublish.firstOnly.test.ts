import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

vi.mock('../../background/background.ts', () => ({
  getSaveWallet: vi.fn(async () => ({ address0: 'QwalletAccount' })),
}));
vi.mock('./groupKeyUnionLoader', () => ({ loadGroupKeyUnion: vi.fn() }));

import { keyFingerprint } from '../../../electron/src/reticulum-e2e';
import {
  publishGroupKeyUpdate,
  type GroupKeyPublishDeps,
} from './groupKeyPublish';
import type { GroupKeyUnionEntry } from './groupKeyUnion';
import type { GroupKeyUnionResult } from './groupKeyUnionLoader';

// "Turn on encryption" makes the admin key too, but only a first one: the
// publish asked for a first key only publishes nothing when the read finds
// any key, or can't be trusted (docs/qchat-encryption.md, "Admins only").
const entry = (keyNumber: number, current = true): GroupKeyUnionEntry => ({
  keyNumber,
  fingerprint: keyFingerprint(new Uint8Array(32).fill(keyNumber)),
  entry: { messageKey: btoa('k'.repeat(32)) },
  publisher: current ? 'Admin One' : 'Ex Admin',
  publishedAt: 1_000,
  current,
});

const union = (
  status: GroupKeyUnionResult['status'],
  entries: GroupKeyUnionEntry[] = [],
  extra: Partial<GroupKeyUnionResult> = {}
): GroupKeyUnionResult => ({
  status,
  groupId: 5,
  scope: 'a',
  entries,
  collisions: [],
  ...extra,
});

type Deps = Required<GroupKeyPublishDeps>;
let deps: {
  load: Mock<Deps['load']>;
  publish: Mock<Deps['publish']>;
  sendNotice: Mock<Deps['sendNotice']>;
};

beforeEach(() => {
  deps = {
    load: vi.fn<Deps['load']>(),
    publish: vi.fn<Deps['publish']>(async () => ({
      signature: 'TX',
      groupKey: {
        keyNumber: 1,
        fingerprint: 'aabbccddeeff0011',
        memberCount: 2,
        first: true,
      },
    })),
    sendNotice: vi.fn<Deps['sendNotice']>(async () => ({ ok: true })),
  };
});

const firstOnly = () =>
  publishGroupKeyUpdate(
    { groupId: 5, scope: 'a', account: 'QwalletAccount', firstOnly: true },
    deps
  );

describe('a first key only', () => {
  it('is published when every search found no key file', async () => {
    deps.load.mockResolvedValue(union('no_file'));
    const result = await firstOnly();
    expect(result).toMatchObject({ ok: true, first: true, scope: 'a' });
    expect(deps.publish).toHaveBeenCalledWith(
      expect.objectContaining({ groupId: 5, scope: 'a', previousData: null })
    );
  });

  it.each([
    ['an admin key file exists', union('ok', [entry(1)])],
    [
      'a file exists that leaves this account out',
      union('not_in_file', [entry(2)], { newerKeptFile: true }),
    ],
    ['only keys this account kept exist', union('no_file', [entry(3, false)])],
  ])('publishes nothing when %s', async (_, found) => {
    deps.load.mockResolvedValue(found);
    expect(await firstOnly()).toEqual({ ok: false, code: 'key_exists' });
    expect(deps.publish).not.toHaveBeenCalled();
    expect(deps.sendNotice).not.toHaveBeenCalled();
  });

  it.each([
    ['the read failed', null],
    ['the read failed on the network', union('network')],
    ['no admin has a name', union('no_admin_names')],
    ['a kept file did not open', union('no_file', [], { keptUnread: true })],
  ])(
    'publishes nothing when %s: never over a file that may exist',
    async (_, found) => {
      if (found === null) deps.load.mockRejectedValue(new Error('network'));
      else deps.load.mockResolvedValue(found);
      const result = await firstOnly();
      expect(result.ok).toBe(false);
      expect((result as { code: string }).code).not.toBe('key_exists');
      expect(deps.publish).not.toHaveBeenCalled();
    }
  );

  it('leaves the usual publish as it was: a key on top of a file found', async () => {
    deps.load.mockResolvedValue(union('ok', [entry(1)]));
    const result = await publishGroupKeyUpdate(
      // Another group: a publish just made holds its group's list for a while.
      { groupId: 6, scope: 'a', account: 'QwalletAccount' },
      deps
    );
    expect(result.ok).toBe(true);
    expect(deps.publish).toHaveBeenCalledOnce();
  });
});
