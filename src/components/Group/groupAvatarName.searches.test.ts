import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  GROUP_AVATAR_MAX_NAME_LOOKUPS,
  forgetGroupAvatarSearches,
  groupAvatarIdentifier,
  noteGroupAvatarPublished,
  resolveAdminGroupAvatarName,
} from './groupAvatarName';

const BASE = 'http://node';
const ADMIN = 'QAdminAddress1';
const OTHER_ADMIN = 'QAdminAddress2';

type Row = { name: string; identifier: string; created: number };

const row = (name: string, groupId: number, created: number): Row => ({
  name,
  identifier: groupAvatarIdentifier(groupId),
  created,
});

const json = (body: unknown, status = 200) =>
  ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  }) as Response;

let rows: Row[];
let admins: Record<string, { member: string; primaryName?: string }[]>;
let names: Record<string, string>;
let searchGate: Promise<void> | null;

beforeEach(() => {
  forgetGroupAvatarSearches();
  rows = [];
  admins = {};
  names = {};
  searchGate = null;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string) => {
      const url = new URL(input);
      if (url.pathname === '/arbitrary/resources/search') {
        // The rows as Core had them when it was asked.
        const answer = [...rows];
        if (searchGate) await searchGate;
        return json(answer);
      }
      const members = url.pathname.match(/^\/groups\/members\/(\d+)$/);
      if (members) {
        return json({
          members: (admins[members[1]] ?? []).map((admin) => ({
            ...admin,
            isAdmin: true,
          })),
        });
      }
      const name = url.pathname.match(/^\/names\/(.+)$/);
      if (name) {
        const owner = names[decodeURIComponent(name[1])];
        return owner ? json({ owner }) : json({}, 404);
      }
      return json({}, 404);
    })
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('resolveAdminGroupAvatarName with many pictures', () => {
  it("still finds a current admin's picture when more than the checked number of newer pictures come from other names", async () => {
    rows = [row('Admin-One', 7, 1_000)];
    for (let index = 0; index <= GROUP_AVATAR_MAX_NAME_LOOKUPS; index += 1) {
      const outsider = `Member-${index}`;
      rows.push(row(outsider, 7, 2_000 + index));
      names[outsider] = `QMember${index}`;
    }
    admins['7'] = [{ member: ADMIN, primaryName: 'Admin-One' }];

    await expect(resolveAdminGroupAvatarName(7, BASE)).resolves.toBe(
      'Admin-One'
    );
  });
});

describe('noteGroupAvatarPublished while a search is on its way', () => {
  it("keeps this Hub's own new picture when it was published while the search was on its way", async () => {
    rows = [row('Admin-One', 7, 1_000)];
    admins['7'] = [
      { member: ADMIN, primaryName: 'Admin-One' },
      { member: OTHER_ADMIN, primaryName: 'Admin-Two' },
    ];
    let openGate!: () => void;
    searchGate = new Promise<void>((resolve) => {
      openGate = resolve;
    });
    const first = resolveAdminGroupAvatarName(7, BASE);
    await Promise.resolve();

    // This Hub publishes Admin-Two's picture before the search comes back.
    noteGroupAvatarPublished(7, 'Admin-Two', BASE);
    openGate();
    await first;
    searchGate = null;

    // Any later question inside the search's 10 minutes.
    await expect(resolveAdminGroupAvatarName(7, BASE)).resolves.toBe(
      'Admin-Two'
    );
  });
});
