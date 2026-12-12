import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import dialogSource from './ReticulumDiscussionDialog.tsx?raw';
import { reticulumItemE2eScope, reticulumItemPayloadState } from './ChatList';
import { plainBytesWithin } from './groupE2eSend';
import {
  planReticulumDiscussionDrafts,
  reticulumDiscussionPayloadSize,
} from './ReticulumDiscussionDialog';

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

const declarationOf = (name: string) => {
  const found: ts.VariableDeclaration[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node) && node.name.getText(source) === name) {
      found.push(node);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  expect(found).toHaveLength(1);
  return found[0];
};

const evaluate = (node: ts.Node, scope: Record<string, unknown>) =>
  runInNewContext(
    ts.transpileModule(`(${node.getText(source)})`, {
      compilerOptions: { target: ts.ScriptTarget.ES2020 },
    }).outputText,
    scope
  );

/**
 * The dialog's sentSize and plainBudget (the largest plain part that fits
 * once sent), with `sentBytes` as the parent hands it.
 */
const withSizing = (scope: Record<string, unknown>) => {
  Object.assign(scope, { MAX_SIZE_MESSAGE: 4000, plainBytesWithin });
  scope.sentSize = evaluate(declarationOf('sentSize').initializer!, scope);
  scope.plainBudget = evaluate(
    declarationOf('plainBudget').initializer!,
    scope
  );
  return scope;
};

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
    const onSend = vi.fn(async (_drafts: unknown[]) => 0);
    const setMessageSizeLimitShakeKey = vi.fn();
    const sizes: unknown[][] = [];
    const editor = {
      commands: { setContent: vi.fn(), clearContent: vi.fn() },
      getHTML: () => '<p>hi</p>',
      getJSON: () => ({ type: 'doc', content: [{ text: 'x'.repeat(200) }] }),
      getText: () => 'hi',
      isDestroyed: false,
      setEditable: vi.fn(),
    };
    const scope = withSizing({
      Boolean,
      canWrite: true,
      chatDocumentToHtml: () => '',
      e2eSendBlocked,
      editor,
      expiryDurationMs: 60_000,
      files: [],
      JSON,
      loading: false,
      mentionSuggestions: [],
      normalizeExactReticulumMentions: (document: unknown) => ({
        changed: false,
        document,
      }),
      onSend,
      openRef: { current: true },
      planReticulumDiscussionDrafts,
      planSplitLater: { cancel: vi.fn() },
      preparingFile: false,
      reticulumDiscussionPayloadSize,
      sending: false,
      sentBytes:
        typeof sentBytes === 'function'
          ? (...args: unknown[]) => {
              sizes.push(args);
              return (sentBytes as (...a: unknown[]) => number)(...args);
            }
          : sentBytes,
      setMessageSize: vi.fn(),
      setMessageSizeLimitShakeKey,
      setSending: vi.fn(),
      setSendingSplit: vi.fn(),
      setSplitPlan: vi.fn(),
    });
    const send = evaluate(declarationOf('send').initializer!, scope);
    return { send, onSend, setMessageSizeLimitShakeKey, sizes };
  };

  it("refuses a reply whose envelope wouldn't fit, though its text would", async () => {
    const mock = sendWith(() => 4001);
    await mock.send();
    expect(mock.onSend).not.toHaveBeenCalled();
    expect(mock.setMessageSizeLimitShakeKey).toHaveBeenCalled();
    // Asked with the reply's chosen expiry, and with the reply's plain size.
    expect(mock.sizes.every(([, expiry]) => expiry === 60_000)).toBe(true);
    expect(
      mock.sizes.some(
        ([bytes]) =>
          bytes ===
          reticulumDiscussionPayloadSize({
            type: 'doc',
            content: [{ text: 'x'.repeat(200) }],
          })
      )
    ).toBe(true);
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
    expect(fits.onSend.mock.calls[0][0]).toHaveLength(1);
    const plain = sendWith(undefined);
    await plain.send();
    expect(plain.onSend).toHaveBeenCalledTimes(1);
  });

  it('cuts a long reply into parts that each fit once sealed', () => {
    // The envelope doubles the size: parts are cut to half the limit.
    const sealed = withSizing({
      expiryDurationMs: null,
      sentBytes: (bytes: number) => bytes * 2,
    });
    expect(sealed.plainBudget).toBe(2000);
    const doc = {
      type: 'doc',
      content: Array.from({ length: 6 }, (_, i) => ({
        type: 'paragraph',
        content: [{ type: 'text', text: `${i} ${'word '.repeat(100)}` }],
      })),
    };
    const plan = planReticulumDiscussionDrafts({
      expiryDurationMs: null,
      htmlContent: '',
      maxBytes: sealed.plainBudget as number,
      messageText: doc,
      partToHtml: () => '',
    });
    expect(plan.drafts!.length).toBeGreaterThan(1);
    for (const draft of plan.drafts!) {
      expect(
        (sealed.sentSize as (bytes: number) => number)(
          reticulumDiscussionPayloadSize(draft.messageText)
        )
      ).toBeLessThanOrEqual(4000);
    }
    // Sent plain, the same text goes as one reply.
    const plain = withSizing({ expiryDurationMs: null, sentBytes: undefined });
    expect(plain.plainBudget).toBe(4000);
    expect(
      planReticulumDiscussionDrafts({
        expiryDurationMs: null,
        htmlContent: '',
        maxBytes: plain.plainBudget as number,
        messageText: doc,
        partToHtml: () => '',
      }).drafts
    ).toHaveLength(1);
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
    const sizing = withSizing({ expiryDurationMs: null, sentBytes });
    const measureComposer = evaluate(
      (declarationOf('measureComposer').initializer as ts.CallExpression)
        .arguments[0],
      {
        NO_SPLIT_PLAN: { splitParts: null, splitError: null },
        planSplitLater: { cancel: vi.fn() },
        reticulumDiscussionPayloadSize,
        setMessageSize,
        setSplitPlan: vi.fn(),
        sizingRef: {
          current: {
            plainBudget: sizing.plainBudget,
            sentSize: sizing.sentSize,
          },
        },
      }
    );
    const update = evaluate(expression, {
      Boolean,
      measureComposer,
      onTypingChange: vi.fn(),
    });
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
