import { beforeEach, describe, expect, it } from 'vitest';
import {
  diffGroupInvites,
  groupInviteOpen,
  parseReceivedGroupInvites,
  readSeenGroupInvites,
  writeSeenGroupInvites,
} from './groupInviteNotifications';

const ME = 'QMeAccountPlaceholder000000000000';
const ADMIN = 'QAdminAccountPlaceholder000000000';

const tx = (fields: Record<string, unknown>) => ({
  type: 'GROUP_INVITE',
  signature: 'sig-1',
  groupId: 7,
  invitee: ME,
  creatorAddress: ADMIN,
  timestamp: 1_000,
  timeToLive: 3600,
  ...fields,
});

describe('reading the invites Core lists for an account', () => {
  it('keeps only invites naming the account, from someone else', () => {
    const invites = parseReceivedGroupInvites(
      [
        tx({}),
        // One the account sent as an admin.
        tx({ signature: 'sig-2', invitee: ADMIN, creatorAddress: ME }),
        tx({ signature: 'sig-3', creatorAddress: ME }),
        tx({ signature: 'sig-4', type: 'JOIN_GROUP' }),
        tx({ signature: 'sig-5', groupId: 0 }),
        tx({ signature: '' }),
        null,
        'odd',
      ],
      ME
    );
    expect(invites).toEqual([
      {
        signature: 'sig-1',
        groupId: 7,
        inviter: ADMIN,
        timestamp: 1_000,
        timeToLive: 3600,
      },
    ]);
  });

  it('never takes an odd answer for "no invites"', () => {
    expect(parseReceivedGroupInvites({ error: 1 }, ME)).toBeNull();
    expect(parseReceivedGroupInvites(null, ME)).toBeNull();
    expect(parseReceivedGroupInvites([], ME)).toEqual([]);
  });

  it('reads a missing or zero time to live as no expiry', () => {
    const [invite] = parseReceivedGroupInvites(
      [tx({ timeToLive: undefined })],
      ME
    )!;
    expect(invite.timeToLive).toBe(0);
    expect(groupInviteOpen(invite, 10 ** 15)).toBe(true);
  });
});

describe('comparing a read with what was seen', () => {
  const one = parseReceivedGroupInvites([tx({})], ME)!;
  const two = parseReceivedGroupInvites(
    [tx({ signature: 'sig-2', groupId: 8 }), tx({})],
    ME
  )!;

  it('records everything and shows nothing on the first read on a device', () => {
    expect(diffGroupInvites(null, two)).toEqual({
      next: ['sig-2', 'sig-1'],
      fresh: [],
    });
  });

  it('shows only invites not seen before, and keeps only what the read lists', () => {
    const { next, fresh } = diffGroupInvites(['sig-1', 'gone'], two);
    expect(fresh.map((invite) => invite.signature)).toEqual(['sig-2']);
    expect(next).toEqual(['sig-2', 'sig-1']);
    expect(diffGroupInvites(next, one).fresh).toEqual([]);
  });
});

describe('an invite running out', () => {
  it('is open until its time to live has passed', () => {
    const invite = { timestamp: 1_000, timeToLive: 60 };
    expect(groupInviteOpen(invite, 60_999)).toBe(true);
    expect(groupInviteOpen(invite, 61_000)).toBe(false);
  });
});

describe('the seen set on this device', () => {
  beforeEach(() => window.localStorage.clear());

  it('is kept per account', () => {
    expect(readSeenGroupInvites(ME)).toBeNull();
    writeSeenGroupInvites(ME, ['sig-1']);
    expect(readSeenGroupInvites(ME)).toEqual(['sig-1']);
    expect(readSeenGroupInvites(ADMIN)).toBeNull();
  });

  it('reads a damaged entry as a first read (silent)', () => {
    window.localStorage.setItem(
      'qortal-group-invites-seen-v1-' + ME,
      '{"a":1}'
    );
    expect(readSeenGroupInvites(ME)).toBeNull();
    window.localStorage.setItem('qortal-group-invites-seen-v1-' + ME, 'nope');
    expect(readSeenGroupInvites(ME)).toBeNull();
  });
});
