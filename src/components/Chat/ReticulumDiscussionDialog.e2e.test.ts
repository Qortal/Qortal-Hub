import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import dialogSource from './ReticulumDiscussionDialog.tsx?raw';
import { reticulumItemE2eScope, reticulumItemPayloadState } from './ChatList';

// The thread dialog draws its messages with MessageItem inside a virtual
// list (nothing is drawn in jsdom), so its MessageItem props are read from
// the source with the TS AST, as ChatGroup's harness tests do, and run with
// ChatList's own helpers (docs/qchat-encryption.md, "Encrypted group
// messages": the marks in a message).
const source = ts.createSourceFile(
  'ReticulumDiscussionDialog.tsx',
  dialogSource,
  ts.ScriptTarget.Latest,
  true,
  ts.ScriptKind.TSX
);

const messageItemProps = () => {
  const found: ts.JsxSelfClosingElement[] = [];
  const visit = (node: ts.Node) => {
    if (
      ts.isJsxSelfClosingElement(node) &&
      node.tagName.getText(source) === 'MessageItem'
    ) {
      found.push(node);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  expect(found).toHaveLength(1);
  const props = new Map<string, ts.Expression | null>();
  for (const attribute of found[0].attributes.properties) {
    if (!ts.isJsxAttribute(attribute)) continue;
    const initializer = attribute.initializer;
    props.set(
      attribute.name.getText(source),
      initializer && ts.isJsxExpression(initializer)
        ? (initializer.expression ?? null)
        : null
    );
  }
  return props;
};

const propFor = (name: string, message: Record<string, unknown>) => {
  const expression = messageItemProps().get(name);
  expect(expression, `MessageItem gets ${name}`).toBeTruthy();
  return runInNewContext(
    ts.transpileModule(`(${expression!.getText(source)})`, {
      compilerOptions: { target: ts.ScriptTarget.ES2020 },
    }).outputText,
    { message, reticulumItemE2eScope, reticulumItemPayloadState }
  );
};

describe('the thread dialog shows the encryption marks', () => {
  it('passes an admins-only envelope its scope and state, for the badge', () => {
    const sealed = {
      reticulumChat: true,
      payloadState: 'opened',
      e2eScope: 'a',
      isNotEncrypted: false,
    };
    expect(propFor('e2eScope', sealed)).toBe('a');
    expect(propFor('payloadState', sealed)).toBe('opened');
    expect(propFor('isNotEncrypted', sealed)).toBe(false);
  });

  it('passes the "Not encrypted" mark of a plain message, and nothing forged', () => {
    const plain = {
      reticulumChat: true,
      reticulumPayloadState: 'plain',
      e2eScope: null,
      isNotEncrypted: true,
    };
    expect(propFor('isNotEncrypted', plain)).toBe(true);
    expect(propFor('payloadState', plain)).toBe('plain');
    expect(propFor('e2eScope', plain)).toBeNull();
    const odd = { e2eScope: 'x', payloadState: 'shown', isNotEncrypted: 1 };
    expect(propFor('e2eScope', odd)).toBeNull();
    expect(propFor('payloadState', odd)).toBeUndefined();
    expect(propFor('isNotEncrypted', odd)).toBe(false);
  });
});

describe("the thread dialog's size check", () => {
  // The dialog's own `send`, lifted from the source with the TS AST.
  const sendWith = (sentBytes: unknown, e2eSendBlocked = false) => {
    const found: ts.VariableDeclaration[] = [];
    const visit = (node: ts.Node) => {
      if (
        ts.isVariableDeclaration(node) &&
        node.name.getText(source) === 'send'
      ) {
        found.push(node);
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    expect(found).toHaveLength(1);
    const onSend = vi.fn(async () => false);
    const setMessageSizeLimitShakeKey = vi.fn();
    const sizes: unknown[][] = [];
    const editor = {
      commands: { setContent: vi.fn(), clearContent: vi.fn() },
      getHTML: () => '<p>hi</p>',
      getJSON: () => ({ type: 'doc', content: [{ text: 'x'.repeat(200) }] }),
      getText: () => 'hi',
    };
    const send = runInNewContext(
      ts.transpileModule(`(${found[0].initializer!.getText(source)})`, {
        compilerOptions: { target: ts.ScriptTarget.ES2020 },
      }).outputText,
      {
        Boolean,
        canWrite: true,
        e2eSendBlocked,
        editor,
        expiryDurationMs: 60_000,
        files: [],
        JSON,
        loading: false,
        MAX_SIZE_MESSAGE: 4000,
        mentionSuggestions: [],
        normalizeExactReticulumMentions: (document: unknown) => ({
          changed: false,
          document,
        }),
        onSend,
        preparingFile: false,
        sending: false,
        sentBytes:
          typeof sentBytes === 'function'
            ? (...args: unknown[]) => {
                sizes.push(args);
                return (sentBytes as (...a: unknown[]) => number)(...args);
              }
            : sentBytes,
        setMessageSizeLimitShakeKey,
        setSending: vi.fn(),
      }
    );
    return { send, onSend, setMessageSizeLimitShakeKey, sizes };
  };

  it("refuses a reply whose envelope wouldn't fit, though its text would", async () => {
    const mock = sendWith(() => 4001);
    await mock.send();
    expect(mock.onSend).not.toHaveBeenCalled();
    expect(mock.setMessageSizeLimitShakeKey).toHaveBeenCalled();
    // Asked with the plain size and the reply's chosen expiry.
    expect(mock.sizes).toHaveLength(1);
    expect(mock.sizes[0][0]).toBeGreaterThan(300);
    expect(mock.sizes[0][1]).toBe(60_000);
  });

  it('sends nothing while the reply would wait for its key, and keeps it', async () => {
    const waiting = sendWith((bytes: number) => bytes, true);
    await waiting.send();
    expect(waiting.onSend).not.toHaveBeenCalled();
    expect(waiting.setMessageSizeLimitShakeKey).not.toHaveBeenCalled();
  });

  it('sends what fits, and counts the text alone without a sealing group', async () => {
    const fits = sendWith((bytes: number) => bytes + 100);
    await fits.send();
    expect(fits.onSend).toHaveBeenCalledTimes(1);
    const plain = sendWith(undefined);
    await plain.send();
    expect(plain.onSend).toHaveBeenCalledTimes(1);
  });
});

describe("the thread dialog's size meter", () => {
  const onContentUpdate = (sentBytes: unknown) => {
    const found: ts.JsxAttribute[] = [];
    const visit = (node: ts.Node) => {
      if (
        ts.isJsxAttribute(node) &&
        node.name.getText(source) === 'onContentUpdate'
      ) {
        found.push(node);
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    expect(found).toHaveLength(1);
    const expression = (found[0].initializer as ts.JsxExpression).expression!;
    const setMessageSize = vi.fn();
    const update = runInNewContext(
      ts.transpileModule(`(${expression.getText(source)})`, {
        compilerOptions: { target: ts.ScriptTarget.ES2020 },
      }).outputText,
      {
        Boolean,
        expiryDurationMs: null,
        JSON,
        onTypingChange: vi.fn(),
        sentBytes,
        setMessageSize,
      }
    );
    update({ getJSON: () => ({ type: 'doc' }), getText: () => 'hi' });
    return setMessageSize;
  };

  it('shows the size the reply is sent at', () => {
    const plainSize = JSON.stringify({ type: 'doc' }).length + 300;
    expect(
      onContentUpdate((bytes: number, expiry: unknown) =>
        expiry === null ? bytes * 2 : -1
      )
    ).toHaveBeenCalledWith(plainSize * 2);
    expect(onContentUpdate(undefined)).toHaveBeenCalledWith(plainSize);
  });
});
