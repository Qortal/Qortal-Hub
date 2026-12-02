import { describe, expect, it } from 'vitest';
import {
  isAdminsOnlyCategory,
  isAdminsOnlyChannel,
  orderByAudience,
  positionAtEnd,
  positionsByAudience,
} from './groupChannelAudience';

type Item = { id: string; admins: boolean; position: number; name?: string };

const item = (id: string, position: number, admins = false): Item => ({
  id,
  admins,
  position,
  name: id,
});
const adminsOnly = (entry: Item) => entry.admins;
const ids = (list: Item[]) => list.map((entry) => entry.id);

describe('who a channel is for', () => {
  it('is admins only when only admins read it, never for the built-in channels', () => {
    expect(isAdminsOnlyChannel({ channelId: 'ch-1', readMode: 'admins' })).toBe(
      true
    );
    expect(
      isAdminsOnlyChannel({ channelId: 'ch-1', readMode: 'members' })
    ).toBe(false);
    expect(isAdminsOnlyChannel({ channelId: 'ch-1' })).toBe(false);
    expect(
      isAdminsOnlyChannel({ channelId: 'general', readMode: 'admins' })
    ).toBe(false);
    expect(isAdminsOnlyChannel(null)).toBe(false);
  });
});

describe('who a category is for', () => {
  const admins = { channelId: 'ch-a', readMode: 'admins' };
  const members = { channelId: 'ch-m', readMode: 'members' };

  it('is admins only when every channel in it is, with an admin key file', () => {
    expect(
      isAdminsOnlyCategory({
        channelsInCategory: [admins, { ...admins, channelId: 'ch-b' }],
        adminKeyFileExists: true,
      })
    ).toBe(true);
  });

  it('is admins only while it is empty, with an admin key file', () => {
    expect(
      isAdminsOnlyCategory({ channelsInCategory: [], adminKeyFileExists: true })
    ).toBe(true);
  });

  it("is the group's once a channel members read is in it", () => {
    expect(
      isAdminsOnlyCategory({
        channelsInCategory: [admins, members],
        adminKeyFileExists: true,
      })
    ).toBe(false);
  });

  it("is the group's without an admin key file, whatever it holds", () => {
    for (const channelsInCategory of [[], [admins]]) {
      expect(
        isAdminsOnlyCategory({ channelsInCategory, adminKeyFileExists: false })
      ).toBe(false);
    }
  });
});

describe('positions per audience', () => {
  it("numbers what members read among itself and an admins-only item by its place in the admins' list", () => {
    const ordered = [
      item('m0', 9),
      item('A', 9, true),
      item('m1', 9),
      item('B', 9, true),
      item('m2', 9),
    ];
    expect(positionsByAudience(ordered, adminsOnly, true)).toEqual([
      0, 1, 1, 3, 2,
    ]);
  });

  it('numbers every item by its place in a group that does not encrypt', () => {
    const ordered = [item('m0', 9), item('A', 9, true), item('m1', 9)];
    expect(positionsByAudience(ordered, adminsOnly, false)).toEqual([0, 1, 2]);
  });

  it('puts a new item at the end of its own audience', () => {
    const ordered = [item('m0', 0), item('A', 1, true), item('m1', 1)];
    expect(positionAtEnd(ordered, adminsOnly, false, true)).toBe(2);
    expect(positionAtEnd(ordered, adminsOnly, true, true)).toBe(3);
    expect(positionAtEnd(ordered, adminsOnly, false, false)).toBe(3);
  });

  it("gives members' positions no gap where an admins-only item sits", () => {
    const ordered = [
      item('A', 0, true),
      item('m0', 0),
      item('B', 0, true),
      item('m1', 0),
    ];
    const positions = positionsByAudience(ordered, adminsOnly, true);
    const membersPositions = ordered
      .map((entry, index) => (entry.admins ? null : positions[index]))
      .filter((position) => position !== null);
    expect(membersPositions).toEqual([0, 1]);
  });
});

describe('the order admins see', () => {
  it('puts each list numbered per audience back together as it was', () => {
    const lists = [
      ['m0', 'A', 'm1', 'm2', 'B'],
      ['A', 'B', 'm0', 'm1'],
      ['m0', 'm1', 'A', 'B'],
      ['A', 'm0', 'B', 'm1', 'C'],
      ['m0', 'A', 'B', 'C', 'm1', 'm2'],
    ];
    for (const names of lists) {
      const entries = names.map((name) => item(name, 0, name.length === 1));
      const positions = positionsByAudience(entries, adminsOnly, true);
      const numbered = entries.map((entry, index) => ({
        ...entry,
        position: positions[index],
      }));
      // Whatever order they come in.
      const shuffled = [...numbered].reverse();
      expect(ids(orderByAudience(shuffled, adminsOnly))).toEqual(names);
    }
  });

  it('keeps the order of a list numbered the older way, every item counted', () => {
    // Positions with a gap (an archived channel had 1).
    const older = [
      item('m0', 0),
      item('m2', 2),
      item('A', 3, true),
      item('m4', 4),
      item('B', 5, true),
    ];
    expect(ids(orderByAudience([...older].reverse(), adminsOnly))).toEqual([
      'm0',
      'm2',
      'A',
      'm4',
      'B',
    ]);
  });

  it('sorts what members read by position then name, as before', () => {
    const members = [item('b', 1), item('a', 1), item('c', 0)];
    expect(ids(orderByAudience(members, adminsOnly))).toEqual(['c', 'a', 'b']);
  });
});
