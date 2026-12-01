import { describe, expect, it, vi } from 'vitest';
import { fetchGroupJoinRequestValidationRows } from './groupJoinRequestValidation';

const JOINER = 'QJoinerAddressPlaceholder00000000';
const OTHER = 'QOtherAddressPlaceholder000000000';

function answer(body: unknown, ok = true, status = 200) {
  return vi.fn(async () => ({
    ok,
    status,
    json: async () => body,
  })) as unknown as typeof fetch;
}

describe('fetchGroupJoinRequestValidationRows', () => {
  it("reads the group's join requests from the selected Core", async () => {
    const fetchImpl = answer([
      { groupId: 77, joiner: JOINER },
      { groupId: 78, joiner: OTHER },
    ]);
    await expect(
      fetchGroupJoinRequestValidationRows(
        'http://127.0.0.1:12391/',
        77,
        [JOINER, OTHER],
        fetchImpl
      )
    ).resolves.toEqual([
      { address: JOINER, isJoiner: true },
      // Listed, but for another group.
      { address: OTHER, isJoiner: false },
    ]);
    expect(fetchImpl).toHaveBeenCalledWith(
      'http://127.0.0.1:12391/groups/joinrequests/77?limit=0',
      expect.objectContaining({ signal: expect.anything() })
    );
  });

  it('says no for an empty list', async () => {
    await expect(
      fetchGroupJoinRequestValidationRows(
        'http://node',
        77,
        [JOINER],
        answer([])
      )
    ).resolves.toEqual([{ address: JOINER, isJoiner: false }]);
  });

  it('throws, rather than saying no, when Core fails or answers oddly', async () => {
    await expect(
      fetchGroupJoinRequestValidationRows(
        'http://node',
        77,
        [JOINER],
        // An error page that happens to be a list is still an error.
        answer([{ groupId: 77, joiner: JOINER }], false, 500)
      )
    ).rejects.toThrow();
    await expect(
      fetchGroupJoinRequestValidationRows(
        'http://node',
        77,
        [JOINER],
        answer({ joinRequests: [] })
      )
    ).rejects.toThrow();
    await expect(
      fetchGroupJoinRequestValidationRows('', 77, [JOINER], answer([]))
    ).rejects.toThrow();
    await expect(
      fetchGroupJoinRequestValidationRows(
        'http://node',
        0,
        [JOINER],
        answer([])
      )
    ).rejects.toThrow();
  });
});
