import { afterEach, describe, expect, it, vi } from 'vitest';
vi.mock('../../App', () => ({
  getBaseApiReact: () => 'https://core.test',
  getArbitrarySearchSimpleEndpointReact: () =>
    '/arbitrary/resources/searchsimple',
}));
import { getAllPublishesFromAdmins, getPublishesFromAdmins } from './groupApi';
import { NO_ADMIN_NAMES } from './adminKeyFiles';

afterEach(() => vi.unstubAllGlobals());
describe('group key publisher identity', () => {
  it.each([getPublishesFromAdmins, getAllPublishesFromAdmins])(
    'keeps special characters in admin names when searching for existing keys',
    async (lookup) => {
      const fetch = vi
        .fn()
        .mockResolvedValue({ ok: true, json: async () => [] });
      vi.stubGlobal('fetch', fetch);
      await lookup(['Alice+', 'Bob & Carol'], '42');
      const url = new URL(fetch.mock.calls[0][0]);
      expect(url.searchParams.getAll('name')).toEqual([
        'Alice+',
        'Bob & Carol',
      ]);
      expect(url.searchParams.get('exactmatchnames')).toBe('true');
      expect(url.searchParams.get('identifier')).toBe(
        'symmetric-qchat-group-42'
      );
      // With prefix=true QDN matches names and identifiers by their start.
      expect(url.searchParams.has('prefix')).toBe(false);
    }
  );
  it.each([getPublishesFromAdmins, getAllPublishesFromAdmins])(
    'rejects a failed search instead of reporting that no key exists',
    async (lookup) => {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false }));
      await expect(lookup(['Alice'], '42')).rejects.toThrow();
    }
  );
  it.each([getPublishesFromAdmins, getAllPublishesFromAdmins])(
    'rejects an answer that is not a list instead of reporting that no key exists',
    async (lookup) => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue({
          ok: true,
          json: async () => ({ error: 1101 }),
        })
      );
      await expect(lookup(['Alice'], '42')).rejects.toThrow();
    }
  );
});

describe('group key file search without admin names', () => {
  it.each([
    ['no admins', []],
    ['only empty names', ['', '']],
    ['no list', undefined],
  ])(
    'makes no request and answers no_admin_names for %s',
    async (_case, admins) => {
      const fetch = vi.fn();
      vi.stubGlobal('fetch', fetch);
      await expect(getPublishesFromAdmins(admins, '42')).resolves.toEqual({
        error: NO_ADMIN_NAMES,
      });
      await expect(getAllPublishesFromAdmins(admins, '42')).resolves.toEqual({
        error: NO_ADMIN_NAMES,
      });
      expect(fetch).not.toHaveBeenCalled();
    }
  );
  it('leaves empty names out of a search that has admin names', async () => {
    const fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => [] });
    vi.stubGlobal('fetch', fetch);
    await getPublishesFromAdmins(['', 'Alice'], '42');
    const url = new URL(fetch.mock.calls[0][0]);
    expect(url.searchParams.getAll('name')).toEqual(['Alice']);
  });
});

describe('group key file search results', () => {
  const file = (name: string, created: number, identifier?: string) => ({
    name,
    identifier: identifier ?? 'symmetric-qchat-group-42',
    created,
  });
  const answer = (results: unknown[]) =>
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: true, json: async () => results })
    );

  it('drops a newer file from a name outside the admin list', async () => {
    answer([file('Publisher', 30), file('Alice', 10), file('Bob', 20)]);
    await expect(
      getPublishesFromAdmins(['Alice', 'Bob'], '42')
    ).resolves.toEqual(file('Bob', 20));
    answer([file('Publisher', 30), file('Alice', 10), file('Bob', 20)]);
    await expect(
      getAllPublishesFromAdmins(['Alice', 'Bob'], '42')
    ).resolves.toEqual([file('Bob', 20), file('Alice', 10)]);
  });
  it('compares names exactly: a name that starts with an admin name is not that admin', async () => {
    const others = [
      file('Alice Smith', 50),
      file('Alice2', 40),
      file('alice', 30),
      file('Alice ', 20),
    ];
    answer(others);
    await expect(getPublishesFromAdmins(['Alice'], '42')).resolves.toBe(false);
    answer(others);
    await expect(getAllPublishesFromAdmins(['Alice'], '42')).resolves.toEqual(
      []
    );
    answer([...others, file('Alice', 10)]);
    await expect(getPublishesFromAdmins(['Alice'], '42')).resolves.toEqual(
      file('Alice', 10)
    );
  });
  it('reports no key file when only other names published one', async () => {
    answer([file('Publisher', 30)]);
    await expect(getPublishesFromAdmins(['Alice'], '42')).resolves.toBe(false);
  });
  it('still drops files with another identifier', async () => {
    answer([file('Alice', 30, 'symmetric-qchat-group-420'), file('Alice', 10)]);
    await expect(getPublishesFromAdmins(['Alice'], '42')).resolves.toEqual(
      file('Alice', 10)
    );
  });
});
