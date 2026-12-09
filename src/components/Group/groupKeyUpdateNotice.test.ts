import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../App', () => ({ getBaseApiReact: () => 'http://node' }));

import {
  GROUP_KEY_UPDATE_NOTICE_MAX_AGE_MS,
  buildGroupKeyUpdateSystem,
  dropGroupKeyUpdateNotice,
  groupKeyUpdateChanges,
  groupKeyUpdateFallbackHtml,
  isPostedGroupKeyUpdate,
  parseGroupKeyUpdateSystem,
  pendingGroupKeyUpdateNotices,
  queueGroupKeyUpdateNotice,
  type PendingGroupKeyUpdate,
} from './groupKeyUpdateNotice';

const ADMIN = 'QAdminAccountPlaceholder000000000';
const STAY = 'QStayingMemberPlaceholder00000000';
const JOINED = 'QJoinedMemberPlaceholder000000000';
const LEFT = 'QLeftMemberPlaceholder00000000000';
const KICKED = 'QKickedMemberPlaceholder000000000';
const BANNED = 'QBannedMemberPlaceholder000000000';

const pending = (
  fields: Partial<PendingGroupKeyUpdate> = {}
): PendingGroupKeyUpdate => ({
  account: ADMIN,
  groupId: 7,
  scope: 'g',
  keyNumber: 5,
  first: false,
  recipients: [ADMIN, STAY, JOINED],
  previousRecipients: [ADMIN, STAY, LEFT, KICKED, BANNED],
  previousPublishedAt: 1_000,
  notCurrent: false,
  at: Date.now(),
  ...fields,
});

let members: Array<{ member: string; joined: number }>;
let bans: unknown;
let kicks: Record<string, unknown[]>;
let names: Record<string, string>;

beforeEach(() => {
  window.localStorage.clear();
  members = [
    { member: ADMIN, joined: 10 },
    { member: STAY, joined: 20 },
    { member: JOINED, joined: 2_000 },
  ];
  bans = [{ groupId: 7, offender: BANNED }];
  kicks = {
    [KICKED]: [
      { type: 'GROUP_KICK', groupId: 7, member: KICKED, timestamp: 1_500 },
    ],
    // An old kick from before the key it replaced: they came back since.
    [LEFT]: [{ type: 'GROUP_KICK', groupId: 7, member: LEFT, timestamp: 900 }],
  };
  names = { [ADMIN]: 'Group-Admin', [JOINED]: 'New <Member>' };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      const path = String(url).replace('http://node', '');
      const json = (body: unknown, ok = true) => ({
        ok,
        status: ok ? 200 : 500,
        json: async () => body,
      });
      if (path.startsWith('/groups/members/7')) return json({ members });
      if (path.startsWith('/groups/bans/7')) return json(bans, !!bans);
      if (path.startsWith('/transactions/search')) {
        const address = new URLSearchParams(path.split('?')[1]).get('address');
        return json(kicks[address ?? ''] ?? []);
      }
      const name = path.match(/^\/names\/primary\/(.+)$/);
      if (name) return json({ name: names[decodeURIComponent(name[1])] });
      return json({}, false);
    })
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('what a new key changed', () => {
  it('compares who the new key and the one it replaced were sealed for', () => {
    expect(groupKeyUpdateChanges(pending(), null)).toEqual({
      added: [JOINED],
      removed: [LEFT, KICKED, BANNED],
      reasons: ['members_joined', 'members_left'],
    });
  });

  it('says admins for the admin key, and never names the updater', () => {
    expect(
      groupKeyUpdateChanges(
        pending({
          scope: 'a',
          recipients: [ADMIN, JOINED],
          previousRecipients: [STAY],
        }),
        null
      )
    ).toEqual({
      added: [JOINED],
      removed: [STAY],
      reasons: ['admins_added', 'admins_removed'],
    });
  });

  it('with a key that listed no one, counts members who joined after it as added', () => {
    expect(
      groupKeyUpdateChanges(pending({ previousRecipients: null }), [
        { address: ADMIN, joined: 10 },
        { address: STAY, joined: 20 },
        { address: JOINED, joined: 2_000 },
      ])
    ).toEqual({ added: [JOINED], removed: [], reasons: ['members_joined'] });
  });

  it('names a first key, a key over a former admin’s, and a plain refresh', () => {
    expect(
      groupKeyUpdateChanges(
        pending({ first: true, previousRecipients: null }),
        null
      ).reasons
    ).toEqual(['first_key']);
    expect(
      groupKeyUpdateChanges(
        pending({
          notCurrent: true,
          previousRecipients: [ADMIN, STAY, JOINED],
        }),
        null
      ).reasons
    ).toEqual(['not_current']);
    expect(
      groupKeyUpdateChanges(
        pending({ previousRecipients: [ADMIN, STAY, JOINED] }),
        null
      ).reasons
    ).toEqual(['refresh']);
  });
});

describe("the note's data, from Core", () => {
  it('says why each one is out: left, kicked since the last key, or banned', async () => {
    const system = await buildGroupKeyUpdateSystem(pending());
    expect(system).toMatchObject({
      type: 'group-key-update',
      groupId: 7,
      scope: 'g',
      keyNumber: 5,
      updatedBy: ADMIN,
      updatedByName: 'Group-Admin',
      added: [{ address: JOINED, name: 'New <Member>' }],
    });
    expect(
      Object.fromEntries(system.removed.map((p) => [p.address, p.why]))
    ).toEqual({ [LEFT]: 'left', [KICKED]: 'kicked', [BANNED]: 'banned' });
  });

  it('calls a former admin still in the group no longer an admin', async () => {
    members.push({ member: STAY, joined: 20 });
    const system = await buildGroupKeyUpdateSystem(
      pending({
        scope: 'a',
        recipients: [ADMIN],
        previousRecipients: [ADMIN, STAY],
      })
    );
    expect(system.removed).toEqual([
      { address: STAY, name: '', why: 'demoted' },
    ]);
  });

  it('takes no ban that ran out for one', async () => {
    bans = [{ groupId: 7, offender: BANNED, expiry: Date.now() - 1 }];
    const system = await buildGroupKeyUpdateSystem(pending());
    expect(system.removed.find((p) => p.address === BANNED)?.why).toBe('left');
  });

  it("gives no reason where Core couldn't say", async () => {
    bans = null;
    const system = await buildGroupKeyUpdateSystem(pending());
    const why = Object.fromEntries(
      system.removed.map((p) => [p.address, p.why])
    );
    // The ban list couldn't be read: not called "left".
    expect(why[LEFT]).toBeNull();
    expect(why[BANNED]).toBeNull();
    expect(why[KICKED]).toBe('kicked');
  });
});

describe('the text Hubs without the note show', () => {
  it('is English, says who, what, why and who, with names escaped', async () => {
    const html = groupKeyUpdateFallbackHtml(
      await buildGroupKeyUpdateSystem(pending())
    );
    expect(html).toContain('Group-Admin updated the group key (key 5).');
    expect(html).toContain('New members can now read the chat.');
    expect(html).toContain('Added: New &lt;Member&gt;.');
    expect(html).toContain('(left the group)');
    expect(html).toContain('(removed by an admin)');
    expect(html).toContain('(banned)');
    expect(html).not.toContain('<Member>');
  });
});

describe('reading a note', () => {
  const sent = () => ({
    type: 'group-key-update',
    groupId: 7,
    scope: 'g',
    keyNumber: 5,
    updatedBy: ADMIN,
    updatedByName: 'Group-Admin',
    reasons: ['members_joined', 'made_up'],
    added: [{ address: JOINED, name: 'Joined' }, { name: 'no address' }],
    removed: [{ address: LEFT, name: '', why: 'eaten' }],
  });

  it('keeps only what it knows, and no name from the note', () => {
    expect(parseGroupKeyUpdateSystem(sent(), ADMIN, 7)).toEqual({
      type: 'group-key-update',
      groupId: 7,
      scope: 'g',
      keyNumber: 5,
      updatedBy: ADMIN,
      updatedByName: '',
      reasons: ['members_joined'],
      added: [{ address: JOINED, name: '' }],
      removed: [{ address: LEFT, name: '', why: null }],
    });
  });

  it("refuses a note its sender didn't make, for another group, or odd", () => {
    expect(parseGroupKeyUpdateSystem(sent(), STAY, 7)).toBeNull();
    expect(parseGroupKeyUpdateSystem(sent(), ADMIN, 8)).toBeNull();
    expect(
      parseGroupKeyUpdateSystem({ ...sent(), scope: 'x' }, ADMIN, 7)
    ).toBeNull();
    expect(
      parseGroupKeyUpdateSystem({ ...sent(), keyNumber: 0 }, ADMIN, 7)
    ).toBeNull();
  });
});

describe('the notes waiting to be posted', () => {
  it('are kept per account, one per key, and go once posted', () => {
    queueGroupKeyUpdateNotice(pending());
    queueGroupKeyUpdateNotice(pending());
    queueGroupKeyUpdateNotice(pending({ scope: 'a' }));
    expect(pendingGroupKeyUpdateNotices(ADMIN, 7)).toHaveLength(2);
    expect(pendingGroupKeyUpdateNotices(STAY, 7)).toEqual([]);
    expect(pendingGroupKeyUpdateNotices(ADMIN, 8)).toEqual([]);
    dropGroupKeyUpdateNotice(ADMIN, { groupId: 7, scope: 'g', keyNumber: 5 });
    expect(
      pendingGroupKeyUpdateNotices(ADMIN, 7).map((item) => item.scope)
    ).toEqual(['a']);
  });

  it('are given up after a day', () => {
    queueGroupKeyUpdateNotice(
      pending({ at: Date.now() - GROUP_KEY_UPDATE_NOTICE_MAX_AGE_MS })
    );
    expect(pendingGroupKeyUpdateNotices(ADMIN, 7)).toEqual([]);
  });

  it("are found among the account's posted messages", () => {
    const item = { groupId: 7, scope: 'g' as const, keyNumber: 5 };
    const message = {
      sender: ADMIN,
      decryptedData: {
        qchatSystem: {
          type: 'group-key-update',
          groupId: 7,
          scope: 'g',
          keyNumber: 5,
        },
      },
    };
    expect(isPostedGroupKeyUpdate(message, ADMIN, item)).toBe(true);
    expect(
      isPostedGroupKeyUpdate({ ...message, sender: STAY }, ADMIN, item)
    ).toBe(false);
    expect(
      isPostedGroupKeyUpdate(message, ADMIN, { ...item, keyNumber: 6 })
    ).toBe(false);
  });
});
