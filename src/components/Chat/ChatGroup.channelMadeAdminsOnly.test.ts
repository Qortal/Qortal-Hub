import { createHash } from 'node:crypto';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { afterEach, describe, expect, it, vi } from 'vitest';
import componentSource from './ChatGroup.tsx?raw';
import {
  keyFingerprint,
  parseE2eEnvelope,
} from '../../../electron/src/reticulum-e2e';
import { ReticulumChatE2eKeyStore } from '../../../electron/src/reticulum-chat-e2e-keys';
import type { ReticulumChatEvent } from '../../../electron/src/reticulum-chat';
import {
  dropGroupSendingKeys,
  setGroupSendingKey,
  subscribeGroupSendingKeys,
} from '../../lib/reticulum/e2eGroupKeys';
import type { GroupKeyStateInfo } from '../Group/groupE2eKeyLoader';
import {
  isAdminsOnlyChannel,
  positionsByAudience,
} from './groupChannelAudience';
import { decideGroupSend } from './groupE2eSendPolicy';
import {
  groupEnvelopeScopeOf,
  groupEventScope,
  isGroupSystemChannel,
} from './groupE2eScope';
import {
  groupPublishErrorMessage,
  withDatabaseBusyMessage,
} from './groupE2eUi';
import {
  buildGroupEventPayload,
  groupEnvelopeExpiry,
  isGroupSendWaitError,
  payloadExpiryDurationMs,
  previewGroupSend,
  resolveGroupSendPlan,
  zeroGroupSendPlan,
} from './groupE2eSend';

// A members channel an admin makes admins only, in a group that encrypts
// (docs/qchat-encryption.md, "Admins only"): members' Hubs get an archive
// sealed with the group key, admins' Hubs a restore and the admins-only
// settings sealed with the admin key, applied after it. ChatGroup's own code,
// lifted out of the component with the TS AST as ChatGroup.e2eSend.test.ts
// does, run with the real policy, scope rules, key registry and sealing.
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
      compilerOptions: { target: ts.ScriptTarget.ES2020 },
    }).outputText,
    scope
  );

/** A useCallback's function (or a plain initializer's value). */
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
const MEMBER = 'QmemberBBBBBBBBBBBBBBBBBBBBBBBBBBB';
const GROUP = 1224;
const SHARED_STREAM = 'c'.repeat(32);
const ADMIN_STREAM = 'a'.repeat(32);
const ATTEMPTS = evaluate(
  declarationOf('RETICULUM_ADMINS_ONLY_MOVE_ATTEMPTS').initializer,
  {}
) as number;

const keyOf = (fill: number) => {
  const bytes = new Uint8Array(32).fill(fill);
  bytes[0] = 3;
  return bytes;
};
const GROUP_KEY = keyOf(11);
const ADMIN_KEY = keyOf(22);

const holdKey = (scope: 'g' | 'a', key: Uint8Array) =>
  setGroupSendingKey({
    account: ME,
    groupId: GROUP,
    scope,
    key: { keyNumber: 1, fingerprint: keyFingerprint(key), key },
  });

const covered = (): GroupKeyStateInfo => ({
  state: 'covered',
  marked: true,
  keyNumber: 1,
});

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
const normalizeReticulumChannelName = evaluate(
  declarationOf('normalizeReticulumChannelName').initializer,
  {}
);

const ROOM = {
  channelId: 'ch-room',
  categoryId: '',
  name: 'Room',
  readMode: 'members',
  writeMode: 'members',
  position: 1,
};

const ADMINS_SETTINGS = {
  channelId: 'ch-room',
  categoryId: '',
  name: 'Room',
  position: 1,
  writeMode: 'admins',
  readMode: 'admins',
  expiryDurationMs: 0,
};

afterEach(() => {
  dropGroupSendingKeys();
});

/**
 * ChatGroup's settings publish and its seal point, by their own code, with
 * the clock stopped (so only the code keeps the events in order).
 */
function window_({
  keyState = { g: covered(), a: covered() },
  publishFails = () => false,
  room = ROOM,
  isAdmin = true,
}: {
  keyState?: { g?: GroupKeyStateInfo; a?: GroupKeyStateInfo };
  publishFails?: (eventType: string) => boolean;
  /** The channel as this group's list shows it now. */
  room?: Record<string, unknown>;
  isAdmin?: boolean;
} = {}) {
  const inputs = { account: ME, groupId: GROUP, isPrivate: true, keyState };
  const decideGroupSendNow = lift('decideGroupSendNow', {
    decideGroupSend,
    groupSendInputsRef: { current: inputs },
    isHubLocked: () => false,
    myAddress: ME,
    qchatE2eGroupSend: true,
    Date,
  });
  const reserveAuthorSequence = vi.fn(
    async (_groupId: number, _address: string, scope?: string | null) => ({
      authorStreamId: scope === 'a' ? ADMIN_STREAM : SHARED_STREAM,
      authorSeq: reserveAuthorSequence.mock.calls.length,
    })
  );
  const releaseAuthorSequence = vi.fn(async () => true);
  const sign = vi.fn(
    async (_kind: string, fields: Record<string, unknown>) => ({
      authorAddress: ME,
      authorPublicKey: 'public-key',
      signature: `sig:${String(fields.payloadHash).slice(0, 8)}`,
    })
  );
  const sent: Array<Record<string, any>> = [];
  const publishReticulumChatEvent = vi.fn(
    async (event: Record<string, any>) => {
      if (publishFails(event.eventType)) {
        return { success: false, error: 'main said no' };
      }
      sent.push(event);
      return { success: true };
    }
  );
  let uuid = 0;
  const frozen = { now: () => 1_000_000 };
  const windowObject = {
    reticulumChat: {
      reserveAuthorSequence,
      releaseAuthorSequence,
      applyChannelMetadata: vi.fn(async () => ({ success: true })),
    },
    sendMessage: sign,
  };
  const publishReticulumGroupChatEvent = lift(
    'publishReticulumGroupChatEvent',
    {
      buildGroupEventPayload,
      console,
      crypto: { randomUUID: () => `event-${(uuid += 1)}` },
      Date: frozen,
      decideGroupSendNow,
      DEFAULT_RETICULUM_CHANNEL_ID: 'general',
      Error,
      groupEnvelopeExpiry,
      groupEnvelopeScopeOf,
      groupEventScope,
      groupPublishErrorMessage,
      isGroupSendWaitError,
      isGroupSystemChannel,
      mentionAddressHash,
      myAddress: ME,
      normalizeReticulumChannelName,
      payloadExpiryDurationMs,
      previewGroupSend,
      publishReticulumChatEvent,
      resolveGroupSendPlan,
      reticulumAllChannelsForSelectedGroup: [
        { channelId: 'general', readMode: 'members' },
        room,
      ],
      reticulumChannelExpiryFor: () => 0,
      reticulumChatEnabled: true,
      selectedGroup: GROUP,
      selectedReticulumChannelId: 'general',
      sha256Hex,
      subscribeGroupSendingKeys,
      t: (key: string) => key,
      uid: { rnd: () => 'rnd' },
      window: windowObject,
      withDatabaseBusyMessage,
      zeroGroupSendPlan,
    }
  );
  const setInfoSnack = vi.fn();
  const publishReticulumChannelMetadata = lift(
    'publishReticulumChannelMetadata',
    {
      DEFAULT_RETICULUM_CHANNEL_ID: 'general',
      isReticulumChannelAdmin: isAdmin,
      JSON,
      publishReticulumGroupChatEvent,
      refreshReticulumChannels: vi.fn(async () => true),
      reticulumCategoryIsAdminsOnly: () => false,
      reticulumChatEnabled: true,
      setInfoSnack,
      setOpenSnack: vi.fn(),
      t: (key: string) => key,
      window: windowObject,
    }
  );
  const moveRef = { current: null as null | Record<string, unknown> };
  const refreshReticulumChannels = vi.fn(async () => true);
  const makeAdminsOnly = lift('makeReticulumChannelAdminsOnly', {
    decideGroupSendNow,
    Error,
    previewGroupSend,
    publishReticulumChannelMetadata,
    refreshReticulumChannels,
    RETICULUM_ADMINS_ONLY_MOVE_ATTEMPTS: ATTEMPTS,
    reticulumAdminsOnlyMoveRef: moveRef,
    selectedGroup: GROUP,
    t: (key: string) => key,
  });
  return {
    makeAdminsOnly,
    moveRef,
    publishReticulumChannelMetadata,
    publishReticulumChatEvent,
    refreshReticulumChannels,
    reserveAuthorSequence,
    sent,
    setInfoSnack,
  };
}

const storeFor = (withAdminKey: boolean) => {
  const store = new ReticulumChatE2eKeyStore();
  store.addKeys(MEMBER, {
    group: [
      { groupId: GROUP, scope: 'g', keyNumber: 1, key: GROUP_KEY },
      ...(withAdminKey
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

const opened = (
  store: ReticulumChatE2eKeyStore,
  event: Record<string, any>
) => {
  const result = store.openGroupEvent(
    MEMBER,
    event as unknown as ReticulumChatEvent
  );
  return result.state === 'opened' ? JSON.parse(result.text) : result.state;
};

describe('a members channel made admins only', () => {
  it('sends members an archive sealed with the group key, and admins a restore and their settings sealed with the admin key, in time order', async () => {
    holdKey('g', GROUP_KEY);
    holdKey('a', ADMIN_KEY);
    const win = window_();
    await expect(win.makeAdminsOnly(ADMINS_SETTINGS)).resolves.toBe(true);
    expect(win.sent.map((event) => event.eventType)).toEqual([
      'channel_archive',
      'channel_restore',
      'channel_update',
    ]);
    expect(win.sent.map((event) => event.channelId)).toEqual([
      'ch-room',
      'ch-room',
      'ch-room',
    ]);
    // Settings apply in time order: each after the one before, even with
    // the clock standing still.
    expect(win.sent.map((event) => event.timestamp)).toEqual([
      1_000_000, 1_000_001, 1_000_002,
    ]);
    expect(
      win.sent.map((event) => parseE2eEnvelope(event.encryptedPayload)?.s)
    ).toEqual(['g', 'a', 'a']);
    for (const event of win.sent) {
      expect(event.payloadHash).toBe(
        createHash('sha256').update(event.encryptedPayload).digest('hex')
      );
    }
    // The admin key's events go on this account's admin stream, the archive
    // on the stream members' Hubs see.
    expect(win.reserveAuthorSequence.mock.calls.map((call) => call[2])).toEqual(
      [null, 'a', 'a']
    );
    expect(win.sent.map((event) => event.authorStreamId)).toEqual([
      SHARED_STREAM,
      ADMIN_STREAM,
      ADMIN_STREAM,
    ]);
    // A member opens only the archive; an admin opens all three.
    const member = storeFor(false);
    expect(opened(member, win.sent[0])).toEqual({ channelId: 'ch-room' });
    expect(['waiting_key', 'unreadable']).toContain(
      opened(member, win.sent[1])
    );
    expect(['waiting_key', 'unreadable']).toContain(
      opened(member, win.sent[2])
    );
    const admin = storeFor(true);
    expect(opened(admin, win.sent[1])).toEqual({ channelId: 'ch-room' });
    expect(opened(admin, win.sent[2])).toEqual(ADMINS_SETTINGS);
    expect(win.moveRef.current).toBeNull();
    expect(win.refreshReticulumChannels).toHaveBeenCalled();
  });

  it('sends nothing when the admin key cannot seal now', async () => {
    holdKey('g', GROUP_KEY);
    const win = window_({ keyState: { g: covered() } });
    await expect(win.makeAdminsOnly(ADMINS_SETTINGS)).rejects.toThrow(
      'group:chat_e2e.send_wait.no_admin_key'
    );
    expect(win.publishReticulumChatEvent).not.toHaveBeenCalled();
    expect(win.reserveAuthorSequence).not.toHaveBeenCalled();
  });

  it('changes nothing when the archive fails', async () => {
    holdKey('g', GROUP_KEY);
    holdKey('a', ADMIN_KEY);
    const win = window_({
      publishFails: (type) => type === 'channel_archive',
    });
    await expect(win.makeAdminsOnly(ADMINS_SETTINGS)).rejects.toThrow(
      'main said no'
    );
    expect(win.sent).toEqual([]);
    expect(
      win.publishReticulumChatEvent.mock.calls.map((call) => call[0].eventType)
    ).toEqual(['channel_archive']);
    expect(win.moveRef.current).toBeNull();
  });

  it("tries the admins' events again, and Save again goes on after the archive without a second one", async () => {
    holdKey('g', GROUP_KEY);
    holdKey('a', ADMIN_KEY);
    let restoreFailing = true;
    const win = window_({
      publishFails: (type) => type === 'channel_restore' && restoreFailing,
    });
    await expect(win.makeAdminsOnly(ADMINS_SETTINGS)).rejects.toThrow(
      'main said no'
    );
    const tried = win.publishReticulumChatEvent.mock.calls.map(
      (call) => call[0].eventType
    );
    expect(tried).toEqual([
      'channel_archive',
      ...Array.from({ length: ATTEMPTS }, () => 'channel_restore'),
    ]);
    expect(ATTEMPTS).toBeGreaterThan(1);
    // Save again: the archive already went out, so the restore and the
    // settings follow it, after its time.
    restoreFailing = false;
    await expect(win.makeAdminsOnly(ADMINS_SETTINGS)).resolves.toBe(true);
    expect(win.sent.map((event) => event.eventType)).toEqual([
      'channel_archive',
      'channel_restore',
      'channel_update',
    ]);
    expect(win.sent[1].timestamp).toBeGreaterThan(win.sent[0].timestamp);
    expect(win.sent[2].timestamp).toBeGreaterThan(win.sent[1].timestamp);
  });

  it('Save again after a failed settings change sends only that change', async () => {
    holdKey('g', GROUP_KEY);
    holdKey('a', ADMIN_KEY);
    let updateFailing = true;
    const win = window_({
      publishFails: (type) => type === 'channel_update' && updateFailing,
    });
    await expect(win.makeAdminsOnly(ADMINS_SETTINGS)).rejects.toThrow(
      'main said no'
    );
    updateFailing = false;
    await expect(win.makeAdminsOnly(ADMINS_SETTINGS)).resolves.toBe(true);
    expect(win.sent.map((event) => event.eventType)).toEqual([
      'channel_archive',
      'channel_restore',
      'channel_update',
    ]);
    expect(win.sent[2].timestamp).toBeGreaterThan(win.sent[1].timestamp);
  });

  it('seals the archive for members even where the list already says admins read it (changed meanwhile)', async () => {
    holdKey('g', GROUP_KEY);
    holdKey('a', ADMIN_KEY);
    const win = window_({ room: { ...ROOM, readMode: 'admins' } });
    await expect(win.makeAdminsOnly(ADMINS_SETTINGS)).resolves.toBe(true);
    expect(
      win.sent.map((event) => parseE2eEnvelope(event.encryptedPayload)?.s)
    ).toEqual(['g', 'a', 'a']);
  });

  it('stops, sending nothing more, when the archive goes nowhere (no longer an admin)', async () => {
    holdKey('g', GROUP_KEY);
    holdKey('a', ADMIN_KEY);
    const win = window_({ isAdmin: false });
    await expect(win.makeAdminsOnly(ADMINS_SETTINGS)).resolves.toBe(false);
    expect(win.publishReticulumChatEvent).not.toHaveBeenCalled();
    expect(win.moveRef.current).toBeNull();
  });

  it('starts again with the archive for another channel', async () => {
    holdKey('g', GROUP_KEY);
    holdKey('a', ADMIN_KEY);
    const win = window_();
    win.moveRef.current = {
      key: `${GROUP}:ch-other`,
      timestamp: 5,
      restored: true,
    };
    await expect(win.makeAdminsOnly(ADMINS_SETTINGS)).resolves.toBe(true);
    expect(win.sent.map((event) => event.eventType)).toEqual([
      'channel_archive',
      'channel_restore',
      'channel_update',
    ]);
  });
});

describe("the channel settings dialog's save", () => {
  const channels = [
    {
      channelId: 'm0',
      categoryId: 'cat',
      readMode: 'members',
      position: 0,
      name: 'm0',
    },
    {
      channelId: 'A',
      categoryId: 'cat',
      readMode: 'admins',
      position: 1,
      name: 'A',
    },
    {
      channelId: 'm1',
      categoryId: 'cat',
      readMode: 'members',
      position: 1,
      name: 'm1',
    },
    {
      channelId: 'm2',
      categoryId: 'cat',
      readMode: 'members',
      position: 2,
      name: 'm2',
    },
  ];

  const save = async (
    editing: Record<string, unknown>,
    accessMode: string,
    {
      encrypts = true,
      made = async () => true,
    }: {
      encrypts?: boolean;
      made?: (settings: Record<string, unknown>) => Promise<boolean>;
    } = {}
  ) => {
    const order: string[] = [];
    const publishReticulumChannelMetadata = vi.fn(
      async (
        eventType: string,
        payload: Record<string, unknown>,
        options: Record<string, unknown> = {}
      ) => {
        order.push(`${eventType}:${payload.channelId}`);
        return {
          event: { eventId: `${eventType}-1`, timestamp: 2_000 },
          options,
        };
      }
    );
    const makeReticulumChannelAdminsOnly = vi.fn(made);
    const closeReticulumChannelSettings = vi.fn();
    const setReticulumChannelError = vi.fn();
    const persistReticulumChannelOrder = vi.fn(async () => {
      order.push('renumber');
    });
    const fn = lift('saveReticulumChannelSettings', {
      closeReticulumChannelSettings,
      editingReticulumChannel: editing,
      isAdminsOnlyChannel,
      isReticulumSystemChannelId: (id: string) => id === 'general',
      makeReticulumChannelAdminsOnly,
      normalizeReticulumDisplayName: (value: string) => value,
      openReticulumCategoryToMembers: vi.fn(async () => {}),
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
      reticulumChannelsByCategory: new Map([['cat', channels]]),
      reticulumChannelsForSelectedGroup: channels,
      reticulumDisplayNameKey: (value: unknown) => String(value),
      reticulumPositionsPerAudience: encrypts,
      setReticulumChannelError,
      t: (key: string) => key,
    });
    await fn();
    return {
      closeReticulumChannelSettings,
      makeReticulumChannelAdminsOnly,
      order,
      persistReticulumChannelOrder,
      publishReticulumChannelMetadata,
      setReticulumChannelError,
    };
  };

  it("makes a members channel admins only through the archive, at its place in the admins' list, leaving members' numbers alone", async () => {
    const result = await save(channels[2], 'admins');
    expect(result.makeReticulumChannelAdminsOnly).toHaveBeenCalledTimes(1);
    expect(result.makeReticulumChannelAdminsOnly.mock.calls[0][0]).toEqual({
      channelId: 'm1',
      categoryId: 'cat',
      name: 'm1',
      // Third in the list admins see (m0, A, m1, m2).
      position: 2,
      writeMode: 'admins',
      readMode: 'admins',
      expiryDurationMs: 0,
    });
    expect(result.order).toEqual([]);
    expect(result.persistReticulumChannelOrder).not.toHaveBeenCalled();
    expect(result.closeReticulumChannelSettings).toHaveBeenCalled();
  });

  it('keeps the dialog open, saying why, when it could not be made admins only', async () => {
    const result = await save(channels[2], 'admins', {
      made: async () => {
        throw new Error('group:chat_e2e.send_wait.no_admin_key');
      },
    });
    expect(result.setReticulumChannelError).toHaveBeenCalledWith(
      'group:chat_e2e.send_wait.no_admin_key'
    );
    expect(result.closeReticulumChannelSettings).not.toHaveBeenCalled();
    const stopped = await save(channels[2], 'admins', {
      made: async () => false,
    });
    expect(stopped.closeReticulumChannelSettings).not.toHaveBeenCalled();
  });

  it("sends one settings change, as before, in a group that doesn't encrypt", async () => {
    const result = await save(channels[2], 'admins', { encrypts: false });
    expect(result.makeReticulumChannelAdminsOnly).not.toHaveBeenCalled();
    expect(result.order).toEqual(['channel_update:m1']);
    expect(
      result.publishReticulumChannelMetadata.mock.calls[0][1]
    ).toMatchObject({ readMode: 'admins', position: 1 });
  });

  it('opens an admins-only channel to members with its settings, then a restore sealed with the group key after them', async () => {
    const result = await save(channels[1], 'members');
    expect(result.makeReticulumChannelAdminsOnly).not.toHaveBeenCalled();
    expect(result.order).toEqual([
      'channel_update:A',
      'channel_restore:A',
      'renumber',
    ]);
    expect(
      result.publishReticulumChannelMetadata.mock.calls[0][1]
    ).toMatchObject({ readMode: 'members' });
    expect(result.publishReticulumChannelMetadata.mock.calls[1][1]).toEqual({
      channelId: 'A',
    });
    expect(result.publishReticulumChannelMetadata.mock.calls[1][2]).toEqual({
      channelReadMode: 'members',
      notBefore: 2_001,
    });
  });

  it("sends no restore when opening a channel in a group that doesn't encrypt", async () => {
    const result = await save(channels[1], 'members', { encrypts: false });
    expect(result.order[0]).toBe('channel_update:A');
    expect(result.order).not.toContain('channel_restore:A');
  });
});

describe('the seal point', () => {
  it('passes the channel readers and earliest time it is given to the publish path', async () => {
    const publishReticulumGroupChatEvent = vi.fn(async () => ({
      success: true,
      event: { eventId: 'sent-1', timestamp: 7 },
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
      window: {
        reticulumChat: { applyChannelMetadata: vi.fn(async () => ({})) },
      },
    });
    const result = await publishMetadata(
      'channel_restore',
      { channelId: 'ch-room' },
      { refresh: false, channelReadMode: 'admins', notBefore: 6 }
    );
    expect(publishReticulumGroupChatEvent).toHaveBeenCalledWith({
      payload: JSON.stringify({ channelId: 'ch-room' }),
      eventType: 'channel_restore',
      channelId: 'ch-room',
      nextReadMode: undefined,
      channelReadMode: 'admins',
      notBefore: 6,
    });
    expect(result.event.eventId).toBe('sent-1');
  });
});
