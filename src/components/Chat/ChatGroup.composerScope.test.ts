import { runInNewContext } from 'node:vm';
import * as React from 'react';
import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import componentSource from './ChatGroup.tsx?raw';
import { keyFingerprint } from '../../../electron/src/reticulum-e2e';
import {
  dropGroupSendingKeys,
  setGroupSendingKey,
} from '../../lib/reticulum/e2eGroupKeys';
import type { GroupKeyStateInfo } from '../Group/groupE2eKeyLoader';
import { decideGroupSend, groupEncrypts } from './groupE2eSendPolicy';
import {
  groupEnvelopeScopeOf,
  groupEventScope,
  isGroupSystemChannel,
} from './groupE2eScope';
import { canCreateAdminKey, threadReplyE2eState } from './groupE2eUi';
import { groupComposerE2eState, previewGroupSend } from './groupE2eSend';

// The composer's own scope in ChatGroup (`reticulumComposerScope`) and what
// it drives: the composer's send preview, its "Admins only" chip and
// placeholder, and whether sending is refused with a notice
// (docs/qchat-encryption.md, "Encrypted group messages": the mark, a reply
// or an edit of an admins-only message, an admin-only channel). Lifted out
// of the component with the TS AST, as ChatGroup.e2eSend.test.ts does, and
// run with the real scope rules, policy and key registry.
const source = ts.createSourceFile(
  'ChatGroup.tsx',
  componentSource,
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
  expect(found, name).toHaveLength(1);
  return found[0];
};

const evaluate = (node: ts.Node, scope: Record<string, unknown>) =>
  runInNewContext(
    ts.transpileModule(`(${node.getText(source)})`, {
      compilerOptions: {
        jsx: ts.JsxEmit.React,
        target: ts.ScriptTarget.ES2020,
      },
    }).outputText,
    scope
  );

/** A hook's function (useCallback / useMemo), or a plain initializer. */
const hookFunction = (name: string, scope: Record<string, unknown>) => {
  const initializer = declarationOf(name).initializer as ts.Expression;
  if (
    ts.isCallExpression(initializer) &&
    ['useCallback', 'useMemo'].includes(initializer.expression.getText(source))
  ) {
    return evaluate(initializer.arguments[0], scope);
  }
  return () => evaluate(initializer, scope);
};

/** The JSX expression or attribute holding `marker` and `also`. */
const jsxWith = (
  pick: (node: ts.Node) => ts.Expression | null,
  marker: string,
  also: string
) => {
  const found: ts.Expression[] = [];
  const visit = (node: ts.Node) => {
    const expression = pick(node);
    if (
      expression &&
      expression.getText(source).includes(marker) &&
      expression.getText(source).includes(also)
    ) {
      found.push(expression);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  // The innermost one.
  found.sort((x, y) => x.getText(source).length - y.getText(source).length);
  expect(found.length, marker).toBeGreaterThan(0);
  return found[0];
};

const ME = 'QmeAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const GROUP = 1224;

const keyOf = (fill: number) => new Uint8Array(32).fill(fill);
const hold = (scope: 'g' | 'a', keyNumber: number, fill: number) => {
  const key = keyOf(fill);
  setGroupSendingKey({
    account: ME,
    groupId: GROUP,
    scope,
    key: { keyNumber, fingerprint: keyFingerprint(key), key },
  });
};

const covered = (keyNumber: number): GroupKeyStateInfo => ({
  state: 'covered',
  marked: true,
  envelopeStored: true,
  keyNumber,
  currentKeyNumber: keyNumber,
});

type ComposerInputs = {
  adminsOnlyMark?: boolean;
  replyScope?: 'g' | 'a' | null;
  editScope?: 'g' | 'a' | null;
  channelReadMode?: 'members' | 'admins';
  adminKey?: GroupKeyStateInfo;
};

/** ChatGroup's composer, from its own code, for one set of inputs. */
const composer = ({
  adminsOnlyMark = false,
  replyScope,
  editScope,
  channelReadMode = 'members',
  adminKey = covered(1),
}: ComposerInputs) => {
  const groupKeyState = { g: covered(3), a: adminKey };
  const selectedReticulumChannel = {
    channelId: 'ch-1',
    readMode: channelReadMode,
  };
  const inputs = {
    groupEnvelopeScopeOf,
    groupEventScope,
    isGroupSystemChannel,
    isReticulumChannelAdmin: true,
    onEditMessage: editScope !== undefined ? { e2eScope: editScope } : null,
    replyMessage: replyScope !== undefined ? { e2eScope: replyScope } : null,
    reticulumAdminsOnlyMessage: adminsOnlyMark,
    selectedReticulumChannel,
    selectedReticulumChannelId: 'ch-1',
    reticulumAllChannelsForSelectedGroup: [selectedReticulumChannel],
  };
  const reticulumComposerScope = hookFunction(
    'reticulumComposerScope',
    inputs
  )();
  const groupSendPreviewFor = hookFunction('groupSendPreviewFor', {
    Date,
    Number,
    decideGroupSend,
    groupKeyState,
    hubLocked: false,
    isPrivate: true,
    myAddress: ME,
    previewGroupSend,
    qchatE2eGroupSend: true,
    selectedGroup: GROUP,
  });
  const reticulumSelectedChannelReadModeUnknown = hookFunction(
    'reticulumSelectedChannelReadModeUnknown',
    inputs
  )();
  const previewScope = {
    ...inputs,
    groupSendPreviewFor,
    reticulumChatEnabled: true,
    reticulumComposerScope,
    reticulumSelectedChannelReadModeUnknown,
  };
  const reticulumComposerSendPreview = hookFunction(
    'reticulumComposerSendPreview',
    previewScope
  )();
  const reticulumAdminScopePreview = hookFunction(
    'reticulumAdminScopePreview',
    previewScope
  )();
  const reticulumGroupKeyPreview = hookFunction(
    'reticulumGroupKeyPreview',
    previewScope
  )();
  const state = hookFunction('reticulumComposerE2e', {
    ...inputs,
    canCreateAdminKey,
    groupComposerE2eState,
    groupE2eEncrypts: true,
    groupKeyState,
    isPrivate: true,
    isReticulumChannelAdmin: true,
    qchatE2eGroupSend: true,
    RETICULUM_CHANNEL_READ_MODE_ADMINS: 'admins',
    reticulumAdminScopePreview,
    reticulumChatEnabled: true,
    reticulumComposerSendPreview,
    reticulumGroupKeyPreview,
    reticulumHasRegisteredName: true,
    selectedReticulumChannel,
  })();
  const shown = {
    ...previewScope,
    canWriteSelectedReticulumChannel: true,
    reticulumComposerSendPreview,
    t: (key: string) => key,
  };
  const placeholder = evaluate(
    jsxWith(
      (node) =>
        ts.isJsxAttribute(node) &&
        node.name.getText(source) === 'placeholder' &&
        node.initializer &&
        ts.isJsxExpression(node.initializer)
          ? (node.initializer.expression ?? null)
          : null,
      'composer_admins_only',
      'reticulumComposerScope'
    ),
    shown
  );
  const chip = evaluate(
    jsxWith(
      (node) => (ts.isJsxExpression(node) ? (node.expression ?? null) : null),
      '<AdminsOnlyBadge variant="chip"',
      'reticulumComposerScope'
    ),
    { ...shown, React, AdminsOnlyBadge: () => null }
  );
  return {
    scope: reticulumComposerScope,
    preview: reticulumComposerSendPreview,
    state,
    placeholder,
    chip: !!chip,
  };
};

beforeEach(() => {
  hold('g', 3, 11);
  hold('a', 1, 22);
});

afterEach(() => dropGroupSendingKeys());

describe("the composer's own scope", () => {
  it('is "admins only" with the mark: sealed with the admin key, the chip and the placeholder say so', () => {
    const view = composer({ adminsOnlyMark: true });
    expect(view.scope).toBe('a');
    expect(view.preview).toEqual({ mode: 'seal', scope: 'a', keyNumber: 1 });
    expect(view.chip).toBe(true);
    expect(view.placeholder).toBe('group:chat_e2e.composer_admins_only');
  });

  it.each([
    ['a reply to an admins-only message', { replyScope: 'a' as const }],
    ['an edit of an admins-only message', { editScope: 'a' as const }],
    [
      'a message in a channel only admins read',
      { channelReadMode: 'admins' as const },
    ],
  ])('is "admins only" for %s, without the mark', (_, over) => {
    const view = composer(over);
    expect(view.scope).toBe('a');
    expect(view.preview).toEqual({ mode: 'seal', scope: 'a', keyNumber: 1 });
    expect(view.chip).toBe(true);
    expect(view.placeholder).toBe('group:chat_e2e.composer_admins_only');
  });

  it("follows an edited message's own scope, not the mark", () => {
    const view = composer({ editScope: 'g', adminsOnlyMark: true });
    expect(view.scope).toBe('g');
    expect(view.preview).toEqual({ mode: 'seal', scope: 'g', keyNumber: 3 });
    expect(view.chip).toBe(false);
    expect(view.placeholder).toBe('group:chat_group.message_placeholder');
  });

  it('is the group key for a plain reply in a channel members read', () => {
    const view = composer({ replyScope: 'g' });
    expect(view.scope).toBe('g');
    expect(view.chip).toBe(false);
    expect(view.state.sendBlocked).toBe(false);
  });

  it('refuses a reply to an admins-only message without the admin key, with its notice', () => {
    const view = composer({
      replyScope: 'a',
      adminKey: { state: 'no_key', marked: true },
    });
    expect(view.scope).toBe('a');
    expect(view.preview).toEqual({ mode: 'wait', reason: 'no_admin_key' });
    expect(view.state).toMatchObject({
      waitReason: 'no_admin_key',
      sendBlocked: true,
    });
    expect(view.chip).toBe(false);
  });
});

describe("the thread dialog's reply state", () => {
  /** ChatGroup's `reticulumDiscussionReplyE2e`, from its own code. */
  const threadReply = ({
    rootScope = null,
    groupKey = covered(3),
    adminKey = covered(1),
    channelListed = true,
    chatEnabled = true,
  }: {
    rootScope?: 'g' | 'a' | null;
    groupKey?: GroupKeyStateInfo;
    adminKey?: GroupKeyStateInfo;
    channelListed?: boolean;
    chatEnabled?: boolean;
  }) => {
    const groupKeyState = { g: groupKey, a: adminKey };
    const selectedReticulumChannel = { channelId: 'ch-1', readMode: 'members' };
    const groupSendPreviewFor = hookFunction('groupSendPreviewFor', {
      Date,
      Number,
      decideGroupSend,
      groupKeyState,
      hubLocked: false,
      isPrivate: true,
      myAddress: ME,
      previewGroupSend,
      qchatE2eGroupSend: true,
      selectedGroup: GROUP,
    });
    const listInputs = {
      isGroupSystemChannel,
      selectedReticulumChannelId: 'ch-1',
      reticulumAllChannelsForSelectedGroup: channelListed
        ? [selectedReticulumChannel]
        : [],
    };
    const reticulumSelectedChannelReadModeUnknown = hookFunction(
      'reticulumSelectedChannelReadModeUnknown',
      listInputs
    )();
    const retry = () => undefined;
    const groupE2eEncrypts = hookFunction('groupE2eEncrypts', {
      groupEncrypts,
      groupKeyState,
      isPrivate: true,
      qchatE2eGroupSend: true,
    })();
    const state = hookFunction('reticulumDiscussionReplyE2e', {
      ...listInputs,
      Number,
      groupE2eEncrypts,
      groupEventScope,
      groupSendPreviewFor,
      isReticulumChannelAdmin: true,
      onRetryGroupKeys: retry,
      qchatE2eGroupSend: true,
      reticulumChatEnabled: chatEnabled,
      reticulumDiscussionRootScope: rootScope,
      reticulumSelectedChannelReadModeUnknown,
      selectedGroup: GROUP,
      selectedReticulumChannel,
      threadReplyE2eState,
    })();
    return { state, retry };
  };

  it('is handed to the thread dialog', () => {
    const attribute = jsxWith(
      (node) =>
        ts.isJsxAttribute(node) &&
        node.name.getText(source) === 'e2e' &&
        node.initializer &&
        ts.isJsxExpression(node.initializer)
          ? (node.initializer.expression ?? null)
          : null,
      'reticulumDiscussionReplyE2e',
      'reticulumDiscussionReplyE2e'
    );
    let element: ts.Node = attribute;
    while (element && !ts.isJsxSelfClosingElement(element))
      element = element.parent;
    expect((element as ts.JsxSelfClosingElement).tagName.getText(source)).toBe(
      'ReticulumDiscussionDialog'
    );
  });

  it('says a reply in an admins-only thread goes to admins, sealed with the admin key', () => {
    const { state, retry } = threadReply({ rootScope: 'a' });
    expect(state).toMatchObject({
      groupId: GROUP,
      isAdmin: true,
      adminsOnly: true,
      sendBlocked: false,
      showsNotCoveredPanel: false,
      onRetry: retry,
    });
    expect(state.waitReason ?? null).toBeNull();
  });

  it('waits for the admin key in an admins-only thread, never the group key', () => {
    const { state } = threadReply({
      rootScope: 'a',
      adminKey: { state: 'no_key', marked: true },
    });
    expect(state).toMatchObject({
      waitReason: 'no_admin_key',
      sendBlocked: true,
      adminsOnly: false,
    });
  });

  it("waits 'checking' while the channel's list hasn't loaded", () => {
    const { state } = threadReply({ channelListed: false });
    expect(state).toMatchObject({ waitReason: 'checking', sendBlocked: true });
    // An admins-only root's reply doesn't depend on the channel's read mode.
    expect(
      threadReply({ channelListed: false, rootScope: 'a' }).state
    ).toMatchObject({ adminsOnly: true, sendBlocked: false });
  });

  it('shows the not-covered panel to a member the newest key leaves out', () => {
    const { state } = threadReply({
      groupKey: { state: 'not_covered', marked: true, envelopeStored: true },
    });
    expect(state).toMatchObject({
      waitReason: 'not_covered',
      showsNotCoveredPanel: true,
    });
  });

  it("shows the notice, not the panel, where it can't be told whether the group encrypts", () => {
    // Others may still send plain there: the panel would say new messages
    // can't be read.
    const { state } = threadReply({
      groupKey: { state: 'not_covered', marked: false, envelopeStored: false },
    });
    expect(state).toMatchObject({
      waitReason: 'not_covered',
      showsNotCoveredPanel: false,
      sendBlocked: true,
    });
  });

  it('is nothing without Reticulum chat', () => {
    expect(threadReply({ chatEnabled: false }).state).toBeNull();
  });

  it("names the reply's key list, so a wait for a new key makes that key", () => {
    const withheld = {
      ...covered(4),
      currentKeyNumber: 1,
      sendingKeyWithheld: 'newest_key_not_current',
    } as GroupKeyStateInfo;
    expect(
      threadReply({ rootScope: 'a', adminKey: withheld }).state
    ).toMatchObject({
      scope: 'a',
      waitReason: 'newest_key_not_current',
      sendBlocked: true,
      showsNotCoveredPanel: false,
    });
    expect(threadReply({ groupKey: withheld }).state).toMatchObject({
      scope: 'g',
      waitReason: 'newest_key_not_current',
    });
  });
});

describe("the chat's header and composer notice from ChatGroup's own code", () => {
  /** ChatGroup's group-key preview, whether it encrypts, and the state. */
  const chat = (groupKey: GroupKeyStateInfo, adminKey = covered(1)) => {
    const groupKeyState = { g: groupKey, a: adminKey };
    const groupSendPreviewFor = hookFunction('groupSendPreviewFor', {
      Date,
      Number,
      decideGroupSend,
      groupKeyState,
      hubLocked: false,
      isPrivate: true,
      myAddress: ME,
      previewGroupSend,
      qchatE2eGroupSend: true,
      selectedGroup: GROUP,
    });
    const previewScope = {
      groupSendPreviewFor,
      isReticulumChannelAdmin: true,
      reticulumChatEnabled: true,
    };
    const groupE2eEncrypts = hookFunction('groupE2eEncrypts', {
      groupEncrypts,
      groupKeyState,
      isPrivate: true,
      qchatE2eGroupSend: true,
    })();
    const reticulumGroupKeyPreview = hookFunction(
      'reticulumGroupKeyPreview',
      previewScope
    )();
    return hookFunction('reticulumComposerE2e', {
      canCreateAdminKey,
      groupComposerE2eState,
      groupE2eEncrypts,
      groupEnvelopeScopeOf,
      groupKeyState,
      isPrivate: true,
      onEditMessage: null,
      replyMessage: null,
      reticulumAdminsOnlyMessage: false,
      isReticulumChannelAdmin: true,
      qchatE2eGroupSend: true,
      RETICULUM_CHANNEL_READ_MODE_ADMINS: 'admins',
      reticulumAdminScopePreview: hookFunction(
        'reticulumAdminScopePreview',
        previewScope
      )(),
      reticulumChatEnabled: true,
      reticulumComposerSendPreview: groupSendPreviewFor('g'),
      reticulumGroupKeyPreview,
      reticulumHasRegisteredName: true,
      selectedReticulumChannel: { channelId: 'ch-1', readMode: 'members' },
    })();
  };

  it('says "Waiting for the group key" where the newest key file leaves this account out, recorded or not', () => {
    // The panel (new messages can't be read either) only where the group
    // encrypts; where that can't be told, the composer notice.
    for (const [g, panel] of [
      [{ state: 'not_covered', marked: false, envelopeStored: false }, false],
      [{ state: 'not_covered', marked: true, envelopeStored: true }, true],
    ] as [GroupKeyStateInfo, boolean][]) {
      expect(chat(g)).toMatchObject({
        headerStatus: 'not_covered',
        waitReason: 'not_covered',
        showsNotCoveredPanel: panel,
        sendBlocked: true,
      });
    }
  });

  it('says where no key file was found, in the header and the notice', () => {
    expect(
      chat({ state: 'error', errorReason: 'no_file', marked: true })
    ).toMatchObject({
      headerStatus: 'no_file',
      waitReason: 'no_file',
      sendBlocked: true,
    });
  });

  it('waits for a new key where the newest came from a former admin, and the notice is told which list', () => {
    expect(
      chat({
        ...covered(5),
        currentKeyNumber: 3,
        sendingKeyWithheld: 'newest_key_not_current',
      } as GroupKeyStateInfo)
    ).toMatchObject({
      headerStatus: 'encrypted',
      waitReason: 'newest_key_not_current',
      sendBlocked: true,
      showsNotCoveredPanel: false,
    });
    const scope = jsxWith(
      (node) =>
        ts.isJsxAttribute(node) &&
        node.name.getText(source) === 'scope' &&
        node.initializer &&
        ts.isJsxExpression(node.initializer)
          ? (node.initializer.expression ?? null)
          : null,
      'reticulumComposerScope',
      'reticulumComposerScope'
    );
    let element: ts.Node = scope;
    while (element && !ts.isJsxSelfClosingElement(element))
      element = element.parent;
    expect((element as ts.JsxSelfClosingElement).tagName.getText(source)).toBe(
      'GroupE2eComposerNotice'
    );
  });
});
