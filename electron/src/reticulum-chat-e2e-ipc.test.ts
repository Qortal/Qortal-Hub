import { describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import nacl from 'tweetnacl';
import { base58Encode, deriveAddressFromPublicKey } from './presence';
import { ReticulumChatManager } from './reticulum-chat';
import {
  normalizeReticulumChatE2eKeysInput,
  registerReticulumChatE2eIpc,
  reticulumChatAdminGroupsStaleForRenderer,
  reticulumChatGroupKeyNoticeForRenderer,
  reticulumChatKeysNeededForRenderer,
  RETICULUM_CHAT_E2E_MAX_DM_KEYS_PER_CALL,
  type ReticulumChatE2eIpcDeps,
  type ReticulumChatE2eIpcManager,
} from './reticulum-chat-e2e-ipc';
import { bytesToBase64, keyFingerprint } from './reticulum-e2e';

const GROUP_ID = 4242;
const CONVERSATION_ID = 'a'.repeat(64);

function keyBytes(fill: number): Uint8Array {
  const bytes = new Uint8Array(32).fill(fill);
  bytes[0] = 1;
  return bytes;
}

const KEY = bytesToBase64(keyBytes(7));

function identity() {
  const kp = nacl.sign.keyPair();
  const publicKey = base58Encode(kp.publicKey);
  return { address: deriveAddressFromPublicKey(publicKey), publicKey };
}

const ACCOUNT = identity().address;

function tempDbPath(): string {
  return path.join(
    fs.mkdtempSync(path.join(os.tmpdir(), 'reticulum-chat-e2e-ipc-test-')),
    'reticulum-chat.db'
  );
}

function makeManager(options: { admin?: boolean } = {}) {
  const local = identity();
  const manager = new ReticulumChatManager({
    dbPath: tempDbPath(),
    validateGroupMember: async () => true,
    validateGroupAdmin: async () => options.admin === true,
  });
  manager.setLocalDmAddresses([local.address]);
  manager.setLocalGroupMemberships([
    {
      groupId: GROUP_ID,
      isAdmin: options.admin === true,
      localAddress: local.address,
    } as any,
  ]);
  return { manager, local };
}

type Handler = (event: unknown, ...args: unknown[]) => unknown;

function registerWith(
  manager: Partial<ReticulumChatE2eIpcManager> | null,
  overrides: Partial<ReticulumChatE2eIpcDeps> = {}
) {
  const handlers = new Map<string, Handler>();
  let generation = 3;
  let registered: number | null = 3;
  const deps: ReticulumChatE2eIpcDeps = {
    assertHubMainFrame: vi.fn((event: any) => {
      if (event?.frame !== 'hub-main')
        throw new Error('QAPP_PERMISSION_DENIED');
    }),
    getManager: () => manager as ReticulumChatE2eIpcManager | null,
    accountGeneration: () => generation,
    registeredAccountGeneration: () => registered,
    isChatEnabled: () => true,
    ...overrides,
  };
  registerReticulumChatE2eIpc(
    { handle: (channel, listener) => handlers.set(channel, listener) },
    deps
  );
  const hub = { frame: 'hub-main' };
  return {
    deps,
    hub,
    call: (channel: string, event: unknown, ...args: unknown[]) =>
      handlers.get(channel)!(event, ...args),
    signOut: () => {
      generation += 1;
    },
    register: () => {
      registered = generation;
    },
  };
}

describe('normalizeReticulumChatE2eKeysInput', () => {
  it('copies only the known fields of well-formed entries', () => {
    const fingerprint = keyFingerprint(keyBytes(7));
    const result = normalizeReticulumChatE2eKeysInput({
      account: ACCOUNT,
      dm: [{ conversationId: CONVERSATION_ID, key: KEY, extra: 'x' }],
      group: [
        {
          groupId: GROUP_ID,
          scope: 'g',
          keyNumber: 2,
          fingerprint,
          key: KEY,
          nonce: 'bm9uY2U=',
          openedPayload: 'planted',
        },
      ],
    });
    expect(result).toEqual({
      value: {
        account: ACCOUNT,
        dm: [{ conversationId: CONVERSATION_ID, key: KEY }],
        group: [
          {
            groupId: GROUP_ID,
            scope: 'g',
            keyNumber: 2,
            fingerprint,
            key: KEY,
            nonce: 'bm9uY2U=',
          },
        ],
      },
      rejected: 0,
    });
  });

  it("copies whether a current admin's file holds a key, and refuses any other value", () => {
    const entry = { groupId: GROUP_ID, scope: 'g', keyNumber: 2, key: KEY };
    const result = normalizeReticulumChatE2eKeysInput({
      group: [
        { ...entry, heldByCurrentAdmin: true },
        { ...entry, keyNumber: 3, heldByCurrentAdmin: false },
        { ...entry, keyNumber: 4, heldByCurrentAdmin: 'yes' },
        { ...entry, keyNumber: 5, heldByCurrentAdmin: 1 },
      ],
    });
    expect(result).toEqual({
      value: {
        dm: [],
        group: [
          { ...entry, heldByCurrentAdmin: true },
          { ...entry, keyNumber: 3 },
        ],
      },
      rejected: 2,
    });
  });

  it('leaves out and counts entries with a wrong shape', () => {
    const bad = [
      { conversationId: 'A'.repeat(64), key: KEY },
      { conversationId: CONVERSATION_ID, key: KEY.replace('=', '') },
      // Base64 with stray bits in its last character: a second spelling.
      { conversationId: CONVERSATION_ID, key: `${KEY.slice(0, 42)}B=` },
      { conversationId: CONVERSATION_ID, key: 'AAAA' },
      null,
      'text',
    ];
    const badGroup = [
      { groupId: 0, scope: 'g', keyNumber: 1, key: KEY },
      { groupId: GROUP_ID, scope: 'd', keyNumber: 1, key: KEY },
      { groupId: GROUP_ID, scope: 'g', keyNumber: 1_000_000_000, key: KEY },
      { groupId: GROUP_ID, scope: 'g', keyNumber: 1.5, key: KEY },
      // A group key gets the same canonical check as a DM key.
      {
        groupId: GROUP_ID,
        scope: 'g',
        keyNumber: 1,
        key: `${KEY.slice(0, 42)}B=`,
      },
      { groupId: '4242', scope: 'g', keyNumber: 1, key: KEY },
      {
        groupId: GROUP_ID,
        scope: 'g',
        keyNumber: 1,
        key: KEY,
        fingerprint: 'X',
      },
      { groupId: GROUP_ID, scope: 'g', keyNumber: 1, key: KEY, nonce: 5 },
      {
        groupId: GROUP_ID,
        scope: 'g',
        keyNumber: 1,
        key: KEY,
        nonce: 'n'.repeat(257),
      },
    ];
    const result = normalizeReticulumChatE2eKeysInput({
      dm: [...bad, { conversationId: CONVERSATION_ID, key: KEY }],
      group: badGroup,
    });
    expect(result?.value.dm).toEqual([
      { conversationId: CONVERSATION_ID, key: KEY },
    ]);
    expect(result?.value.group).toEqual([]);
    expect(result?.rejected).toBe(bad.length + badGroup.length);
  });

  it('refuses a call with the wrong shape as a whole', () => {
    expect(normalizeReticulumChatE2eKeysInput(null)).toBeNull();
    expect(normalizeReticulumChatE2eKeysInput([])).toBeNull();
    expect(normalizeReticulumChatE2eKeysInput({ dm: {} })).toBeNull();
    expect(normalizeReticulumChatE2eKeysInput({ group: 'x' })).toBeNull();
    expect(normalizeReticulumChatE2eKeysInput({ account: 7 })).toBeNull();
    expect(
      normalizeReticulumChatE2eKeysInput({ account: 'not an address!' })
    ).toBeNull();
    expect(
      normalizeReticulumChatE2eKeysInput({
        dm: new Array(RETICULUM_CHAT_E2E_MAX_DM_KEYS_PER_CALL + 1).fill({
          conversationId: CONVERSATION_ID,
          key: KEY,
        }),
      })
    ).toBeNull();
    class Shaped {
      dm = [];
    }
    expect(normalizeReticulumChatE2eKeysInput(new Shaped())).toBeNull();
  });
});

describe('the key IPC handlers', () => {
  it('refuse every call from anything but the main frame of Hub', () => {
    const setE2eKeys = vi.fn(() => ({ ok: true }));
    const markE2eGroup = vi.fn(() => ({ ok: true }));
    const getE2eGroupIds = vi.fn(() => [7]);
    const { call } = registerWith({ setE2eKeys, markE2eGroup, getE2eGroupIds });
    const qappFrame = { frame: 'q-app' };
    expect(() =>
      call('reticulumChat:setE2eKeys', qappFrame, {
        dm: [{ conversationId: CONVERSATION_ID, key: KEY }],
      })
    ).toThrow('QAPP_PERMISSION_DENIED');
    expect(() => call('reticulumChat:getE2eGroups', qappFrame)).toThrow(
      'QAPP_PERMISSION_DENIED'
    );
    expect(() =>
      call('reticulumChat:markE2eGroup', qappFrame, 7, 'recipients')
    ).toThrow('QAPP_PERMISSION_DENIED');
    expect(setE2eKeys).not.toHaveBeenCalled();
    expect(markE2eGroup).not.toHaveBeenCalled();
    expect(getE2eGroupIds).not.toHaveBeenCalled();
  });

  it('take keys only for an account registered since the last sign-out', () => {
    const setE2eKeys = vi.fn(() => ({
      ok: true,
      added: {
        conversations: [CONVERSATION_ID],
        groupScopes: [],
        rejected: 0,
      },
    }));
    const { call, hub, signOut, register } = registerWith({ setE2eKeys });
    const input = {
      account: ACCOUNT,
      dm: [{ conversationId: CONVERSATION_ID, key: KEY }, { bad: true }],
    };
    expect(call('reticulumChat:setE2eKeys', hub, input)).toEqual({
      success: true,
      added: { conversations: [CONVERSATION_ID], groupScopes: [], rejected: 1 },
    });
    expect(setE2eKeys).toHaveBeenLastCalledWith({
      account: ACCOUNT,
      dm: [{ conversationId: CONVERSATION_ID, key: KEY }],
      group: [],
    });
    signOut();
    expect(call('reticulumChat:setE2eKeys', hub, input)).toEqual({
      success: false,
      error: 'account_changed',
    });
    expect(call('reticulumChat:markE2eGroup', hub, 7, 'recipients')).toEqual({
      success: false,
      error: 'account_changed',
    });
    expect(setE2eKeys).toHaveBeenCalledTimes(1);
    register();
    expect(call('reticulumChat:setE2eKeys', hub, input)).toMatchObject({
      success: true,
    });
  });

  it('answers which recorded groups hold sealed events stored here, from one read', () => {
    const getE2eGroupIds = vi.fn(() => [5, 7, 9]);
    const getE2eGroupRecords = vi.fn(() => [
      { groupId: 5, envelopeStored: false },
      { groupId: 7, envelopeStored: true },
      { groupId: 9, envelopeStored: false },
    ]);
    const { call, hub } = registerWith({ getE2eGroupIds, getE2eGroupRecords });
    expect(call('reticulumChat:getE2eGroups', hub)).toEqual({
      success: true,
      groupIds: [5, 7, 9],
      envelopeStoredGroupIds: [7],
    });
    expect(getE2eGroupRecords).toHaveBeenCalledTimes(1);
    expect(getE2eGroupIds).not.toHaveBeenCalled();
    // A manager without the records answers the IDs alone (flag unknown).
    const older = registerWith({ getE2eGroupIds });
    expect(older.call('reticulumChat:getE2eGroups', older.hub)).toEqual({
      success: true,
      groupIds: [5, 7, 9],
    });
    const failing = registerWith({
      getE2eGroupIds,
      getE2eGroupRecords: vi.fn(() => {
        throw new Error('db');
      }),
    });
    expect(failing.call('reticulumChat:getE2eGroups', failing.hub)).toEqual({
      success: false,
      groupIds: [],
      error: 'read_failed',
    });
  });

  it("pass main's refusals on, and say when nothing runs", () => {
    const manager = {
      setE2eKeys: vi.fn(() => ({ ok: false, reason: 'locked' })),
      getE2eGroupIds: vi.fn(() => {
        throw new Error('db');
      }),
      markE2eGroup: vi.fn(() => ({ ok: false, reason: 'no_account' })),
    };
    const { call, hub } = registerWith(manager);
    const input = { dm: [{ conversationId: CONVERSATION_ID, key: KEY }] };
    expect(call('reticulumChat:setE2eKeys', hub, input)).toEqual({
      success: false,
      error: 'locked',
    });
    expect(call('reticulumChat:setE2eKeys', hub, { dm: 'x' })).toEqual({
      success: false,
      error: 'invalid',
    });
    expect(call('reticulumChat:getE2eGroups', hub)).toEqual({
      success: false,
      groupIds: [],
      error: 'read_failed',
    });
    expect(call('reticulumChat:markE2eGroup', hub, 7, 'recipients')).toEqual({
      success: false,
      error: 'no_account',
    });
    expect(call('reticulumChat:markE2eGroup', hub, 7, 'other')).toEqual({
      success: false,
      error: 'invalid',
    });
    expect(call('reticulumChat:markE2eGroup', hub, -1, 'key_notice')).toEqual({
      success: false,
      error: 'invalid',
    });
    expect(manager.markE2eGroup).toHaveBeenCalledTimes(1);

    const stopped = registerWith(null);
    expect(stopped.call('reticulumChat:setE2eKeys', hub, input)).toEqual({
      success: false,
      error: 'not_running',
    });
    expect(stopped.call('reticulumChat:getE2eGroups', hub)).toEqual({
      success: false,
      groupIds: [],
      error: 'not_running',
    });
  });

  it('never takes keys before any account was registered', () => {
    const setE2eKeys = vi.fn(() => ({ ok: true }));
    const { call, hub } = registerWith(
      { setE2eKeys },
      { registeredAccountGeneration: () => null }
    );
    expect(
      call('reticulumChat:setE2eKeys', hub, {
        dm: [{ conversationId: CONVERSATION_ID, key: KEY }],
      })
    ).toEqual({ success: false, error: 'account_changed' });
    expect(setE2eKeys).not.toHaveBeenCalled();
  });
});

describe('the key notice IPC handler', () => {
  const NOTICE = {
    groupId: GROUP_ID,
    scope: 'g',
    keyNumber: 4,
    fingerprint: '0123456789abcdef',
    memberCount: 12,
    kind: 'f',
  };
  const manager = (
    sendGroupKeyNotice: ReticulumChatE2eIpcManager['sendGroupKeyNotice'],
    locked = false
  ) => ({ sendGroupKeyNotice, isLocked: () => locked });

  it('refuses a call from anything but the main frame of Hub', async () => {
    const send = vi.fn(async () => ({
      ok: true as const,
      routed: true,
      direct: 1,
    }));
    const { call } = registerWith(manager(send));
    await expect(
      call('reticulumChat:sendGroupKeyNotice', { frame: 'q-app' }, NOTICE)
    ).rejects.toThrow('QAPP_PERMISSION_DENIED');
    expect(send).not.toHaveBeenCalled();
  });

  it('hands main exactly the checked fields, and its answer back', async () => {
    const send = vi.fn(async () => ({
      ok: true as const,
      routed: true,
      direct: 2,
    }));
    const { call, hub } = registerWith(manager(send));
    await expect(
      call('reticulumChat:sendGroupKeyNotice', hub, {
        ...NOTICE,
        publisher: 'injected',
      })
    ).resolves.toEqual({ success: true, routed: true, direct: 2 });
    expect(send).toHaveBeenCalledWith(NOTICE);
    send.mockResolvedValueOnce({ ok: false, error: 'not_admin' } as any);
    await expect(
      call('reticulumChat:sendGroupKeyNotice', hub, NOTICE)
    ).resolves.toEqual({ success: false, error: 'not_admin' });
    send.mockRejectedValueOnce(new Error('boom'));
    await expect(
      call('reticulumChat:sendGroupKeyNotice', hub, NOTICE)
    ).resolves.toEqual({ success: false, error: 'error' });
  });

  it('refuses a bad shape, a stopped or switched-off chat, a lock and a signed-out account', async () => {
    const send = vi.fn(async () => ({
      ok: true as const,
      routed: true,
      direct: 0,
    }));
    const valid = registerWith(manager(send));
    for (const notice of [
      null,
      { ...NOTICE, groupId: 0 },
      { ...NOTICE, scope: 'd' },
      { ...NOTICE, fingerprint: 'ABC' },
      { ...NOTICE, kind: 'x' },
    ]) {
      await expect(
        valid.call('reticulumChat:sendGroupKeyNotice', valid.hub, notice)
      ).resolves.toEqual({ success: false, error: 'invalid' });
    }
    const off = registerWith(manager(send), {
      isChatEnabled: async () => false,
    });
    await expect(
      off.call('reticulumChat:sendGroupKeyNotice', off.hub, NOTICE)
    ).resolves.toEqual({ success: false, error: 'not_running' });
    const failing = registerWith(manager(send), {
      isChatEnabled: async () => {
        throw new Error('settings unreadable');
      },
    });
    await expect(
      failing.call('reticulumChat:sendGroupKeyNotice', failing.hub, NOTICE)
    ).resolves.toEqual({ success: false, error: 'not_running' });
    const stopped = registerWith(null);
    await expect(
      stopped.call('reticulumChat:sendGroupKeyNotice', stopped.hub, NOTICE)
    ).resolves.toEqual({ success: false, error: 'not_running' });
    const locked = registerWith(manager(send, true));
    await expect(
      locked.call('reticulumChat:sendGroupKeyNotice', locked.hub, NOTICE)
    ).resolves.toEqual({ success: false, error: 'locked' });
    valid.signOut();
    await expect(
      valid.call('reticulumChat:sendGroupKeyNotice', valid.hub, NOTICE)
    ).resolves.toEqual({ success: false, error: 'no_account' });
    expect(send).not.toHaveBeenCalled();
  });
});

describe('key notices for the renderer', () => {
  const hub = (isAdmin: boolean, locked = false) => ({
    isLocalGroupAdmin: () => isAdmin,
    isLocked: () => locked,
  });
  const notice = {
    groupId: GROUP_ID,
    scope: 'g',
    keyNumber: 4,
    fingerprint: '0123456789abcdef',
    memberCount: 12,
    kind: 'n',
    signer: ACCOUNT,
    receivedAt: 1_000,
  };

  it('copies a checked notice field by field', () => {
    expect(
      reticulumChatGroupKeyNoticeForRenderer(
        { ...notice, extra: 'dropped' },
        hub(false)
      )
    ).toEqual(notice);
  });

  it("never passes an admin-key notice to a non-admin's window", () => {
    const adminKey = { ...notice, scope: 'a' };
    expect(
      reticulumChatGroupKeyNoticeForRenderer(adminKey, hub(false))
    ).toBeNull();
    expect(reticulumChatGroupKeyNoticeForRenderer(adminKey, hub(true))).toEqual(
      adminKey
    );
  });

  it('passes nothing on while locked, nor a bad shape', () => {
    expect(
      reticulumChatGroupKeyNoticeForRenderer(notice, hub(true, true))
    ).toBeNull();
    for (const payload of [
      null,
      { ...notice, groupId: 0 },
      { ...notice, keyNumber: 0 },
      { ...notice, signer: '' },
      { ...notice, signer: 'not an address' },
      { ...notice, receivedAt: -1 },
      { ...notice, kind: 'r' },
    ]) {
      expect(
        reticulumChatGroupKeyNoticeForRenderer(payload, hub(true))
      ).toBeNull();
    }
  });
});

describe('adminGroupsStale for the renderer', () => {
  const hub = (locked = false) => ({ isLocked: () => locked });

  it('passes on the group and the account it is for, field by field', () => {
    expect(
      reticulumChatAdminGroupsStaleForRenderer(
        { groupId: GROUP_ID, account: ACCOUNT, extra: 'dropped' },
        hub()
      )
    ).toEqual({ groupId: GROUP_ID, account: ACCOUNT });
  });

  it('passes nothing on while locked, nor a bad shape', () => {
    const stale = { groupId: GROUP_ID, account: ACCOUNT };
    expect(reticulumChatAdminGroupsStaleForRenderer(stale, hub(true))).toBe(
      null
    );
    for (const payload of [
      null,
      { ...stale, groupId: 0 },
      { ...stale, groupId: '4242' },
      { ...stale, account: '' },
      { ...stale, account: 'not an address' },
    ]) {
      expect(reticulumChatAdminGroupsStaleForRenderer(payload, hub())).toBe(
        null
      );
    }
  });
});

describe('keysNeeded for the renderer', () => {
  const admin = (isAdmin: boolean, locked = false) => ({
    isLocalGroupAdmin: () => isAdmin,
    isLocked: () => locked,
  });

  it('never asks a non-admin for the admin key list', () => {
    const need = { groupId: GROUP_ID, scope: 'a', keyNumber: 4 };
    expect(reticulumChatKeysNeededForRenderer(need, admin(false))).toBeNull();
    expect(reticulumChatKeysNeededForRenderer(need, admin(true))).toEqual(need);
    expect(
      reticulumChatKeysNeededForRenderer({ ...need, scope: 'g' }, admin(false))
    ).toEqual({ ...need, scope: 'g' });
  });

  it('passes on the fingerprint of the key main lacks, and nothing that isn’t one', () => {
    const fingerprint = keyFingerprint(keyBytes(8));
    const need = { groupId: GROUP_ID, scope: 'g', keyNumber: 4, fingerprint };
    expect(
      reticulumChatKeysNeededForRenderer(
        { ...need, openedPayload: 'planted' },
        admin(false)
      )
    ).toEqual(need);
    for (const bad of ['', 'F'.repeat(16), 'a'.repeat(15), 7]) {
      expect(
        reticulumChatKeysNeededForRenderer(
          { ...need, fingerprint: bad },
          admin(true)
        )
      ).toBeNull();
    }
  });

  it('passes nothing on while locked, nor a bad shape', () => {
    expect(
      reticulumChatKeysNeededForRenderer(
        { groupId: GROUP_ID, scope: 'g', keyNumber: 4 },
        admin(true, true)
      )
    ).toBeNull();
    for (const payload of [
      null,
      { groupId: 0, scope: 'g', keyNumber: 1 },
      { groupId: GROUP_ID, scope: 'd', keyNumber: 1 },
      { groupId: GROUP_ID, scope: 'g', keyNumber: 0 },
    ]) {
      expect(reticulumChatKeysNeededForRenderer(payload, admin(true))).toBe(
        null
      );
    }
  });
});

describe('the manager side', () => {
  it('reports which keys were new', () => {
    const { manager, local } = makeManager();
    const result = manager.setE2eKeys({
      account: local.address,
      dm: [{ conversationId: CONVERSATION_ID, key: KEY }],
      group: [{ groupId: GROUP_ID, scope: 'g', keyNumber: 1, key: KEY }],
    });
    expect(result.added).toEqual({
      conversations: [CONVERSATION_ID],
      groupScopes: [{ groupId: GROUP_ID, scope: 'g' }],
      rejected: 0,
    });
    manager.close();
  });

  it('drops (zeroes) the keys when the account signs out or switches', () => {
    const { manager, local } = makeManager();
    const key = keyBytes(9);
    const store = (manager as any).e2eKeys;
    expect(
      manager.setE2eKeys({
        account: local.address,
        dm: [{ conversationId: CONVERSATION_ID, key }],
      }).ok
    ).toBe(true);
    const held = store.dmKeys.get(CONVERSATION_ID) as Uint8Array;
    expect(held.some((byte) => byte !== 0)).toBe(true);
    manager.setLocalDmAddresses([]);
    expect(store.keyAccount).toBeNull();
    expect(held.every((byte) => byte === 0)).toBe(true);

    const other = identity();
    manager.setLocalDmAddresses([local.address]);
    manager.setE2eKeys({
      account: local.address,
      dm: [{ conversationId: CONVERSATION_ID, key: keyBytes(9) }],
    });
    const heldAgain = store.dmKeys.get(CONVERSATION_ID) as Uint8Array;
    manager.setLocalDmAddresses([other.address]);
    expect(store.keyAccount).toBeNull();
    expect(heldAgain.every((byte) => byte === 0)).toBe(true);
    manager.close();
  });

  it('keeps the keys when the same account registers again', () => {
    const { manager, local } = makeManager();
    manager.setE2eKeys({
      account: local.address,
      dm: [{ conversationId: CONVERSATION_ID, key: KEY }],
    });
    manager.setLocalDmAddresses([local.address]);
    expect((manager as any).e2eKeys.keyAccount).toBe(local.address);
    manager.close();
  });

  it('marks a group for Hub only while signed in and unlocked', () => {
    const { manager } = makeManager();
    const db = (manager as any).db;
    const mark = vi.spyOn(db, 'markE2eGroup');
    expect(manager.markE2eGroup(GROUP_ID, 'recipients')).toEqual({ ok: true });
    expect(mark).toHaveBeenLastCalledWith(
      GROUP_ID,
      'recipients',
      expect.any(Number)
    );
    expect(manager.markE2eGroup(0, 'recipients')).toEqual({
      ok: false,
      reason: 'invalid',
    });
    expect(
      manager.markE2eGroup(GROUP_ID, 'envelope_stored' as 'recipients')
    ).toEqual({ ok: false, reason: 'invalid' });
    manager.setLocked(true);
    expect(manager.markE2eGroup(GROUP_ID, 'key_notice')).toEqual({
      ok: false,
      reason: 'locked',
    });
    manager.setLocked(false);
    manager.setLocalDmAddresses([]);
    expect(manager.markE2eGroup(GROUP_ID, 'key_notice')).toEqual({
      ok: false,
      reason: 'no_account',
    });
    expect(mark).toHaveBeenCalledTimes(1);
    manager.close();
  });

  it('lists the marked groups from the database', () => {
    const { manager } = makeManager();
    const db = (manager as any).db;
    // The SQL itself runs in the scenario harness (e2e-group-marker).
    vi.spyOn(db, 'listE2eGroupIds').mockReturnValue([7, GROUP_ID]);
    expect(manager.getE2eGroupIds()).toEqual([7, GROUP_ID]);
    manager.close();
  });

  it('knows which groups the account admins', () => {
    const { manager } = makeManager({ admin: true });
    expect(manager.isLocalGroupAdmin(GROUP_ID)).toBe(true);
    expect(manager.isLocalGroupAdmin(GROUP_ID + 1)).toBe(false);
    manager.close();
    const plain = makeManager();
    expect(plain.manager.isLocalGroupAdmin(GROUP_ID)).toBe(false);
    plain.manager.close();
  });
});
