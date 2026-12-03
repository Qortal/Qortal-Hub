import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import componentSource from './ChatGroup.tsx?raw';

// ChatGroup posts this account's key update notes (useGroupKeyUpdateNoticeSender)
// through its own seal point, in general, with what a group-key send would
// do now: read from the call with the TS AST, as the other ChatGroup tests do.
const source = ts.createSourceFile(
  'ChatGroup.tsx',
  componentSource,
  ts.ScriptTarget.Latest,
  true,
  ts.ScriptKind.TSX
);

const senderProps = () => {
  const found: ts.ObjectLiteralExpression[] = [];
  const visit = (node: ts.Node) => {
    if (
      ts.isCallExpression(node) &&
      node.expression.getText(source) === 'useGroupKeyUpdateNoticeSender' &&
      node.arguments[0] &&
      ts.isObjectLiteralExpression(node.arguments[0])
    )
      found.push(node.arguments[0]);
    ts.forEachChild(node, visit);
  };
  visit(source);
  expect(found).toHaveLength(1);
  return Object.fromEntries(
    found[0].properties.map((property) =>
      ts.isShorthandPropertyAssignment(property)
        ? [property.name.getText(source), property.name.getText(source)]
        : [
            property.name?.getText(source) ?? '',
            ts.isPropertyAssignment(property)
              ? property.initializer.getText(source).replace(/\s+/g, ' ')
              : '',
          ]
    )
  );
};

describe("ChatGroup's key update notes", () => {
  it('go through its seal point, in general, for the open group', () => {
    const props = senderProps();
    expect(props.publish).toBe('publishReticulumGroupChatEvent');
    expect(props.generalChannelId).toBe('DEFAULT_RETICULUM_CHANNEL_ID');
    expect(props.groupId).toBe('Number(selectedGroup)');
    expect(props.messages).toBe('messages');
  });

  it("wait for the group key's send decision, and stop while Hub is locked", () => {
    const props = senderProps();
    expect(props.preview).toContain(
      "previewGroupSend(decideGroupSendNow(Number(selectedGroup), 'g'))"
    );
    expect(props.enabled).toContain('!hubLocked');
    expect(props.enabled).toContain(
      'reticulumMemberRolesReadyForSelectedGroup'
    );
    expect(props.wake).toContain('currentKeyNumber');
  });
});
