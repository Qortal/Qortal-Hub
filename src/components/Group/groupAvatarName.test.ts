import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  GROUP_AVATAR_INDEX_TTL_MS,
  NULL_OWNER_ADDRESS,
  forgetGroupAvatarSearches,
  groupAvatarIdentifier,
  groupAvatarPath,
  groupAvatarUrl,
  isNullOwner,
  mayAdminSetGroupAvatar,
  noteGroupAvatarPublished,
  resolveAdminGroupAvatarName,
} from './groupAvatarName';

const BASE = 'http://node';
const ADMIN = 'QAdminAddress1';
const OTHER_ADMIN = 'QAdminAddress2';
const MEMBER = 'QMemberAddress';

type Row = {
  name: string;
  identifier: string;
  created?: number;
  updated?: number;
};

const row = (
  name: string,
  groupId: number,
  created: number,
  updated?: number
) =>
  ({
    name,
    identifier: groupAvatarIdentifier(groupId),
    created,
    ...(updated ? { updated } : {}),
  }) as Row;

const json = (body: unknown, status = 200) =>
  ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  }) as Response;

/** A node whose answers each test sets; counts every request by path. */
const makeNode = () => {
  const state = {
    rows: [] as Row[],
    admins: {} as Record<string, { member: string; primaryName?: string }[]>,
    names: {} as Record<string, string>,
    fail: new Set<string>(),
    calls: [] as string[],
  };
  const fetchMock = vi.fn(async (input: string) => {
    const url = new URL(input);
    state.calls.push(`${url.origin}${url.pathname}`);
    if (url.pathname === '/arbitrary/resources/search') {
      if (state.fail.has('search')) return json({}, 500);
      return json(state.rows);
    }
    const members = url.pathname.match(/^\/groups\/members\/(\d+)$/);
    if (members) {
      if (state.fail.has('admins')) return json({}, 500);
      const list = (state.admins[members[1]] ?? []).map((admin) => ({
        ...admin,
        isAdmin: true,
      }));
      return json({ memberCount: list.length, members: list });
    }
    const name = url.pathname.match(/^\/names\/(.+)$/);
    if (name) {
      const decoded = decodeURIComponent(name[1]);
      if (state.fail.has(`name:${decoded}`)) return json({}, 500);
      const owner = state.names[decoded];
      return owner
        ? json({ name: decoded, owner })
        : json({ error: 401, message: 'name unknown' }, 404);
    }
    return json({}, 404);
  });
  return { state, fetchMock };
};

let node: ReturnType<typeof makeNode>;

beforeEach(() => {
  forgetGroupAvatarSearches();
  node = makeNode();
  vi.stubGlobal('fetch', node.fetchMock);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('groupAvatarPath', () => {
  it('is the THUMBNAIL a name published for the group, the name as one encoded part', () => {
    expect(groupAvatarPath('Second', 7)).toBe(
      '/arbitrary/THUMBNAIL/Second/qortal_group_avatar_7?async=true'
    );
    expect(groupAvatarPath('Second Room/?#%', '7')).toBe(
      '/arbitrary/THUMBNAIL/Second%20Room%2F%3F%23%25/qortal_group_avatar_7?async=true'
    );
    expect(groupAvatarUrl('http://node', 'Second', 7)).toBe(
      'http://node/arbitrary/THUMBNAIL/Second/qortal_group_avatar_7?async=true'
    );
  });

  it('is no path for a name that can’t be a path part, or for no group', () => {
    expect(groupAvatarPath('..', 7)).toBeNull();
    expect(groupAvatarPath('.', 7)).toBeNull();
    expect(groupAvatarPath('%2e%2e', 7)).toBeNull();
    expect(groupAvatarPath('', 7)).toBeNull();
    expect(groupAvatarPath(null, 7)).toBeNull();
    expect(groupAvatarPath('Second', Number.NaN)).toBeNull();
    expect(groupAvatarPath('Second', 0)).toBeNull();
    expect(groupAvatarUrl('http://node', '..', 7)).toBeNull();
  });
});

describe('isNullOwner', () => {
  it('is true only for the null account', () => {
    expect(isNullOwner(NULL_OWNER_ADDRESS)).toBe(true);
    expect(isNullOwner(` ${NULL_OWNER_ADDRESS} `)).toBe(true);
    expect(isNullOwner(ADMIN)).toBe(false);
    expect(isNullOwner('')).toBe(false);
    expect(isNullOwner(undefined)).toBe(false);
  });
});

describe('mayAdminSetGroupAvatar', () => {
  it('lets only an admin of a group owned by the null account set its avatar', () => {
    expect(mayAdminSetGroupAvatar(NULL_OWNER_ADDRESS, 'admin')).toBe(true);
    expect(mayAdminSetGroupAvatar(NULL_OWNER_ADDRESS, undefined)).toBe(false);
    expect(mayAdminSetGroupAvatar(NULL_OWNER_ADDRESS, 'owner')).toBe(false);
    expect(mayAdminSetGroupAvatar(ADMIN, 'admin')).toBe(false);
    expect(mayAdminSetGroupAvatar('', 'admin')).toBe(false);
  });
});

describe('resolveAdminGroupAvatarName', () => {
  it("takes the newest picture under a current admin's name", async () => {
    node.state.rows = [row('Admin-One', 7, 1_000), row('Admin-Two', 7, 2_000)];
    node.state.admins['7'] = [
      { member: ADMIN, primaryName: 'Admin-One' },
      { member: OTHER_ADMIN, primaryName: 'Admin-Two' },
    ];

    await expect(resolveAdminGroupAvatarName(7, BASE)).resolves.toBe(
      'Admin-Two'
    );
  });

  it('skips a newer picture published by someone who is not an admin', async () => {
    node.state.rows = [row('Admin-One', 7, 1_000), row('Outsider', 7, 9_000)];
    node.state.admins['7'] = [{ member: ADMIN, primaryName: 'Admin-One' }];
    node.state.names.Outsider = MEMBER;

    await expect(resolveAdminGroupAvatarName(7, BASE)).resolves.toBe(
      'Admin-One'
    );
  });

  it('shows the picture before it once its publisher stops being an admin', async () => {
    node.state.rows = [
      row('Admin-One', 7, 1_000),
      row('Former-Admin', 7, 5_000),
    ];
    node.state.admins['7'] = [{ member: ADMIN, primaryName: 'Admin-One' }];
    node.state.names['Former-Admin'] = OTHER_ADMIN;

    await expect(resolveAdminGroupAvatarName(7, BASE)).resolves.toBe(
      'Admin-One'
    );
  });

  it("counts a picture under another of an admin's names", async () => {
    node.state.rows = [row('Admin-Other-Name', 7, 1_000)];
    node.state.admins['7'] = [{ member: ADMIN, primaryName: 'Admin-One' }];
    node.state.names['Admin-Other-Name'] = ADMIN;

    await expect(resolveAdminGroupAvatarName(7, BASE)).resolves.toBe(
      'Admin-Other-Name'
    );
  });

  it('orders pictures by their last update, not their first publish', async () => {
    node.state.rows = [
      row('Admin-One', 7, 1_000, 8_000),
      row('Admin-Two', 7, 3_000),
    ];
    node.state.admins['7'] = [
      { member: ADMIN, primaryName: 'Admin-One' },
      { member: OTHER_ADMIN, primaryName: 'Admin-Two' },
    ];

    await expect(resolveAdminGroupAvatarName(7, BASE)).resolves.toBe(
      'Admin-One'
    );
  });

  it("keeps only the group's own identifier, not longer ones the search also finds", async () => {
    node.state.rows = [
      row('Admin-One', 70, 1_000),
      {
        name: 'Admin-One',
        identifier: 'qortal_group_avatar_7_extra',
        created: 2,
      },
      { name: 'Admin-One', identifier: 'qortal_group_avatar_07', created: 3 },
      { name: 'Admin-One', identifier: 'qortal_group_avatar_7.0', created: 4 },
    ];
    node.state.admins['7'] = [{ member: ADMIN, primaryName: 'Admin-One' }];

    await expect(resolveAdminGroupAvatarName(7, BASE)).resolves.toBe('');
    // No picture for group 7, so its admins are never asked.
    expect(node.state.calls).not.toContain(`${BASE}/groups/members/7`);
  });

  it('answers none when no one published, without asking for the admins', async () => {
    await expect(resolveAdminGroupAvatarName(7, BASE)).resolves.toBe('');
    expect(node.state.calls).toEqual([`${BASE}/arbitrary/resources/search`]);
  });

  it('skips a name the node does not know', async () => {
    node.state.rows = [row('Admin-One', 7, 1_000), row('Gone', 7, 2_000)];
    node.state.admins['7'] = [{ member: ADMIN, primaryName: 'Admin-One' }];

    await expect(resolveAdminGroupAvatarName(7, BASE)).resolves.toBe(
      'Admin-One'
    );
  });

  it('never looks up a name that is no path part, and goes on to the next', async () => {
    node.state.rows = [row('..', 7, 3_000), row('Admin-Other-Name', 7, 2_000)];
    node.state.admins['7'] = [{ member: ADMIN, primaryName: 'Admin-One' }];
    node.state.names['Admin-Other-Name'] = ADMIN;

    await expect(resolveAdminGroupAvatarName(7, BASE)).resolves.toBe(
      'Admin-Other-Name'
    );
    expect(node.state.calls).toEqual([
      `${BASE}/arbitrary/resources/search`,
      `${BASE}/groups/members/7`,
      `${BASE}/names/Admin-Other-Name`,
    ]);
  });

  it('rejects when a name could not be read, instead of passing over its picture', async () => {
    node.state.rows = [row('Admin-One', 7, 1_000), row('Unread', 7, 2_000)];
    node.state.admins['7'] = [{ member: ADMIN, primaryName: 'Admin-One' }];
    node.state.fail.add('name:Unread');

    await expect(resolveAdminGroupAvatarName(7, BASE)).rejects.toThrow();
  });

  it('rejects when the search fails, and asks again next time', async () => {
    node.state.fail.add('search');
    await expect(resolveAdminGroupAvatarName(7, BASE)).rejects.toThrow();

    node.state.fail.delete('search');
    node.state.rows = [row('Admin-One', 7, 1_000)];
    node.state.admins['7'] = [{ member: ADMIN, primaryName: 'Admin-One' }];
    await expect(resolveAdminGroupAvatarName(7, BASE)).resolves.toBe(
      'Admin-One'
    );
  });

  it('rejects when the admins could not be read', async () => {
    node.state.rows = [row('Admin-One', 7, 1_000)];
    node.state.fail.add('admins');

    await expect(resolveAdminGroupAvatarName(7, BASE)).rejects.toThrow();
  });

  it('never counts the null account itself', async () => {
    node.state.rows = [row('Some-Name', 7, 1_000)];
    node.state.admins['7'] = [{ member: NULL_OWNER_ADDRESS }];
    node.state.names['Some-Name'] = NULL_OWNER_ADDRESS;

    await expect(resolveAdminGroupAvatarName(7, BASE)).resolves.toBe('');
  });

  it('asks the node once for every group while the search is fresh', async () => {
    node.state.rows = [row('Admin-One', 7, 1_000), row('Admin-One', 8, 1_000)];
    node.state.admins['7'] = [{ member: ADMIN, primaryName: 'Admin-One' }];
    node.state.admins['8'] = [{ member: ADMIN, primaryName: 'Admin-One' }];

    await Promise.all([
      resolveAdminGroupAvatarName(7, BASE),
      resolveAdminGroupAvatarName(7, BASE),
      resolveAdminGroupAvatarName(8, BASE),
    ]);
    await resolveAdminGroupAvatarName(9, BASE);

    const searches = node.state.calls.filter((call) =>
      call.endsWith('/arbitrary/resources/search')
    );
    expect(searches).toHaveLength(1);
    expect(
      node.state.calls.filter((call) => call.endsWith('/groups/members/7'))
    ).toHaveLength(1);
  });

  it('searches again once the search is older than its time', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(1_000_000);
    await resolveAdminGroupAvatarName(7, BASE);
    vi.setSystemTime(1_000_000 + GROUP_AVATAR_INDEX_TTL_MS);
    await resolveAdminGroupAvatarName(7, BASE);

    expect(
      node.state.calls.filter((call) =>
        call.endsWith('/arbitrary/resources/search')
      )
    ).toHaveLength(2);
  });

  it("keeps each node's search apart", async () => {
    await resolveAdminGroupAvatarName(7, BASE);
    await resolveAdminGroupAvatarName(7, 'http://other-node');

    expect(
      node.state.calls.filter((call) =>
        call.endsWith('/arbitrary/resources/search')
      )
    ).toEqual([
      `${BASE}/arbitrary/resources/search`,
      'http://other-node/arbitrary/resources/search',
    ]);
  });

  it('answers none for an id that is not a group id', async () => {
    await expect(resolveAdminGroupAvatarName('abc', BASE)).resolves.toBe('');
    await expect(resolveAdminGroupAvatarName(0, BASE)).resolves.toBe('');
    expect(node.fetchMock).not.toHaveBeenCalled();
  });
});

describe('noteGroupAvatarPublished', () => {
  it("puts this Hub's own new picture first in the kept search", async () => {
    node.state.rows = [row('Admin-One', 7, 5_000_000_000_000)];
    node.state.admins['7'] = [
      { member: ADMIN, primaryName: 'Admin-One' },
      { member: OTHER_ADMIN, primaryName: 'Admin-Two' },
    ];
    await resolveAdminGroupAvatarName(7, BASE);

    noteGroupAvatarPublished(7, 'Admin-Two', BASE);

    await expect(resolveAdminGroupAvatarName(7, BASE)).resolves.toBe(
      'Admin-Two'
    );
  });
});
