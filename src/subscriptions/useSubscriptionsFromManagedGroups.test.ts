import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../App', () => ({ getBaseApiReact: () => 'http://node' }));
vi.mock('./useSubscriptionsFromGroups', () => ({
  buildSubscriptionIdentifiers: vi.fn(),
  getSubscriptionIdForGroup: vi.fn(),
}));

import { groupKeyNeedsReEncryption } from './useSubscriptionsFromManagedGroups';

const GROUP = 7;
const IDENTIFIER = `symmetric-qchat-group-${GROUP}`;

// A key file as the search lists it, and its contents: the encrypted key
// ends with the member count it was made for (4 bytes, little-endian).
const listed = (name: string, created: number) => ({
  name,
  identifier: IDENTIFIER,
  created,
});
const keyFileFor = (memberCount: number) =>
  btoa(
    String.fromCharCode(
      9,
      9,
      9,
      ...new Uint8Array(new Uint32Array([memberCount]).buffer)
    )
  );

type Node = {
  memberCount: number;
  admins: { member: string; primaryName?: string }[];
  listed: ReturnType<typeof listed>[];
  files: Record<string, number>;
};

let node: Node;
const fetchMock = vi.fn(async (input: string) => {
  const url = new URL(input);
  if (url.pathname === `/groups/members/${GROUP}`) {
    return new Response(
      JSON.stringify(
        url.searchParams.get('onlyAdmins') === 'true'
          ? { members: node.admins }
          : { memberCount: node.memberCount }
      )
    );
  }
  if (url.pathname === '/arbitrary/resources/searchsimple') {
    return new Response(JSON.stringify(node.listed));
  }
  const file = /^\/arbitrary\/DOCUMENT_PRIVATE\/([^/]+)\/([^/]+)$/.exec(
    url.pathname
  );
  if (file && file[2] === IDENTIFIER) {
    const count = node.files[decodeURIComponent(file[1])];
    if (count !== undefined) return new Response(keyFileFor(count));
  }
  return new Response('', { status: 404 });
});
const requested = () => fetchMock.mock.calls.map(([url]) => new URL(url));

beforeEach(() => {
  fetchMock.mockClear();
  vi.stubGlobal('fetch', fetchMock);
  node = {
    memberCount: 3,
    admins: [{ member: 'QAlice', primaryName: 'Alice' }],
    listed: [],
    files: {},
  };
});
afterEach(() => vi.unstubAllGlobals());

describe("a managed group's key file check", () => {
  it('searches the admin names exactly', async () => {
    node.listed = [listed('Alice', 10)];
    node.files = { Alice: 3 };
    await expect(groupKeyNeedsReEncryption(GROUP)).resolves.toBe(false);
    const search = requested().find(
      (url) => url.pathname === '/arbitrary/resources/searchsimple'
    );
    expect(search.searchParams.getAll('name')).toEqual(['Alice']);
    expect(search.searchParams.get('identifier')).toBe(IDENTIFIER);
    // With prefix=true QDN matches names and identifiers by their start.
    expect(search.searchParams.has('prefix')).toBe(false);
  });

  it("ignores a newer file from a name that only starts with an admin's name", async () => {
    // The admin's own file is out of date: the group has 3 members now.
    node.listed = [listed('Alice2', 30), listed('Alice', 10)];
    node.files = { Alice2: 3, Alice: 2 };
    await expect(groupKeyNeedsReEncryption(GROUP)).resolves.toBe(true);

    // And the other way round: the admin's file is up to date.
    node.listed = [listed('Alice Smith', 30), listed('Alice', 10)];
    node.files = { 'Alice Smith': 2, Alice: 3 };
    await expect(groupKeyNeedsReEncryption(GROUP)).resolves.toBe(false);

    const read = requested()
      .filter((url) => url.pathname.startsWith('/arbitrary/DOCUMENT_PRIVATE/'))
      .map((url) => url.pathname);
    expect(read).toEqual([
      `/arbitrary/DOCUMENT_PRIVATE/Alice/${IDENTIFIER}`,
      `/arbitrary/DOCUMENT_PRIVATE/Alice/${IDENTIFIER}`,
    ]);
  });

  it('asks for a key when only other names published one', async () => {
    node.listed = [listed('Alice2', 30)];
    node.files = { Alice2: 3 };
    await expect(groupKeyNeedsReEncryption(GROUP)).resolves.toBe(true);
  });

  it("reads an admin's file under its encoded name", async () => {
    node.admins = [{ member: 'QBob', primaryName: 'Bob & Carol' }];
    node.listed = [listed('Bob & Carol', 10)];
    node.files = { 'Bob & Carol': 3 };
    await expect(groupKeyNeedsReEncryption(GROUP)).resolves.toBe(false);
    expect(
      fetchMock.mock.calls.some(([url]) =>
        url.startsWith(
          'http://node/arbitrary/DOCUMENT_PRIVATE/Bob%20%26%20Carol/'
        )
      )
    ).toBe(true);
  });

  it('makes no search when no admin has a registered name', async () => {
    node.admins = [{ member: 'QAlice' }];
    await expect(groupKeyNeedsReEncryption(GROUP)).resolves.toBe(false);
    expect(
      requested().some((url) => url.pathname.startsWith('/arbitrary/'))
    ).toBe(false);
  });
});
