import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import groupSource from '../Group/Group.tsx?raw';
import { applyReticulumJoinUnreadBaseline } from './reticulumJoinUnreadBaseline';
import {
  mainHoldsGroupMembership,
  narrowMainGroupMemberships,
  setMainGroupMemberships,
  useMainHoldsGroupMembership,
} from './reticulumMainMemberships';

// Main refuses a read mark for a group it doesn't hold the account in ("Local
// user is not a member of this group"): right after a join is approved, the
// window's read marks came before it handed main the new list, and after a
// kick before it handed main the list without the group.
const ME = 'Q-me';
const OTHER = 'Q-other';

describe('the groups main holds the account in', () => {
  beforeEach(() => {
    setMainGroupMemberships('', []);
  });

  it('are the list last handed over, for that account only', () => {
    expect(mainHoldsGroupMembership(1224, ME)).toBe(false);
    setMainGroupMemberships(ME, [1224, '1226', 0, 'x']);
    expect(mainHoldsGroupMembership(1224, ME)).toBe(true);
    expect(mainHoldsGroupMembership('1226', ME)).toBe(true);
    expect(mainHoldsGroupMembership(1225, ME)).toBe(false);
    expect(mainHoldsGroupMembership(1224, OTHER)).toBe(false);
    expect(mainHoldsGroupMembership(1224, '')).toBe(false);
    setMainGroupMemberships('', [1224]);
    expect(mainHoldsGroupMembership(1224, '')).toBe(false);
  });

  it('while main takes a new list, are only the groups in both', () => {
    setMainGroupMemberships(ME, [1224, 1226]);
    narrowMainGroupMemberships(ME, [1226, 1300]);
    expect(mainHoldsGroupMembership(1224, ME)).toBe(false);
    expect(mainHoldsGroupMembership(1226, ME)).toBe(true);
    expect(mainHoldsGroupMembership(1300, ME)).toBe(false);
    // Another account's list: none until main took it.
    narrowMainGroupMemberships(OTHER, [1226]);
    expect(mainHoldsGroupMembership(1226, OTHER)).toBe(false);
    expect(mainHoldsGroupMembership(1226, ME)).toBe(false);
  });

  it('are kept current in a component', () => {
    const { result } = renderHook(() => useMainHoldsGroupMembership(1224, ME));
    expect(result.current).toBe(false);
    act(() => setMainGroupMemberships(ME, [1224]));
    expect(result.current).toBe(true);
    act(() => narrowMainGroupMemberships(ME, []));
    expect(result.current).toBe(false);
  });

  it("is what Hub's window narrows before handing main a list, and sets once main took it, before any read mark", () => {
    const narrowAt = groupSource.indexOf('narrowMainGroupMemberships(');
    const handAt = groupSource.indexOf(
      'await window.reticulumChat.setLocalGroupMemberships('
    );
    const rejectedAt = groupSource.indexOf(
      "console.error('[ReticulumChat] Membership sync was rejected'"
    );
    const setAt = groupSource.indexOf('setMainGroupMemberships(\n', handAt);
    const baselineAt = groupSource.indexOf(
      'applyReticulumJoinUnreadBaseline(',
      handAt
    );
    for (const at of [narrowAt, handAt, rejectedAt, setAt, baselineAt]) {
      expect(at).toBeGreaterThan(0);
    }
    expect(narrowAt).toBeLessThan(handAt);
    expect(rejectedAt).toBeLessThan(setAt);
    expect(setAt).toBeLessThan(baselineAt);
  });
});

describe("the channel menu's read marks", () => {
  it('go only to a group main holds the account in', () => {
    for (const handler of ['handleMarkChannelRead', 'handleMarkSectionRead']) {
      const start = groupSource.indexOf(`const ${handler} = useCallback(`);
      const end = groupSource.indexOf(
        '[myAddress, reticulumChatEnabled]',
        start
      );
      const body = groupSource.slice(start, end);
      const gate = body.indexOf(
        'mainHoldsGroupMembership(numericGroupId, myAddress)'
      );
      expect(start, handler).toBeGreaterThan(0);
      expect(gate, handler).toBeGreaterThan(0);
      expect(gate, handler).toBeLessThan(
        body.indexOf('window.reticulumChat.markRead(')
      );
    }
  });
});

describe("the join baseline's read marks", () => {
  const setup = () => {
    const markRead = vi.fn(async () => ({ success: true }));
    (window as any).reticulumChat = {
      markRead,
      getChannels: vi.fn(async () => [{ channelId: 'general' }]),
      dismissNotifications: vi.fn(),
    };
    return markRead;
  };

  beforeEach(() => {
    window.localStorage.clear();
    setMainGroupMemberships('', []);
  });

  it('go only to a group main holds the account in, and come once it does', async () => {
    const markRead = setup();
    const baseline = { address: ME, groupId: 1224, joinedAt: 1_000 };
    expect(await applyReticulumJoinUnreadBaseline(baseline)).toBe(false);
    expect(markRead).not.toHaveBeenCalled();
    setMainGroupMemberships(ME, [1224]);
    expect(await applyReticulumJoinUnreadBaseline(baseline)).toBe(true);
    expect(markRead).toHaveBeenCalledWith(1224, 'general', 1_000, ME);
  });
});
