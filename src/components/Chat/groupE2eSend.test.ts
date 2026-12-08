import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  envelopeBytes,
  keyFingerprint,
  openPayload,
  parseE2eEnvelope,
} from '../../../electron/src/reticulum-e2e';
import { ReticulumChatE2eKeyStore } from '../../../electron/src/reticulum-chat-e2e-keys';
import type { ReticulumChatEvent } from '../../../electron/src/reticulum-chat';
import {
  buildGroupEventPayload,
  GROUP_SEND_AWAIT_MAX_MS,
  groupComposerE2eState,
  GroupSendWaitError,
  groupEnvelopeExpiry,
  groupPayloadSentBytes,
  isGroupSendWaitError,
  payloadExpiryDurationMs,
  plainBytesWithin,
  groupWelcomeMayGo,
  previewGroupSend,
  resolveGroupSendPlan,
  zeroGroupSendPlan,
  type GroupSendPlan,
} from './groupE2eSend';
import type { GroupKeyStateInfo } from '../Group/groupE2eKeyLoader';
import {
  decideGroupSend,
  groupEncrypts,
  type GroupSendDecision,
} from './groupE2eSendPolicy';

const AUTHOR = 'QauthorAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const MEMBER = 'QmemberBBBBBBBBBBBBBBBBBBBBBBBBBBB';
const GROUP = 1224;

function keyBytes(fill: number) {
  const bytes = new Uint8Array(32).fill(fill);
  bytes[0] = 7;
  return bytes;
}

function sealPlan(scope: 'g' | 'a', keyNumber = 3, fill = 9): GroupSendPlan {
  const key = keyBytes(fill);
  return {
    mode: 'seal',
    scope,
    key: { keyNumber, fingerprint: keyFingerprint(key), key },
  };
}

const plainHash = async (address: string) => `plain:${address}`;

const info = (over: Record<string, unknown> = {}) => ({
  groupId: GROUP,
  channelId: 'general',
  eventId: 'event-1',
  authorAddress: AUTHOR,
  eventType: 'message',
  ...over,
});

afterEach(() => {
  vi.useRealTimers();
});

describe('resolveGroupSendPlan', () => {
  it('returns plain and seal decisions at once', async () => {
    await expect(
      resolveGroupSendPlan({
        decide: () => ({ mode: 'plain' }),
        subscribe: () => () => {},
      })
    ).resolves.toEqual({ mode: 'plain' });
    const plan = sealPlan('g');
    if (plan.mode !== 'seal') throw new Error('test setup');
    await expect(
      resolveGroupSendPlan({
        decide: () => ({ mode: 'seal', scope: 'g', key: plan.key }),
        subscribe: () => () => {},
      })
    ).resolves.toMatchObject({ mode: 'seal', scope: 'g' });
  });

  it('refuses every wait but a newer key on its way: nothing goes plain', async () => {
    for (const reason of [
      'privacy_unknown',
      'checking',
      'check_failed',
      'no_file',
      'not_covered',
      'no_admin_key',
      'locked',
    ] as const) {
      const error = await resolveGroupSendPlan({
        decide: () => ({ mode: 'wait', reason }),
        subscribe: () => () => {},
      }).catch((caught) => caught);
      expect(isGroupSendWaitError(error)).toBe(true);
      expect(error.reason).toBe(reason);
    }
  });

  it('waits for a newer key and seals with it once it is held', async () => {
    vi.useFakeTimers();
    let now = 1_000;
    let held = false;
    let listener: (() => void) | null = null;
    const unsubscribe = vi.fn();
    const plan = sealPlan('g', 4);
    if (plan.mode !== 'seal') throw new Error('test setup');
    const decide = vi.fn(
      (): GroupSendDecision =>
        held
          ? { mode: 'seal', scope: 'g', key: plan.key }
          : { mode: 'wait', reason: 'awaiting_key', until: 1_000 + 120_000 }
    );
    const result = resolveGroupSendPlan({
      decide,
      now: () => now,
      subscribe: (cb) => {
        listener = cb;
        return unsubscribe;
      },
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(decide).toHaveBeenCalledTimes(1);
    now += 5_000;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(decide.mock.calls.length).toBeGreaterThan(1);
    held = true;
    listener?.();
    await expect(result).resolves.toMatchObject({
      mode: 'seal',
      key: { keyNumber: 4 },
    });
    expect(unsubscribe).toHaveBeenCalled();
  });

  it('seals with the newest key held once the wait ends', async () => {
    vi.useFakeTimers();
    let now = 0;
    const until = 2_500;
    const plan = sealPlan('g', 3);
    if (plan.mode !== 'seal') throw new Error('test setup');
    const decide = vi.fn(
      (): GroupSendDecision =>
        now < until
          ? { mode: 'wait', reason: 'awaiting_key', until }
          : { mode: 'seal', scope: 'g', key: plan.key }
    );
    const result = resolveGroupSendPlan({
      decide,
      now: () => now,
      subscribe: () => () => {},
    });
    for (let step = 0; step < 4; step += 1) {
      now += 1_000;
      await vi.advanceTimersByTimeAsync(1_000);
    }
    await expect(result).resolves.toMatchObject({
      mode: 'seal',
      key: { keyNumber: 3 },
    });
  });

  it('gives up after the longest wait, never plain', async () => {
    vi.useFakeTimers();
    let now = 0;
    const result = resolveGroupSendPlan({
      decide: () => ({
        mode: 'wait',
        reason: 'awaiting_key',
        until: now + 60_000,
      }),
      now: () => now,
      subscribe: () => () => {},
    }).catch((error) => error);
    for (let ms = 0; ms <= GROUP_SEND_AWAIT_MAX_MS + 2_000; ms += 1_000) {
      now += 1_000;
      await vi.advanceTimersByTimeAsync(1_000);
    }
    const error = await result;
    expect(error).toBeInstanceOf(GroupSendWaitError);
    expect(error.reason).toBe('awaiting_key');
  });
});

describe('groupEnvelopeExpiry', () => {
  it('carries a message expiry only when its sender chose one', () => {
    expect(
      groupEnvelopeExpiry({
        eventType: 'message',
        payloadExpiryDurationMs: 86_400_000,
        channelExpiryDurationMs: 2_592_000_000,
      })
    ).toEqual({ expiryDurationMs: 86_400_000 });
    // "Never" is a choice: 0.
    expect(
      groupEnvelopeExpiry({
        eventType: 'message',
        payloadExpiryDurationMs: 0,
        channelExpiryDurationMs: 2_592_000_000,
      })
    ).toEqual({ expiryDurationMs: 0 });
  });

  it("carries the channel's expiry for older Hubs when the sender chose none", () => {
    expect(
      groupEnvelopeExpiry({
        eventType: 'message',
        channelExpiryDurationMs: 2_592_000_000,
      })
    ).toEqual({ expiresInMs: 2_592_000_000 });
    expect(groupEnvelopeExpiry({ eventType: 'attachment_manifest' })).toEqual({
      expiresInMs: 0,
    });
  });

  it("carries a channel's settings expiry as its payload has it", () => {
    expect(
      groupEnvelopeExpiry({
        eventType: 'channel_create',
        payloadExpiryDurationMs: 0,
        channelExpiryDurationMs: 99,
      })
    ).toEqual({ expiryDurationMs: 0 });
    expect(
      groupEnvelopeExpiry({
        eventType: 'channel_update',
        payloadExpiryDurationMs: 604_800_000,
      })
    ).toEqual({ expiryDurationMs: 604_800_000 });
    expect(
      groupEnvelopeExpiry({
        eventType: 'channel_reorder',
        channelExpiryDurationMs: 604_800_000,
      })
    ).toEqual({});
  });

  it('carries none on edits, reactions, deletes and categories', () => {
    for (const eventType of [
      'edit',
      'delete',
      'reaction_add',
      'reaction_remove',
      'category_update',
    ]) {
      expect(
        groupEnvelopeExpiry({
          eventType,
          payloadExpiryDurationMs: 86_400_000,
          channelExpiryDurationMs: 2_592_000_000,
        })
      ).toEqual({});
    }
  });

  it('reads the payload expiry only from a JSON object', () => {
    expect(payloadExpiryDurationMs('{"expiryDurationMs":5}')).toBe(5);
    expect(payloadExpiryDurationMs('[1]')).toBeUndefined();
    expect(payloadExpiryDurationMs('nope')).toBeUndefined();
  });
});

describe('buildGroupEventPayload', () => {
  it('gives the plain payload and plain mention hashes when not sealing', async () => {
    const built = await buildGroupEventPayload({
      plan: { mode: 'plain' },
      payload: '{"messageText":"hi"}',
      info: info(),
      mentionedAddresses: [` ${MEMBER} `, MEMBER, ''],
      mentionTargets: [
        { type: 'here', groupId: GROUP },
        { type: 'user', address: MEMBER },
        { type: 'user', addressHash: 'f'.repeat(64) },
      ],
      plainMentionHash: plainHash,
    });
    expect(built).toEqual({
      encryptedPayload: '{"messageText":"hi"}',
      openedPayload: null,
      scope: null,
      mentionAddressHashes: [`plain:${MEMBER}`],
      mentionTargets: [
        { type: 'here', groupId: GROUP },
        { type: 'user', addressHash: `plain:${MEMBER}` },
        { type: 'user', addressHash: 'f'.repeat(64) },
      ],
    });
  });

  it('seals for the event and keys the mentions as main checks them', async () => {
    const plan = sealPlan('g', 3);
    if (plan.mode !== 'seal') throw new Error('test setup');
    const plaintext = '{"messageText":"secret","mentionedAddresses":[]}';
    const built = await buildGroupEventPayload({
      plan,
      payload: plaintext,
      // The renderer's channel ID, before main's normalising.
      info: info({ channelId: 'Ch-Room' }),
      mentionedAddresses: [MEMBER],
      mentionTargets: [{ type: 'user', address: MEMBER }],
      expiry: { expiresInMs: 2_592_000_000 },
      plainMentionHash: plainHash,
    });
    expect(built.scope).toBe('g');
    expect(built.openedPayload).toBe(plaintext);
    const envelope = parseE2eEnvelope(built.encryptedPayload);
    expect(envelope).toMatchObject({
      s: 'g',
      kn: 3,
      kf: plan.key.fingerprint,
      expiresInMs: 2_592_000_000,
    });
    expect(built.encryptedPayload).not.toContain('secret');
    // Opens with the event's signed fields, the channel as main signs it.
    expect(
      openPayload(built.encryptedPayload, plan.key.key, {
        groupId: GROUP,
        channelId: 'ch-room',
        eventId: 'event-1',
        authorAddress: AUTHOR,
        eventType: 'message',
      })
    ).toEqual({ ok: true, plaintext });
    // Not as another event, author, type or channel.
    for (const other of [
      { eventId: 'event-2' },
      { authorAddress: MEMBER },
      { eventType: 'edit' },
      { channelId: 'general' },
    ]) {
      expect(
        openPayload(built.encryptedPayload, plan.key.key, info(other)).ok
      ).toBe(false);
    }
    // Main's keyed mention hash for this event is the one sent.
    const store = new ReticulumChatE2eKeyStore();
    store.addKeys(MEMBER, {
      group: [{ groupId: GROUP, scope: 'g', keyNumber: 3, key: plan.key.key }],
    });
    const event = {
      eventId: 'event-1',
      groupId: GROUP,
      channelId: 'Ch-Room',
      authorAddress: AUTHOR,
      eventType: 'message',
      encryptedPayload: built.encryptedPayload,
    } as unknown as ReticulumChatEvent;
    const keyedHash = store.groupMentionHash(MEMBER, event, MEMBER);
    expect(keyedHash).toMatch(/^[0-9a-f]{64}$/);
    expect(built.mentionAddressHashes).toEqual([keyedHash]);
    expect(built.mentionTargets).toEqual([
      { type: 'user', addressHash: keyedHash },
    ]);
  });

  it('seals admins-only events so only the admin key opens them', async () => {
    const plan = sealPlan('a', 2, 5);
    if (plan.mode !== 'seal') throw new Error('test setup');
    const built = await buildGroupEventPayload({
      plan,
      payload: '{"messageText":"admins"}',
      info: info(),
      plainMentionHash: plainHash,
    });
    expect(parseE2eEnvelope(built.encryptedPayload)?.s).toBe('a');
    const store = new ReticulumChatE2eKeyStore();
    store.addKeys(MEMBER, {
      group: [{ groupId: GROUP, scope: 'g', keyNumber: 2, key: plan.key.key }],
    });
    const event = {
      ...info(),
      encryptedPayload: built.encryptedPayload,
    } as unknown as ReticulumChatEvent;
    // The same bytes held as the group key don't open it.
    expect(store.openGroupEvent(MEMBER, event).state).not.toBe('opened');
    store.addKeys(MEMBER, {
      group: [{ groupId: GROUP, scope: 'a', keyNumber: 2, key: plan.key.key }],
    });
    expect(store.openGroupEvent(MEMBER, event)).toEqual({
      state: 'opened',
      text: '{"messageText":"admins"}',
    });
  });

  it('leaves a plain user hash out of a sealed event', async () => {
    const built = await buildGroupEventPayload({
      plan: sealPlan('g'),
      payload: '{}',
      info: info(),
      mentionTargets: [
        { type: 'user', addressHash: 'f'.repeat(64) },
        { type: 'everyone', groupId: GROUP },
      ],
      plainMentionHash: plainHash,
    });
    expect(built.mentionTargets).toEqual([
      { type: 'everyone', groupId: GROUP },
    ]);
  });

  it('builds a payload from the mention targets it hashed', async () => {
    const payload = vi.fn(({ mentionTargets }) =>
      JSON.stringify({ mentionTargets })
    );
    const plan = sealPlan('g');
    if (plan.mode !== 'seal') throw new Error('test setup');
    const built = await buildGroupEventPayload({
      plan,
      payload,
      info: info(),
      mentionTargets: [{ type: 'user', address: MEMBER }],
      plainMentionHash: plainHash,
    });
    expect(payload).toHaveBeenCalledWith({
      mentionTargets: built.mentionTargets,
    });
    expect(JSON.parse(built.openedPayload || '')).toEqual({
      mentionTargets: built.mentionTargets,
    });
  });

  it('refuses text sealing would change, never sending it plain', async () => {
    await expect(
      buildGroupEventPayload({
        plan: sealPlan('g'),
        payload: '{"messageText":"\uD800"}',
        info: info(),
        plainMentionHash: plainHash,
      })
    ).rejects.toThrow();
  });
});

describe('previews and sizes', () => {
  it('zeroes the key copy a preview was handed', () => {
    const plan = sealPlan('g', 6);
    if (plan.mode !== 'seal') throw new Error('test setup');
    const preview = previewGroupSend({
      mode: 'seal',
      scope: 'g',
      key: plan.key,
    });
    expect(preview).toEqual({ mode: 'seal', scope: 'g', keyNumber: 6 });
    expect(plan.key.key.every((byte) => byte === 0)).toBe(true);
    expect(
      previewGroupSend({ mode: 'wait', reason: 'awaiting_key', until: 9 })
    ).toEqual({ mode: 'wait', reason: 'awaiting_key', until: 9 });
  });

  it('zeroes a plan once used', () => {
    const plan = sealPlan('a');
    zeroGroupSendPlan(plan);
    if (plan.mode !== 'seal') throw new Error('test setup');
    expect(plan.key.key.every((byte) => byte === 0)).toBe(true);
    expect(() => zeroGroupSendPlan({ mode: 'plain' })).not.toThrow();
  });

  it('counts the envelope a sealed payload is sent in', () => {
    expect(groupPayloadSentBytes(500, { mode: 'plain' })).toBe(500);
    expect(
      groupPayloadSentBytes(
        500,
        { mode: 'seal', scope: 'g', keyNumber: 3 },
        { expiresInMs: 2_592_000_000 }
      )
    ).toBe(
      envelopeBytes(500, {
        scope: 'g',
        keyNumber: 3,
        expiresInMs: 2_592_000_000,
      })
    );
    expect(
      groupPayloadSentBytes(500, { mode: 'seal', scope: 'g', keyNumber: 3 })
    ).toBeGreaterThan(660);
  });

  it("cuts a long text's parts to the largest size that fits once sealed", () => {
    const plain = (bytes: number) =>
      groupPayloadSentBytes(bytes, { mode: 'plain' });
    expect(plainBytesWithin(plain, 4000)).toBe(4000);
    const sealed = (bytes: number) =>
      groupPayloadSentBytes(bytes, { mode: 'seal', scope: 'g', keyNumber: 3 });
    const within = plainBytesWithin(sealed, 4000);
    expect(within).toBeLessThan(4000);
    expect(sealed(within)).toBeLessThanOrEqual(4000);
    expect(sealed(within + 1)).toBeGreaterThan(4000);
    // Nothing fits: nothing is cut to.
    expect(plainBytesWithin(() => 4001, 4000)).toBe(0);
  });
});

describe('groupComposerE2eState', () => {
  const base = {
    sendSwitchOn: true,
    reticulumChatEnabled: true,
    isAdmin: false,
    isPrivate: true as boolean | null,
    encrypts: true as boolean | null,
    groupKeyState: 'covered' as string | null,
    adminKeyCreatable: true,
    channelAdminsOnly: false,
    composer: { mode: 'seal', scope: 'g', keyNumber: 3 } as const,
    admin: { mode: 'plain' } as const,
  };

  it('refuses sending on a wait, except while a newer key is on its way', () => {
    for (const reason of [
      'privacy_unknown',
      'checking',
      'check_failed',
      'no_file',
      'no_admin_key',
      'locked',
    ] as const) {
      expect(
        groupComposerE2eState({ ...base, composer: { mode: 'wait', reason } })
      ).toMatchObject({
        waitReason: reason,
        sendBlocked: true,
        showsNotCoveredPanel: false,
      });
    }
    expect(
      groupComposerE2eState({
        ...base,
        composer: { mode: 'wait', reason: 'awaiting_key', until: 5 },
      })
    ).toMatchObject({ waitReason: 'awaiting_key', sendBlocked: false });
    expect(groupComposerE2eState(base)).toMatchObject({
      waitReason: null,
      sendBlocked: false,
    });
  });

  it('refuses a message that must be sealed where it would go plain (the seal point would refuse it)', () => {
    const plain = { ...base, composer: { mode: 'plain' } as const };
    expect(
      groupComposerE2eState({ ...plain, sealRequired: true })
    ).toMatchObject({ waitReason: 'not_encrypted', sendBlocked: true });
    // A plain message goes plain, as today.
    expect(groupComposerE2eState(plain)).toMatchObject({
      waitReason: null,
      sendBlocked: false,
    });
    // Where it seals, or waits, that decides.
    expect(
      groupComposerE2eState({ ...base, sealRequired: true })
    ).toMatchObject({ waitReason: null, sendBlocked: false });
    expect(
      groupComposerE2eState({
        ...base,
        sealRequired: true,
        composer: { mode: 'wait', reason: 'no_admin_key' },
      })
    ).toMatchObject({ waitReason: 'no_admin_key', sendBlocked: true });
    // Nothing is said with Reticulum chat off.
    expect(
      groupComposerE2eState({
        ...plain,
        sealRequired: true,
        reticulumChatEnabled: false,
      })
    ).toMatchObject({ waitReason: null, sendBlocked: false });
  });

  it('puts the not-covered panel in place of the composer only with the switch on', () => {
    const notCovered = {
      ...base,
      composer: { mode: 'wait', reason: 'not_covered' } as const,
    };
    expect(groupComposerE2eState(notCovered)).toMatchObject({
      showsNotCoveredPanel: true,
      sendBlocked: true,
    });
    // Switch off: a group that encrypts still can't send, with the notice.
    expect(
      groupComposerE2eState({ ...notCovered, sendSwitchOn: false })
    ).toMatchObject({
      showsNotCoveredPanel: false,
      sendBlocked: true,
      waitReason: 'not_covered',
    });
    // Where it can't be told whether the group encrypts, others
    // may still send plain: the notice, which says only that sending waits,
    // stands in for the panel, which says new messages can't be read.
    expect(
      groupComposerE2eState({ ...notCovered, encrypts: null })
    ).toMatchObject({
      showsNotCoveredPanel: false,
      sendBlocked: true,
      waitReason: 'not_covered',
    });
  });

  it('offers "Admins only" to admins where it can be sealed, outside admins-only channels', () => {
    const sealable = {
      ...base,
      isAdmin: true,
      admin: { mode: 'seal', scope: 'a', keyNumber: 1 } as const,
    };
    expect(groupComposerE2eState(sealable).adminsOnlyAvailable).toBe(true);
    expect(
      groupComposerE2eState({ ...sealable, isAdmin: false }).adminsOnlyAvailable
    ).toBe(false);
    expect(
      groupComposerE2eState({ ...sealable, channelAdminsOnly: true })
        .adminsOnlyAvailable
    ).toBe(false);
    // A group that doesn't encrypt: never offered (it would go plain).
    expect(
      groupComposerE2eState({ ...sealable, admin: { mode: 'plain' } })
        .adminsOnlyAvailable
    ).toBe(false);
  });

  it('offers "Create the admin key" instead where it is missing, to admins who may create it', () => {
    const missing = {
      ...base,
      isAdmin: true,
      admin: { mode: 'wait', reason: 'no_admin_key' } as const,
    };
    expect(groupComposerE2eState(missing)).toMatchObject({
      adminsOnlyAvailable: false,
      canCreateAdminKey: true,
      adminChannelNeedsAdminKey: true,
    });
    // An admin key exists that leaves this admin out, or the group key
    // doesn't cover them: no new admin key is offered, and still no
    // admins-only channel is made.
    expect(
      groupComposerE2eState({ ...missing, adminKeyCreatable: false })
    ).toMatchObject({
      canCreateAdminKey: false,
      adminChannelNeedsAdminKey: true,
    });
    expect(
      groupComposerE2eState({
        ...missing,
        admin: { mode: 'wait', reason: 'check_failed' },
      })
    ).toMatchObject({
      canCreateAdminKey: false,
      adminChannelNeedsAdminKey: false,
    });
  });

  it('says how the group stands only with the switch on', () => {
    expect(groupComposerE2eState(base).headerStatus).toBe('encrypted');
    expect(
      groupComposerE2eState({ ...base, encrypts: false }).headerStatus
    ).toBe('not_encrypted_yet');
    for (const over of [
      { encrypts: null },
      { isPrivate: false },
      { sendSwitchOn: false },
      { reticulumChatEnabled: false },
    ]) {
      expect(groupComposerE2eState({ ...base, ...over }).headerStatus).toBe(
        'none'
      );
    }
  });

  it('says "Not encrypted yet" only where the key list covers this account or there is none', () => {
    // The real policy's answer for an unrecorded private group, switch on.
    const encryptsFor = (g: GroupKeyStateInfo) =>
      groupEncrypts({ sendSwitchOn: true, isPrivate: true, keyState: { g } });
    const olderFile: GroupKeyStateInfo = {
      state: 'covered',
      marked: false,
      envelopeStored: false,
      keyNumber: 2,
    };
    const noFile: GroupKeyStateInfo = {
      state: 'no_key',
      marked: false,
      envelopeStored: false,
    };
    // The newest file leaves this account out: it may be a key an updated
    // Hub published (only those in it can read its recipients), and an
    // admin here can't publish over it (the key prompt asks another admin).
    // Whether the group encrypts can't be told there.
    const leftOut: GroupKeyStateInfo = {
      state: 'not_covered',
      marked: false,
      envelopeStored: false,
    };
    for (const isAdmin of [true, false]) {
      for (const g of [olderFile, noFile]) {
        expect(encryptsFor(g)).toBe(false);
        expect(
          groupComposerE2eState({
            ...base,
            isAdmin,
            encrypts: encryptsFor(g),
            groupKeyState: g.state,
          }).headerStatus
        ).toBe('not_encrypted_yet');
      }
      expect(encryptsFor(leftOut)).toBeNull();
      expect(
        groupComposerE2eState({
          ...base,
          isAdmin,
          encrypts: encryptsFor(leftOut),
          groupKeyState: leftOut.state,
        }).headerStatus
      ).toBe('none');
    }
    // No key state yet: nothing said.
    expect(
      groupComposerE2eState({ ...base, encrypts: false, groupKeyState: null })
        .headerStatus
    ).toBe('none');
  });
});

describe("the header's state when the group key list waits", () => {
  const ACCOUNT = 'QaccountAAAAAAAAAAAAAAAAAAAAAAAAAA';
  const base = {
    sendSwitchOn: true,
    reticulumChatEnabled: true,
    isAdmin: false,
    isPrivate: true as boolean | null,
    adminKeyCreatable: false,
    channelAdminsOnly: false,
    composer: { mode: 'plain' } as const,
    admin: { mode: 'plain' } as const,
  };
  // ChatGroup's inputs, from the real policy: whether the group encrypts and
  // what a send with the group key would do now.
  const headerFor = (
    g: GroupKeyStateInfo,
    over: { sendSwitchOn?: boolean; isAdmin?: boolean } = {}
  ) => {
    const sendSwitchOn = over.sendSwitchOn ?? true;
    const keyState = { g };
    const group = previewGroupSend(
      decideGroupSend({
        sendSwitchOn,
        isPrivate: true,
        keyState,
        wantScope: 'g',
        account: ACCOUNT,
        groupId: GROUP,
        locked: false,
        now: 1_800_000_000_000,
      })
    );
    return groupComposerE2eState({
      ...base,
      sendSwitchOn,
      isAdmin: over.isAdmin ?? false,
      encrypts: groupEncrypts({ sendSwitchOn, isPrivate: true, keyState }),
      groupKeyState: g.state,
      composer: group,
      group,
    }).headerStatus;
  };

  it('says a member the newest key file leaves out waits for it, recorded or not, never "Not encrypted yet"', () => {
    for (const g of [
      { state: 'not_covered', marked: false, envelopeStored: false },
      { state: 'not_covered', marked: true, envelopeStored: true },
    ] as GroupKeyStateInfo[]) {
      for (const isAdmin of [false, true])
        expect(headerFor(g, { isAdmin })).toBe('not_covered');
    }
  });

  it('says where no key file was found in a group that encrypts', () => {
    for (const g of [
      { state: 'error', errorReason: 'no_file', marked: true },
      { state: 'no_key', marked: true, envelopeStored: true },
    ] as GroupKeyStateInfo[]) {
      for (const isAdmin of [false, true])
        expect(headerFor(g, { isAdmin })).toBe('no_file');
    }
    // An unrecorded group without a key file isn't waiting: "Not encrypted
    // yet" as before (admins: "Turn on encryption").
    expect(
      headerFor({ state: 'no_key', marked: false, envelopeStored: false })
    ).toBe('not_encrypted_yet');
  });

  it('says nothing with the send switch off, and "End-to-end encrypted" for other waits', () => {
    expect(
      headerFor(
        {
          state: 'error',
          errorReason: 'no_file',
          marked: true,
          envelopeStored: true,
        },
        { sendSwitchOn: false }
      )
    ).toBe('none');
    expect(
      headerFor(
        { state: 'not_covered', marked: true, envelopeStored: true },
        { sendSwitchOn: false }
      )
    ).toBe('none');
    // A list that couldn't be checked: its notice says so, not the header.
    expect(
      headerFor({ state: 'error', errorReason: 'network', marked: true })
    ).toBe('encrypted');
    // Without the group key's preview the header reads the state as before.
    expect(
      groupComposerE2eState({
        ...base,
        encrypts: true,
        groupKeyState: 'not_covered',
      }).headerStatus
    ).toBe('encrypted');
  });
  it("keeps the group's state in the header while the composer's send waits for its own reason", () => {
    for (const reason of [
      'awaiting_key',
      'newest_key_not_current',
      'checking',
      'check_failed',
    ] as const) {
      const wait = { mode: 'wait', reason } as const;
      const state = groupComposerE2eState({
        ...base,
        encrypts: true,
        groupKeyState: 'covered',
        composer: wait,
        group: wait,
      });
      // The composer's notice says why it waits; the header says the group
      // encrypts, and nothing is sent plain meanwhile.
      expect(state.waitReason).toBe(reason);
      expect(state.headerStatus).toBe('encrypted');
    }
  });
});

describe('groupWelcomeMayGo', () => {
  const plain = { mode: 'plain' } as const;

  it('goes sealed, never while waiting', () => {
    expect(
      groupWelcomeMayGo({
        sendSwitchOn: true,
        isPrivate: true,
        groupKeyState: 'not_covered',
        decision: { mode: 'seal', scope: 'g', keyNumber: 3 },
      })
    ).toBe(true);
    for (const reason of ['not_covered', 'checking', 'locked'] as const) {
      expect(
        groupWelcomeMayGo({
          sendSwitchOn: true,
          isPrivate: true,
          groupKeyState: 'covered',
          decision: { mode: 'wait', reason },
        })
      ).toBe(false);
    }
  });

  it('goes plain only where nothing may be hidden from the joiner', () => {
    for (const state of ['covered', 'no_key']) {
      expect(
        groupWelcomeMayGo({
          sendSwitchOn: true,
          isPrivate: true,
          groupKeyState: state,
          decision: plain,
        })
      ).toBe(true);
    }
    for (const state of ['not_covered', 'loading', 'error', undefined]) {
      expect(
        groupWelcomeMayGo({
          sendSwitchOn: true,
          isPrivate: true,
          groupKeyState: state,
          decision: plain,
        })
      ).toBe(false);
    }
    // A public group, and with the switch off a group not known to encrypt.
    expect(
      groupWelcomeMayGo({
        sendSwitchOn: true,
        isPrivate: false,
        groupKeyState: 'not_covered',
        decision: plain,
      })
    ).toBe(true);
    expect(
      groupWelcomeMayGo({
        sendSwitchOn: false,
        isPrivate: true,
        groupKeyState: 'not_covered',
        decision: plain,
      })
    ).toBe(true);
  });
});
