import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import componentSource from './ChatGroup.tsx?raw';

// A group's chat left open after the account was removed from the group (a
// kick): main refuses read marks from an account that isn't a member
// ("Local user is not a member of this group"), so ChatGroup's two read
// marks, the read effect and the unread acknowledgement, send none there.
// Lifted out of the component with the TS AST, as ChatGroup.e2eSend.test.ts
// does, and run with stand-ins for what they read.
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

/** The first argument of every `hook(...)` call whose text holds `marker`. */
const hookArguments = (hook: string, marker: string) => {
  const found: ts.Expression[] = [];
  const visit = (node: ts.Node) => {
    if (
      ts.isCallExpression(node) &&
      node.expression.getText(source) === hook &&
      node.arguments[0]?.getText(source).includes(marker)
    ) {
      found.push(node.arguments[0]);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
};

const GROUP = 1224;
const ME = 'QmeAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';

/** What both read marks read, with the channel's newest event at 1,000. */
const scope = (noLongerMember: boolean, mainHoldsMembership = true) => {
  const markRead = vi.fn(() => Promise.resolve({ success: true }));
  return {
    markRead,
    values: {
      DEFAULT_RETICULUM_CHANNEL_ID: 'general',
      deferredReticulumUnreadReadKeysRef: { current: new Set<string>() },
      executeEvent: vi.fn(),
      isActive: true,
      lastReticulumMarkedReadRef: { current: null },
      lastReticulumReadChannelKeyRef: { current: `${GROUP}:general:${ME}` },
      lastReticulumReadEntryTokenRef: { current: null },
      myAddress: ME,
      normalizeReticulumChannelName: (name: string) => name,
      reticulumChannelStateGroupId: String(GROUP),
      reticulumChannelSummariesById: new Map(),
      reticulumChatEnabled: true,
      reticulumChatEvents: [
        { groupId: GROUP, channelId: 'general', timestamp: 1_000 },
      ],
      reticulumMainHoldsMembership: mainHoldsMembership,
      reticulumNoLongerMember: noLongerMember,
      reticulumReadEntryToken: null,
      reticulumReadWasActiveRef: { current: true },
      selectedGroup: GROUP,
      selectedReticulumChannelId: 'general',
      window: { reticulumChat: { markRead, dismissNotifications: vi.fn() } },
    },
  };
};

describe("a group's chat left open after a kick", () => {
  const [readEffect] = hookArguments(
    'useEffect',
    'reticulumReadWasActiveRef.current = true'
  );
  const [acknowledge] = hookArguments(
    'useCallback',
    'deferredReticulumUnreadReadKeysRef.current.delete(readKey)'
  );

  it('finds both read marks', () => {
    expect(readEffect).toBeDefined();
    expect(acknowledge).toBeDefined();
    expect(
      hookArguments('useEffect', '?.markRead?.(').length +
        hookArguments('useCallback', '?.markRead?.(').length
    ).toBe(2);
  });

  it.each([
    ['the read effect', () => readEffect],
    ['the unread acknowledgement', () => acknowledge],
  ])('%s marks the channel read while a member', (_, node) => {
    const { markRead, values } = scope(false);
    evaluate(node(), values)();
    expect(markRead).toHaveBeenCalledWith(GROUP, 'general', 1_000, ME);
  });

  it.each([
    ['the read effect', () => readEffect],
    ['the unread acknowledgement', () => acknowledge],
  ])(
    '%s sends no read mark once the account is no longer a member',
    (_, node) => {
      const { markRead, values } = scope(true);
      evaluate(node(), values)();
      expect(markRead).not.toHaveBeenCalled();
    }
  );

  it.each([
    ['the read effect', () => readEffect],
    ['the unread acknowledgement', () => acknowledge],
  ])(
    "%s sends no read mark while main doesn't hold the account in the group yet (joined a moment ago)",
    (_, node) => {
      const { markRead, values } = scope(false, false);
      evaluate(node(), values)();
      expect(markRead).not.toHaveBeenCalled();
    }
  );
});
