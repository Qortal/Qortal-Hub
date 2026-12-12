import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import componentSource from './ChatGroup.tsx?raw';

// The Reticulum composer row in a narrow chat (a 1000x800 window with the
// member list open leaves it about 400 px): with "Admins only" and an
// admin's "Create the admin key (0.01 QORT)" beside the send controls, the
// actions used to squeeze the editor to a few pixels and lie over it. The
// row now wraps: the editor keeps at least 240 px (or the whole row), and the
// actions go to a line of their own, at the right, wrapping within it.
// Measured in Chromium with these rules: the editor keeps 276-616 px at row
// widths of 300-900 px, and the toggle and the button stay clickable. The
// rules are lifted out of ChatGroup with the TS AST and checked here; the
// legacy chat's composer keeps its own.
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

const find = <T extends ts.Node>(test: (node: ts.Node) => node is T) => {
  const found: T[] = [];
  const visit = (node: ts.Node) => {
    if (test(node)) found.push(node);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
};

/** The `sx` object literal of the one JSX element whose own sx holds `marker`. */
const sxWith = (marker: string) => {
  const found = find(
    (node): node is ts.ObjectLiteralExpression =>
      ts.isObjectLiteralExpression(node) &&
      ts.isJsxExpression(node.parent) &&
      ts.isJsxAttribute(node.parent.parent) &&
      node.parent.parent.name.getText(source) === 'sx' &&
      node.getText(source).includes(marker)
  );
  expect(found, marker).toHaveLength(1);
  return found[0];
};

/** The composer's actions: the element marked `composer-actions`. */
const actionsElement = () => {
  const found = find(
    (node): node is ts.JsxElement =>
      ts.isJsxElement(node) &&
      node.openingElement
        .getText(source)
        .includes('data-testid="composer-actions"')
  );
  expect(found).toHaveLength(1);
  return found[0];
};

const minWidthConstant = () => {
  const [declaration] = find(
    (node): node is ts.VariableDeclaration =>
      ts.isVariableDeclaration(node) &&
      node.name.getText(source) === 'RETICULUM_COMPOSER_EDITOR_MIN_WIDTH'
  );
  expect(declaration).toBeDefined();
  return evaluate(declaration.initializer as ts.Expression, {});
};

const scope = (reticulumChatEnabled: boolean) => ({
  alpha: () => 'transparent',
  isFocusedParent: false,
  reticulumChatEnabled,
  RETICULUM_COMPOSER_EDITOR_MIN_WIDTH: minWidthConstant(),
  theme: {
    palette: { background: { default: 'bg', paper: 'paper' }, divider: 'line' },
  },
});

const rules = (reticulumChatEnabled: boolean) => {
  const actionsSx = actionsElement().openingElement.attributes.properties.find(
    (attribute) =>
      ts.isJsxAttribute(attribute) && attribute.name.getText(source) === 'sx'
  ) as ts.JsxAttribute;
  return {
    row: evaluate(
      sxWith("minHeight: reticulumChatEnabled ? '58px' : '150px'"),
      scope(reticulumChatEnabled)
    ),
    editor: evaluate(
      sxWith('RETICULUM_COMPOSER_EDITOR_MIN_WIDTH'),
      scope(reticulumChatEnabled)
    ),
    actions: evaluate(
      (actionsSx.initializer as ts.JsxExpression).expression!,
      scope(reticulumChatEnabled)
    ),
  };
};

describe('the composer row in a narrow chat', () => {
  it('holds the admins-only toggle and the admin key button in its actions', () => {
    const text = actionsElement().getText(source);
    expect(text).toContain('data-testid="composer-admins-only-toggle"');
    expect(text).toContain('kind="create_admin_key"');
  });

  it('wraps rather than squeeze the editor: the editor keeps at least 240 px or the whole row', () => {
    const { row, editor, actions } = rules(true);
    expect(row).toMatchObject({ display: 'flex', flexWrap: 'wrap' });
    expect(editor.minWidth).toBe('min(100%, 240px)');
    expect(actions).toMatchObject({
      flexWrap: 'wrap',
      justifyContent: 'flex-end',
      marginLeft: 'auto',
      maxWidth: '100%',
    });
  });

  it("leaves the legacy chat's composer as it was", () => {
    const { row, editor, actions } = rules(false);
    expect(row.flexWrap).toBeUndefined();
    expect(editor.minWidth).toBe(0);
    expect(actions.flexWrap).toBeUndefined();
    expect(actions.marginLeft).toBeUndefined();
  });
});
