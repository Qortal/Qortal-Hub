import { createHash } from 'node:crypto';
import { runInNewContext } from 'node:vm';
import { act, renderHook } from '@testing-library/react';
import { getSchema } from '@tiptap/core';
import { Color } from '@tiptap/extension-color';
import Mention from '@tiptap/extension-mention';
import TextStyle from '@tiptap/extension-text-style';
import StarterKit from '@tiptap/starter-kit';
import * as React from 'react';
import ts from 'typescript';
import { createStore } from 'jotai';
import { afterEach, describe, expect, it, vi } from 'vitest';
import componentSource from './ChatGroup.tsx?raw';
import { groupsPropertiesAtom } from '../../atoms/global';
import { groupE2eKeyStatesAtom } from '../../atoms/groupE2eKeys';
import { qortalLandGroupIsPrivate } from '../QortalLand/useQortalLandGroupSend';
import {
  keyFingerprint,
  parseE2eEnvelope,
} from '../../../electron/src/reticulum-e2e';
import { ReticulumChatE2eKeyStore } from '../../../electron/src/reticulum-chat-e2e-keys';
import { isReticulumChatDatabaseBusyError } from '../../../electron/src/reticulum-chat-shared';
import type { ReticulumChatEvent } from '../../../electron/src/reticulum-chat';
import {
  dropGroupSendingKeys,
  setGroupSendingKey,
  subscribeGroupSendingKeys,
} from '../../lib/reticulum/e2eGroupKeys';
import type { GroupKeyStateInfo } from '../Group/groupE2eKeyLoader';
import { decideGroupSend } from './groupE2eSendPolicy';
import {
  groupEnvelopeScopeOf,
  groupEventScope,
  isGroupSystemChannel,
} from './groupE2eScope';
import { canCreateAdminKey, groupPublishErrorMessage } from './groupE2eUi';
import { buildReticulumEditReference } from './reticulumInitialHistory';
import { buildReticulumMessageExpiryPayload } from './reticulumMessageExpiry';
import {
  buildChatGroupMessageParts,
  buildChatGroupPartPayload,
  fitChatGroupPartsToWire,
  measureChatGroupComposer,
} from './chatGroupMessageParts';
import { attachmentParkingKey } from './composerAttachmentParking';
import { COMPOSER_MESSAGE_SPLIT_NONE } from './composerSizeLine';
import { guardQueuedMessageParts } from './queuedMessageParts';
import { sentAsNameBytes, sentAsNamePayload } from './sentAsName';
import {
  jsonPayloadSize,
  utf8ByteLength,
} from '../../utils/chat/splitLongMessage';
import {
  buildGroupEventPayload,
  groupComposerE2eState,
  groupEnvelopeExpiry,
  groupPayloadSentBytes,
  groupWelcomeMayGo,
  isGroupSendWaitError,
  payloadExpiryDurationMs,
  plainBytesWithin,
  previewGroupSend,
  resolveGroupSendPlan,
  zeroGroupSendPlan,
} from './groupE2eSend';

// ChatGroup's own publish path and its callers, lifted out of the component
// with the TS AST as ChatGroup.blockIsolation.test.ts does, run with the real
// policy, scope rules, key registry and sealing (docs/qchat-encryption.md,
// "Encrypted group messages").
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

/** The function of the useEffect whose body contains `marker`. */
const effectWith = (marker: string, scope: Record<string, unknown>) => {
  const found: ts.CallExpression[] = [];
  const visit = (node: ts.Node) => {
    if (
      ts.isCallExpression(node) &&
      node.expression.getText(source) === 'useEffect' &&
      node.arguments[0]?.getText(source).includes(marker)
    ) {
      found.push(node);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  expect(found).toHaveLength(1);
  return evaluate(found[0].arguments[0], scope);
};

const ME = 'QmeAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const MEMBER = 'QmemberBBBBBBBBBBBBBBBBBBBBBBBBBBB';
const GROUP = 1224;
const STREAM = 'a'.repeat(32);

const keyOf = (fill: number) => {
  const bytes = new Uint8Array(32).fill(fill);
  bytes[0] = 3;
  return bytes;
};
const GROUP_KEY = keyOf(11);
const ADMIN_KEY = keyOf(22);

const holdKey = (scope: 'g' | 'a', keyNumber: number, key: Uint8Array) =>
  setGroupSendingKey({
    account: ME,
    groupId: GROUP,
    scope,
    key: { keyNumber, fingerprint: keyFingerprint(key), key },
  });

const covered = (over: Partial<GroupKeyStateInfo> = {}): GroupKeyStateInfo => ({
  state: 'covered',
  marked: true,
  keyNumber: 3,
  ...over,
});

const sha256 = (text: string) =>
  createHash('sha256').update(text, 'utf8').digest('hex');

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
  keyState?: { g?: GroupKeyStateInfo; a?: GroupKeyStateInfo } | null;
  isPrivate?: boolean | null;
  sendSwitchOn?: boolean;
  locked?: boolean;
  selectedChannelId?: string;
  signer?: string;
  /** This group's loaded channel list ([] while it reloads). */
  channels?: Array<Record<string, unknown>>;
};

const CHANNELS = [
  { channelId: 'general', readMode: 'members', expiryDurationMs: 2592000000 },
  { channelId: 'ch-room', readMode: 'members' },
  { channelId: 'ch-admins', readMode: 'admins', expiryDurationMs: 604800000 },
];

function publisher(setup: Setup = {}) {
  const inputs = {
    account: ME,
    groupId: GROUP,
    isPrivate: setup.isPrivate === undefined ? true : setup.isPrivate,
    keyState: setup.keyState === undefined ? { g: covered() } : setup.keyState,
  };
  // Where Group's atoms hold every group's privacy and key state.
  const store = createStore();
  const decideGroupSendNow = lift('decideGroupSendNow', {
    decideGroupSend,
    groupE2eKeyStatesAtom,
    groupSendInputsRef: { current: inputs },
    groupsPropertiesAtom,
    isHubLocked: () => setup.locked === true,
    jotaiStore: store,
    myAddress: ME,
    qchatE2eGroupSend: setup.sendSwitchOn !== false,
    qortalLandGroupIsPrivate,
    Date,
    String,
  });
  const reserveAuthorSequence = vi.fn(async () => ({
    authorStreamId: STREAM,
    authorSeq: 7,
  }));
  const releaseAuthorSequence = vi.fn(async () => true);
  const sign = vi.fn(
    async (_kind: string, fields: Record<string, unknown>) => ({
      authorAddress: setup.signer ?? ME,
      authorPublicKey: 'public-key',
      signature: `sig:${String(fields.payloadHash).slice(0, 8)}`,
    })
  );
  const publishReticulumChatEvent = vi.fn(async (..._args: unknown[]) => ({
    success: true,
  }));
  const scope: Record<string, unknown> = {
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
    groupPublishErrorMessage,
    isGroupSendWaitError,
    isGroupSystemChannel,
    isReticulumChatDatabaseBusyError,
    mentionAddressHash,
    myAddress: ME,
    normalizeReticulumChannelName,
    Number,
    payloadExpiryDurationMs,
    previewGroupSend,
    publishReticulumChatEvent,
    resolveGroupSendPlan,
    reticulumAllChannelsForSelectedGroup: setup.channels ?? CHANNELS,
    reticulumChannelExpiryFor: (channelId: string) =>
      CHANNELS.find((channel) => channel.channelId === channelId)
        ?.expiryDurationMs,
    reticulumChatEnabled: true,
    selectedGroup: GROUP,
    selectedReticulumChannelId: setup.selectedChannelId ?? 'ch-room',
    sha256Hex,
    subscribeGroupSendingKeys,
    t: (key: string) => key,
    uid: { rnd: () => 'rnd' },
    window: {
      reticulumChat: { reserveAuthorSequence, releaseAuthorSequence },
      sendMessage: sign,
    },
    zeroGroupSendPlan,
  };
  const publish = lift('publishReticulumGroupChatEvent', scope);
  return {
    decideGroupSendNow,
    scope,
    publish,
    publishReticulumChatEvent,
    reserveAuthorSequence,
    releaseAuthorSequence,
    sign,
    inputs,
    store,
  };
}

const sentEvent = (mock: ReturnType<typeof publisher>) =>
  mock.publishReticulumChatEvent.mock.calls[0][0] as Record<string, any>;

const memberStore = (scope: 'g' | 'a' = 'g') => {
  const store = new ReticulumChatE2eKeyStore();
  store.addKeys(MEMBER, {
    group: [
      { groupId: GROUP, scope: 'g', keyNumber: 3, key: GROUP_KEY },
      ...(scope === 'a'
        ? [
            {
              groupId: GROUP,
              scope: 'a' as const,
              keyNumber: 1,
              key: ADMIN_KEY,
            },
          ]
        : []),
    ],
  });
  return store;
};

afterEach(() => {
  dropGroupSendingKeys();
});

describe('ChatGroup seal point', () => {
  it('seals a message main opens, for the channel main signs, without a channelId', async () => {
    holdKey('g', 3, GROUP_KEY);
    const mock = publisher({ selectedChannelId: 'ch-room' });
    const plaintext = JSON.stringify({
      messageText: { type: 'doc' },
      mentionedAddresses: [MEMBER],
      version: 3,
    });
    const result = await mock.publish({
      payload: plaintext,
      eventType: 'message',
      mentionedAddresses: [MEMBER],
      mentionTargets: [{ type: 'here', groupId: GROUP, channelId: 'ch-room' }],
    });
    const event = sentEvent(mock);
    // What main gets is the signed wire event: the envelope and nothing local.
    expect(event).not.toHaveProperty('openedPayload');
    expect(event).not.toHaveProperty('payloadState');
    expect(event.channelId).toBe('ch-room');
    expect(event.encryptedPayload).not.toContain('mentionedAddresses');
    expect(parseE2eEnvelope(event.encryptedPayload)).toMatchObject({
      s: 'g',
      kn: 3,
      kf: keyFingerprint(GROUP_KEY),
      // The sender chose no expiry: the channel's (none) for older Hubs.
      expiresInMs: 0,
    });
    expect(event.payloadHash).toBe(sha256(event.encryptedPayload));
    expect(event.mentionTargets[0]).toMatchObject({
      type: 'here',
      createdAt: event.timestamp,
    });
    // The signer was asked to sign exactly that envelope.
    expect(mock.sign.mock.calls[0][1].encryptedPayload).toBe(
      event.encryptedPayload
    );
    // Main's opener opens it for a member, and checks the mention.
    const store = memberStore();
    const signed = event as unknown as ReticulumChatEvent;
    expect(store.openGroupEvent(MEMBER, signed)).toEqual({
      state: 'opened',
      text: plaintext,
    });
    expect(event.mentionAddressHashes).toEqual([
      store.groupMentionHash(MEMBER, signed, MEMBER),
    ]);
    expect(event.mentionAddressHashes[0]).not.toBe(
      sha256(`reticulum-chat-mention:${MEMBER}`)
    );
    // The sender's own copy carries the opened text, locally only.
    expect(mock.publishReticulumChatEvent.mock.calls[0][1]).toEqual({
      openedPayload: plaintext,
    });
    expect(result.localEvent).toMatchObject({
      openedPayload: plaintext,
      payloadState: 'opened',
      eventId: event.eventId,
    });
    expect(result.scope).toBe('g');
  });

  it("seals for the channel's normalised ID when the caller names one", async () => {
    holdKey('g', 3, GROUP_KEY);
    const mock = publisher({ selectedChannelId: 'general' });
    await mock.publish({
      payload: '{"messageText":"x"}',
      eventType: 'message',
      channelId: ' CH-Room ',
    });
    const event = sentEvent(mock);
    expect(event.channelId).toBe('ch-room');
    expect(
      memberStore().openGroupEvent(
        MEMBER,
        event as unknown as ReticulumChatEvent
      ).state
    ).toBe('opened');
  });

  it("carries the sender's chosen expiry in the clear", async () => {
    holdKey('g', 3, GROUP_KEY);
    const mock = publisher({ selectedChannelId: 'general' });
    await mock.publish({
      payload: JSON.stringify({ messageText: 'x', expiryDurationMs: 86400000 }),
      eventType: 'message',
    });
    expect(parseE2eEnvelope(sentEvent(mock).encryptedPayload)).toMatchObject({
      expiryDurationMs: 86400000,
    });
    expect(
      parseE2eEnvelope(sentEvent(mock).encryptedPayload)?.expiresInMs
    ).toBeUndefined();
    const second = publisher({ selectedChannelId: 'general' });
    await second.publish({
      payload: '{"messageText":"y"}',
      eventType: 'message',
    });
    expect(parseE2eEnvelope(sentEvent(second).encryptedPayload)).toMatchObject({
      expiresInMs: 2592000000,
    });
  });

  it('seals everything in an admins-only channel with the admin key', async () => {
    holdKey('g', 3, GROUP_KEY);
    holdKey('a', 1, ADMIN_KEY);
    const mock = publisher({
      selectedChannelId: 'ch-admins',
      keyState: { g: covered(), a: covered({ keyNumber: 1 }) },
    });
    await mock.publish({
      payload: '{"messageText":"x"}',
      eventType: 'message',
    });
    const event = sentEvent(mock) as unknown as ReticulumChatEvent;
    expect(parseE2eEnvelope(event.encryptedPayload)?.s).toBe('a');
    // A member holding only the group key can't open it; an admin can.
    expect(memberStore('g').openGroupEvent(MEMBER, event).state).not.toBe(
      'opened'
    );
    expect(memberStore('a').openGroupEvent(MEMBER, event).state).toBe('opened');
  });

  it('never falls back to the group key or plain without the admin key', async () => {
    holdKey('g', 3, GROUP_KEY);
    for (const call of [
      { selectedChannelId: 'ch-admins', args: {} },
      { selectedChannelId: 'ch-room', args: { adminsOnly: true } },
      { selectedChannelId: 'ch-room', args: { targetScope: 'a' } },
    ]) {
      const mock = publisher({ selectedChannelId: call.selectedChannelId });
      await expect(
        mock.publish({
          payload: '{"messageText":"x"}',
          eventType: 'message',
          ...call.args,
        })
      ).rejects.toThrow('group:chat_e2e.send_wait.no_admin_key');
      expect(mock.reserveAuthorSequence).not.toHaveBeenCalled();
      expect(mock.sign).not.toHaveBeenCalled();
      expect(mock.publishReticulumChatEvent).not.toHaveBeenCalled();
    }
  });

  it('seals a message marked "Admins only", and what targets one, with the admin key', async () => {
    holdKey('g', 3, GROUP_KEY);
    holdKey('a', 1, ADMIN_KEY);
    const keyState = { g: covered(), a: covered({ keyNumber: 1 }) };
    const marked = publisher({ keyState });
    await marked.publish({
      payload: '{"messageText":"x"}',
      eventType: 'message',
      adminsOnly: true,
    });
    expect(parseE2eEnvelope(sentEvent(marked).encryptedPayload)?.s).toBe('a');
    for (const eventType of [
      'message',
      'edit',
      'delete',
      'reaction_add',
      'reaction_remove',
    ]) {
      const mock = publisher({ keyState });
      await mock.publish({
        payload: '{"message":""}',
        eventType,
        targetEventId: 'target',
        targetScope: 'a',
      });
      expect(parseE2eEnvelope(sentEvent(mock).encryptedPayload)?.s).toBe('a');
    }
  });

  it('seals an admins-only message in a built-in channel, and what targets one, with the admin key', async () => {
    holdKey('g', 3, GROUP_KEY);
    holdKey('a', 1, ADMIN_KEY);
    const keyState = { g: covered(), a: covered({ keyNumber: 1 }) };
    const marked = publisher({ selectedChannelId: 'general', keyState });
    await marked.publish({
      payload: '{"messageText":"admins only text"}',
      eventType: 'message',
      adminsOnly: true,
    });
    const sealed = sentEvent(marked) as unknown as ReticulumChatEvent;
    expect(sealed.channelId).toBe('general');
    expect(parseE2eEnvelope(sealed.encryptedPayload)?.s).toBe('a');
    expect(memberStore('g').openGroupEvent(MEMBER, sealed).state).not.toBe(
      'opened'
    );
    expect(memberStore('a').openGroupEvent(MEMBER, sealed).state).toBe(
      'opened'
    );
    for (const eventType of [
      'message',
      'edit',
      'delete',
      'reaction_add',
      'reaction_remove',
    ]) {
      const mock = publisher({ selectedChannelId: 'qortal-land', keyState });
      await mock.publish({
        payload: '{"message":""}',
        eventType,
        targetEventId: 'target',
        targetScope: 'a',
      });
      const event = sentEvent(mock) as unknown as ReticulumChatEvent;
      expect(event.channelId).toBe('qortal-land');
      expect(parseE2eEnvelope(event.encryptedPayload)?.s).toBe('a');
      expect(memberStore('g').openGroupEvent(MEMBER, event).state).not.toBe(
        'opened'
      );
    }
  });

  it("waits rather than take the group key in a channel whose read mode isn't loaded", async () => {
    holdKey('g', 3, GROUP_KEY);
    holdKey('a', 1, ADMIN_KEY);
    const keyState = { g: covered(), a: covered({ keyNumber: 1 }) };
    // A group switch and back: this group's list is reloading, the admins-only
    // channel still selected.
    for (const eventType of [
      'message',
      'reaction_add',
      'delete',
      'channel_archive',
    ]) {
      const mock = publisher({
        selectedChannelId: 'ch-admins',
        keyState,
        channels: [],
      });
      await expect(
        mock.publish({
          payload: '{"messageText":"x"}',
          eventType,
          targetEventId: eventType === 'message' ? undefined : 'target',
        })
      ).rejects.toThrow('group:chat_e2e.send_wait.checking');
      expect(mock.reserveAuthorSequence).not.toHaveBeenCalled();
      expect(mock.sign).not.toHaveBeenCalled();
      expect(mock.publishReticulumChatEvent).not.toHaveBeenCalled();
    }
    // What names its own readers, the built-in channels, an admins-only
    // target and a group that doesn't encrypt go as before.
    const created = publisher({ keyState, channels: [] });
    await created.publish({
      payload: '{"channelId":"ch-new","readMode":"admins"}',
      eventType: 'channel_create',
      channelId: 'ch-new',
      nextReadMode: 'admins',
    });
    expect(parseE2eEnvelope(sentEvent(created).encryptedPayload)?.s).toBe('a');
    const general = publisher({
      selectedChannelId: 'general',
      keyState,
      channels: [],
    });
    await general.publish({
      payload: '{"messageText":"x"}',
      eventType: 'message',
    });
    expect(parseE2eEnvelope(sentEvent(general).encryptedPayload)?.s).toBe('g');
    const reply = publisher({
      selectedChannelId: 'ch-admins',
      keyState,
      channels: [],
    });
    await reply.publish({
      payload: '{"messageText":"x"}',
      eventType: 'message',
      replyToEventId: 'target',
      targetScope: 'a',
    });
    expect(parseE2eEnvelope(sentEvent(reply).encryptedPayload)?.s).toBe('a');
    const open = publisher({
      selectedChannelId: 'ch-admins',
      isPrivate: false,
      channels: [],
    });
    await open.publish({
      payload: '{"messageText":"x"}',
      eventType: 'message',
    });
    expect(sentEvent(open).encryptedPayload).toBe('{"messageText":"x"}');
  });

  it('never sends plain once the group encrypts', async () => {
    const cases: Array<[Setup, string]> = [
      [{ keyState: { g: covered({ state: 'loading' }) } }, 'checking'],
      [
        {
          keyState: {
            g: covered({ state: 'error', errorReason: 'network' }),
          },
        },
        'check_failed',
      ],
      [
        {
          keyState: { g: covered({ state: 'error', errorReason: 'no_file' }) },
        },
        'no_file',
      ],
      [
        { keyState: { g: covered({ state: 'not_covered', keyNumber: 5 }) } },
        'not_covered',
      ],
      [{ isPrivate: null }, 'privacy_unknown'],
      [{ locked: true }, 'locked'],
    ];
    for (const [setup, reason] of cases) {
      holdKey('g', 3, GROUP_KEY);
      const mock = publisher(setup);
      await expect(
        mock.publish({ payload: '{"messageText":"x"}', eventType: 'message' })
      ).rejects.toThrow(`group:chat_e2e.send_wait.${reason}`);
      expect(mock.reserveAuthorSequence).not.toHaveBeenCalled();
      expect(mock.sign).not.toHaveBeenCalled();
      expect(mock.publishReticulumChatEvent).not.toHaveBeenCalled();
    }
  });

  // Every kind of event the seal point takes: messages, edits, replies and
  // thread replies, reactions, deletes, channel and category settings.
  const everyEvent = [
    { payload: '{"messageText":"x"}', eventType: 'message' },
    {
      payload: '{"messageText":"x"}',
      eventType: 'message',
      replyToEventId: 'target',
      targetScope: 'g',
    },
    {
      payload: '{"messageText":"y"}',
      eventType: 'edit',
      targetEventId: 'target',
      targetScope: 'g',
    },
    {
      payload: '{"emoji":"x"}',
      eventType: 'reaction_add',
      targetEventId: 'target',
      targetScope: 'g',
    },
    {
      payload: '{"type":"delete","targetEventId":"target"}',
      eventType: 'delete',
      targetEventId: 'target',
      targetScope: 'g',
    },
    {
      payload: '{"channelId":"ch-room","name":"Room","readMode":"members"}',
      eventType: 'channel_update',
      channelId: 'ch-room',
      nextReadMode: 'members',
    },
    {
      payload: '{"channelId":"ch-room","position":2}',
      eventType: 'channel_reorder',
      channelId: 'ch-room',
    },
    {
      payload: '{"categoryId":"cat-1","name":"C"}',
      eventType: 'category_update',
    },
  ] as const;

  it('waits for a member the newest key file leaves out in a group this PC has not recorded, with the switch on, for every event', async () => {
    const leftOut = {
      g: covered({
        state: 'not_covered',
        marked: false,
        envelopeStored: false,
        keyNumber: 2,
      }),
    };
    for (const args of everyEvent) {
      holdKey('g', 2, GROUP_KEY);
      const mock = publisher({ keyState: leftOut });
      await expect(mock.publish({ ...args })).rejects.toThrow(
        'group:chat_e2e.send_wait.not_covered'
      );
      expect(mock.reserveAuthorSequence).not.toHaveBeenCalled();
      expect(mock.sign).not.toHaveBeenCalled();
      expect(mock.publishReticulumChatEvent).not.toHaveBeenCalled();
    }
    // With the switch off nothing changes: plain, as before encryption.
    const off = publisher({ keyState: leftOut, sendSwitchOn: false });
    await off.publish({ payload: '{"messageText":"x"}', eventType: 'message' });
    expect(sentEvent(off).encryptedPayload).toBe('{"messageText":"x"}');
  });

  // Admins-only events of every kind: in an admins-only channel, with the
  // "Admins only" mark, aimed at an admins-only message, and a channel's
  // settings for its admins-only readers.
  const adminsOnlyEvents = [
    {
      selectedChannelId: 'ch-admins',
      args: { payload: '{"messageText":"x"}', eventType: 'message' },
    },
    {
      selectedChannelId: 'ch-room',
      args: {
        payload: '{"messageText":"x"}',
        eventType: 'message',
        adminsOnly: true,
      },
    },
    {
      selectedChannelId: 'ch-admins',
      args: {
        payload: '{"emoji":"x"}',
        eventType: 'reaction_add',
        targetEventId: 'target',
        targetScope: 'a',
      },
    },
    {
      selectedChannelId: 'ch-admins',
      args: {
        payload: '{"type":"delete","targetEventId":"target"}',
        eventType: 'delete',
        targetEventId: 'target',
        targetScope: 'a',
      },
    },
    {
      selectedChannelId: 'ch-room',
      args: {
        payload:
          '{"channelId":"ch-room","name":"Room","readMode":"admins","writeMode":"admins"}',
        eventType: 'channel_update',
        channelId: 'ch-room',
        nextReadMode: 'admins',
      },
    },
  ] as const;

  it("never seals an admins-only event where it can't be told whether the group encrypts: it waits for the group key", async () => {
    const leftOut = covered({
      state: 'not_covered',
      marked: false,
      envelopeStored: false,
      keyNumber: 2,
    });
    const adminKeyList = covered({ keyNumber: 1, marked: false });
    const cases: Array<[Setup, string]> = [
      // switch on, recorded nowhere
      [{ keyState: { g: leftOut, a: adminKeyList } }, 'not_covered'],
      // switch off, the record not read yet, or its flag unknown
      [
        {
          sendSwitchOn: false,
          keyState: {
            g: { ...leftOut, marked: null, envelopeStored: null },
            a: adminKeyList,
          },
        },
        'check_failed',
      ],
      [
        {
          sendSwitchOn: false,
          keyState: {
            g: { ...leftOut, marked: true, envelopeStored: null },
            a: { ...adminKeyList, marked: true },
          },
        },
        'check_failed',
      ],
    ];
    for (const [setup, reason] of cases) {
      for (const { selectedChannelId, args } of adminsOnlyEvents) {
        holdKey('g', 2, GROUP_KEY);
        holdKey('a', 1, ADMIN_KEY);
        const mock = publisher({ ...setup, selectedChannelId });
        await expect(mock.publish({ ...args })).rejects.toThrow(
          `group:chat_e2e.send_wait.${reason}`
        );
        expect(mock.reserveAuthorSequence).not.toHaveBeenCalled();
        expect(mock.sign).not.toHaveBeenCalled();
        expect(mock.publishReticulumChatEvent).not.toHaveBeenCalled();
      }
    }
    // An admin the old file covers, in the same group, sends in the
    // admins-only channel plain, as on develop: nothing switches it on.
    holdKey('g', 2, GROUP_KEY);
    holdKey('a', 1, ADMIN_KEY);
    const coveredAdmin = publisher({
      selectedChannelId: 'ch-admins',
      keyState: {
        g: covered({ keyNumber: 2, marked: false, envelopeStored: false }),
        a: adminKeyList,
      },
    });
    await coveredAdmin.publish({
      payload: '{"messageText":"x"}',
      eventType: 'message',
    });
    expect(sentEvent(coveredAdmin).encryptedPayload).toBe(
      '{"messageText":"x"}'
    );
  });

  it('waits for a new key where the newest came from a former admin, for every event, never with the lower key', async () => {
    const withheld = {
      g: covered({
        keyNumber: 5,
        currentKeyNumber: 3,
        sendingKeyWithheld: 'newest_key_not_current',
      }),
    };
    for (const sendSwitchOn of [true, false]) {
      for (const args of everyEvent) {
        // The lower current key is held: it never seals.
        holdKey('g', 3, GROUP_KEY);
        const keyState = sendSwitchOn
          ? withheld
          : { g: { ...withheld.g, envelopeStored: true } };
        const mock = publisher({ keyState, sendSwitchOn });
        await expect(mock.publish({ ...args })).rejects.toThrow(
          'group:chat_e2e.send_wait.newest_key_not_current'
        );
        expect(mock.reserveAuthorSequence).not.toHaveBeenCalled();
        expect(mock.sign).not.toHaveBeenCalled();
        expect(mock.publishReticulumChatEvent).not.toHaveBeenCalled();
      }
    }
  });

  it('waits when the newest file misses this account, even with a key held', async () => {
    holdKey('g', 5, GROUP_KEY);
    const mock = publisher({
      keyState: { g: covered({ state: 'not_covered', keyNumber: 5 }) },
    });
    await expect(
      mock.publish({ payload: '{"messageText":"x"}', eventType: 'message' })
    ).rejects.toThrow('group:chat_e2e.send_wait.not_covered');
    expect(mock.reserveAuthorSequence).not.toHaveBeenCalled();
    expect(mock.sign).not.toHaveBeenCalled();
    expect(mock.publishReticulumChatEvent).not.toHaveBeenCalled();
  });

  it("seals there only with the list's current key, by number and fingerprint", async () => {
    holdKey('g', 5, GROUP_KEY);
    const mock = publisher({
      keyState: {
        g: covered({
          state: 'not_covered',
          keyNumber: 5,
          currentKeyNumber: 5,
          currentFingerprint: keyFingerprint(GROUP_KEY),
        }),
      },
    });
    await mock.publish({
      payload: '{"messageText":"x"}',
      eventType: 'message',
    });
    expect(parseE2eEnvelope(sentEvent(mock).encryptedPayload)).toMatchObject({
      s: 'g',
      kn: 5,
      kf: keyFingerprint(GROUP_KEY),
    });
  });

  it('waits for a newer key named in a notice, then seals with it', async () => {
    holdKey('g', 3, GROUP_KEY);
    const mock = publisher({
      keyState: {
        g: covered({
          awaitingKey: { keyNumber: 4, until: Date.now() + 120_000 },
        }),
      },
    });
    let settled = false;
    const sending = mock
      .publish({ payload: '{"messageText":"x"}', eventType: 'message' })
      .finally(() => {
        settled = true;
      });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(settled).toBe(false);
    expect(mock.reserveAuthorSequence).not.toHaveBeenCalled();
    const newer = keyOf(44);
    holdKey('g', 4, newer);
    await sending;
    expect(parseE2eEnvelope(sentEvent(mock).encryptedPayload)).toMatchObject({
      kn: 4,
      kf: keyFingerprint(newer),
    });
  });

  it.each([
    [
      'an admins-only message',
      true,
      'group:chat_e2e.send_wait.awaiting_admin_key',
    ],
    ['a message', false, 'group:chat_e2e.send_wait.awaiting_key'],
  ])(
    "says which newer key didn't arrive in time for %s",
    async (_label, adminsOnly, text) => {
      holdKey('g', 3, GROUP_KEY);
      holdKey('a', 1, ADMIN_KEY);
      const until = Date.now() + 120_000;
      const mock = publisher({
        keyState: {
          g: covered({ awaitingKey: { keyNumber: 4, until } }),
          a: covered({ keyNumber: 1, awaitingKey: { keyNumber: 2, until } }),
        },
      });
      // The send's own cap on the wait (130 s), made short.
      const publish = lift('publishReticulumGroupChatEvent', {
        ...mock.scope,
        resolveGroupSendPlan: (
          options: Parameters<typeof resolveGroupSendPlan>[0]
        ) => resolveGroupSendPlan({ ...options, maxWaitMs: 30 }),
      });
      await expect(
        publish({
          payload: '{"messageText":"x"}',
          eventType: 'message',
          adminsOnly,
        })
      ).rejects.toThrow(text);
      expect(mock.reserveAuthorSequence).not.toHaveBeenCalled();
    }
  );

  it('says that nothing was sent when another Hub keeps the database busy', async () => {
    const refuse = (message: string) => {
      const mock = publisher({ keyState: { g: covered() } });
      mock.reserveAuthorSequence.mockRejectedValueOnce(
        new Error(
          `Error invoking remote method 'reticulumChat:reserveAuthorSequence': Error: ${message}`
        )
      );
      return mock;
    };
    holdKey('g', 3, GROUP_KEY);
    const payload = '{"messageText":"x"}';
    const busy = refuse('database_busy');
    await expect(
      busy.publish({ payload, eventType: 'message' })
    ).rejects.toThrow(/^core:message\.error\.chat_database_busy$/);
    expect(busy.publishReticulumChatEvent).not.toHaveBeenCalled();
    // Anything else keeps its own words.
    const closed = refuse('Reticulum chat manager is closed');
    await expect(
      closed.publish({ payload, eventType: 'message' })
    ).rejects.toThrow('Reticulum chat manager is closed');
  });

  it('stays plain in a group that does not encrypt, as today', async () => {
    const setups: Setup[] = [
      { isPrivate: false },
      { keyState: { g: covered({ state: 'no_key', marked: false }) } },
      { sendSwitchOn: false, keyState: { g: covered({ marked: false }) } },
    ];
    for (const setup of setups) {
      holdKey('g', 3, GROUP_KEY);
      const mock = publisher(setup);
      const plaintext = '{"messageText":"hello"}';
      await mock.publish({
        payload: plaintext,
        eventType: 'message',
        mentionedAddresses: [MEMBER],
      });
      const event = sentEvent(mock);
      expect(event.encryptedPayload).toBe(plaintext);
      expect(event.payloadHash).toBe(sha256(plaintext));
      expect(event.mentionAddressHashes).toEqual([
        sha256(`reticulum-chat-mention:${MEMBER}`),
      ]);
      expect(mock.publishReticulumChatEvent.mock.calls[0][1]).toBeUndefined();
    }
  });

  it('never sends an admins-only message, or a change to an encrypted one, plain', async () => {
    for (const args of [
      { adminsOnly: true },
      { targetScope: 'g', eventType: 'edit', targetEventId: 'target' },
      { targetScope: 'a', eventType: 'reaction_add', targetEventId: 'target' },
    ]) {
      const mock = publisher({ isPrivate: false });
      await expect(
        mock.publish({
          payload: '{"messageText":"x"}',
          eventType: 'message',
          ...args,
        })
      ).rejects.toThrow('group:chat_e2e.seal_failed');
      expect(mock.sign).not.toHaveBeenCalled();
      expect(mock.publishReticulumChatEvent).not.toHaveBeenCalled();
    }
  });

  it('zeroes the key copy it sealed with', async () => {
    holdKey('g', 3, GROUP_KEY);
    const mock = publisher();
    const real = mock.decideGroupSendNow;
    const handed: Uint8Array[] = [];
    const publish = lift('publishReticulumGroupChatEvent', {
      ...mock.scope,
      decideGroupSendNow: (groupId: number, scope: 'g' | 'a') => {
        const decision = real(groupId, scope);
        if (decision.mode === 'seal') handed.push(decision.key.key);
        return decision;
      },
    });
    await publish({ payload: '{"messageText":"x"}', eventType: 'message' });
    expect(handed).toHaveLength(1);
    expect(handed[0].every((byte) => byte === 0)).toBe(true);
  });

  it("decides with the state of the event's own group, also once another group is open, and only for its account", () => {
    holdKey('g', 3, GROUP_KEY);
    const mock = publisher();
    expect(previewGroupSend(mock.decideGroupSendNow(GROUP, 'g')).mode).toBe(
      'seal'
    );
    // The chat moved to another group while a send was queued or waited:
    // the event's group decides with its own state, read where Group reads
    // the selected group's.
    mock.inputs.groupId = GROUP + 1;
    expect(mock.decideGroupSendNow(GROUP, 'g')).toEqual({
      mode: 'wait',
      reason: 'privacy_unknown',
    });
    mock.store.set(groupsPropertiesAtom, { [GROUP]: { isOpen: false } });
    expect(mock.decideGroupSendNow(GROUP, 'g')).toEqual({
      mode: 'wait',
      reason: 'checking',
    });
    mock.store.set(groupE2eKeyStatesAtom, {
      account: ME,
      states: { [GROUP]: { g: covered() } },
    });
    expect(previewGroupSend(mock.decideGroupSendNow(GROUP, 'g'))).toEqual({
      mode: 'seal',
      scope: 'g',
      keyNumber: 3,
    });
    // Another account's key states are never taken.
    mock.store.set(groupE2eKeyStatesAtom, {
      account: MEMBER,
      states: { [GROUP]: { g: covered() } },
    });
    expect(mock.decideGroupSendNow(GROUP, 'g')).toEqual({
      mode: 'wait',
      reason: 'checking',
    });
    // A public group sends plain, as before.
    mock.store.set(groupsPropertiesAtom, { [GROUP]: { isOpen: true } });
    expect(mock.decideGroupSendNow(GROUP, 'g')).toEqual({ mode: 'plain' });
    // The chat moved to another account: nothing to decide with.
    mock.inputs.groupId = GROUP;
    mock.inputs.account = MEMBER;
    expect(mock.decideGroupSendNow(GROUP, 'g')).toEqual({
      mode: 'wait',
      reason: 'checking',
    });
  });

  it('stops, and releases the sequence, when another account signed', async () => {
    holdKey('g', 3, GROUP_KEY);
    const mock = publisher({ signer: MEMBER });
    await expect(
      mock.publish({ payload: '{"messageText":"x"}', eventType: 'message' })
    ).rejects.toThrow('reticulum:chat_group.author_mismatch');
    expect(mock.publishReticulumChatEvent).not.toHaveBeenCalled();
    expect(mock.releaseAuthorSequence).toHaveBeenCalledWith(
      GROUP,
      ME,
      STREAM,
      7
    );
  });

  it('seals channel settings for their new readers, categories with the group key', async () => {
    holdKey('g', 3, GROUP_KEY);
    holdKey('a', 1, ADMIN_KEY);
    const keyState = { g: covered(), a: covered({ keyNumber: 1 }) };
    const made = publisher({ keyState });
    const settings = {
      channelId: 'ch-room',
      name: 'Room',
      readMode: 'admins',
      writeMode: 'admins',
      expiryDurationMs: 0,
    };
    await made.publish({
      payload: JSON.stringify(settings),
      eventType: 'channel_update',
      channelId: 'ch-room',
      nextReadMode: 'admins',
    });
    expect(parseE2eEnvelope(sentEvent(made).encryptedPayload)).toMatchObject({
      s: 'a',
      expiryDurationMs: 0,
    });
    const opened = publisher({ keyState });
    await opened.publish({
      payload: JSON.stringify({ ...settings, readMode: 'members' }),
      eventType: 'channel_update',
      channelId: 'ch-admins',
      nextReadMode: 'members',
    });
    expect(parseE2eEnvelope(sentEvent(opened).encryptedPayload)?.s).toBe('g');
    const reorder = publisher({ keyState });
    await reorder.publish({
      payload: '{"channelId":"ch-admins","position":2}',
      eventType: 'channel_reorder',
      channelId: 'ch-admins',
    });
    expect(parseE2eEnvelope(sentEvent(reorder).encryptedPayload)).toEqual(
      expect.objectContaining({ s: 'a' })
    );
    expect(
      parseE2eEnvelope(sentEvent(reorder).encryptedPayload)?.expiryDurationMs
    ).toBeUndefined();
    const category = publisher({ keyState });
    await category.publish({
      payload: '{"categoryId":"cat-1","name":"C"}',
      eventType: 'category_update',
    });
    expect(parseE2eEnvelope(sentEvent(category).encryptedPayload)?.s).toBe('g');
  });

  it('seals a category only admins see with the admin key', async () => {
    holdKey('g', 3, GROUP_KEY);
    holdKey('a', 1, ADMIN_KEY);
    const keyState = { g: covered(), a: covered({ keyNumber: 1 }) };
    for (const eventType of [
      'category_create',
      'category_update',
      'category_delete',
    ] as const) {
      const made = publisher({ keyState });
      await made.publish({
        payload: '{"categoryId":"cat-adm","name":"Admin room"}',
        eventType,
        categoryAdminsOnly: true,
      });
      expect(parseE2eEnvelope(sentEvent(made).encryptedPayload)?.s).toBe('a');
    }
    // Never with the group key in its place: it waits for the admin key.
    const noAdminKey = publisher({ keyState: { g: covered() } });
    await expect(
      noAdminKey.publish({
        payload: '{"categoryId":"cat-adm","name":"Admin room"}',
        eventType: 'category_update',
        categoryAdminsOnly: true,
      })
    ).rejects.toThrow();
    expect(noAdminKey.publishReticulumChatEvent).not.toHaveBeenCalled();
  });

  it('says only that the channel is no longer available when main refuses a send there because it is admins only', async () => {
    holdKey('g', 3, GROUP_KEY);
    const made = publisher();
    made.publishReticulumChatEvent.mockResolvedValueOnce({
      success: false,
      error: 'channel_admins_only',
    } as never);
    await expect(
      made.publish({ payload: 'hello', eventType: 'message' })
    ).rejects.toThrow(/^group:chat_e2e\.channel_unavailable$/);
    expect(made.releaseAuthorSequence).toHaveBeenCalledOnce();
    const other = publisher();
    other.publishReticulumChatEvent.mockResolvedValueOnce({
      success: false,
      error: 'Cannot publish: offline',
    } as never);
    await expect(
      other.publish({ payload: 'hello', eventType: 'message' })
    ).rejects.toThrow('Cannot publish: offline');
    const silent = publisher();
    silent.publishReticulumChatEvent.mockResolvedValueOnce({
      success: false,
    } as never);
    await expect(
      silent.publish({ payload: 'hello', eventType: 'message' })
    ).rejects.toThrow('reticulum:chat_group.publish_failed');
  });
});

describe('ChatGroup callers hand plaintext and the scope to the seal point', () => {
  const publishResult = {
    success: true,
    event: { eventId: 'sent-1', groupId: GROUP, encryptedPayload: 'env' },
    localEvent: {
      eventId: 'sent-1',
      groupId: GROUP,
      encryptedPayload: 'env',
      openedPayload: '{"type":"delete"}',
      payloadState: 'opened',
    },
  };

  it('deletes an admins-only message admins only, and shows its own copy', async () => {
    const publishReticulumGroupChatEvent = vi.fn(
      async (..._args: unknown[]) => publishResult
    );
    const convertReticulumEventToChatItem = vi.fn(
      async (..._args: unknown[]) => ({ id: 'x' })
    );
    const onDelete = lift('onDelete', {
      appliedReticulumEventIdsRef: { current: new Set() },
      applyReticulumChatItem: vi.fn(),
      console,
      convertReticulumEventToChatItem,
      Error,
      groupEnvelopeScopeOf,
      isPrivate: true,
      isSending: false,
      JSON,
      publishReticulumGroupChatEvent,
      reticulumChatEnabled: true,
      setInfoSnack: vi.fn(),
      setIsSending: vi.fn(),
      setOpenSnack: vi.fn(),
      t: (key: string) => key,
      uid: { rnd: () => 'rnd' },
    });
    await onDelete({ reticulumChat: true, signature: 'm-1', e2eScope: 'a' });
    expect(publishReticulumGroupChatEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: 'delete',
        targetEventId: 'm-1',
        targetScope: 'a',
      })
    );
    const call = publishReticulumGroupChatEvent.mock.calls[0][0] as any;
    expect(JSON.parse(call.payload)).toMatchObject({
      type: 'delete',
      targetEventId: 'm-1',
    });
    expect(convertReticulumEventToChatItem).toHaveBeenCalledWith(
      publishResult.localEvent
    );
  });

  it('reacts to an admins-only message admins only', async () => {
    const publishReticulumGroupChatEvent = vi.fn(
      async (..._args: unknown[]) => publishResult
    );
    const addToQueue = vi.fn();
    // Only the admin key is held: the check before queueing asks for it.
    holdKey('a', 1, ADMIN_KEY);
    const { decideGroupSendNow } = publisher({
      keyState: { g: covered(), a: covered({ keyNumber: 1 }) },
    });
    const handleReaction = lift('handleReaction', {
      addToQueue,
      balance: 10,
      console,
      Date,
      decideGroupSendNow,
      Error,
      getSecretKey: vi.fn(),
      groupEnvelopeScopeOf,
      groupEventScope,
      isPrivate: true,
      isSending: false,
      JSON,
      MIN_REQUIRED_QORTS: 0,
      myAddress: ME,
      myName: 'Me',
      objectToBase64: async () => 'b64',
      pauseAllQueues: vi.fn(),
      previewGroupSend,
      publishReticulumGroupChatEvent,
      RESOURCE_TYPE_NUMBER_GROUP_CHAT_REACTIONS: 2,
      resumeAllQueues: vi.fn(),
      reticulumChatEnabled: true,
      reticulumChatQueueId: 'queue',
      reticulumSelectedChannelReadModeUnknown: false,
      selectedGroup: GROUP,
      selectedReticulumChannel: CHANNELS[1],
      selectedReticulumChannelId: 'ch-room',
      sentAsNamePayload,
      setInfoSnack: vi.fn(),
      setIsSending: vi.fn(),
      setOpenSnack: vi.fn(),
      shouldBlockChatForLowBalance: () => false,
      t: (key: string) => key,
      uid: { rnd: () => 'rnd' },
    });
    await handleReaction('👍', { signature: 'm-2', e2eScope: 'a' }, true);
    const send = addToQueue.mock.calls[0][0];
    await send();
    expect(publishReticulumGroupChatEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: 'reaction_add',
        targetEventId: 'm-2',
        targetScope: 'a',
      })
    );
    const call = publishReticulumGroupChatEvent.mock.calls[0][0] as any;
    expect(JSON.parse(call.payload)).toMatchObject({
      type: 'reaction',
      content: '👍',
    });
  });

  it('hands main only the event ID of a settings change, sealed for its readers', async () => {
    const publishReticulumGroupChatEvent = vi.fn(
      async (..._args: unknown[]) => publishResult
    );
    const applyChannelMetadata = vi.fn(async (..._args: unknown[]) => ({
      success: true,
    }));
    const publishMetadata = lift('publishReticulumChannelMetadata', {
      DEFAULT_RETICULUM_CHANNEL_ID: 'general',
      isReticulumChannelAdmin: true,
      JSON,
      publishReticulumGroupChatEvent,
      refreshReticulumChannels: vi.fn(async () => true),
      reticulumChatEnabled: true,
      setInfoSnack: vi.fn(),
      setOpenSnack: vi.fn(),
      t: (key: string) => key,
      window: { reticulumChat: { applyChannelMetadata } },
    });
    const settings = { channelId: 'ch-room', readMode: 'admins', name: 'R' };
    await publishMetadata('channel_update', settings, { refresh: false });
    expect(publishReticulumGroupChatEvent).toHaveBeenCalledWith({
      payload: JSON.stringify(settings),
      eventType: 'channel_update',
      channelId: 'ch-room',
      nextReadMode: 'admins',
    });
    expect(applyChannelMetadata.mock.calls).toEqual([['sent-1']]);
  });

  it('says why a settings change was not made, and stops its caller', async () => {
    const setInfoSnack = vi.fn();
    const publishMetadata = lift('publishReticulumChannelMetadata', {
      DEFAULT_RETICULUM_CHANNEL_ID: 'general',
      isReticulumChannelAdmin: true,
      JSON,
      publishReticulumGroupChatEvent: vi.fn(async () => {
        throw new Error('group:chat_e2e.send_wait.no_admin_key');
      }),
      refreshReticulumChannels: vi.fn(),
      reticulumChatEnabled: true,
      setInfoSnack,
      setOpenSnack: vi.fn(),
      t: (key: string) => key,
      window: { reticulumChat: { applyChannelMetadata: vi.fn() } },
    });
    await expect(
      publishMetadata('channel_create', { channelId: 'ch-x' })
    ).rejects.toThrow('no_admin_key');
    expect(setInfoSnack).toHaveBeenCalledWith({
      type: 'error',
      message: 'group:chat_e2e.send_wait.no_admin_key',
    });
  });
});

describe('the automatic welcome', () => {
  type Joiner = {
    isPrivate: boolean | null;
    keyState: { g?: GroupKeyStateInfo; a?: GroupKeyStateInfo } | null;
    sendSwitchOn: boolean;
  };
  /**
   * The welcome effect, deciding with a stub (`decision`) or, for a joiner's
   * state, with ChatGroup's real decideGroupSendNow and the real policy.
   */
  const welcomeScope = (decision: 'wait' | 'seal' | 'plain' | Joiner) => {
    const publishReticulumGroupChatEvent = vi.fn(
      async (..._args: unknown[]) => ({
        success: true,
      })
    );
    const storage = new Map<string, string>();
    const joinedAt = Date.now() - 60_000;
    const joiner: Joiner =
      typeof decision === 'object'
        ? decision
        : { isPrivate: true, keyState: { g: covered() }, sendSwitchOn: true };
    const groupSendInputsRef = {
      current: {
        account: ME,
        groupId: GROUP,
        isPrivate: joiner.isPrivate,
        keyState: joiner.keyState,
      },
    };
    const decideGroupSendNow =
      typeof decision === 'object'
        ? lift('decideGroupSendNow', {
            decideGroupSend,
            groupSendInputsRef,
            isHubLocked: () => false,
            myAddress: ME,
            qchatE2eGroupSend: joiner.sendSwitchOn,
            Date,
          })
        : () =>
            decision === 'wait'
              ? { mode: 'wait', reason: 'not_covered' }
              : decision === 'seal'
                ? {
                    mode: 'seal',
                    scope: 'g',
                    key: {
                      keyNumber: 3,
                      fingerprint: keyFingerprint(keyOf(9)),
                      key: keyOf(9),
                    },
                  }
                : { mode: 'plain' };
    const scope = {
      cleanupReticulumSelfWelcomeMarkersOnce: vi.fn(),
      console,
      Date,
      decideGroupSendNow,
      DEFAULT_RETICULUM_CHANNEL_ID: 'general',
      deterministicWelcomeTemplateIndex: () => 0,
      Error,
      escapeReticulumMessageHtml: (value: string) => value,
      groupMentionMembers: [{ address: ME, joined: joinedAt, name: 'Me' }],
      groupSendInputsRef,
      groupWelcomeMayGo,
      JSON,
      messages: [],
      myAddress: ME,
      myName: 'Me',
      Number,
      previewGroupSend,
      publishReticulumGroupChatEvent,
      qchatE2eGroupSend: joiner.sendSwitchOn,
      RETICULUM_GROUP_WELCOME_TEMPLATES: [(mention: string) => `hi ${mention}`],
      RETICULUM_SELF_WELCOME_RECENT_JOIN_MS: 24 * 60 * 60 * 1000,
      reticulumChatEnabled: true,
      reticulumGroupOwnerName: 'Owner',
      reticulumMemberRolesReadyForSelectedGroup: true,
      reticulumSelfWelcomeStorageKey: () => 'welcome-key',
      reticulumWelcomePublishInFlightRef: { current: new Set() },
      selectedGroup: GROUP,
      selectedGroupName: 'Group',
      shortenReticulumAddress: (value: string) => value,
      window: {
        localStorage: {
          getItem: (key: string) => storage.get(key) ?? null,
          setItem: (key: string, value: string) => storage.set(key, value),
        },
        reticulumChat: { getMessageHistory: vi.fn(async () => []) },
      },
    };
    return { scope, publishReticulumGroupChatEvent, storage };
  };

  it('waits while the joiner has no key to seal it with', async () => {
    const { scope, publishReticulumGroupChatEvent, storage } =
      welcomeScope('wait');
    effectWith('reticulumWelcomePublishInFlightRef', scope)();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(publishReticulumGroupChatEvent).not.toHaveBeenCalled();
    // Not marked as done: it goes once the key arrives.
    expect(storage.size).toBe(0);
  });

  it('goes once the key is held, naming the joiner by a keyed target', async () => {
    const { scope, publishReticulumGroupChatEvent, storage } =
      welcomeScope('seal');
    effectWith('reticulumWelcomePublishInFlightRef', scope)();
    await vi.waitFor(() =>
      expect(publishReticulumGroupChatEvent).toHaveBeenCalledTimes(1)
    );
    const call = publishReticulumGroupChatEvent.mock.calls[0][0] as any;
    expect(call).toMatchObject({
      channelId: 'general',
      eventType: 'message',
      mentionedAddresses: [ME],
      mentionTargets: [{ type: 'user', address: ME }],
    });
    // The payload names the targets the publisher hashed.
    const payload = JSON.parse(
      call.payload({ mentionTargets: [{ type: 'user', addressHash: 'k' }] })
    );
    expect(payload).toMatchObject({
      mentionedAddresses: [ME],
      mentionTargets: [{ type: 'user', addressHash: 'k' }],
      qchatSystem: { type: 'group-welcome', joinedAddress: ME },
    });
    await vi.waitFor(() =>
      expect(storage.get('welcome-key')).toBe('published')
    );
  });

  // The joiner's own state, decided by the real policy: a member the newest
  // key file leaves out, whose Hub hasn't recorded the group (its recipients
  // are readable only to those in the file).
  const notCovered = (over: Partial<GroupKeyStateInfo> = {}) =>
    ({
      state: 'not_covered',
      marked: false,
      envelopeStored: false,
      ...over,
    }) as GroupKeyStateInfo;

  it('waits, never plain, while the newest key file leaves the joiner out', async () => {
    const { scope, publishReticulumGroupChatEvent, storage } = welcomeScope({
      isPrivate: true,
      keyState: { g: notCovered() },
      sendSwitchOn: true,
    });
    // Typed messages wait here too, recorded or not.
    expect(scope.decideGroupSendNow(GROUP, 'g')).toEqual({
      mode: 'wait',
      reason: 'not_covered',
    });
    effectWith('reticulumWelcomePublishInFlightRef', scope)();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(publishReticulumGroupChatEvent).not.toHaveBeenCalled();
    expect(scope.window.reticulumChat.getMessageHistory).not.toHaveBeenCalled();
    expect(storage.size).toBe(0);
  });

  it('goes plain as today where the group does not encrypt and nothing is hidden from the joiner', async () => {
    for (const joiner of [
      // An older key file that covers the joiner, or no key file at all.
      {
        isPrivate: true,
        keyState: { g: covered({ marked: false, envelopeStored: false }) },
        sendSwitchOn: true,
      },
      {
        isPrivate: true,
        keyState: { g: notCovered({ state: 'no_key' }) },
        sendSwitchOn: true,
      },
      // A public group; and with the switch off a group this PC doesn't
      // know to encrypt stays as today.
      { isPrivate: false, keyState: null, sendSwitchOn: true },
      {
        isPrivate: true,
        keyState: { g: notCovered() },
        sendSwitchOn: false,
      },
    ] as Joiner[]) {
      const { scope, publishReticulumGroupChatEvent, storage } =
        welcomeScope(joiner);
      expect(scope.decideGroupSendNow(GROUP, 'g')).toEqual({ mode: 'plain' });
      effectWith('reticulumWelcomePublishInFlightRef', scope)();
      await vi.waitFor(() =>
        expect(publishReticulumGroupChatEvent).toHaveBeenCalledTimes(1)
      );
      await vi.waitFor(() =>
        expect(storage.get('welcome-key')).toBe('published')
      );
    }
  });
});

// The composer's editor schema, as develop's long message tests build it.
const composerSchema = getSchema([
  TextStyle,
  Color.configure({ types: [TextStyle.name, 'listItem'] }),
  StarterKit,
  Mention,
]);

/**
 * ChatGroup's sealed-size helpers (reticulumSentBytes, reticulumPlainBudget),
 * lifted with the composer's preview and expiry in reticulumComposerSizingRef.
 */
const sealedSizing = (
  preview: unknown = { mode: 'plain' },
  expiry: unknown = {}
) => {
  const scope: Record<string, unknown> = {
    groupPayloadSentBytes,
    MAX_SIZE_MESSAGE: 4000,
    plainBytesWithin,
    reticulumComposerSizingRef: { current: { preview, expiry } },
  };
  scope.reticulumSentBytes = lift('reticulumSentBytes', scope);
  scope.reticulumPlainBudget = lift('reticulumPlainBudget', scope);
  return {
    reticulumSentBytes: scope.reticulumSentBytes,
    reticulumPlainBudget: scope.reticulumPlainBudget,
  };
};

const composer = (over: Record<string, unknown> = {}) => {
  const addToQueue = vi.fn();
  const publishReticulumGroupChatEvent = vi.fn(async (..._args: unknown[]) => ({
    success: true,
  }));
  const setMessageSizeLimitShakeKey = vi.fn();
  const editor = {
    getHTML: () => `<p>hello <span data-id="${MEMBER}">@m</span></p>`,
    getJSON: () => ({ type: 'doc', content: [] }),
    commands: { setContent: vi.fn() },
    schema: composerSchema,
  };
  const scope: Record<string, unknown> = {
    ...sealedSizing(),
    addToQueue,
    attachmentParkingKey,
    balance: 10,
    buildChatGroupMessageParts,
    buildChatGroupPartPayload,
    buildReticulumMessageExpiryPayload: () => ({}),
    canWriteSelectedReticulumChannel: true,
    chatImagesToSave: [],
    clearEditorContent: vi.fn(),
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
    editorRef: { current: editor },
    Error,
    executeEvent: vi.fn(),
    fitChatGroupPartsToWire,
    giveBackDraftAttachmentsAfterEdit: vi.fn(),
    groupEnvelopeScopeOf,
    guardQueuedMessageParts,
    isCompressingReticulumGif: false,
    isCompressingReticulumImage: false,
    isDeleteImage: false,
    isPrivate: true,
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
    publishReticulumGroupChatEvent,
    releasePendingReticulumFiles: vi.fn(),
    replyMessage: null,
    resetComposerMeasure: vi.fn(),
    resolveMentionedAddresses: () => [MEMBER],
    resolveMentionTargets: () => [],
    resolveReticulumPreferredMessageExpiryDurationMs: () => undefined,
    resumeAllQueues: vi.fn(),
    reticulumAdminsOnlyAvailable: true,
    reticulumAdminsOnlyMessage: false,
    reticulumAttachments: [],
    reticulumChatEnabled: true,
    reticulumChatQueueId: 'queue',
    reticulumComposerSendBlocked: false,
    reticulumMentionSuggestions: [],
    reticulumMessageExpiryDurationMs: undefined,
    selectedGroup: GROUP,
    selectedReticulumChannelExpiryDurationMs: undefined,
    selectedReticulumChannelId: 'ch-room',
    sentAsNameBytes,
    sentAsNamePayload,
    setChatImagesToSave: vi.fn(),
    setFormattingTrayResetKey: vi.fn(),
    setInfoSnack: vi.fn(),
    setIsDeleteImage: vi.fn(),
    setIsSending: vi.fn(),
    setMessageSize: vi.fn(),
    setMessageSizeLimitShakeKey,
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
    ...over,
  };
  return {
    send: lift('sendMessage', scope),
    addToQueue,
    publishReticulumGroupChatEvent,
    setMessageSizeLimitShakeKey,
  };
};

const queuedPublish = async (mock: ReturnType<typeof composer>) => {
  expect(mock.addToQueue).toHaveBeenCalledTimes(1);
  await mock.addToQueue.mock.calls[0][0]();
  return mock.publishReticulumGroupChatEvent.mock.calls[0][0] as any;
};

describe('the composer', () => {
  it('keeps the message while sending waits for the key, never sending it', async () => {
    const mock = composer({ reticulumComposerSendBlocked: true });
    await mock.send();
    expect(mock.addToQueue).not.toHaveBeenCalled();
    expect(mock.publishReticulumGroupChatEvent).not.toHaveBeenCalled();
    expect(mock.setMessageSizeLimitShakeKey).toHaveBeenCalled();
  });

  it('hands the plaintext, its mentioned addresses and the "Admins only" mark', async () => {
    const mock = composer({ reticulumAdminsOnlyMessage: true });
    await mock.send();
    const call = await queuedPublish(mock);
    expect(call).toMatchObject({
      eventType: 'message',
      mentionedAddresses: [MEMBER],
      adminsOnly: true,
      targetScope: null,
    });
    expect(call).not.toHaveProperty('mentionAddressHashes');
    expect(JSON.parse(call.payload)).toMatchObject({
      mentionedAddresses: [MEMBER],
      messageText: { type: 'doc' },
      version: 3,
    });
  });

  it('keeps the "Admins only" mark while the admin key can\'t seal, never sending to everyone', async () => {
    // A newer admin key on its way, Hub locked, keys reloading, or the
    // account no longer an admin: the mark still decides, so the message
    // waits for the admin key or is refused, never sealed for every member.
    for (const over of [
      { reticulumAdminsOnlyAvailable: false },
      { isReticulumChannelAdmin: false },
      { isReticulumChannelAdmin: false, reticulumAdminsOnlyAvailable: false },
    ]) {
      const mock = composer({ reticulumAdminsOnlyMessage: true, ...over });
      await mock.send();
      expect((await queuedPublish(mock)).adminsOnly).toBe(true);
    }
    const unmarked = composer({ reticulumAdminsOnlyMessage: false });
    await unmarked.send();
    expect((await queuedPublish(unmarked)).adminsOnly).toBe(false);
  });

  it("replies and edits in their target's scope", async () => {
    const reply = composer({
      replyMessage: { signature: 'parent', e2eScope: 'a' },
    });
    await reply.send();
    expect(await queuedPublish(reply)).toMatchObject({
      replyToEventId: 'parent',
      targetScope: 'a',
    });
    // An edit keeps its message's scope, whatever the mark says.
    const edit = composer({
      onEditMessage: { signature: 'own', e2eScope: 'g', decryptedData: {} },
      reticulumAdminsOnlyMessage: true,
    });
    await edit.send();
    expect(await queuedPublish(edit)).toMatchObject({
      eventType: 'edit',
      targetEventId: 'own',
      targetScope: 'g',
      adminsOnly: false,
    });
  });
});

describe("the composer's encryption state", () => {
  // ChatGroup's own inputs to groupComposerE2eState, with the real helpers.
  const stateFor = (
    a: GroupKeyStateInfo | undefined,
    reticulumHasRegisteredName: boolean | null = true
  ) =>
    evaluate(declarationOf('reticulumComposerE2e').initializer, {
      canCreateAdminKey,
      groupComposerE2eState,
      groupE2eEncrypts: true,
      groupEnvelopeScopeOf,
      groupKeyState: { g: covered(), ...(a ? { a } : {}) },
      isPrivate: true,
      onEditMessage: null,
      replyMessage: null,
      reticulumAdminsOnlyMessage: false,
      isReticulumChannelAdmin: true,
      qchatE2eGroupSend: true,
      RETICULUM_CHANNEL_READ_MODE_ADMINS: 'admins',
      reticulumAdminScopePreview: { mode: 'wait', reason: 'no_admin_key' },
      reticulumChatEnabled: true,
      reticulumComposerSendPreview: { mode: 'seal', scope: 'g', keyNumber: 3 },
      reticulumGroupKeyPreview: { mode: 'seal', scope: 'g', keyNumber: 3 },
      reticulumHasRegisteredName,
      selectedReticulumChannel: { readMode: 'members' },
    });

  it('offers "Create the admin key" only where no admin key file was found', () => {
    expect(stateFor({ state: 'no_key', marked: true }).canCreateAdminKey).toBe(
      true
    );
    // An admin key exists that leaves this admin out, or the admin list
    // isn't loaded yet: another admin adds them; no new admin key here.
    for (const a of [
      { state: 'not_covered', marked: true, keyNumber: 2 },
      undefined,
    ] as const) {
      expect(stateFor(a as GroupKeyStateInfo | undefined)).toMatchObject({
        canCreateAdminKey: false,
        adminChannelNeedsAdminKey: true,
      });
    }
  });

  it('never offers it to an admin without a registered name (a key is published under one)', () => {
    const noFile = { state: 'no_key', marked: true } as GroupKeyStateInfo;
    expect(stateFor(noFile, false)).toMatchObject({
      canCreateAdminKey: false,
      adminChannelNeedsAdminKey: true,
    });
    // Not known yet: offered, as the group key prompt does.
    expect(stateFor(noFile, null).canCreateAdminKey).toBe(true);
  });
});

describe('the "Not encrypted" mark on chat items', () => {
  const run = (
    groupE2eEncrypts: boolean | null,
    messages: any[],
    chatReferences: Record<string, any> = {}
  ) => {
    let nextMessages = messages;
    let nextReferences = chatReferences;
    const setMessages = vi.fn((update) => {
      nextMessages = update(nextMessages);
    });
    const setChatReferences = vi.fn((update) => {
      nextReferences = update(nextReferences);
    });
    effectWith('item.syntheticReticulumCalendarSystem', {
      chatReferences,
      groupE2eEncrypts,
      messages,
      Object,
      reticulumChatEnabled: true,
      setChatReferences,
      setMessages,
    })();
    return { nextMessages, nextReferences, setMessages, setChatReferences };
  };
  const plain = {
    signature: 'p',
    reticulumChat: true,
    reticulumPayloadState: 'plain',
    isNotEncrypted: false,
  };
  const opened = {
    signature: 'o',
    reticulumChat: true,
    reticulumPayloadState: 'opened',
    isNotEncrypted: false,
  };
  const calendar = {
    signature: 'c',
    reticulumChat: true,
    syntheticReticulumCalendarSystem: true,
    isNotEncrypted: true,
  };

  it('marks plain messages once the group encrypts, never sealed or local ones', () => {
    const { nextMessages, nextReferences } = run(
      true,
      [plain, opened, calendar],
      { p: { edit: { ...plain, signature: 'e' } } }
    );
    expect(nextMessages.map((item) => item.isNotEncrypted)).toEqual([
      true,
      false,
      true,
    ]);
    expect(nextMessages[1]).toBe(opened);
    expect(nextMessages[2]).toBe(calendar);
    expect(nextReferences.p.edit.isNotEncrypted).toBe(true);
  });

  it("marks a plain edit's reference as the chat builds it, and never a sealed one", () => {
    // The references the chat really holds (buildReticulumEditReference),
    // not hand-made ones: the mark shown with an edit follows that edit.
    const plainEdit = buildReticulumEditReference({
      ...plain,
      signature: 'e',
      eventType: 'edit',
      decryptedData: { messageText: 'changed' },
    });
    const sealedEdit = buildReticulumEditReference({
      ...opened,
      signature: 'f',
      eventType: 'edit',
      decryptedData: { messageText: 'changed too' },
    });
    const { nextReferences } = run(true, [plain, opened], {
      p: { edit: plainEdit },
      o: { edit: sealedEdit },
    });
    expect(nextReferences.p.edit.isNotEncrypted).toBe(true);
    expect(nextReferences.o.edit.isNotEncrypted).toBe(false);
  });

  it('drops the mark where the group does not encrypt, and leaves items alone when in step', () => {
    const marked = { ...plain, isNotEncrypted: true };
    const { nextMessages } = run(false, [marked, opened]);
    expect(nextMessages[0].isNotEncrypted).toBe(false);
    const quiet = run(false, [plain, opened]);
    expect(quiet.setMessages).not.toHaveBeenCalled();
    expect(quiet.setChatReferences).not.toHaveBeenCalled();
  });
});

const reply = (over: Record<string, unknown> = {}) => {
  const publishReticulumGroupChatEvent = vi.fn(async (..._args: unknown[]) => ({
    success: true,
  }));
  const setInfoSnack = vi.fn();
  // Answers by the scope it is asked for, as the real one does: the admin
  // key is held (key 1) unless a test says otherwise.
  const asked: string[] = [];
  const groupSendPreviewFor = vi.fn((scope: 'g' | 'a') => {
    asked.push(scope);
    return scope === 'a'
      ? { mode: 'seal', scope: 'a', keyNumber: 1 }
      : { mode: 'seal', scope: 'g', keyNumber: 3 };
  });
  const send = lift('sendReticulumDiscussionReply', {
    buildReticulumMessageExpiryPayload: () => ({}),
    canWriteSelectedReticulumChannel: true,
    Error,
    groupEnvelopeExpiry,
    groupEnvelopeScopeOf,
    groupEventScope,
    groupPayloadSentBytes: (bytes: number, preview: any) =>
      preview?.mode === 'seal' ? bytes * 2 : bytes,
    groupSendPreviewFor,
    isSending: false,
    JSON,
    loadReticulumDiscussion: vi.fn(async () => undefined),
    MAX_SIZE_MESSAGE: 4000,
    myAddress: ME,
    myName: 'Me',
    Promise,
    publishReticulumGroupChatEvent,
    resolveMentionedAddresses: () => [MEMBER],
    resolveMentionTargets: () => [],
    reticulumDiscussionFiles: [],
    reticulumDiscussionRootId: 'root',
    reticulumDiscussionRootScope: 'a',
    selectedGroup: GROUP,
    selectedReticulumChannel: { readMode: 'members' },
    selectedReticulumChannelExpiryDurationMs: undefined,
    selectedReticulumChannelId: 'ch-room',
    sentAsNamePayload,
    setInfoSnack,
    setIsSending: vi.fn(),
    setOpenSnack: vi.fn(),
    setReticulumDiscussionFiles: vi.fn(),
    stopReticulumTyping: vi.fn(),
    t: (key: string, options?: Record<string, unknown>) =>
      options?.size ? `${key}:${options.size}` : key,
    TextEncoder,
    uid: { rnd: () => 'rnd' },
    ...over,
  });
  return { send, publishReticulumGroupChatEvent, setInfoSnack, asked };
};

describe('thread replies', () => {
  it('stays admins only under an admins-only message, with plaintext and addresses', async () => {
    const mock = reply();
    await expect(
      mock.send([{ messageText: 'hi', htmlContent: '<p>hi</p>' }])
    ).resolves.toBe(1);
    const call = mock.publishReticulumGroupChatEvent.mock.calls[0][0] as any;
    expect(call).toMatchObject({
      eventType: 'message',
      replyToEventId: 'root',
      targetScope: 'a',
      mentionedAddresses: [MEMBER],
    });
    expect(JSON.parse(call.payload)).toMatchObject({
      repliedTo: 'root',
      messageText: 'hi',
    });
    // It checked the admin key, the one it is sealed with.
    expect(mock.asked).toEqual(['a']);
  });

  it('waits for the admin key under an admins-only message, never checking the group key instead', async () => {
    const mock = reply({
      groupSendPreviewFor: (scope: 'g' | 'a') =>
        scope === 'a'
          ? { mode: 'wait', reason: 'no_admin_key' }
          : { mode: 'seal', scope: 'g', keyNumber: 3 },
    });
    await expect(
      mock.send([{ messageText: 'hi', htmlContent: '<p>hi</p>' }])
    ).resolves.toBe(0);
    expect(mock.publishReticulumGroupChatEvent).not.toHaveBeenCalled();
    expect(mock.setInfoSnack).toHaveBeenCalledWith({
      type: 'error',
      message: 'group:chat_e2e.send_wait.no_admin_key',
    });
  });

  it('counts the envelope against the size limit, in words a person can read', async () => {
    const mock = reply();
    const text = 'x'.repeat(2500);
    await expect(
      mock.send([{ messageText: text, htmlContent: `<p>${text}</p>` }])
    ).resolves.toBe(0);
    expect(mock.publishReticulumGroupChatEvent).not.toHaveBeenCalled();
    expect(mock.setInfoSnack).toHaveBeenCalledWith({
      type: 'error',
      message: `core:message.error.message_size:${(text.length + 2) * 2}`,
    });
  });

  it('says why when the reply has to wait for the key', async () => {
    const mock = reply({
      groupSendPreviewFor: () => ({ mode: 'wait', reason: 'not_covered' }),
    });
    await expect(
      mock.send([{ messageText: 'hi', htmlContent: '<p>hi</p>' }])
    ).resolves.toBe(0);
    expect(mock.publishReticulumGroupChatEvent).not.toHaveBeenCalled();
    expect(mock.setInfoSnack).toHaveBeenCalledWith({
      type: 'error',
      message: 'group:chat_e2e.send_wait.not_covered',
    });
  });
});

describe("the thread dialog's size meter", () => {
  const sentBytesFor = (rootScope: 'a' | 'g' | null) => {
    const wanted: string[] = [];
    const fn = lift('reticulumDiscussionReplySentBytes', {
      buildReticulumMessageExpiryPayload,
      groupEnvelopeExpiry,
      groupEnvelopeScopeOf,
      groupEventScope,
      groupPayloadSentBytes,
      groupSendPreviewFor: (scope: 'g' | 'a') => {
        wanted.push(scope);
        return scope === 'a'
          ? { mode: 'seal', scope: 'a', keyNumber: 2 }
          : { mode: 'plain' };
      },
      reticulumDiscussionRootScope: rootScope,
      selectedReticulumChannel: { readMode: 'members' },
      selectedReticulumChannelExpiryDurationMs: undefined,
      selectedReticulumChannelId: 'ch-room',
    });
    return { fn, wanted };
  };

  it('counts the envelope a reply under an admins-only message is sealed in', () => {
    const sealed = sentBytesFor('a');
    expect(sealed.fn(1000, undefined)).toBeGreaterThan(1300);
    expect(sealed.wanted).toEqual(['a']);
    const plain = sentBytesFor(null);
    expect(plain.fn(1000, undefined)).toBe(1000);
    expect(plain.wanted).toEqual(['g']);
  });

  it('is what ChatGroup hands the thread dialog', () => {
    const found: ts.JsxSelfClosingElement[] = [];
    const visit = (node: ts.Node) => {
      if (
        ts.isJsxSelfClosingElement(node) &&
        node.tagName.getText(source) === 'ReticulumDiscussionDialog'
      ) {
        found.push(node);
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    expect(found).toHaveLength(1);
    const sentBytes = found[0].attributes.properties.find(
      (attribute) =>
        ts.isJsxAttribute(attribute) &&
        attribute.name.getText(source) === 'sentBytes'
    ) as ts.JsxAttribute | undefined;
    expect(sentBytes?.initializer?.getText(source)).toBe(
      '{reticulumDiscussionReplySentBytes}'
    );
  });
});

// ChatGroup's own statements, lifted in source order from the component body
// into a React hook, so React runs its effects as the component does.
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
  // Same realm as React and the test, so hooks and arrays behave as at home.
  return new Function(...Object.keys(options.scope), `return ${js}`)(
    ...Object.values(options.scope)
  ) as (props: Record<string, unknown>) => Record<string, any>;
}

describe('the "Admins only" mark', () => {
  // The mark's state and every effect that sets it, the composer's scope,
  // the send previews and the composer state, as ChatGroup has them.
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

  const draftEditor = (text: string) => ({
    current: { isEmpty: text === '', getText: () => text },
  });
  const both = () => ({ g: covered(), a: covered({ keyNumber: 1 }) });
  const props = (over: Record<string, unknown> = {}) => ({
    groupKeyState: both(),
    isPrivate: true,
    selectedGroup: GROUP,
    selectedReticulumChannelId: 'ch-room',
    selectedReticulumChannel: { channelId: 'ch-room', readMode: 'members' },
    onEditMessage: null,
    replyMessage: null,
    isReticulumChannelAdmin: true,
    groupE2eEncrypts: true,
    groupSendClock: 0,
    editorRef: draftEditor('admins: we meet tomorrow'),
    chatImagesToSave: [],
    pendingReticulumFiles: [],
    reticulumAllChannelsForSelectedGroup: CHANNELS,
    hubLocked: false,
    ...over,
  });

  it('refuses to send, though the key would seal, once the account is no longer in the group', () => {
    holdKey('g', 3, GROUP_KEY);
    holdKey('a', 1, ADMIN_KEY);
    const member = renderHook((current) => useComposer(current), {
      initialProps: props(),
    });
    expect(member.result.current.reticulumComposerSendPreview).toMatchObject({
      mode: 'seal',
    });
    expect(member.result.current.reticulumComposerSendBlocked).toBe(false);
    member.rerender(props({ reticulumNoLongerMember: true }));
    expect(member.result.current.reticulumComposerSendBlocked).toBe(true);
  });

  const markedComposer = (over: Record<string, unknown> = {}) => {
    const hook = renderHook((current) => useComposer(current), {
      initialProps: props(over),
    });
    act(() => {
      hook.result.current.setReticulumAdminsOnlyMessage(true);
    });
    expect(hook.result.current.reticulumComposerScope).toBe('a');
    expect(hook.result.current.reticulumComposerSendPreview).toMatchObject({
      mode: 'seal',
      scope: 'a',
    });
    return hook;
  };

  it("stays on through a newer admin key's wait, and the message is sealed for admins", async () => {
    holdKey('g', 3, GROUP_KEY);
    holdKey('a', 1, ADMIN_KEY);
    const hook = markedComposer();
    // Another admin published a new admin key: its notice holds sending.
    const held = {
      g: covered(),
      a: covered({
        keyNumber: 1,
        awaitingKey: { keyNumber: 2, until: Date.now() + 120_000 },
      }),
    };
    hook.rerender(props({ groupKeyState: held }));
    const now = hook.result.current;
    expect(now.reticulumAdminsOnlyAvailable).toBe(false);
    expect(now.reticulumAdminsOnlyMessage).toBe(true);
    expect(now.reticulumComposerScope).toBe('a');
    expect(now.reticulumComposerWaitReason).toBe('awaiting_key');
    expect(now.reticulumComposerSendBlocked).toBe(false);
    // Enter: ChatGroup's own sendMessage, then its seal point.
    const mock = composer({
      isReticulumChannelAdmin: true,
      reticulumAdminsOnlyAvailable: now.reticulumAdminsOnlyAvailable,
      reticulumAdminsOnlyMessage: now.reticulumAdminsOnlyMessage,
      reticulumComposerSendBlocked: now.reticulumComposerSendBlocked,
    });
    await mock.send();
    const call = await queuedPublish(mock);
    expect(call.adminsOnly).toBe(true);
    const seal = publisher({ keyState: held });
    let settled = false;
    const sending = seal.publish(call).finally(() => {
      settled = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(settled).toBe(false);
    const newer = keyOf(33);
    holdKey('a', 2, newer);
    await sending;
    const event = sentEvent(seal) as unknown as ReticulumChatEvent;
    expect(parseE2eEnvelope(event.encryptedPayload)).toMatchObject({
      s: 'a',
      kn: 2,
    });
    expect(memberStore('g').openGroupEvent(MEMBER, event).state).not.toBe(
      'opened'
    );
    hook.unmount();
  });

  it('stays on while Hub is locked and the keys reload, and nothing goes meanwhile', () => {
    holdKey('g', 3, GROUP_KEY);
    holdKey('a', 1, ADMIN_KEY);
    const hook = markedComposer();
    hook.rerender(props({ hubLocked: true }));
    expect(hook.result.current).toMatchObject({
      reticulumAdminsOnlyMessage: true,
      reticulumComposerScope: 'a',
      reticulumComposerWaitReason: 'locked',
      reticulumComposerSendBlocked: true,
    });
    // Unlocked: the sending keys were dropped and come back with the reload.
    act(() => {
      dropGroupSendingKeys();
    });
    hook.rerender(props({ hubLocked: false }));
    expect(hook.result.current).toMatchObject({
      reticulumAdminsOnlyMessage: true,
      reticulumComposerScope: 'a',
      reticulumComposerWaitReason: 'checking',
      reticulumComposerSendBlocked: true,
    });
    act(() => {
      holdKey('g', 3, GROUP_KEY);
      holdKey('a', 1, ADMIN_KEY);
    });
    expect(hook.result.current).toMatchObject({
      reticulumAdminsOnlyMessage: true,
      reticulumComposerScope: 'a',
      reticulumComposerSendPreview: { mode: 'seal', scope: 'a' },
      reticulumComposerSendBlocked: false,
    });
    hook.unmount();
  });

  it('keeps the message admins only when the account stops being an admin', () => {
    holdKey('g', 3, GROUP_KEY);
    holdKey('a', 1, ADMIN_KEY);
    const hook = markedComposer();
    // Core no longer lists this account as an admin: what was written for
    // admins never goes to every member (main refuses it from a non-admin).
    hook.rerender(props({ isReticulumChannelAdmin: false }));
    expect(hook.result.current).toMatchObject({
      reticulumAdminsOnlyMessage: true,
      reticulumAdminsOnlyAvailable: false,
      reticulumComposerScope: 'a',
    });
    hook.unmount();
  });

  it('goes with its draft to another channel, and is cleared there only with an empty composer', () => {
    holdKey('g', 3, GROUP_KEY);
    holdKey('a', 1, ADMIN_KEY);
    const other = {
      selectedReticulumChannelId: 'general',
      selectedReticulumChannel: { channelId: 'general', readMode: 'members' },
    };
    // A draft is kept when the channel changes, and so is its mark.
    const withDraft = markedComposer();
    withDraft.rerender(props(other));
    expect(withDraft.result.current.reticulumAdminsOnlyMessage).toBe(true);
    expect(withDraft.result.current.reticulumComposerScope).toBe('a');
    withDraft.unmount();
    // A file waiting to be sent is a draft too.
    const withFile = markedComposer({
      editorRef: draftEditor(''),
      pendingReticulumFiles: [{ name: 'plan.pdf' }],
    });
    withFile.rerender(
      props({
        ...other,
        editorRef: draftEditor(''),
        pendingReticulumFiles: [{ name: 'plan.pdf' }],
      })
    );
    expect(withFile.result.current.reticulumAdminsOnlyMessage).toBe(true);
    withFile.unmount();
    // Nothing in the composer: the next channel starts unmarked.
    const empty = markedComposer({ editorRef: draftEditor('') });
    empty.rerender(props({ ...other, editorRef: draftEditor('') }));
    expect(empty.result.current.reticulumAdminsOnlyMessage).toBe(false);
    expect(empty.result.current.reticulumComposerScope).toBe('g');
    empty.unmount();
  });

  it('carries a reply to an admins-only message over as the mark when the channel changes', () => {
    holdKey('g', 3, GROUP_KEY);
    holdKey('a', 1, ADMIN_KEY);
    const hook = renderHook((current) => useComposer(current), {
      initialProps: props(),
    });
    hook.rerender(
      props({ replyMessage: { signature: 'parent', e2eScope: 'a' } })
    );
    expect(hook.result.current.reticulumComposerScope).toBe('a');
    expect(hook.result.current.reticulumAdminsOnlyMessage).toBe(false);
    // The reply target belongs to the channel left (ChatGroup clears it).
    hook.rerender(
      props({
        selectedReticulumChannelId: 'general',
        selectedReticulumChannel: { channelId: 'general', readMode: 'members' },
        replyMessage: { signature: 'parent', e2eScope: 'a' },
      })
    );
    hook.rerender(
      props({
        selectedReticulumChannelId: 'general',
        selectedReticulumChannel: { channelId: 'general', readMode: 'members' },
        replyMessage: null,
      })
    );
    expect(hook.result.current.reticulumAdminsOnlyMessage).toBe(true);
    expect(hook.result.current.reticulumComposerScope).toBe('a');
    hook.unmount();
    // A reply to a message members read carries nothing over.
    const plain = renderHook((current) => useComposer(current), {
      initialProps: props(),
    });
    plain.rerender(
      props({ replyMessage: { signature: 'parent', e2eScope: 'g' } })
    );
    plain.rerender(
      props({
        selectedReticulumChannelId: 'general',
        selectedReticulumChannel: { channelId: 'general', readMode: 'members' },
        replyMessage: null,
      })
    );
    expect(plain.result.current.reticulumAdminsOnlyMessage).toBe(false);
    plain.unmount();
  });

  it("holds the composer while the selected channel's read mode isn't loaded", () => {
    holdKey('g', 3, GROUP_KEY);
    holdKey('a', 1, ADMIN_KEY);
    // Back in the group before its channel list has loaded: the admins-only
    // channel is still selected, its read mode unknown.
    const hook = renderHook((current) => useComposer(current), {
      initialProps: props({
        selectedReticulumChannelId: 'ch-admins',
        selectedReticulumChannel: null,
        reticulumAllChannelsForSelectedGroup: [],
      }),
    });
    expect(hook.result.current).toMatchObject({
      reticulumComposerScope: 'g',
      reticulumComposerWaitReason: 'checking',
      reticulumComposerSendBlocked: true,
    });
    hook.rerender(
      props({
        selectedReticulumChannelId: 'ch-admins',
        selectedReticulumChannel: CHANNELS[2],
      })
    );
    expect(hook.result.current).toMatchObject({
      reticulumComposerScope: 'a',
      reticulumComposerSendPreview: { mode: 'seal', scope: 'a' },
      reticulumComposerSendBlocked: false,
    });
    hook.unmount();
    // The built-in channels' read mode is always known.
    const general = renderHook((current) => useComposer(current), {
      initialProps: props({
        selectedReticulumChannelId: 'general',
        selectedReticulumChannel: null,
        reticulumAllChannelsForSelectedGroup: [],
      }),
    });
    expect(general.result.current.reticulumComposerSendPreview).toMatchObject({
      mode: 'seal',
      scope: 'g',
    });
    general.unmount();
  });

  it('keeps its toggle shown while it is on, and a click only turns it off then', () => {
    const toggles: ts.JsxExpression[] = [];
    const visit = (node: ts.Node) => {
      if (
        ts.isJsxExpression(node) &&
        node.expression &&
        ts.isBinaryExpression(node.expression) &&
        node.getText(source).includes('composer-admins-only-toggle')
      ) {
        toggles.push(node);
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    const toggle = toggles[toggles.length - 1] as ts.JsxExpression;
    const condition = (toggle.expression as ts.BinaryExpression).left;
    const shown = (over: Record<string, unknown>) =>
      evaluate(condition, {
        onEditMessage: null,
        reticulumAdminsOnlyAvailable: false,
        reticulumAdminsOnlyMessage: false,
        reticulumChatEnabled: true,
        ...over,
      });
    expect(Boolean(shown({ reticulumAdminsOnlyMessage: true }))).toBe(true);
    expect(Boolean(shown({ reticulumAdminsOnlyAvailable: true }))).toBe(true);
    expect(Boolean(shown({}))).toBe(false);
    const onClick = [] as ts.ArrowFunction[];
    const findClick = (node: ts.Node) => {
      if (
        ts.isJsxAttribute(node) &&
        node.name.getText(source) === 'onClick' &&
        node.initializer &&
        ts.isJsxExpression(node.initializer) &&
        node.initializer.expression &&
        ts.isArrowFunction(node.initializer.expression)
      ) {
        onClick.push(node.initializer.expression);
      }
      ts.forEachChild(node, findClick);
    };
    findClick(toggle);
    expect(onClick).toHaveLength(1);
    const next = (available: boolean, value: boolean) => {
      let updater: ((value: boolean) => boolean) | null = null;
      evaluate(onClick[0], {
        reticulumAdminsOnlyAvailable: available,
        setReticulumAdminsOnlyMessage: (fn: (value: boolean) => boolean) => {
          updater = fn;
        },
      })();
      return (updater as unknown as (value: boolean) => boolean)(value);
    };
    expect(next(false, true)).toBe(false);
    expect(next(false, false)).toBe(false);
    expect(next(true, false)).toBe(true);
    expect(next(true, true)).toBe(false);
  });
});

describe("a thread's inherited scope", () => {
  // The thread root's lookup, the scope kept once known, and what replies
  // inherit, as ChatGroup has them.
  const useThread = hookOf({
    declarations: [
      '[reticulumDiscussionKnownScope, setReticulumDiscussionKnownScope]',
      'openReticulumDiscussion',
      'reticulumDiscussionRootMessage',
      'reticulumDiscussionRootScope',
    ],
    effects: (text) => text.includes('setReticulumDiscussionKnownScope('),
    preamble: `const { messages, reticulumDiscussionIndex } = props;
  const [reticulumDiscussionRootId, setReticulumDiscussionRootId] =
    useState('');
  const [reticulumDiscussionMessages, setReticulumDiscussionMessages] =
    useState([]);
  const setIsReticulumDiscussionLoading = () => undefined;`,
    returns: [
      'openReticulumDiscussion',
      'reticulumDiscussionRootMessage',
      'reticulumDiscussionRootScope',
      'setReticulumDiscussionMessages',
    ],
    scope: {
      groupEnvelopeScopeOf,
      String,
      useCallback: React.useCallback,
      useEffect: React.useEffect,
      useMemo: React.useMemo,
      useState: React.useState,
    },
  });

  const ROOT = { signature: 'root', e2eScope: 'a', text: 'admins only' };
  const REPLY = { signature: 'reply-1', e2eScope: 'a' };
  const OLD_REPLY = { signature: 'reply-0', e2eScope: null };
  const index = {
    rootByEventId: { 'reply-1': 'root', 'reply-0': 'root' },
    replyCounts: { root: 2 },
  };
  const threadWith = (messages: unknown[]) =>
    renderHook((current) => useThread(current), {
      initialProps: { messages, reticulumDiscussionIndex: index },
    });

  it("finds the root in the thread's own list", () => {
    const hook = threadWith([]);
    act(() => hook.result.current.openReticulumDiscussion(OLD_REPLY));
    act(() =>
      hook.result.current.setReticulumDiscussionMessages([ROOT, OLD_REPLY])
    );
    expect(hook.result.current.reticulumDiscussionRootMessage).toBe(ROOT);
    expect(hook.result.current.reticulumDiscussionRootScope).toBe('a');
    hook.unmount();
  });

  it("finds the root in the channel's list", () => {
    const hook = threadWith([ROOT]);
    act(() => hook.result.current.openReticulumDiscussion(OLD_REPLY));
    expect(hook.result.current.reticulumDiscussionRootMessage).toBe(ROOT);
    expect(hook.result.current.reticulumDiscussionRootScope).toBe('a');
    hook.unmount();
  });

  it('keeps the root scope once the root has left both lists (deleted, or expired)', async () => {
    const hook = threadWith([ROOT]);
    act(() => hook.result.current.openReticulumDiscussion(OLD_REPLY));
    act(() =>
      hook.result.current.setReticulumDiscussionMessages([
        ROOT,
        OLD_REPLY,
        REPLY,
      ])
    );
    // Deleted: the live delete drops it from the channel, and the thread's
    // reload leaves deleted rows out.
    hook.rerender({ messages: [], reticulumDiscussionIndex: index });
    act(() =>
      hook.result.current.setReticulumDiscussionMessages([OLD_REPLY, REPLY])
    );
    expect(hook.result.current.reticulumDiscussionRootMessage).toBeNull();
    expect(hook.result.current.reticulumDiscussionRootScope).toBe('a');
    // A reply sent now stays admins only.
    const mock = reply({
      reticulumDiscussionRootScope:
        hook.result.current.reticulumDiscussionRootScope,
    });
    await expect(
      mock.send([{ messageText: 'hi', htmlContent: '<p>hi</p>' }])
    ).resolves.toBe(1);
    expect(mock.publishReticulumGroupChatEvent.mock.calls[0][0]).toMatchObject({
      targetScope: 'a',
    });
    hook.unmount();
  });

  it("takes the clicked reply's scope while the root is nowhere, and the root's own once found", () => {
    const gone = threadWith([]);
    act(() => gone.result.current.openReticulumDiscussion(REPLY));
    expect(gone.result.current.reticulumDiscussionRootScope).toBe('a');
    gone.unmount();
    // A reply an admin marked "Admins only" under a root members read.
    const open = threadWith([{ ...ROOT, e2eScope: 'g' }]);
    act(() => open.result.current.openReticulumDiscussion(REPLY));
    expect(open.result.current.reticulumDiscussionRootScope).toBe('g');
    open.unmount();
  });
});

describe("the composer's size meter", () => {
  const SEAL = { mode: 'seal', scope: 'g', keyNumber: 3 } as const;

  const meterFor = async (preview: unknown, plainBytes: number) => {
    const setMessageSize = vi.fn();
    const doc = { type: 'doc', text: 'x'.repeat(plainBytes) };
    const measureComposer = lift('measureComposer', {
      ...sealedSizing(preview),
      COMPOSER_MESSAGE_SPLIT_NONE,
      composerMeasureSeqRef: { current: { started: 0, applied: 0 } },
      editorRef: {
        current: {
          getJSON: () => doc,
          getHTML: () => '',
          schema: composerSchema,
        },
      },
      isPrivate: true,
      MAX_SIZE_MESSAGE: 4000,
      measureChatGroupComposer,
      measureEncryptedChatHtml: vi.fn(),
      reticulumChatEnabled: true,
      secretKey: null,
      sentAsBytes: 0,
      setMessageSize,
      setMessageSplit: vi.fn(),
    });
    await measureComposer();
    const size = new Blob([JSON.stringify(doc)]).size;
    const calls = setMessageSize.mock.calls;
    return { got: calls[calls.length - 1]?.[0], size };
  };

  it('counts the envelope a sealed message is sent in', async () => {
    const sealed = await meterFor(SEAL, 3000);
    expect(sealed.got).toBe(groupPayloadSentBytes(sealed.size + 300, SEAL));
    expect(sealed.got).toBeGreaterThan(sealed.size + 300);
    // Plain, as today.
    const plain = await meterFor({ mode: 'plain' }, 3000);
    expect(plain.got).toBe(plain.size + 300);
  });

  it('splits a message whose envelope is over the limit though its text is not, each part fitting once sealed', async () => {
    const { got, size } = await meterFor(SEAL, 3000);
    expect(size + 300).toBeLessThanOrEqual(4000);
    expect(got).toBeGreaterThan(4000);
    const text = 'x'.repeat(3000);
    const editor = () => ({
      getHTML: () => `<p>${text}</p>`,
      getJSON: () => ({
        type: 'doc',
        content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
      }),
      commands: { setContent: vi.fn() },
      schema: composerSchema,
    });
    // Sealed, sendMessage sends it as several messages, each within the
    // limit once in its envelope.
    const sealed = composer({
      ...sealedSizing(SEAL),
      editorRef: { current: editor() },
    });
    await sealed.send();
    expect(sealed.addToQueue.mock.calls.length).toBeGreaterThan(1);
    for (const [send] of sealed.addToQueue.mock.calls) await send();
    const payloads = sealed.publishReticulumGroupChatEvent.mock.calls.map(
      ([call]) => (call as { payload: string }).payload
    );
    expect(payloads).toHaveLength(sealed.addToQueue.mock.calls.length);
    for (const payload of payloads) {
      expect(
        groupPayloadSentBytes(utf8ByteLength(payload), SEAL)
      ).toBeLessThanOrEqual(4000);
    }
    // Plain, it fits as one message.
    const plain = composer({ editorRef: { current: editor() } });
    await plain.send();
    expect(plain.addToQueue).toHaveBeenCalledTimes(1);
  });

  it("follows the composer's preview and expiry fields", () => {
    const handleUpdate = vi.fn();
    const reticulumComposerSizingRef = {
      current: { preview: { mode: 'plain' }, expiry: {} },
    };
    effectWith('reticulumComposerSizingRef.current = {', {
      buildReticulumMessageExpiryPayload,
      groupEnvelopeExpiry,
      handleUpdateRef: { current: handleUpdate },
      onEditMessage: null,
      reticulumComposerSendPreview: SEAL,
      reticulumComposerSizingRef,
      reticulumMessageExpiryDurationMs: undefined,
      selectedReticulumChannelExpiryDurationMs: 604800000,
    })();
    expect(reticulumComposerSizingRef.current).toEqual({
      preview: SEAL,
      expiry: { expiresInMs: 604800000 },
    });
    expect(handleUpdate).toHaveBeenCalled();
  });
});
