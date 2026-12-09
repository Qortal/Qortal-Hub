import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import componentSource from './ChatGroup.tsx?raw';
import {
  groupEnvelopeScopeOf,
  groupEventScope,
  isGroupSystemChannel,
} from './groupE2eScope';
import {
  isAdminsOnlyCategory,
  isAdminsOnlyChannel,
  orderByAudience,
  positionAtEnd,
  positionsByAudience,
} from './groupChannelAudience';
import { adminKeyFileExists } from './groupE2eUi';

// What a member must never see of admins-only activity, in ChatGroup's own
// code (docs/qchat-encryption.md, "Admins only"): no typing while admins
// write for admins only, a former admin's open chat losing what only admins
// see, categories only admins see sealed for them, and positions numbered
// per audience. Lifted out of the component with the TS AST, as
// ChatGroup.composerScope.test.ts does.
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

/** A hook's function (useCallback / useMemo), or a plain initializer's value. */
const lift = (name: string, scope: Record<string, unknown>) => {
  const initializer = declarationOf(name).initializer as ts.Expression;
  if (
    ts.isCallExpression(initializer) &&
    ['useCallback', 'useMemo'].includes(initializer.expression.getText(source))
  ) {
    const fn = evaluate(initializer.arguments[0], scope);
    return initializer.expression.getText(source) === 'useMemo' ? fn() : fn;
  }
  return evaluate(initializer, scope);
};

/** The one `useEffect` whose callback holds every marker. */
const effectWith = (scope: Record<string, unknown>, ...markers: string[]) => {
  const found: ts.CallExpression[] = [];
  const visit = (node: ts.Node) => {
    if (
      ts.isCallExpression(node) &&
      node.expression.getText(source) === 'useEffect' &&
      markers.every((marker) =>
        node.arguments[0]?.getText(source).includes(marker)
      )
    ) {
      found.push(node);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  expect(found, markers.join(' ')).toHaveLength(1);
  return evaluate(found[0].arguments[0], scope) as () => void;
};

/** The JSX attribute `name` whose value holds `marker`. */
const attributeValue = (name: string, element: string) => {
  const found: string[] = [];
  const visit = (node: ts.Node) => {
    if (
      (ts.isJsxSelfClosingElement(node) || ts.isJsxOpeningElement(node)) &&
      node.tagName.getText(source) === element
    ) {
      for (const property of node.attributes.properties) {
        if (
          ts.isJsxAttribute(property) &&
          property.name.getText(source) === name &&
          property.initializer
        ) {
          found.push(property.initializer.getText(source));
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
};

const ME = 'QmeAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';

/** ChatGroup's typing path, from its own code, around one `allowed` ref. */
const typing = () => {
  const sendReticulumTypingSignal = vi.fn(async (..._args: unknown[]) => ({
    success: true,
  }));
  const base = {
    clearTimeout,
    isDisabledTyping: false,
    myAddress: ME,
    RETICULUM_TYPING_IDLE_STOP_MS: 60_000,
    reticulumChatEnabled: true,
    reticulumTypingActiveRef: { current: false },
    reticulumTypingStopTimerRef: { current: null as unknown },
    sendReticulumTypingSignal,
    setTimeout,
  };
  const stopReticulumTyping = lift('stopReticulumTyping', base);
  const noteReticulumTyping = lift('noteReticulumTyping', {
    ...base,
    stopReticulumTyping,
  });
  return {
    base,
    sendReticulumTypingSignal,
    stopReticulumTyping,
    noteReticulumTyping,
    sent: () =>
      sendReticulumTypingSignal.mock.calls.map((call) => call[1] as boolean),
    done: () => {
      clearTimeout(base.reticulumTypingStopTimerRef.current as never);
    },
  };
};

type ComposerInputs = {
  adminsOnlyMark?: boolean;
  replyScope?: 'g' | 'a' | null;
  editScope?: 'g' | 'a' | null;
  channelReadMode?: 'members' | 'admins';
  channelListed?: boolean;
};

/** Whether ChatGroup's composer may send typing, by its own rules. */
const composerTypingAllowed = ({
  adminsOnlyMark = false,
  replyScope,
  editScope,
  channelReadMode = 'members',
  channelListed = true,
}: ComposerInputs) => {
  const selectedReticulumChannel = {
    channelId: 'ch-1',
    readMode: channelReadMode,
  };
  const inputs = {
    groupEnvelopeScopeOf,
    groupEventScope,
    isGroupSystemChannel,
    onEditMessage: editScope !== undefined ? { e2eScope: editScope } : null,
    replyMessage: replyScope !== undefined ? { e2eScope: replyScope } : null,
    reticulumAdminsOnlyMessage: adminsOnlyMark,
    selectedReticulumChannel,
    selectedReticulumChannelId: 'ch-1',
    reticulumAllChannelsForSelectedGroup: channelListed
      ? [selectedReticulumChannel]
      : [],
  };
  const reticulumComposerScope = lift('reticulumComposerScope', inputs);
  const reticulumSelectedChannelReadModeUnknown = lift(
    'reticulumSelectedChannelReadModeUnknown',
    inputs
  );
  return lift('reticulumComposerTypingAllowed', {
    reticulumComposerScope,
    reticulumSelectedChannelReadModeUnknown,
  }) as boolean;
};

/** Typing as the composer's editor reports it, through ChatGroup's code. */
const composerTyping = (inputs: ComposerInputs) => {
  const path = typing();
  const allowed = composerTypingAllowed(inputs);
  const note = lift('noteReticulumComposerActivity', {
    noteReticulumTyping: path.noteReticulumTyping,
    reticulumComposerTypingAllowedRef: { current: allowed },
  });
  return { ...path, allowed, note };
};

describe('typing while writing for admins only', () => {
  it('is what the editor and the thread dialog report through', () => {
    expect(attributeValue('onContentUpdate', 'Tiptap').join('')).toContain(
      'noteReticulumComposerActivity('
    );
    expect(
      attributeValue('onTypingChange', 'ReticulumDiscussionDialog')
    ).toEqual(['{noteReticulumDiscussionActivity}']);
  });

  it.each([
    ['the "Admins only" mark is on', { adminsOnlyMark: true }],
    ['replying to an admins-only message', { replyScope: 'a' as const }],
    ['editing an admins-only message', { editScope: 'a' as const }],
    [
      'writing in a channel only admins read',
      { channelReadMode: 'admins' as const },
    ],
    ["the channel's read mode isn't known yet", { channelListed: false }],
  ])('sends no typing while %s', (_, inputs) => {
    const view = composerTyping(inputs);
    view.note(true);
    view.note(true);
    expect(view.sendReticulumTypingSignal).not.toHaveBeenCalled();
    view.done();
  });

  it('sends typing for a message members read, as before', () => {
    const view = composerTyping({});
    view.note(true);
    expect(view.sent()).toEqual([true]);
    view.note(false);
    expect(view.sent()).toEqual([true, false]);
    view.done();
  });

  it("follows an edited message's own scope, not the mark", () => {
    const view = composerTyping({ editScope: 'g', adminsOnlyMark: true });
    view.note(true);
    expect(view.sent()).toEqual([true]);
    view.done();
  });

  it('sends "stopped" when the mark turns on while typing is shown', () => {
    const path = typing();
    const allowedRef = { current: composerTypingAllowed({}) };
    const note = lift('noteReticulumComposerActivity', {
      noteReticulumTyping: path.noteReticulumTyping,
      reticulumComposerTypingAllowedRef: allowedRef,
    });
    note(true);
    expect(path.sent()).toEqual([true]);
    // The mark turns on: the composer's rule says no, and the effect runs.
    const reticulumComposerTypingAllowed = composerTypingAllowed({
      adminsOnlyMark: true,
    });
    expect(reticulumComposerTypingAllowed).toBe(false);
    effectWith(
      {
        reticulumComposerTypingAllowed,
        stopReticulumTyping: path.stopReticulumTyping,
      },
      'reticulumComposerTypingAllowed',
      'stopReticulumTyping'
    )();
    expect(path.sent()).toEqual([true, false]);
    // The editor goes on reporting text: nothing more goes out.
    allowedRef.current = reticulumComposerTypingAllowed;
    note(true);
    expect(path.sent()).toEqual([true, false]);
    path.done();
  });
});

describe("typing in a thread's dialog", () => {
  const discussion = ({
    rootScope,
    rootKnown = true,
    channelReadMode = 'members',
  }: {
    rootScope: 'g' | 'a' | null;
    rootKnown?: boolean;
    channelReadMode?: 'members' | 'admins';
  }) => {
    const root = rootKnown
      ? { signature: 'root-1', e2eScope: rootScope }
      : null;
    const scope = {
      groupEnvelopeScopeOf,
      groupEventScope,
      reticulumDiscussionKnownScope: null,
      reticulumDiscussionRootId: 'root-1',
      reticulumDiscussionRootMessage: root,
      reticulumSelectedChannelReadModeUnknown: false,
      selectedReticulumChannel: {
        channelId: 'ch-1',
        readMode: channelReadMode,
      },
      selectedReticulumChannelId: 'ch-1',
    };
    const reticulumDiscussionRootScope = lift(
      'reticulumDiscussionRootScope',
      scope
    );
    const allowed = lift('reticulumDiscussionTypingAllowed', {
      ...scope,
      reticulumDiscussionRootScope,
    }) as boolean;
    const path = typing();
    const note = lift('noteReticulumDiscussionActivity', {
      noteReticulumTyping: path.noteReticulumTyping,
      reticulumDiscussionTypingAllowedRef: { current: allowed },
    });
    return { ...path, allowed, note };
  };

  it.each([
    ['under an admins-only message', { rootScope: 'a' as const }],
    [
      'in a channel only admins read',
      { rootScope: null, channelReadMode: 'admins' as const },
    ],
    ["whose root isn't known here", { rootScope: null, rootKnown: false }],
  ])('sends no typing %s', (_, inputs) => {
    const view = discussion(inputs);
    view.note(true);
    expect(view.sendReticulumTypingSignal).not.toHaveBeenCalled();
    view.done();
  });

  it('sends typing under a message members read', () => {
    for (const rootScope of [null, 'g'] as const) {
      const view = discussion({ rootScope });
      view.note(true);
      expect(view.sent()).toEqual([true]);
      view.done();
    }
  });

  it('sends "stopped" when an open thread turns out to be admins only', () => {
    const path = typing();
    const note = lift('noteReticulumDiscussionActivity', {
      noteReticulumTyping: path.noteReticulumTyping,
      reticulumDiscussionTypingAllowedRef: { current: true },
    });
    note(true);
    effectWith(
      {
        reticulumDiscussionRootId: 'root-1',
        reticulumDiscussionTypingAllowed: false,
        stopReticulumTyping: path.stopReticulumTyping,
      },
      'reticulumDiscussionTypingAllowed',
      'stopReticulumTyping'
    )();
    expect(path.sent()).toEqual([true, false]);
    path.done();
  });
});

describe('the chat hook gets the channel read mode for its typing rule', () => {
  it("passes the selected channel's read mode from this group's list", () => {
    const readMode = (over: Record<string, unknown> = {}) =>
      lift('reticulumTypingChannelReadMode', {
        reticulumChannelStateGroupId: '5',
        reticulumChannels: [
          { channelId: 'ch-admins', readMode: 'admins' },
          { channelId: 'ch-room', readMode: 'members' },
        ],
        selectedGroup: 5,
        selectedReticulumChannelId: 'ch-admins',
        String,
        ...over,
      });
    expect(readMode()).toBe('admins');
    expect(readMode({ selectedReticulumChannelId: 'ch-room' })).toBe('members');
    // Another group's list: not known.
    expect(readMode({ reticulumChannelStateGroupId: '6' })).toBeNull();
    const call = declarationOf('reticulumTypingChannelReadMode');
    expect(call).toBeTruthy();
    expect(componentSource).toMatch(
      /useReticulumGroupChat\(selectedGroup, selectedReticulumChannelId, \{\s*channelReadMode: reticulumTypingChannelReadMode,/
    );
  });
});

describe("a former admin's open chat", () => {
  const demote = ({
    seen = { groupId: 5, admin: true },
    admin = false,
    ready = true,
    noLongerMember = false,
    groupId = 5,
    discussionRootScope = null as 'g' | 'a' | null,
    discussionOpen = false,
    onEditMessage = null as Record<string, unknown> | null,
    replyMessage = null as Record<string, unknown> | null,
  } = {}) => {
    const state = {
      messages: [
        { signature: 'plain-1', e2eScope: null },
        { signature: 'admins-1', e2eScope: 'a' },
        { signature: 'group-1', e2eScope: 'g' },
        { tempSignature: 'admins-temp', e2eScope: 'a' },
      ] as Array<Record<string, unknown>>,
      chatReferences: {
        'plain-1': { reactions: { x: [] } },
        'admins-1': { edit: { message: 'secret edit' } },
        'admins-temp': { reactions: { y: [] } },
      } as Record<string, unknown>,
      replyMessage,
      onEditMessage,
      discussionMessages: [
        { signature: 'reply-1', e2eScope: 'g' },
        { signature: 'reply-a', e2eScope: 'a' },
      ] as Array<Record<string, unknown>>,
    };
    const apply = (key: keyof typeof state) => (next: unknown) => {
      (state as Record<string, unknown>)[key] =
        typeof next === 'function' ? next(state[key]) : next;
    };
    const spies = {
      closeReticulumDiscussion: vi.fn(),
      clearEditorContent: vi.fn(),
      clearPendingReticulumFiles: vi.fn(),
      setChatImagesToSave: vi.fn(),
      setIsDeleteImage: vi.fn(),
    };
    const seenRef = { current: seen };
    effectWith(
      {
        ...spies,
        groupEnvelopeScopeOf,
        Object,
        reticulumChannelAccessReady: ready,
        reticulumNoLongerMember: noLongerMember,
        reticulumSeesAdminsOnly: lift('reticulumSeesAdminsOnly', {
          isReticulumChannelAdmin: admin,
          reticulumNoLongerMember: noLongerMember,
        }),
        reticulumChatEnabled: true,
        reticulumDemotionInputsRef: {
          current: {
            messages: state.messages,
            onEditMessage,
            discussionOpen,
            discussionRootScope,
          },
        },
        reticulumDemotionSeenRef: seenRef,
        selectedGroup: groupId,
        Set,
        setChatReferences: apply('chatReferences'),
        setMessages: apply('messages'),
        setOnEditMessage: apply('onEditMessage'),
        setReplyMessage: apply('replyMessage'),
        setReticulumDiscussionMessages: apply('discussionMessages'),
        String,
      },
      'reticulumDemotionSeenRef'
    )();
    return { state, spies, seenRef };
  };

  it('drops the admins-only rows and what is kept for them at once', () => {
    const { state, seenRef } = demote();
    expect(state.messages).toEqual([
      { signature: 'plain-1', e2eScope: null },
      { signature: 'group-1', e2eScope: 'g' },
    ]);
    expect(Object.keys(state.chatReferences)).toEqual(['plain-1']);
    expect(seenRef.current).toEqual({ groupId: 5, admin: false });
  });

  it('drops a reply to an admins-only message, and keeps one to another', () => {
    expect(
      demote({ replyMessage: { signature: 'admins-1', e2eScope: 'a' } }).state
        .replyMessage
    ).toBeNull();
    const kept = { signature: 'plain-1', e2eScope: null };
    expect(demote({ replyMessage: kept }).state.replyMessage).toBe(kept);
  });

  it('ends an edit of an admins-only message and clears its text', () => {
    const { state, spies } = demote({
      onEditMessage: { signature: 'admins-1', e2eScope: 'a' },
    });
    expect(state.onEditMessage).toBeNull();
    expect(spies.clearEditorContent).toHaveBeenCalledOnce();
    expect(spies.clearPendingReticulumFiles).toHaveBeenCalledOnce();
    const plainEdit = { signature: 'plain-1', e2eScope: null };
    const other = demote({ onEditMessage: plainEdit });
    expect(other.state.onEditMessage).toBe(plainEdit);
    expect(other.spies.clearEditorContent).not.toHaveBeenCalled();
  });

  it('closes a thread under an admins-only message, and empties others of admins-only replies', () => {
    expect(
      demote({ discussionOpen: true, discussionRootScope: 'a' }).spies
        .closeReticulumDiscussion
    ).toHaveBeenCalledOnce();
    const open = demote({ discussionOpen: true, discussionRootScope: 'g' });
    expect(open.spies.closeReticulumDiscussion).not.toHaveBeenCalled();
    expect(open.state.discussionMessages).toEqual([
      { signature: 'reply-1', e2eScope: 'g' },
    ]);
  });

  it('drops them at once when the account was removed from the group, though the admin list still says admin', () => {
    for (const ready of [true, false]) {
      const { state, spies, seenRef } = demote({
        admin: true,
        ready,
        noLongerMember: true,
        discussionOpen: true,
        discussionRootScope: 'a',
        replyMessage: { signature: 'admins-1', e2eScope: 'a' },
      });
      expect(state.messages).toEqual([
        { signature: 'plain-1', e2eScope: null },
        { signature: 'group-1', e2eScope: 'g' },
      ]);
      expect(Object.keys(state.chatReferences)).toEqual(['plain-1']);
      expect(state.replyMessage).toBeNull();
      expect(spies.closeReticulumDiscussion).toHaveBeenCalledOnce();
      expect(seenRef.current).toEqual({ groupId: 5, admin: false });
    }
  });

  it('drops them once main has taken the list that said "no longer an admin", though the status was unknown when it changed', () => {
    // The window's list changes first; main takes it a moment later.
    const before = demote({ ready: false });
    expect(before.state.messages).toHaveLength(4);
    expect(before.seenRef.current).toEqual({ groupId: 5, admin: true });
    const { state, seenRef } = demote({ seen: before.seenRef.current });
    expect(state.messages).toEqual([
      { signature: 'plain-1', e2eScope: null },
      { signature: 'group-1', e2eScope: 'g' },
    ]);
    expect(Object.keys(state.chatReferences)).toEqual(['plain-1']);
    expect(seenRef.current).toEqual({ groupId: 5, admin: false });
  });

  it('starts over in another group while the status is unknown', () => {
    const { state, seenRef } = demote({
      seen: { groupId: 4, admin: true },
      ready: false,
    });
    expect(state.messages).toHaveLength(4);
    expect(seenRef.current).toEqual({ groupId: 5, admin: false });
  });

  it.each([
    ['still an admin', { admin: true }],
    ['the admin status not known yet', { ready: false }],
    [
      'removed, but never an admin here',
      { noLongerMember: true, seen: { groupId: 5, admin: false } },
    ],
    ['not an admin before either', { seen: { groupId: 5, admin: false } }],
    [
      'another group selected (an admin there)',
      { seen: { groupId: 4, admin: true } },
    ],
  ])('keeps everything when %s', (_, over) => {
    const { state, spies } = demote({
      ...over,
      replyMessage: { signature: 'admins-1', e2eScope: 'a' },
    });
    expect(state.messages).toHaveLength(4);
    expect(Object.keys(state.chatReferences)).toHaveLength(3);
    expect(state.replyMessage).not.toBeNull();
    expect(spies.closeReticulumDiscussion).not.toHaveBeenCalled();
  });
});

const DEFAULT_CATEGORY = evaluate(
  declarationOf('DEFAULT_RETICULUM_CATEGORY_METADATA_ID').initializer!,
  {}
) as string;

const CHANNELS = [
  { channelId: 'general', categoryId: '', readMode: 'members', position: 0 },
  {
    channelId: 'ch-a1',
    categoryId: 'cat-adm',
    readMode: 'admins',
    position: 0,
  },
  {
    channelId: 'ch-a2',
    categoryId: 'cat-adm',
    readMode: 'admins',
    position: 1,
  },
  {
    channelId: 'ch-m1',
    categoryId: 'cat-mix',
    readMode: 'members',
    position: 0,
  },
  {
    channelId: 'ch-a3',
    categoryId: 'cat-mix',
    readMode: 'admins',
    position: 1,
  },
];

/** ChatGroup's category audience, by its own code. */
const categoryAudience = (
  adminKey: Record<string, unknown> | null | 'covered' = 'covered',
  channels = CHANNELS
) => {
  const reticulumAdminKeyFileExists = lift('reticulumAdminKeyFileExists', {
    adminKeyFileExists,
    groupKeyState: {
      g: { state: 'covered' },
      a: adminKey === 'covered' ? { state: 'covered', marked: true } : adminKey,
    },
  });
  return lift('reticulumCategoryIsAdminsOnly', {
    DEFAULT_RETICULUM_CATEGORY_METADATA_ID: DEFAULT_CATEGORY,
    isAdminsOnlyCategory,
    reticulumAdminKeyFileExists,
    reticulumAllChannelsForSelectedGroup: channels,
  }) as (categoryId: string) => boolean;
};

describe('categories only admins see', () => {
  it('are those whose channels are all admins only, or that hold none, with an admin key file', () => {
    const adminsOnly = categoryAudience();
    expect(adminsOnly('cat-adm')).toBe(true);
    expect(adminsOnly('cat-empty')).toBe(true);
    expect(adminsOnly('cat-mix')).toBe(false);
    // The built-in default category holds the built-in channels.
    expect(adminsOnly(DEFAULT_CATEGORY)).toBe(false);
    expect(adminsOnly('')).toBe(false);
  });

  it("are none without an admin key file (or while it isn't known)", () => {
    for (const adminKey of [
      { state: 'no_key', marked: true },
      { state: 'error', errorReason: 'no_file', marked: true },
      { state: 'loading', marked: null },
      // Not loaded (an account that isn't an admin there).
      null,
    ]) {
      const adminsOnly = categoryAudience(adminKey);
      expect(adminsOnly('cat-adm')).toBe(false);
      expect(adminsOnly('cat-empty')).toBe(false);
    }
  });

  /** ChatGroup's settings publish, with its own category rule. */
  const settingsPublish = () => {
    const publishReticulumGroupChatEvent = vi.fn(async () => ({
      event: { eventId: 'sent-1' },
    }));
    const publish = lift('publishReticulumChannelMetadata', {
      DEFAULT_RETICULUM_CHANNEL_ID: 'general',
      isReticulumChannelAdmin: true,
      JSON,
      publishReticulumGroupChatEvent,
      refreshReticulumChannels: vi.fn(async () => true),
      reticulumCategoryIsAdminsOnly: categoryAudience(),
      reticulumChatEnabled: true,
      setInfoSnack: vi.fn(),
      setOpenSnack: vi.fn(),
      t: (key: string) => key,
      window: {
        reticulumChat: { applyChannelMetadata: vi.fn(async () => ({})) },
      },
    });
    const marks = () =>
      publishReticulumGroupChatEvent.mock.calls.map(
        (call) => (call as any)[0].categoryAdminsOnly
      );
    return { publish, publishReticulumGroupChatEvent, marks };
  };

  it("seal a category's settings for its audience", async () => {
    const made = settingsPublish();
    await made.publish('category_update', { categoryId: 'cat-adm', name: 'A' });
    await made.publish('category_create', { categoryId: 'cat-new', name: 'N' });
    await made.publish('category_delete', { categoryId: 'cat-adm' });
    await made.publish('category_update', { categoryId: 'cat-mix', name: 'M' });
    await made.publish('category_update', {
      categoryId: DEFAULT_CATEGORY,
      name: 'D',
    });
    expect(made.marks()).toEqual([true, true, true, false, false]);
  });

  it('take the audience the caller names, and channel events never carry it', async () => {
    const made = settingsPublish();
    await made.publish(
      'category_update',
      { categoryId: 'cat-adm', name: 'A' },
      { categoryAdminsOnly: false }
    );
    await made.publish('channel_update', {
      channelId: 'ch-a1',
      categoryId: 'cat-adm',
      readMode: 'admins',
    });
    expect(made.marks()).toEqual([false, undefined]);
    expect(
      Object.keys((made.publishReticulumGroupChatEvent.mock.calls[1] as any)[0])
    ).not.toContain('categoryAdminsOnly');
  });
});

describe('positions per audience', () => {
  const byCategory = (channels = CHANNELS) =>
    lift('reticulumChannelsByCategory', {
      isAdminsOnlyChannel,
      Map,
      orderByAudience,
      reticulumCategoriesForSelectedGroup: [
        { categoryId: 'cat-adm' },
        { categoryId: 'cat-mix' },
      ],
      reticulumChannelsForSelectedGroup: channels,
      Set,
    }) as Map<string, Array<{ channelId: string }>>;

  it('shows admins each category with both audiences put back together', () => {
    const channels = [
      {
        channelId: 'm0',
        categoryId: 'cat-mix',
        readMode: 'members',
        position: 0,
        name: 'm0',
      },
      {
        channelId: 'A',
        categoryId: 'cat-mix',
        readMode: 'admins',
        position: 1,
        // A name that by position then name alone would come after m1.
        name: 'zeta',
      },
      {
        channelId: 'm1',
        categoryId: 'cat-mix',
        readMode: 'members',
        position: 1,
        name: 'm1',
      },
      {
        channelId: 'm2',
        categoryId: 'cat-mix',
        readMode: 'members',
        position: 2,
        name: 'm2',
      },
    ];
    expect(
      byCategory([...channels].reverse())
        .get('cat-mix')
        ?.map((channel) => channel.channelId)
    ).toEqual(['m0', 'A', 'm1', 'm2']);
  });

  /** ChatGroup's order persistence, by its own code. */
  const persistence = (perAudience: boolean) => {
    const publishReticulumChannelMetadata = vi.fn(async () => undefined);
    const reticulumCategoryIsAdminsOnly = categoryAudience();
    const persistReticulumChannelOrder = lift('persistReticulumChannelOrder', {
      isAdminsOnlyChannel,
      positionsByAudience,
      publishReticulumChannelMetadata,
      reticulumPositionsPerAudience: perAudience,
    });
    const persistReticulumCategoryOrder = lift(
      'persistReticulumCategoryOrder',
      {
        positionsByAudience,
        publishReticulumChannelMetadata,
        reticulumCategoryIsAdminsOnly,
        reticulumPositionsPerAudience: perAudience,
      }
    );
    return {
      publishReticulumChannelMetadata,
      persistReticulumChannelOrder,
      persistReticulumCategoryOrder,
      reticulumCategoryIsAdminsOnly,
      calls: () =>
        publishReticulumChannelMetadata.mock.calls.map((call: any[]) => [
          call[1].channelId ?? call[1].categoryId,
          call[1].position,
          call[2]?.categoryAdminsOnly,
        ]),
    };
  };

  it("numbers members' channels among themselves when admins reorder, in a group that encrypts", async () => {
    const made = persistence(true);
    await made.persistReticulumChannelOrder(
      [
        { channelId: 'A', categoryId: 'c', readMode: 'admins', position: 0 },
        { channelId: 'm0', categoryId: 'c', readMode: 'members', position: 1 },
        { channelId: 'm1', categoryId: 'c', readMode: 'members', position: 2 },
      ],
      'c'
    );
    expect(made.calls()).toEqual([
      ['m0', 0, undefined],
      ['m1', 1, undefined],
    ]);
  });

  it('numbers every channel by its place in a group that does not encrypt, as before', async () => {
    const made = persistence(false);
    await made.persistReticulumChannelOrder(
      [
        { channelId: 'A', categoryId: 'c', readMode: 'admins', position: 0 },
        { channelId: 'm0', categoryId: 'c', readMode: 'members', position: 1 },
      ],
      'c'
    );
    expect(made.calls()).toEqual([]);
  });

  it("numbers members' categories among themselves, each sealed for its audience", async () => {
    const made = persistence(true);
    await made.persistReticulumCategoryOrder([
      { categoryId: 'cat-adm', name: 'Adm', position: 0 },
      { categoryId: 'cat-mix', name: 'Mix', position: 1 },
    ]);
    expect(made.calls()).toEqual([['cat-mix', 0, false]]);
  });

  it('opens a category only admins saw to members before a members channel goes in', async () => {
    const made = persistence(true);
    const categories = [
      { categoryId: 'cat-adm', name: 'Adm', position: 0 },
      { categoryId: 'cat-mix', name: 'Mix', position: 0 },
    ];
    const open = lift('openReticulumCategoryToMembers', {
      persistReticulumCategoryOrder: made.persistReticulumCategoryOrder,
      reticulumCategoriesForSelectedGroup: categories,
      reticulumCategoryIsAdminsOnly: made.reticulumCategoryIsAdminsOnly,
      reticulumPositionsPerAudience: true,
    });
    await open('cat-adm');
    // Sealed anew for members, first among members' categories; the one
    // after it moves down.
    expect(made.calls()).toEqual([
      ['cat-adm', 0, false],
      ['cat-mix', 1, false],
    ]);
    made.publishReticulumChannelMetadata.mockClear();
    await open('cat-mix');
    expect(made.calls()).toEqual([]);
  });

  it('leaves categories alone in a group that does not encrypt', async () => {
    const made = persistence(false);
    const open = lift('openReticulumCategoryToMembers', {
      persistReticulumCategoryOrder: made.persistReticulumCategoryOrder,
      reticulumCategoriesForSelectedGroup: [],
      reticulumCategoryIsAdminsOnly: made.reticulumCategoryIsAdminsOnly,
      reticulumPositionsPerAudience: false,
    });
    await open('cat-adm');
    expect(made.publishReticulumChannelMetadata).not.toHaveBeenCalled();
  });

  /** ChatGroup's "create channel", by its own code. */
  const create = async ({
    readMode,
    categoryId,
    perAudience = true,
  }: {
    readMode: 'members' | 'admins';
    categoryId: string;
    perAudience?: boolean;
  }) => {
    const published: Array<[string, Record<string, unknown>]> = [];
    const opened: string[] = [];
    const channels = byCategory();
    const createChannel = lift('createReticulumChannel', {
      closeCreateReticulumChannelDialog: vi.fn(),
      crypto: { randomUUID: () => 'new' },
      Date,
      DEFAULT_RETICULUM_CHANNEL_ID: 'general',
      isAdminsOnlyChannel,
      isCreatingReticulumChannel: false,
      newReticulumChannelAccessMode: readMode,
      newReticulumChannelCategoryId: categoryId,
      newReticulumChannelExpiryDurationMs: 0,
      newReticulumChannelName: 'New',
      normalizeReticulumDisplayName: (value: string) => value.trim(),
      openReticulumCategoryToMembers: vi.fn(async (id: string) => {
        opened.push(id);
      }),
      positionAtEnd,
      publishReticulumChannelMetadata: vi.fn(
        async (eventType: string, payload: Record<string, unknown>) => {
          published.push([eventType, payload]);
        }
      ),
      RETICULUM_CHANNEL_READ_MODE_ADMINS: 'admins',
      reticulumAdminChannelNeedsAdminKey: false,
      reticulumCategoriesForSelectedGroup: [
        { categoryId: 'cat-adm' },
        { categoryId: 'cat-mix' },
      ],
      reticulumChannelModesFromAccess: (mode: string) => ({
        readMode: mode,
        writeMode: mode,
      }),
      reticulumChannelsByCategory: channels,
      reticulumChannelsForSelectedGroup: CHANNELS,
      reticulumDisplayNameKey: (value: unknown) =>
        String(value ?? '').toLowerCase(),
      reticulumPositionsPerAudience: perAudience,
      setIsCreatingReticulumChannel: vi.fn(),
      setNewReticulumChannelError: vi.fn(),
      setSelectedReticulumChannelId: vi.fn(),
      t: (key: string) => key,
      uid: { rnd: () => 'rnd' },
    });
    await createChannel();
    return { published, opened };
  };

  it("puts a new members channel at the end of members' channels, after opening its category", async () => {
    const made = await create({ readMode: 'members', categoryId: 'cat-mix' });
    expect(made.opened).toEqual(['cat-mix']);
    expect(made.published).toEqual([
      ['channel_create', expect.objectContaining({ position: 1 })],
    ]);
  });

  it("puts a new admins-only channel at the end of the admins' list, and opens nothing", async () => {
    const made = await create({ readMode: 'admins', categoryId: 'cat-mix' });
    expect(made.opened).toEqual([]);
    expect(made.published).toEqual([
      ['channel_create', expect.objectContaining({ position: 2 })],
    ]);
  });

  it('numbers a new channel by its place in a group that does not encrypt', async () => {
    const made = await create({
      readMode: 'members',
      categoryId: 'cat-mix',
      perAudience: false,
    });
    expect(made.published).toEqual([
      ['channel_create', expect.objectContaining({ position: 2 })],
    ]);
  });

  /** ChatGroup's "create category", by its own code. */
  const createCategory = async (
    adminKeyFileExists: boolean,
    perAudience = true
  ) => {
    const published: Array<[string, Record<string, unknown>]> = [];
    const save = lift('saveReticulumCategory', {
      closeReticulumCategoryDialog: vi.fn(),
      crypto: { randomUUID: () => 'new' },
      Date,
      DEFAULT_RETICULUM_CATEGORY_METADATA_ID: DEFAULT_CATEGORY,
      editingReticulumCategory: null,
      normalizeReticulumDisplayName: (value: string) => value,
      positionAtEnd,
      publishReticulumChannelMetadata: vi.fn(
        async (eventType: string, payload: Record<string, unknown>) => {
          published.push([eventType, payload]);
        }
      ),
      reticulumAdminKeyFileExists: adminKeyFileExists,
      reticulumCategoriesForSelectedGroup: [
        { categoryId: 'cat-m0', name: 'M0', position: 0 },
        { categoryId: 'cat-adm', name: 'Adm', position: 1 },
        { categoryId: 'cat-m1', name: 'M1', position: 1 },
      ],
      reticulumCategoryDialogMode: 'create',
      reticulumCategoryIsAdminsOnly: (id: string) => id === 'cat-adm',
      reticulumCategoryName: 'New',
      reticulumDefaultCategoryMetadata: null,
      reticulumDefaultCategoryUi: { categoryId: DEFAULT_CATEGORY, name: '' },
      reticulumDisplayNameKey: (value: unknown) => String(value),
      reticulumPositionsPerAudience: perAudience,
      setReticulumCategoryError: vi.fn(),
      t: (key: string) => key,
      uid: { rnd: () => 'rnd' },
    });
    await save();
    return published;
  };

  it("puts a new category at the end of the admins' list while only admins see it, else of members'", async () => {
    expect(await createCategory(true)).toEqual([
      ['category_create', expect.objectContaining({ position: 3 })],
    ]);
    expect(await createCategory(false)).toEqual([
      ['category_create', expect.objectContaining({ position: 2 })],
    ]);
    expect(await createCategory(false, false)).toEqual([
      ['category_create', expect.objectContaining({ position: 3 })],
    ]);
  });

  it('numbers per audience only where the group encrypts', () => {
    const perAudience = (groupE2eEncrypts: boolean | null) =>
      lift('reticulumPositionsPerAudience', { groupE2eEncrypts });
    expect(perAudience(true)).toBe(true);
    expect(perAudience(false)).toBe(false);
    expect(perAudience(null)).toBe(false);
  });
});

describe('a channel made admins only, on a member’s Hub', () => {
  it('refreshes the channel list as soon as main says the settings changed', async () => {
    let listener: ((payload: unknown) => void) | null = null;
    const refreshReticulumChannels = vi.fn(async () => true);
    const cleanupEffect = effectWith(
      {
        clearTimeout,
        console,
        Number,
        refreshReticulumChannels,
        reticulumChannelMetadataRefreshTimerRef: { current: null },
        reticulumChatEnabled: true,
        selectedGroup: 5,
        setTimeout,
        window: {
          reticulumChat: {
            onSummaryChanged: (callback: (payload: unknown) => void) => {
              listener = callback;
              return () => {
                listener = null;
              };
            },
          },
        },
      },
      'onSummaryChanged',
      'metadataChanged'
    )() as unknown as () => void;
    listener!({ groupId: 5, eventId: 'e-1' });
    listener!({ groupId: 6, metadataChanged: true });
    listener!({ groupId: 5, metadataChanged: true });
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(refreshReticulumChannels).toHaveBeenCalledOnce();
    cleanupEffect();
  });

  it('leaves the list of a member once refreshed, and the selection moves to general', () => {
    const channels = [
      { channelId: 'general', readMode: 'members' },
      { channelId: 'ch-room', readMode: 'admins' },
    ];
    const visible = lift('reticulumChannelsForSelectedGroup', {
      isReticulumChannelAdmin: false,
      RETICULUM_CHANNEL_READ_MODE_ADMINS: 'admins',
      reticulumAllChannelsForSelectedGroup: channels,
    });
    expect(visible.map((channel) => channel.channelId)).toEqual(['general']);
    const setSelectedReticulumChannelId = vi.fn();
    effectWith(
      {
        DEFAULT_RETICULUM_CHANNEL_ID: 'general',
        reticulumChannelsForSelectedGroup: visible,
        reticulumChatEnabled: true,
        selectedReticulumChannelId: 'ch-room',
        setSelectedReticulumChannelId,
      },
      'reticulumChannelsForSelectedGroup.some',
      'setSelectedReticulumChannelId',
      'intermediate state after setReticulumChannels'
    )();
    expect(setSelectedReticulumChannelId).toHaveBeenCalledWith('general');
  });
});

describe('what admins do with channels and categories', () => {
  it('shows admins the categories of both audiences put back together, members theirs as main lists them', () => {
    const categories = [
      { categoryId: 'cat-m1', name: 'M1', position: 1 },
      { categoryId: 'cat-adm', name: 'Adm', position: 1 },
      { categoryId: 'cat-m0', name: 'M0', position: 0 },
      { categoryId: DEFAULT_CATEGORY, name: 'Default', position: 0 },
    ];
    const ordered = (admin: boolean) =>
      lift('reticulumRegularCategoriesForSelectedGroup', {
        DEFAULT_RETICULUM_CATEGORY_METADATA_ID: DEFAULT_CATEGORY,
        isReticulumChannelAdmin: admin,
        orderByAudience,
        reticulumAllCategoriesForSelectedGroup: categories,
        reticulumCategoryIsAdminsOnly: (id: string) => id === 'cat-adm',
      }).map((category: { categoryId: string }) => category.categoryId);
    expect(ordered(true)).toEqual(['cat-m0', 'cat-adm', 'cat-m1']);
    expect(ordered(false)).toEqual(['cat-m1', 'cat-adm', 'cat-m0']);
  });

  /** ChatGroup's channel settings save, by its own code. */
  const saveSettings = async (
    editing: Record<string, unknown>,
    accessMode: string
  ) => {
    const calls: Array<[string, Record<string, unknown>]> = [];
    const order: string[] = [];
    const publishReticulumChannelMetadata = vi.fn(
      async (eventType: string, payload: Record<string, unknown>) => {
        calls.push([eventType, payload]);
        order.push(`${eventType}:${payload.channelId ?? payload.categoryId}`);
      }
    );
    const persistReticulumChannelOrder = lift('persistReticulumChannelOrder', {
      isAdminsOnlyChannel,
      positionsByAudience,
      publishReticulumChannelMetadata,
      reticulumPositionsPerAudience: true,
    });
    // As admins see it: B, m0, A, m1 (B and A by their place in the list).
    const inCategory = [
      {
        channelId: 'B',
        categoryId: 'cat-x',
        readMode: 'admins',
        position: 0,
        name: 'B',
      },
      {
        channelId: 'm0',
        categoryId: 'cat-x',
        readMode: 'members',
        position: 0,
        name: 'm0',
      },
      {
        channelId: 'A',
        categoryId: 'cat-x',
        readMode: 'admins',
        position: 2,
        name: 'A',
      },
      {
        channelId: 'm1',
        categoryId: 'cat-x',
        readMode: 'members',
        position: 1,
        name: 'm1',
      },
    ];
    const save = lift('saveReticulumChannelSettings', {
      closeReticulumChannelSettings: vi.fn(),
      editingReticulumChannel: editing,
      isAdminsOnlyChannel,
      isReticulumSystemChannelId: (id: string) => id === 'general',
      normalizeReticulumDisplayName: (value: string) => value,
      openReticulumCategoryToMembers: vi.fn(async (id: string) => {
        order.push(`open:${id}`);
      }),
      persistReticulumChannelOrder,
      positionsByAudience,
      publishReticulumChannelMetadata,
      RETICULUM_CHANNEL_ACCESS_REGULAR: 'members',
      RETICULUM_CHANNEL_READ_MODE_ADMINS: 'admins',
      reticulumAdminChannelNeedsAdminKey: false,
      reticulumChannelAccessMode: accessMode,
      reticulumChannelExpiryDurationMs: 0,
      reticulumChannelModesFromAccess: (mode: string) => ({
        readMode: mode,
        writeMode: mode,
      }),
      reticulumChannelName: String(editing.name),
      reticulumChannelsByCategory: new Map([['cat-x', inCategory]]),
      reticulumChannelsForSelectedGroup: inCategory,
      reticulumDisplayNameKey: (value: unknown) => String(value),
      reticulumPositionsPerAudience: true,
      setReticulumChannelError: vi.fn(),
      t: (key: string) => key,
    });
    await save();
    return { calls, order };
  };

  it("numbers an admins-only channel opened to members among members' channels, its category opened first", async () => {
    const { calls, order } = await saveSettings(
      {
        channelId: 'A',
        categoryId: 'cat-x',
        readMode: 'admins',
        position: 2,
        name: 'A',
      },
      'members'
    );
    expect(order).toEqual([
      'open:cat-x',
      'channel_update:A',
      'channel_reorder:m1',
    ]);
    expect(calls[0][1]).toMatchObject({ readMode: 'members', position: 1 });
    expect(calls[1][1]).toMatchObject({ channelId: 'm1', position: 2 });
  });

  it('keeps the position of a channel whose readers stay the same', async () => {
    const { calls, order } = await saveSettings(
      {
        channelId: 'm0',
        categoryId: 'cat-x',
        readMode: 'members',
        position: 0,
        name: 'renamed',
      },
      'members'
    );
    expect(order).toEqual(['channel_update:m0']);
    expect(calls[0][1]).toMatchObject({ position: 0 });
  });

  /** ChatGroup's drop of a dragged channel, by its own code. */
  const drop = async (channelId: string, targetCategoryId: string) => {
    const order: string[] = [];
    const channels = [
      {
        channelId: 'ch-m',
        categoryId: 'cat-mix',
        readMode: 'members',
        position: 0,
        name: 'm',
      },
      {
        channelId: 'ch-a',
        categoryId: 'cat-mix',
        readMode: 'admins',
        position: 1,
        name: 'a',
      },
      {
        channelId: 'ch-x',
        categoryId: 'cat-adm',
        readMode: 'admins',
        position: 0,
        name: 'x',
      },
    ];
    const handle = lift('handleReticulumChannelDragEnd', {
      isAdminsOnlyChannel,
      isReticulumChannelAdmin: true,
      moveReticulumItemByInsertion: vi.fn(),
      openReticulumCategoryToMembers: vi.fn(async (id: string) => {
        order.push(`open:${id}`);
      }),
      parseReticulumCategoryDropId: (id: string) =>
        id.startsWith('drop:') ? id.slice(5) : '',
      parseReticulumChannelDragId: (id: string) =>
        id.startsWith('ch-') ? id : '',
      persistReticulumChannelOrder: vi.fn(
        async (_list: unknown, id: string) => {
          order.push(`persist:${id}`);
        }
      ),
      refreshReticulumChannels: vi.fn(async () => true),
      reticulumCategoriesForSelectedGroup: [
        { categoryId: 'cat-mix' },
        { categoryId: 'cat-adm' },
      ],
      reticulumChannelsByCategory: new Map([
        ['', []],
        ['cat-mix', channels.slice(0, 2)],
        ['cat-adm', channels.slice(2)],
      ]),
      reticulumChannelsForSelectedGroup: channels,
      reticulumDragInsertionPosition: () => 'after',
      Set,
      Math,
    });
    await handle({
      active: { id: channelId },
      over: { id: `drop:${targetCategoryId}` },
    });
    return order;
  };

  it('opens a category only admins saw before a members channel is dropped into it', async () => {
    expect(await drop('ch-m', 'cat-adm')).toEqual([
      'open:cat-adm',
      'persist:cat-mix',
      'persist:cat-adm',
    ]);
  });

  it('opens nothing when an admins-only channel is dropped there', async () => {
    expect(await drop('ch-a', 'cat-adm')).toEqual([
      'persist:cat-mix',
      'persist:cat-adm',
    ]);
  });
});
