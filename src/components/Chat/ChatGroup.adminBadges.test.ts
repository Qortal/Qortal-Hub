import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, renderHook } from '@testing-library/react';
import componentSource from './ChatGroup.tsx?raw';

vi.mock('../../App', () => ({
  getArbitrarySearchSimpleEndpointReact: () => '/arbitrary/resources/search',
  getBaseApiReact: () => 'http://node',
  getBaseApiReactForPrimaryName: () => 'http://node',
}));

import { useOpenGroupRoles } from '../Group/useOpenGroupRoles';

// The role badges next to names in the chat (messages, user cards, the
// calendar, mentions) come from `reticulumMemberRolesByAddress`, which
// ChatGroup builds from the open group's members and roles. Group reads those
// from Core and keeps them current while the group stays open; this runs
// ChatGroup's own effect and memo (lifted with the TS AST, as
// ChatGroup.blockIsolation.test.ts does) against answers that change while
// the group stays open: a member is made an admin, or an admin is demoted.
const source = ts.createSourceFile(
  'ChatGroup.tsx',
  componentSource,
  ts.ScriptTarget.Latest,
  true,
  ts.ScriptKind.TSX
);

const evaluate = (node: ts.Node, scope: Record<string, unknown>) =>
  runInNewContext(
    ts.transpileModule(`(${node.getText(source)})`, {
      compilerOptions: { target: ts.ScriptTarget.ES2020 },
    }).outputText,
    scope
  );

const findNodes = (predicate: (node: ts.Node) => boolean) => {
  const found: ts.Node[] = [];
  const visit = (node: ts.Node) => {
    if (predicate(node)) found.push(node);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
};

/** The one `useEffect` whose callback holds every marker. */
const effectWith = (...markers: string[]) => {
  const found = findNodes(
    (node) =>
      ts.isCallExpression(node) &&
      node.expression.getText(source) === 'useEffect' &&
      markers.every((marker) =>
        node.arguments[0]?.getText(source).includes(marker)
      )
  ) as ts.CallExpression[];
  expect(found, markers.join(' ')).toHaveLength(1);
  return found[0].arguments[0];
};

const memoBody = (name: string) => {
  const found = findNodes(
    (node) =>
      ts.isVariableDeclaration(node) && node.name.getText(source) === name
  ) as ts.VariableDeclaration[];
  expect(found, name).toHaveLength(1);
  return (found[0].initializer as ts.CallExpression).arguments[0];
};

const GROUP = 7;
const OWNER = 'QownerAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const ME = 'QmeBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB';
const OTHER = 'QotherCCCCCCCCCCCCCCCCCCCCCCCCCCCC';

/** Group's answer for a group: Core's details and members. */
const rolesFor = (admins: string[], groupId = GROUP) => ({
  groupId,
  group: {
    groupId,
    groupName: 'Seven',
    owner: OWNER,
    ownerPrimaryName: 'name-owner',
  },
  members: [OWNER, ME, OTHER].map((member) => ({
    member,
    primaryName: `name-${member.slice(1, 6)}`,
    joined: 1,
    isAdmin: admins.includes(member),
  })),
});

/** ChatGroup's member and role state, its effect run as React would. */
const openChat = (openedGroup: string = String(GROUP)) => {
  const state: Record<string, unknown> = {
    groupMentionMembers: [],
    reticulumGroupOwnerName: '',
    reticulumMemberDataGroupId: null,
    reticulumPrivilegedMemberRolesByAddress: {},
    reticulumMemberRolesReady: false,
  };
  const setter = (key: string) => (value: unknown) => {
    state[key] =
      typeof value === 'function'
        ? (value as (current: unknown) => unknown)(state[key])
        : value;
  };
  const effect = effectWith(
    'groupRoles?.groupId !== groupId',
    'setReticulumPrivilegedMemberRolesByAddress(privilegedRoles)'
  );
  const memo = memoBody('reticulumMemberRolesByAddress');
  return {
    /** Group hands the chat a (new) answer, or another group opened. */
    receive: (groupRoles: unknown, selectedGroup = openedGroup) => {
      (
        evaluate(effect, {
          groupRoles,
          selectedGroup,
          setGroupMentionMembers: setter('groupMentionMembers'),
          setReticulumGroupOwnerName: setter('reticulumGroupOwnerName'),
          setReticulumMemberDataGroupId: setter('reticulumMemberDataGroupId'),
          setReticulumMemberRolesReady: setter('reticulumMemberRolesReady'),
          setReticulumPrivilegedMemberRolesByAddress: setter(
            'reticulumPrivilegedMemberRolesByAddress'
          ),
        }) as () => void
      )();
    },
    roles: () =>
      (
        evaluate(memo, {
          groupMentionMembers: state.groupMentionMembers,
          reticulumPrivilegedMemberRolesByAddress:
            state.reticulumPrivilegedMemberRolesByAddress,
        }) as () => Record<string, 'owner' | 'admin'>
      )(),
    state,
  };
};

const mentionAddresses = (state: Record<string, unknown>) =>
  (state.groupMentionMembers as { address: string }[]).map(
    (member) => member.address
  );

describe('ChatGroup: role badges while the group stays open', () => {
  it('shows a member made an admin', () => {
    const chat = openChat();
    chat.receive(rolesFor([OWNER, ME]));
    expect(chat.state.reticulumMemberRolesReady).toBe(true);
    expect(chat.roles()[OTHER]).toBeUndefined();

    // ME makes OTHER an admin; Group's next read shows it.
    chat.receive(rolesFor([OWNER, ME, OTHER]));
    expect(chat.roles()[OTHER]).toBe('admin');
  });

  it('drops the badge of an admin who was demoted', () => {
    const chat = openChat();
    chat.receive(rolesFor([OWNER, ME, OTHER]));
    expect(chat.roles()[OTHER]).toBe('admin');

    chat.receive(rolesFor([OWNER, ME]));
    expect(chat.roles()[OTHER]).toBeUndefined();
    expect(chat.roles()[ME]).toBe('admin');
  });

  it("keeps the owner's badge and name", () => {
    const chat = openChat();
    chat.receive(rolesFor([OWNER]));
    expect(chat.roles()[OWNER]).toBe('owner');
    expect(chat.state.reticulumGroupOwnerName).toBe('name-owner');
    expect(mentionAddresses(chat.state)).toEqual([OWNER, ME, OTHER]);
  });

  it('is not ready with roles read for another group', () => {
    const chat = openChat();
    chat.receive(null);
    expect(chat.state.reticulumMemberRolesReady).toBe(false);

    chat.receive(rolesFor([OWNER, OTHER], GROUP + 1));
    expect(chat.state.reticulumMemberRolesReady).toBe(false);
    expect(chat.state.reticulumMemberDataGroupId).toBeNull();
    expect(chat.roles()[OTHER]).toBeUndefined();
  });
});

describe('ChatGroup: opening another group', () => {
  let coreDown = false;
  beforeEach(() => {
    vi.useFakeTimers();
    coreDown = false;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (coreDown) return new Response('{"error":1}', { status: 500 });
        const members = /\/groups\/members\/(\d+)\?/.exec(String(url));
        if (members) {
          const answer = rolesFor([OWNER, OTHER], Number(members[1]));
          return new Response(JSON.stringify({ members: answer.members }));
        }
        const group = /\/groups\/(\d+)$/.exec(String(url));
        return new Response(
          JSON.stringify(group ? rolesFor([OWNER], Number(group[1])).group : [])
        );
      })
    );
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("shows nothing of the last group's when the next one's read fails", async () => {
    // Group's read, as Group runs it, handed to the chat.
    const read = renderHook(
      ({ id }: { id: number }) => useOpenGroupRoles(id, { shown: true }),
      { initialProps: { id: GROUP } }
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    const chat = openChat();
    chat.receive(read.result.current.roles, String(GROUP));
    expect(mentionAddresses(chat.state)).toEqual([OWNER, ME, OTHER]);
    expect(chat.roles()[OTHER]).toBe('admin');

    // Another group opens while Core can't be read.
    coreDown = true;
    read.rerender({ id: GROUP + 1 });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    chat.receive(read.result.current.roles, String(GROUP + 1));

    expect({
      mentions: mentionAddresses(chat.state),
      owner: chat.state.reticulumGroupOwnerName,
      roles: chat.roles(),
      ready: chat.state.reticulumMemberRolesReady,
    }).toEqual({ mentions: [], owner: '', roles: {}, ready: false });
  });
});
