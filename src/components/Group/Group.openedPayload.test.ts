import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import componentSource from './Group.tsx?raw';
import { reticulumVisibleSearchTextFromPayload } from './reticulumSearchText';
import {
  reticulumGroupPayloadText,
  reticulumPayloadState,
} from '../../utils/reticulumOpenedPayload';

// Group's background processor (notifications and the search index for live
// group events), lifted out of the component as
// ChatGroup.blockIsolation.test.ts does with ChatGroup's callbacks.
const source = ts.createSourceFile(
  'Group.tsx',
  componentSource,
  ts.ScriptTarget.Latest,
  true,
  ts.ScriptKind.TSX
);

const processorSource = () => {
  const found: ts.VariableDeclaration[] = [];
  const visit = (node: ts.Node) => {
    if (
      ts.isVariableDeclaration(node) &&
      node.name.getText(source) === 'processReticulumBackgroundEvent'
    ) {
      found.push(node);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  expect(found).toHaveLength(1);
  const initializer = found[0].initializer as ts.CallExpression;
  return ts.transpileModule(`(${initializer.arguments[0].getText(source)})`, {
    compilerOptions: { target: ts.ScriptTarget.ES2020 },
  }).outputText;
};

const SEALED =
  '{"e2e":1,"s":"g","kn":1,"kf":"0123456789abcdef","n":"AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA","c":"AAAAAAAAAAAAAAAAAAAAAA=="}';

const setup = (parentEvent: Record<string, unknown> | null = null) => {
  const reticulumChat = {
    indexSearchText: vi.fn(async () => true),
    replaceMentions: vi.fn(async () => true),
    getMessageWindowAroundEvent: vi.fn(async () =>
      parentEvent ? [parentEvent] : []
    ),
  };
  const executeEvent = vi.fn();
  const recordReticulumMessageNotification = vi.fn();
  const noteProcessedReticulumBackgroundEvent = vi.fn();
  const notifyAll = {
    notifyOnReactions: true,
    notifyOnReplies: true,
  };
  const scope = {
    addWelcomeUnreadEventId: vi.fn(),
    authorNameCache: new Map(),
    authorizedReticulumBroadcastApplies: () => false,
    // Sent as the author's primary name: no other name to confirm.
    confirmedSentAsName: vi.fn(async () => null),
    console,
    executeEvent,
    fetch: vi.fn(async () => ({ json: async () => ({}) })),
    getBaseApiReact: () => 'http://node',
    getEffectiveNotificationSettings: vi.fn(async () => notifyAll),
    getGroupNotificationStore: vi.fn(async () => null),
    getReticulumMentionNameMap: vi.fn(async () => new Map()),
    globalNotifFormRef: { current: { notifyOnWelcomePosts: true } },
    groupsPropertiesRef: { current: { '42': { isOpen: false } } },
    hasProcessedReticulumBackgroundEvent: () => false,
    isScopeMuted: () => false,
    memberGroupsRef: { current: [{ groupId: 42, groupName: 'Devs' }] },
    myAddressRef: { current: 'Qreader' },
    noteProcessedReticulumBackgroundEvent,
    planReticulumNotifications: vi.fn(async () => ({
      message: true,
      mention: false,
      reply: false,
      welcome: false,
    })),
    recordReticulumMentionNotification: vi.fn(),
    recordReticulumMessageNotification,
    removeWelcomeUnreadEventId: vi.fn(),
    resolveReticulumMentionAddressesFromPayload: () => [],
    reticulumBroadcastScopeForEvent: () => null,
    reticulumGroupPayloadText,
    reticulumMentionedAddressesFromPayload: () => [],
    reticulumPayloadState,
    reticulumVisibleSearchTextFromPayload,
    scheduleReticulumChatSummariesRefresh: vi.fn(),
    SENT_AS_NAME_NOTIFY_WAIT_MS: 0,
    unreadWelcomeEventIdsRef: { current: vi.fn() },
    window: { reticulumChat },
  };
  const process = runInNewContext(processorSource(), scope);
  return {
    process,
    reticulumChat,
    executeEvent,
    recordReticulumMessageNotification,
    noteProcessedReticulumBackgroundEvent,
  };
};

const groupEvent = (overrides: Record<string, unknown> = {}) => ({
  eventId: 'event-1',
  groupId: 42,
  channelId: 'general',
  authorAddress: 'Qauthor',
  authorPrimaryName: 'Publisher',
  eventType: 'message',
  timestamp: 100,
  encryptedPayload: JSON.stringify({ messageText: '<p>plain words</p>' }),
  payloadState: 'plain',
  ...overrides,
});

describe('Group background events and end-to-end envelopes', () => {
  it('notifies an opened message with its text and leaves indexing to main', async () => {
    // A plain message is indexed by the renderer as before.
    const plain = setup();
    await plain.process(groupEvent());
    expect(plain.reticulumChat.indexSearchText).toHaveBeenCalledWith(
      'event-1',
      'plain words'
    );
    expect(plain.recordReticulumMessageNotification.mock.calls[0][3]).toBe(
      'plain words'
    );

    const t = setup();
    await t.process(
      groupEvent({
        encryptedPayload: SEALED,
        payloadState: 'opened',
        openedPayload: JSON.stringify({ messageText: '<p>sealed words</p>' }),
      })
    );
    expect(t.recordReticulumMessageNotification.mock.calls[0][3]).toBe(
      'sealed words'
    );
    expect(t.reticulumChat.indexSearchText).not.toHaveBeenCalled();
    expect(t.reticulumChat.replaceMentions).not.toHaveBeenCalled();
  });

  it('does nothing yet with a message waiting for its key', async () => {
    const t = setup();
    await t.process(
      groupEvent({ encryptedPayload: SEALED, payloadState: 'waiting_key' })
    );
    expect(t.recordReticulumMessageNotification).not.toHaveBeenCalled();
    expect(t.reticulumChat.indexSearchText).not.toHaveBeenCalled();
    // Not noted as processed: it is processed when it comes again, opened.
    expect(t.noteProcessedReticulumBackgroundEvent).not.toHaveBeenCalled();
  });

  it("notifies a reaction once it is open, with its parent's opened text", async () => {
    const parent = groupEvent({
      eventId: 'parent-1',
      authorAddress: 'Qreader',
      encryptedPayload: SEALED,
      payloadState: 'waiting_key',
    });
    const reaction = groupEvent({
      eventId: 'reaction-1',
      eventType: 'reaction_add',
      targetEventId: 'parent-1',
      encryptedPayload: SEALED,
    });

    const waiting = setup(parent);
    await waiting.process({ ...reaction, payloadState: 'waiting_key' });
    expect(waiting.executeEvent).not.toHaveBeenCalled();
    expect(
      waiting.noteProcessedReticulumBackgroundEvent
    ).not.toHaveBeenCalled();

    const opened = setup({
      ...parent,
      payloadState: 'opened',
      openedPayload: JSON.stringify({ messageText: '<p>parent words</p>' }),
    });
    await opened.process({
      ...reaction,
      payloadState: 'opened',
      openedPayload: JSON.stringify({ content: '🎉', type: 'reaction' }),
    });
    const [name, detail] = opened.executeEvent.mock.calls[0];
    expect(name).toBe('q-chat-reaction-notification');
    expect(detail).toMatchObject({
      reactionEmoji: '🎉',
      messageText: 'parent words',
    });
  });
});
