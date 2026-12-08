// An admin's "Admins only" mark, kept with the draft when the admin opens a
// group that doesn't encrypt: the seal point would refuse the message (never
// plain in place of an admins-only one), so the composer refuses Send there
// and keeps the draft, with a notice. ChatGroup's own mark state and effects,
// composer state and sendMessage are lifted with the TS AST (as
// ChatGroup.e2eSend.test.ts does) and run with the real policy and React.
import { runInNewContext } from 'node:vm';
import { act, renderHook } from '@testing-library/react';
import * as React from 'react';
import ts from 'typescript';
import { afterEach, describe, expect, it, vi } from 'vitest';
import componentSource from './ChatGroup.tsx?raw';
import { keyFingerprint } from '../../../electron/src/reticulum-e2e';
import {
  dropGroupSendingKeys,
  setGroupSendingKey,
  subscribeGroupSendingKeys,
} from '../../lib/reticulum/e2eGroupKeys';
import { decideGroupSend } from './groupE2eSendPolicy';
import {
  groupEnvelopeScopeOf,
  groupEventScope,
  isGroupSystemChannel,
} from './groupE2eScope';
import { canCreateAdminKey } from './groupE2eUi';
import { groupComposerE2eState, previewGroupSend } from './groupE2eSend';
import {
  buildChatGroupMessageParts,
  buildChatGroupPartPayload,
  fitChatGroupPartsToWire,
  measureChatGroupComposer,
} from './chatGroupMessageParts';
import { attachmentParkingKey } from './composerAttachmentParking';
import { guardQueuedMessageParts } from './queuedMessageParts';
import { sentAsNameBytes, sentAsNamePayload } from './sentAsName';
import {
  jsonPayloadSize,
  utf8ByteLength,
} from '../../utils/chat/splitLongMessage';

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
  expect(found).toHaveLength(1);
  return found[0];
};

/** A plain function's or useCallback's function, with `scope` as closure. */
const lift = (name: string, scope: Record<string, unknown>) => {
  const initializer = declarationOf(name).initializer as ts.Expression;
  const fn =
    ts.isCallExpression(initializer) &&
    initializer.expression.getText(source) === 'useCallback'
      ? initializer.arguments[0]
      : initializer;
  return runInNewContext(
    ts.transpileModule(`(${fn.getText(source)})`, {
      compilerOptions: { target: ts.ScriptTarget.ES2020 },
    }).outputText,
    scope
  );
};

// ChatGroup's own statements, lifted in source order into a React hook.
const componentBlock = declarationOf('reticulumComposerE2e').parent.parent
  .parent as ts.Block;
const isUseEffect = (statement: ts.Statement) =>
  ts.isExpressionStatement(statement) &&
  ts.isCallExpression(statement.expression) &&
  statement.expression.expression.getText(source) === 'useEffect';

function hookOf(options: {
  declarations: string[];
  effects: (text: string) => boolean;
  preamble: string;
  returns: string[];
  scope: Record<string, unknown>;
}) {
  const wanted = new Set(options.declarations);
  const found = new Set<string>();
  const picked: string[] = [];
  for (const statement of componentBlock.statements) {
    if (ts.isVariableStatement(statement)) {
      const names = statement.declarationList.declarations.map((declaration) =>
        declaration.name.getText(source)
      );
      if (names.some((name) => wanted.has(name))) {
        names.forEach((name) => found.add(name));
        picked.push(statement.getText(source));
      }
    } else if (
      isUseEffect(statement) &&
      options.effects(statement.getText(source))
    ) {
      picked.push(statement.getText(source));
    }
  }
  expect([...wanted].filter((name) => !found.has(name))).toEqual([]);
  const code = `function useLifted(props) {
${options.preamble}
${picked.join('\n')}
  return { ${options.returns.join(', ')} };
}`;
  const js = ts.transpileModule(`(${code})`, {
    compilerOptions: { target: ts.ScriptTarget.ES2020 },
    fileName: 'lifted.ts',
  }).outputText;
  return new Function(...Object.keys(options.scope), `return ${js}`)(
    ...Object.values(options.scope)
  ) as (props: Record<string, unknown>) => Record<string, any>;
}

const ME = 'QmeAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const GROUP = 1224; // private, encrypts
const PUBLIC_GROUP = 1300; // public: always plain

const keyOf = (fill: number) => {
  const bytes = new Uint8Array(32).fill(fill);
  bytes[0] = 3;
  return bytes;
};
const holdKey = (scope: 'g' | 'a', keyNumber: number, key: Uint8Array) =>
  setGroupSendingKey({
    account: ME,
    groupId: GROUP,
    scope,
    key: { keyNumber, fingerprint: keyFingerprint(key), key },
  });
const covered = (over: Record<string, unknown> = {}) => ({
  state: 'covered',
  marked: true,
  keyNumber: 3,
  ...over,
});

const useComposer = hookOf({
  declarations: [
    'hubLocked',
    '[groupSendingKeysRevision, setGroupSendingKeysRevision]',
    '[reticulumAdminsOnlyMessage, setReticulumAdminsOnlyMessage]',
    'reticulumComposerScope',
    'groupSendPreviewFor',
    'reticulumSelectedChannelReadModeUnknown',
    'reticulumComposerSendPreview',
    'reticulumAdminScopePreview',
    'reticulumGroupKeyPreview',
    'reticulumComposerE2e',
    'reticulumAdminsOnlyAvailable',
    'reticulumComposerWaitReason',
    'reticulumComposerSendBlocked',
  ],
  effects: (text) =>
    text.includes('setReticulumAdminsOnlyMessage') ||
    text.includes('subscribeGroupSendingKeys(() =>'),
  preamble: `const {
    groupKeyState, isPrivate, selectedGroup, selectedReticulumChannelId,
    selectedReticulumChannel, onEditMessage, replyMessage,
    isReticulumChannelAdmin, groupE2eEncrypts, groupSendClock, editorRef,
    chatImagesToSave, pendingReticulumFiles,
    reticulumAllChannelsForSelectedGroup,
  } = props;
  const reticulumNoLongerMember = props.reticulumNoLongerMember === true;
  const useAtomValue = () => props.hubLocked;`,
  returns: [
    'reticulumAdminsOnlyMessage',
    'setReticulumAdminsOnlyMessage',
    'reticulumComposerScope',
    'reticulumComposerSendPreview',
    'reticulumAdminsOnlyAvailable',
    'reticulumComposerWaitReason',
    'reticulumComposerSendBlocked',
  ],
  scope: {
    appLockedAtom: null,
    canCreateAdminKey,
    Date,
    decideGroupSend,
    groupComposerE2eState,
    groupEnvelopeScopeOf,
    groupEventScope,
    isGroupSystemChannel,
    myAddress: ME,
    Number,
    previewGroupSend,
    // The send switch on for the test (it ships off).
    qchatE2eGroupSend: true,
    RETICULUM_CHANNEL_READ_MODE_ADMINS: 'admins',
    reticulumChatEnabled: true,
    reticulumHasRegisteredName: true,
    subscribeGroupSendingKeys,
    useCallback: React.useCallback,
    useEffect: React.useEffect,
    useMemo: React.useMemo,
    useState: React.useState,
  },
});

const GENERAL = { channelId: 'general', readMode: 'members' };
// The composer keeps its draft across groups (one ChatGroup, one editor).
const editorRef = {
  current: {
    isEmpty: false,
    getText: () => 'admins: we meet tomorrow',
    getHTML: () => '<p>admins: we meet tomorrow</p>',
    getJSON: () => ({ type: 'doc', content: [] }),
    commands: { setContent: vi.fn() },
  },
};
const inGroup = () => ({
  groupKeyState: { g: covered(), a: covered({ keyNumber: 1 }) },
  isPrivate: true,
  selectedGroup: GROUP,
  selectedReticulumChannelId: 'general',
  selectedReticulumChannel: GENERAL,
  onEditMessage: null,
  replyMessage: null,
  isReticulumChannelAdmin: true,
  groupE2eEncrypts: true,
  groupSendClock: 0,
  editorRef,
  chatImagesToSave: [],
  pendingReticulumFiles: [],
  reticulumAllChannelsForSelectedGroup: [GENERAL],
  hubLocked: false,
});
const inPublicGroup = (over: Record<string, unknown> = {}) => ({
  ...inGroup(),
  // Group.tsx passes no key state for a public group.
  groupKeyState: null,
  isPrivate: false,
  selectedGroup: PUBLIC_GROUP,
  groupE2eEncrypts: false,
  ...over,
});

/** ChatGroup's sendMessage with the composer's state, in the public group. */
const sendMessageWith = (composer: Record<string, any>) => {
  const addToQueue = vi.fn();
  const clearEditorContent = vi.fn();
  const send = lift('sendMessage', {
    addToQueue,
    attachmentParkingKey,
    balance: 10,
    buildChatGroupMessageParts,
    buildChatGroupPartPayload,
    buildReticulumMessageExpiryPayload: () => ({}),
    canWriteSelectedReticulumChannel: true,
    chatImagesToSave: [],
    clearEditorContent,
    clearPendingReticulumFiles: vi.fn(),
    // The text is sent in the channel it was typed in.
    composerDraft: {
      currentTarget: () => null,
      discardFor: vi.fn(),
      isCurrent: () => true,
      keepUnsent: vi.fn(),
    },
    console,
    Date,
    editorRef,
    Error,
    executeEvent: vi.fn(),
    fitChatGroupPartsToWire,
    giveBackDraftAttachmentsAfterEdit: vi.fn(),
    groupEnvelopeScopeOf,
    guardQueuedMessageParts,
    isCompressingReticulumGif: false,
    isCompressingReticulumImage: false,
    isDeleteImage: false,
    isPrivate: false,
    isReticulumChannelAdmin: true,
    isSending: false,
    isWaitingForReticulumChannels: false,
    JSON,
    jsonPayloadSize,
    loadReticulumMessageExpiryPreference: () => undefined,
    MAX_SIZE_MESSAGE: 4000,
    measureChatGroupComposer,
    messageHasImage: () => false,
    MIN_REQUIRED_QORTS: 0,
    myAddress: ME,
    myName: 'Me',
    normalizeExactReticulumMentions: (document: unknown) => ({
      changed: false,
      document,
    }),
    objectToBase64: async () => 'b64',
    onEditMessage: null,
    parkedAttachmentsRef: { current: new Map() },
    pauseAllQueues: vi.fn(),
    pendingReticulumFiles: [],
    Promise,
    publishReticulumGroupChatEvent: vi.fn(),
    releasePendingReticulumFiles: vi.fn(),
    replyMessage: null,
    resetComposerMeasure: vi.fn(),
    resolveMentionedAddresses: () => [],
    resolveMentionTargets: () => [],
    resolveReticulumPreferredMessageExpiryDurationMs: () => undefined,
    resumeAllQueues: vi.fn(),
    reticulumAdminsOnlyAvailable: composer.reticulumAdminsOnlyAvailable,
    reticulumAdminsOnlyMessage: composer.reticulumAdminsOnlyMessage,
    reticulumChatEnabled: true,
    reticulumChatQueueId: `${PUBLIC_GROUP}:general`,
    reticulumComposerSendBlocked: composer.reticulumComposerSendBlocked,
    reticulumMentionSuggestions: [],
    reticulumMessageExpiryDurationMs: undefined,
    // A group that doesn't encrypt: what is sent is the plain size.
    reticulumPlainBudget: () => 4000,
    reticulumSentBytes: (plainBytes: number) => plainBytes,
    selectedGroup: PUBLIC_GROUP,
    selectedReticulumChannelExpiryDurationMs: undefined,
    selectedReticulumChannelId: 'general',
    sentAsNameBytes,
    sentAsNamePayload,
    setChatImagesToSave: vi.fn(),
    setFormattingTrayResetKey: vi.fn(),
    setInfoSnack: vi.fn(),
    setIsDeleteImage: vi.fn(),
    setIsSending: vi.fn(),
    setMessageSize: vi.fn(),
    setMessageSizeLimitShakeKey: vi.fn(),
    setMessageSplit: vi.fn(),
    setOnEditMessage: vi.fn(),
    setOpenSnack: vi.fn(),
    setReplyMessage: vi.fn(),
    setReticulumMessageExpiryDurationMs: vi.fn(),
    setTimeout: () => 0,
    setTimeoutWhileMounted: () => 0,
    shouldBlockChatForLowBalance: () => false,
    stopReticulumTyping: vi.fn(),
    t: (key: string) => key,
    uid: { rnd: () => 'rnd' },
    uidImages: { rnd: () => 'rnd' },
    utf8ByteLength,
    window: { reticulumResources: {} },
  });
  return { send, addToQueue, clearEditorContent };
};

afterEach(() => {
  dropGroupSendingKeys();
});

describe('the "Admins only" mark kept with a draft taken into a group that doesn\'t encrypt', () => {
  it('refuses Send there, keeps the draft and says why; turned off, the message goes to everyone', async () => {
    holdKey('g', 3, keyOf(11));
    holdKey('a', 1, keyOf(22));
    // In the encrypting group the admin marks the draft "Admins only".
    const hook = renderHook((current) => useComposer(current), {
      initialProps: inGroup(),
    });
    act(() => {
      hook.result.current.setReticulumAdminsOnlyMessage(true);
    });
    expect(hook.result.current.reticulumComposerScope).toBe('a');
    expect(hook.result.current.reticulumComposerSendBlocked).toBe(false);

    // The admin opens a public group; the draft and the mark stay.
    hook.rerender(inPublicGroup());
    const marked = hook.result.current;
    expect(marked.reticulumAdminsOnlyMessage).toBe(true);
    expect(marked.reticulumComposerSendPreview).toEqual({ mode: 'plain' });
    expect(marked.reticulumComposerWaitReason).toBe('not_encrypted');
    expect(marked.reticulumComposerSendBlocked).toBe(true);

    // Enter: nothing is queued, and the draft stays in the composer.
    const refused = sendMessageWith(marked);
    await refused.send();
    expect(refused.addToQueue).not.toHaveBeenCalled();
    expect(refused.clearEditorContent).not.toHaveBeenCalled();

    // The admin turns the mark off: now it is a message for everyone.
    act(() => {
      hook.result.current.setReticulumAdminsOnlyMessage(false);
    });
    const unmarked = hook.result.current;
    expect(unmarked.reticulumComposerWaitReason).toBeNull();
    expect(unmarked.reticulumComposerSendBlocked).toBe(false);
    const sent = sendMessageWith(unmarked);
    await sent.send();
    expect(sent.addToQueue).toHaveBeenCalledTimes(1);
    expect(sent.clearEditorContent).toHaveBeenCalledTimes(1);
    hook.unmount();
  });

  it('refuses a reply to, or an edit of, an encrypted message there as well', () => {
    for (const over of [
      { replyMessage: { e2eScope: 'g' } },
      { onEditMessage: { e2eScope: 'g' } },
    ]) {
      const hook = renderHook((current) => useComposer(current), {
        initialProps: inPublicGroup(over),
      });
      expect(hook.result.current.reticulumComposerWaitReason).toBe(
        'not_encrypted'
      );
      expect(hook.result.current.reticulumComposerSendBlocked).toBe(true);
      hook.unmount();
    }
    // A plain message in that group sends as today.
    const plain = renderHook((current) => useComposer(current), {
      initialProps: inPublicGroup(),
    });
    expect(plain.result.current.reticulumComposerWaitReason).toBeNull();
    expect(plain.result.current.reticulumComposerSendBlocked).toBe(false);
    plain.unmount();
  });
});
