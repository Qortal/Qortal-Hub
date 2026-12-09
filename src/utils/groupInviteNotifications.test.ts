import { beforeEach, describe, expect, it } from 'vitest';
import {
  GROUP_INVITE_SEARCH_PAGE,
  freshOpenInvites,
  inviteThatMadeMember,
  openInviteKey,
  parseMemberGroupIds,
  parseOpenGroupInvites,
  readSeenGroupInvites,
  toldOpenInvites,
  writeSeenGroupInvites,
} from './groupInviteNotifications';

const ME = 'QMeAccountPlaceholder000000000000';
const ADMIN = 'QAdminAccountPlaceholder000000000';
const NOW = 1_000_000;

const open = (fields: Record<string, unknown>) => ({
  groupId: 7,
  inviter: ADMIN,
  invitee: ME,
  expiry: NOW + 60_000,
  ...fields,
});

describe("reading Core's open invites for an account", () => {
  it('keeps invites to the account that are still open', () => {
    expect(
      parseOpenGroupInvites(
        [
          open({}),
          open({ groupId: 8, expiry: NOW }),
          open({ groupId: 9, expiry: undefined }),
          open({ groupId: 10, invitee: ADMIN }),
          open({ groupId: 11, inviter: ME }),
          open({ groupId: 0 }),
          null,
        ],
        ME,
        NOW
      )
    ).toEqual([
      { groupId: 7, inviter: ADMIN, expiry: NOW + 60_000 },
      { groupId: 9, inviter: ADMIN, expiry: null },
    ]);
  });

  it('never takes an odd answer for "no invites"', () => {
    expect(parseOpenGroupInvites({ error: 1 }, ME, NOW)).toBeNull();
    expect(parseOpenGroupInvites([], ME, NOW)).toEqual([]);
  });
});

describe("reading the account's groups", () => {
  it('lists each group once, and never an odd answer as "no groups"', () => {
    expect(
      parseMemberGroupIds([{ groupId: 5 }, { groupId: 5 }, { groupId: 0 }, {}])
    ).toEqual([5]);
    expect(parseMemberGroupIds({ error: 1 })).toBeNull();
  });
});

describe('new open invites', () => {
  const a = { groupId: 7, inviter: ADMIN, expiry: 10 };
  const b = { groupId: 7, inviter: 'QOtherAdmin', expiry: 20 };
  const c = { groupId: 8, inviter: ADMIN, expiry: null };

  it('are every open invite on the first read on a device: they still wait', () => {
    expect(freshOpenInvites(null, [a, c])).toEqual([a, c]);
  });

  it('are those not seen before, one per group: the one that runs longest', () => {
    expect(freshOpenInvites({ invites: [], groups: [] }, [a, b, c])).toEqual([
      b,
      c,
    ]);
    expect(
      freshOpenInvites({ invites: [openInviteKey(b)], groups: [] }, [a, b])
    ).toEqual([a]);
  });

  it('count a re-invite (a new expiry) as new', () => {
    expect(
      freshOpenInvites({ invites: [openInviteKey(a)], groups: [] }, [
        { ...a, expiry: 30 },
      ])
    ).toEqual([{ ...a, expiry: 30 }]);
  });
});

describe('open invites told about before', () => {
  const a = { groupId: 7, inviter: ADMIN, expiry: 10 };
  const b = { groupId: 7, inviter: 'QOtherAdmin', expiry: 20 };
  const c = { groupId: 8, inviter: ADMIN, expiry: null };

  it('are none on the first read on a device', () => {
    expect(toldOpenInvites(null, [a, c])).toEqual([]);
  });

  it('are those seen before, one per group: the one that runs longest', () => {
    expect(
      toldOpenInvites(
        { invites: [openInviteKey(a), openInviteKey(b)], groups: [] },
        [a, b, c]
      )
    ).toEqual([b]);
  });
});

describe('the invite that made the account a member', () => {
  const tx = (fields: Record<string, unknown>) => ({
    type: 'GROUP_INVITE',
    groupId: 7,
    invitee: ME,
    creatorAddress: ADMIN,
    timestamp: 500,
    ...fields,
  });
  const page = (items: unknown[]) => [
    ...items,
    ...Array.from({ length: GROUP_INVITE_SEARCH_PAGE - items.length }, () =>
      tx({ invitee: ADMIN, creatorAddress: ME, timestamp: 900 })
    ),
  ];

  it('is the one to the account for the group signed at its join time', () => {
    expect(inviteThatMadeMember([tx({})], ME, 7, 500)).toEqual({
      inviter: ADMIN,
      done: true,
    });
  });

  it('is none for an invite the account took up later', () => {
    expect(inviteThatMadeMember([tx({ timestamp: 400 })], ME, 7, 500)).toEqual({
      inviter: null,
      done: true,
    });
  });

  it("goes on to the next page while it hasn't reached the join", () => {
    expect(inviteThatMadeMember(page([]), ME, 7, 500)).toEqual({
      inviter: null,
      done: false,
    });
    expect(
      inviteThatMadeMember(page([tx({ timestamp: 300 })]), ME, 7, 500)?.done
    ).toBe(true);
  });

  it("never takes another group's invite, or an odd answer", () => {
    expect(
      inviteThatMadeMember([tx({ groupId: 8 })], ME, 7, 500)?.inviter
    ).toBeNull();
    expect(inviteThatMadeMember({ error: 1 }, ME, 7, 500)).toBeNull();
  });
});

describe('the seen set on this device', () => {
  beforeEach(() => window.localStorage.clear());

  it('is kept per account', () => {
    expect(readSeenGroupInvites(ME)).toBeNull();
    writeSeenGroupInvites(ME, { invites: ['7:x:1'], groups: [5] });
    expect(readSeenGroupInvites(ME)).toEqual({
      invites: ['7:x:1'],
      groups: [5],
    });
    expect(readSeenGroupInvites(ADMIN)).toBeNull();
  });

  it('keeps groups not read yet as not read', () => {
    writeSeenGroupInvites(ME, { invites: ['7:x:1'], groups: null });
    expect(readSeenGroupInvites(ME)).toEqual({
      invites: ['7:x:1'],
      groups: null,
    });
  });

  it('keeps when each open invite was first told, and drops times it holds no invite for', () => {
    window.localStorage.setItem(
      'qortal-group-invites-seen-v1-' + ME,
      JSON.stringify({
        invites: ['7:x:1', '8:x:1'],
        groups: [],
        told: { '7:x:1': 500, '8:x:1': 'soon', '9:x:1': 600 },
      })
    );
    expect(readSeenGroupInvites(ME)).toEqual({
      invites: ['7:x:1', '8:x:1'],
      groups: [],
      told: { '7:x:1': 500 },
    });
  });

  it('reads a damaged entry as a first read (silent)', () => {
    const key = 'qortal-group-invites-seen-v1-' + ME;
    window.localStorage.setItem(key, '["sig"]');
    expect(readSeenGroupInvites(ME)).toBeNull();
    window.localStorage.setItem(key, 'nope');
    expect(readSeenGroupInvites(ME)).toBeNull();
  });
});
