// A reaction or message on its way through Hub's message queue: ChatGroup's
// own handleReaction, publishReticulumGroupChatEvent and decideGroupSendNow,
// lifted out of the component with the TS AST (as ChatGroup.e2eSend.test.ts
// does), run with the real send policy, scope rules, key registry and
// sealing, and the real MessageQueueProvider.
import { runInNewContext } from 'node:vm';
import { renderHook, waitFor } from '@testing-library/react';
import { createStore } from 'jotai';
import * as React from 'react';
import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import componentSource from './ChatGroup.tsx?raw';
import {
  keyFingerprint,
  parseE2eEnvelope,
} from '../../../electron/src/reticulum-e2e';
import { groupsPropertiesAtom } from '../../atoms/global';
import { groupE2eKeyStatesAtom } from '../../atoms/groupE2eKeys';
import {
  dropGroupSendingKeys,
  setGroupSendingKey,
  subscribeGroupSendingKeys,
} from '../../lib/reticulum/e2eGroupKeys';
import {
  MessageQueueProvider,
  useMessageQueue,
} from '../../messaging/MessageQueueContext';
import type { GroupKeyStateInfo } from '../Group/groupE2eKeyLoader';
import { qortalLandGroupIsPrivate } from '../QortalLand/useQortalLandGroupSend';
import { sentAsNamePayload } from './sentAsName';
import { decideGroupSend } from './groupE2eSendPolicy';
import {
  groupEnvelopeScopeOf,
  groupEventScope,
  isGroupSystemChannel,
} from './groupE2eScope';
import { withDatabaseBusyMessage } from './groupE2eUi';
import {
  buildGroupEventPayload,
  groupEnvelopeExpiry,
  isGroupSendWaitError,
  payloadExpiryDurationMs,
  previewGroupSend,
  resolveGroupSendPlan,
  zeroGroupSendPlan,
} from './groupE2eSend';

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

const evaluate = (node: ts.Node, scope: Record<string, unknown>) =>
  runInNewContext(
    ts.transpileModule(`(${node.getText(source)})`, {
      compilerOptions: { target: ts.ScriptTarget.ES2020 },
    }).outputText,
    scope
  );

/** A useCallback's function (or a plain arrow's), with `scope` as closure. */
const lift = (name: string, scope: Record<string, unknown>) => {
  const initializer = declarationOf(name).initializer as ts.Expression;
  const fn =
    ts.isCallExpression(initializer) &&
    initializer.expression.getText(source) === 'useCallback'
      ? initializer.arguments[0]
      : initializer;
  return evaluate(fn, scope);
};

const ME = 'QmeAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const GROUP = 1224;
const OTHER_GROUP = 1225;
const STREAM = 'a'.repeat(32);
const QUEUE_ID = `${GROUP}:general`;
const GENERAL = { channelId: 'general', readMode: 'members' };
/** Where the test stops a send that would otherwise be tried without end. */
const CAP = 50;

const GROUP_KEY = (() => {
  const bytes = new Uint8Array(32).fill(11);
  bytes[0] = 3;
  return bytes;
})();

const holdGroupKey = (keyNumber: number) =>
  setGroupSendingKey({
    account: ME,
    groupId: GROUP,
    scope: 'g',
    key: {
      keyNumber,
      fingerprint: keyFingerprint(GROUP_KEY),
      key: GROUP_KEY.slice(),
    },
  });

const covered = (over: Partial<GroupKeyStateInfo> = {}): GroupKeyStateInfo => ({
  state: 'covered',
  marked: true,
  keyNumber: 3,
  ...over,
});

const normalizeReticulumChannelName = evaluate(
  declarationOf('normalizeReticulumChannelName').initializer,
  {}
);
const sha256Hex = evaluate(declarationOf('sha256Hex').initializer, {
  crypto: globalThis.crypto,
  TextEncoder,
  Uint8Array,
  Array,
});
const mentionAddressHash = evaluate(
  declarationOf('mentionAddressHash').initializer,
  { sha256Hex }
);

type Setup = {
  sendSwitchOn: boolean;
  isPrivate: boolean | null;
  keyState: { g?: GroupKeyStateInfo; a?: GroupKeyStateInfo } | null;
  /** The group's channel list is reloading (a group switch). */
  readModeUnknown?: boolean;
};

function chatGroup(setup: Setup) {
  const queue = renderHook(() => useMessageQueue(), {
    wrapper: ({ children }) =>
      React.createElement(MessageQueueProvider, null, children),
  });

  // What the chat's ref holds: the selected group's state, as Group passes
  // it. Group's atoms hold every group's.
  const inputs = {
    account: ME,
    groupId: GROUP,
    isPrivate: setup.isPrivate,
    keyState: setup.keyState,
  };
  const store = createStore();
  const decideGroupSendNow = lift('decideGroupSendNow', {
    decideGroupSend,
    groupE2eKeyStatesAtom,
    groupSendInputsRef: { current: inputs },
    groupsPropertiesAtom,
    isHubLocked: () => false,
    jotaiStore: store,
    myAddress: ME,
    qchatE2eGroupSend: setup.sendSwitchOn,
    qortalLandGroupIsPrivate,
    Date,
    String,
  });
  const sent: Record<string, any>[] = [];
  const publishReticulumChatEvent = async (event: Record<string, unknown>) => {
    sent.push(event);
    return { success: true };
  };
  const publish = lift('publishReticulumGroupChatEvent', {
    buildGroupEventPayload,
    console,
    crypto: { randomUUID: () => 'event-uuid-1' },
    Date,
    decideGroupSendNow,
    DEFAULT_RETICULUM_CHANNEL_ID: 'general',
    Error,
    groupEnvelopeExpiry,
    groupEnvelopeScopeOf,
    groupEventScope,
    isGroupSendWaitError,
    isGroupSystemChannel,
    mentionAddressHash,
    myAddress: ME,
    normalizeReticulumChannelName,
    Number,
    payloadExpiryDurationMs,
    previewGroupSend,
    publishReticulumChatEvent,
    resolveGroupSendPlan,
    reticulumAllChannelsForSelectedGroup: [GENERAL],
    reticulumChannelExpiryFor: () => undefined,
    reticulumChatEnabled: true,
    selectedGroup: GROUP,
    selectedReticulumChannelId: 'general',
    sha256Hex,
    subscribeGroupSendingKeys,
    t: (key: string) => key,
    uid: { rnd: () => 'rnd' },
    window: {
      reticulumChat: {
        reserveAuthorSequence: async () => ({
          authorStreamId: STREAM,
          authorSeq: 7,
        }),
        releaseAuthorSequence: async () => true,
      },
      sendMessage: async (_kind: string, fields: Record<string, unknown>) => ({
        authorAddress: ME,
        authorPublicKey: 'public-key',
        signature: `sig:${String(fields.payloadHash).slice(0, 8)}`,
      }),
    },
    withDatabaseBusyMessage,
    zeroGroupSendPlan,
  });

  // Counts the queue's tries of the send. `timerRan` turns true once the
  // event loop gets a turn (a 0 ms timer set by `startTimer`), so the tries
  // made before it are tries the window could do nothing else during.
  const watch = { calls: 0, callsBeforeTimer: 0, timerRan: false };
  const countingPublish = async (args: Record<string, unknown>) => {
    watch.calls += 1;
    if (!watch.timerRan) watch.callsBeforeTimer += 1;
    if (watch.calls > CAP) return { success: true, event: null };
    return publish(args);
  };

  const snacks: Array<{ type: string; message: string }> = [];
  const handleReaction = lift('handleReaction', {
    addToQueue: queue.result.current.addToQueue,
    balance: 10,
    console,
    Date,
    decideGroupSendNow,
    encryptChatMessage: async () => {
      throw new Error('legacy chat path');
    },
    Error,
    getSecretKey: async () => null,
    groupEnvelopeScopeOf,
    groupEventScope,
    isPrivate: setup.isPrivate,
    isSending: false,
    JSON,
    MIN_REQUIRED_QORTS: 4,
    myAddress: ME,
    myName: 'Member',
    Number,
    objectToBase64: async () => 'b64',
    pauseAllQueues: () => undefined,
    previewGroupSend,
    publishReticulumGroupChatEvent: countingPublish,
    RESOURCE_TYPE_NUMBER_GROUP_CHAT_REACTIONS: 3,
    resumeAllQueues: () => undefined,
    reticulumChatEnabled: true,
    reticulumChatQueueId: QUEUE_ID,
    reticulumSelectedChannelReadModeUnknown: setup.readModeUnknown === true,
    selectedGroup: GROUP,
    selectedReticulumChannel: GENERAL,
    selectedReticulumChannelId: 'general',
    sendChatGroup: async () => {
      throw new Error('legacy chat path');
    },
    sentAsNamePayload,
    setInfoSnack: (value: { type: string; message: string }) =>
      snacks.push(value),
    setIsSending: () => undefined,
    setOpenSnack: () => undefined,
    shouldBlockChatForLowBalance: () => false,
    t: (key: string) => key,
    uid: { rnd: () => 'rnd' },
  });

  /** A message still being published holds the queue until `release`. */
  const holdQueue = () => {
    let release: () => void = () => undefined;
    const inFlight = new Promise<void>((resolve) => {
      release = resolve;
    });
    queue.result.current.addToQueue(
      async () => {
        await inFlight;
        return { clearQueueOnSuccess: true };
      },
      { message: { text: 'first', specialId: 'first' } },
      'chat',
      QUEUE_ID
    );
    return () => release();
  };
  const startTimer = () => {
    watch.timerRan = false;
    setTimeout(() => {
      watch.timerRan = true;
    }, 0);
  };
  const queued = () => queue.result.current.queueChats[QUEUE_ID] ?? [];
  return {
    handleReaction,
    holdQueue,
    inputs,
    queued,
    sent,
    snacks,
    startTimer,
    store,
    watch,
  };
}

const plainMessage = {
  signature: 'target-event',
  reticulumChat: true,
  payloadState: 'plain',
  e2eScope: null,
};

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  dropGroupSendingKeys();
  vi.restoreAllMocks();
});

describe('a reaction that has to wait', () => {
  it.each([
    [
      'switch on: the newest key file leaves this member out',
      {
        sendSwitchOn: true,
        isPrivate: true,
        keyState: { g: { state: 'not_covered', marked: false, keyNumber: 3 } },
      },
      'group:chat_e2e.send_wait.not_covered',
    ],
    [
      "switch off: sealed events stored here, and the key list couldn't be checked",
      {
        sendSwitchOn: false,
        isPrivate: true,
        keyState: {
          g: {
            state: 'error',
            errorReason: 'network',
            marked: true,
            envelopeStored: true,
          },
        },
      },
      'group:chat_e2e.send_wait.check_failed',
    ],
  ] as Array<[string, Setup, string]>)(
    '%s: is not queued, and says why',
    async (_label, setup, why) => {
      const chat = chatGroup(setup);
      await chat.handleReaction('👍', plainMessage, true);
      expect(chat.snacks).toEqual([{ type: 'error', message: why }]);
      expect(chat.watch.calls).toBe(0);
      expect(chat.queued()).toEqual([]);
      expect(chat.sent).toHaveLength(0);
    }
  );

  it('to an encrypted message, where the group now sends plain: is not queued, and says why', async () => {
    const chat = chatGroup({
      sendSwitchOn: false,
      isPrivate: false,
      keyState: null,
    });
    await chat.handleReaction(
      '👍',
      { ...plainMessage, payloadState: 'opened', e2eScope: 'g' },
      true
    );
    expect(chat.snacks).toEqual([
      { type: 'error', message: 'group:chat_e2e.seal_failed' },
    ]);
    expect(chat.watch.calls).toBe(0);
    expect(chat.sent).toHaveLength(0);
  });

  it("while the group's channel list reloads (the channel's read mode not known): is not queued, and says why", async () => {
    holdGroupKey(3);
    const chat = chatGroup({
      sendSwitchOn: true,
      isPrivate: true,
      keyState: { g: covered() },
      readModeUnknown: true,
    });
    await chat.handleReaction('👍', plainMessage, true);
    expect(chat.snacks).toEqual([
      { type: 'error', message: 'group:chat_e2e.send_wait.checking' },
    ]);
    expect(chat.watch.calls).toBe(0);
    expect(chat.queued()).toEqual([]);
    expect(chat.sent).toHaveLength(0);
  });

  it('once queued, when its turn comes: is tried three times at most, the window running between tries, and nothing is sent', async () => {
    holdGroupKey(3);
    const chat = chatGroup({
      sendSwitchOn: true,
      isPrivate: true,
      keyState: { g: covered() },
    });
    const release = chat.holdQueue();
    await chat.handleReaction('👍', plainMessage, true);
    expect(chat.snacks).toEqual([]);
    // Before its turn, a newer key file leaves this member out.
    dropGroupSendingKeys();
    chat.inputs.keyState = {
      g: { state: 'not_covered', marked: true, keyNumber: 4 },
    };
    chat.startTimer();
    release();
    await waitFor(
      () =>
        expect(
          chat.queued().find((item) => item.type === 'chat-reaction')?.status
        ).toBe('failed-permanent'),
      { timeout: 5000 }
    );
    expect(chat.watch.callsBeforeTimer).toBe(1);
    expect(chat.watch.calls).toBe(3);
    expect(chat.sent).toHaveLength(0);
  });
});

describe('a reaction made while a newer key is on its way', () => {
  it('is queued, and sealed with that key once it is held', async () => {
    holdGroupKey(3);
    const chat = chatGroup({
      sendSwitchOn: true,
      isPrivate: true,
      keyState: {
        g: covered({
          awaitingKey: { keyNumber: 4, until: Date.now() + 120_000 },
        }),
      },
    });
    await chat.handleReaction('👍', plainMessage, true);
    expect(chat.snacks).toEqual([]);
    await waitFor(() =>
      expect(chat.queued().map((item) => item.type)).toEqual(['chat-reaction'])
    );
    // The seal point waits for the key: nothing goes with key 3.
    await waitFor(() => expect(chat.watch.calls).toBe(1));
    expect(chat.sent).toHaveLength(0);
    holdGroupKey(4);
    await waitFor(() => expect(chat.sent).toHaveLength(1));
    expect(parseE2eEnvelope(chat.sent[0].encryptedPayload)).toMatchObject({
      s: 'g',
      kn: 4,
    });
    expect(chat.watch.calls).toBe(1);
  });
});

describe('a reaction queued before another group is opened', () => {
  it('public group, switch off: goes to its own group, plain, as before', async () => {
    const chat = chatGroup({
      sendSwitchOn: false,
      isPrivate: false,
      keyState: null,
    });
    chat.store.set(groupsPropertiesAtom, {
      [GROUP]: { isOpen: true },
      [OTHER_GROUP]: { isOpen: false },
    });
    const release = chat.holdQueue();
    await chat.handleReaction('👍', plainMessage, true);
    // The user opens another group: the chat's inputs now belong to it.
    chat.inputs.groupId = OTHER_GROUP;
    chat.inputs.isPrivate = true;
    chat.startTimer();
    release();
    await waitFor(() => expect(chat.sent).toHaveLength(1));
    expect(chat.sent[0]).toMatchObject({
      groupId: GROUP,
      eventType: 'reaction_add',
    });
    expect(JSON.parse(chat.sent[0].encryptedPayload)).toMatchObject({
      type: 'reaction',
      content: '👍',
    });
    expect(chat.watch.calls).toBe(1);
  });

  it("private group that encrypts: is sealed with its own group's key", async () => {
    holdGroupKey(3);
    const chat = chatGroup({
      sendSwitchOn: true,
      isPrivate: true,
      keyState: { g: covered() },
    });
    chat.store.set(groupsPropertiesAtom, { [GROUP]: { isOpen: false } });
    chat.store.set(groupE2eKeyStatesAtom, {
      account: ME,
      states: { [GROUP]: { g: covered() } },
    });
    const release = chat.holdQueue();
    await chat.handleReaction('👍', plainMessage, true);
    chat.inputs.groupId = OTHER_GROUP;
    chat.inputs.keyState = null;
    release();
    await waitFor(() => expect(chat.sent).toHaveLength(1));
    expect(chat.sent[0].groupId).toBe(GROUP);
    expect(parseE2eEnvelope(chat.sent[0].encryptedPayload)).toMatchObject({
      s: 'g',
    });
  });
});
