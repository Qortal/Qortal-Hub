import { createElement, type ReactNode } from 'react';
import { act, renderHook } from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import { describe, expect, it } from 'vitest';
import {
  memberGroupsAtom,
  memberGroupsLoadedAddressAtom,
} from '../../atoms/global';
import {
  groupMembershipState,
  useNoLongerGroupMember,
} from './groupMembership';

const ME = 'QmeAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const OTHER = 'QotherAAAAAAAAAAAAAAAAAAAAAAAAAAAA';

describe('groupMembershipState', () => {
  it('reads the account group list once it is loaded for this account', () => {
    const memberGroups = [{ groupId: 1224 }, { groupId: '1226' }];
    const base = { memberGroups, loadedAddress: ME, account: ME };
    expect(groupMembershipState({ ...base, groupId: 1224 })).toBe('member');
    expect(groupMembershipState({ ...base, groupId: 1226 })).toBe('member');
    expect(groupMembershipState({ ...base, groupId: 1225 })).toBe('not_member');
  });

  it("can't tell before the list is loaded, for another account, or without a group", () => {
    const base = { memberGroups: [], account: ME, groupId: 1224 };
    expect(groupMembershipState({ ...base, loadedAddress: '' })).toBe(
      'unknown'
    );
    expect(groupMembershipState({ ...base, loadedAddress: OTHER })).toBe(
      'unknown'
    );
    expect(
      groupMembershipState({ ...base, loadedAddress: ME, memberGroups: null })
    ).toBe('unknown');
    expect(
      groupMembershipState({ ...base, loadedAddress: ME, groupId: 0 })
    ).toBe('unknown');
    expect(
      groupMembershipState({ ...base, loadedAddress: ME, account: '' })
    ).toBe('unknown');
  });
});

describe('useNoLongerGroupMember', () => {
  const setup = (groupIds: number[], loadedAddress = ME) => {
    const store = createStore();
    store.set(
      memberGroupsAtom,
      groupIds.map((groupId) => ({ groupId })) as never
    );
    store.set(memberGroupsLoadedAddressAtom, loadedAddress);
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(Provider, { store }, children);
    const hook = renderHook(
      ({ groupId }) => useNoLongerGroupMember(groupId, ME),
      { initialProps: { groupId: 1224 }, wrapper }
    );
    const setGroups = (next: number[]) =>
      act(() => {
        store.set(
          memberGroupsAtom,
          next.map((groupId) => ({ groupId })) as never
        );
      });
    return { hook, setGroups };
  };

  it('says so once a group the view showed the account in leaves its list (a kick)', () => {
    const { hook, setGroups } = setup([1224, 1226]);
    expect(hook.result.current).toBe(false);
    setGroups([1226]);
    expect(hook.result.current).toBe(true);
    // Back in the group (accepted again): sending and read marks come back.
    setGroups([1224, 1226]);
    expect(hook.result.current).toBe(false);
  });

  it("never for a group the list hasn't shown the account in yet (just joined)", () => {
    const { hook } = setup([1226]);
    expect(hook.result.current).toBe(false);
    hook.rerender({ groupId: 1226 });
    expect(hook.result.current).toBe(false);
  });

  it("never while the list isn't loaded for this account", () => {
    const { hook, setGroups } = setup([1224], OTHER);
    setGroups([]);
    expect(hook.result.current).toBe(false);
  });
});

describe('GroupNoLongerMemberNotice', () => {
  it('says in plain words that the account is no longer a member', async () => {
    const { default: i18n } = await import('../../i18n/i18n');
    const { render, screen } = await import('@testing-library/react');
    const { GroupNoLongerMemberNotice } =
      await import('./GroupNoLongerMemberNotice');
    await i18n.changeLanguage('en');
    render(createElement(GroupNoLongerMemberNotice));
    expect(screen.getByRole('status')).toHaveTextContent(
      "You're no longer a member of this group, so you can't send messages here."
    );
  });
});
