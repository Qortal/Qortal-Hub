import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { keyFingerprint } from '../../../electron/src/reticulum-e2e';
import type { GroupKeyStateInfo } from '../Group/groupE2eKeyLoader';
import type { GroupSendingKey } from '../../lib/reticulum/e2eGroupKeys';

const handedOut: GroupSendingKey[] = [];

vi.mock('../../lib/reticulum/e2eGroupKeys', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../lib/reticulum/e2eGroupKeys')>();
  return {
    ...actual,
    getGroupSendingKey: (
      args: Parameters<typeof actual.getGroupSendingKey>[0]
    ) => {
      const key = actual.getGroupSendingKey(args);
      if (key) handedOut.push(key);
      return key;
    },
  };
});

import {
  dropGroupSendingKeys,
  getGroupSendingKey,
  setGroupSendingKey,
} from '../../lib/reticulum/e2eGroupKeys';
import { decideGroupSend, groupEncrypts } from './groupE2eSendPolicy';

const ACCOUNT = 'QaccountAAAAAAAAAAAAAAAAAAAAAAAAAA';
const GROUP = 1224;
const NOW = 1_800_000_000_000;

function keyBytes(fill: number) {
  return new Uint8Array(32).fill(fill);
}

function hold(
  scope: 'g' | 'a',
  keyNumber: number,
  fill: number,
  { account = ACCOUNT, groupId = GROUP } = {}
) {
  const key = keyBytes(fill);
  setGroupSendingKey({
    account,
    groupId,
    scope,
    key: { keyNumber, fingerprint: keyFingerprint(key), key },
  });
}

function info(over: Partial<GroupKeyStateInfo>): GroupKeyStateInfo {
  return { state: 'covered', marked: true, keyNumber: 3, ...over };
}

function decide(over: Partial<Parameters<typeof decideGroupSend>[0]> = {}) {
  return decideGroupSend({
    sendSwitchOn: true,
    isPrivate: true,
    keyState: { g: info({}) },
    wantScope: 'g',
    account: ACCOUNT,
    groupId: GROUP,
    locked: false,
    now: NOW,
    ...over,
  });
}

beforeEach(() => {
  handedOut.length = 0;
});

afterEach(() => {
  dropGroupSendingKeys();
});

describe('groupEncrypts', () => {
  const on = { sendSwitchOn: true, isPrivate: true };

  it('with the send switch off, never starts: a key with recipients alone stays plain', () => {
    expect(
      groupEncrypts({
        sendSwitchOn: false,
        isPrivate: true,
        keyState: { g: info({ marked: false, recipients: ['Qa'] }) },
      })
    ).toBe(false);
    expect(
      groupEncrypts({
        sendSwitchOn: false,
        isPrivate: true,
        keyState: { g: { state: 'loading', marked: false } },
      })
    ).toBe(false);
  });

  it('with the send switch off, a group whose sealed events were stored here keeps encrypting', () => {
    expect(
      groupEncrypts({
        sendSwitchOn: false,
        isPrivate: true,
        keyState: { g: info({ marked: true, envelopeStored: true }) },
      })
    ).toBe(true);
    // Also while its key list can't be checked: never plain.
    expect(
      groupEncrypts({
        sendSwitchOn: false,
        isPrivate: true,
        keyState: {
          g: info({
            state: 'error',
            errorReason: 'network',
            marked: true,
            envelopeStored: true,
          }),
        },
      })
    ).toBe(true);
  });

  it('with the send switch off, a group recorded only from a key or a notice stays plain', () => {
    for (const g of [
      info({ marked: true, envelopeStored: false }),
      info({ marked: true, envelopeStored: false, recipients: ['Qa'] }),
      info({ state: 'not_covered', marked: true, envelopeStored: false }),
    ]) {
      expect(
        groupEncrypts({ sendSwitchOn: false, isPrivate: true, keyState: { g } })
      ).toBe(false);
    }
  });

  it("with the send switch off, waits for a recorded group whose flag can't be read", () => {
    for (const g of [
      info({ marked: true }),
      info({ marked: true, envelopeStored: null }),
    ]) {
      expect(
        groupEncrypts({ sendSwitchOn: false, isPrivate: true, keyState: { g } })
      ).toBeNull();
    }
  });

  it('with the send switch on, a recorded group encrypts whatever its reason', () => {
    for (const envelopeStored of [true, false, null]) {
      expect(
        groupEncrypts({
          ...on,
          keyState: { g: info({ marked: true, envelopeStored }) },
        })
      ).toBe(true);
    }
  });

  it('with the send switch off, waits while the record is unknown in a private group', () => {
    for (const keyState of [
      null,
      { g: info({ state: 'covered', marked: null }) },
    ]) {
      expect(
        groupEncrypts({ sendSwitchOn: false, isPrivate: true, keyState })
      ).toBeNull();
    }
  });

  it('with the send switch off, a group of unknown privacy stays plain unless sealed events may be stored here', () => {
    expect(
      groupEncrypts({ sendSwitchOn: false, isPrivate: null, keyState: null })
    ).toBe(false);
    expect(
      groupEncrypts({
        sendSwitchOn: false,
        isPrivate: null,
        keyState: { g: info({ marked: true, envelopeStored: false }) },
      })
    ).toBe(false);
    for (const envelopeStored of [true, null]) {
      expect(
        groupEncrypts({
          sendSwitchOn: false,
          isPrivate: null,
          keyState: { g: info({ marked: true, envelopeStored }) },
        })
      ).toBeNull();
    }
  });

  it('is false for a public group', () => {
    expect(
      groupEncrypts({ ...on, isPrivate: false, keyState: { g: info({}) } })
    ).toBe(false);
  });

  it('is unknown while privacy is unknown', () => {
    expect(
      groupEncrypts({ ...on, isPrivate: null, keyState: { g: info({}) } })
    ).toBeNull();
  });

  it('is unknown without a key state for the group key', () => {
    expect(groupEncrypts({ ...on, keyState: null })).toBeNull();
    expect(groupEncrypts({ ...on, keyState: { a: info({}) } })).toBeNull();
  });

  it('is true for a group this PC records as encrypting', () => {
    expect(
      groupEncrypts({
        ...on,
        keyState: { g: info({ state: 'error', errorReason: 'network' }) },
      })
    ).toBe(true);
  });

  it('is true when the newest entry lists its recipients', () => {
    expect(
      groupEncrypts({
        ...on,
        keyState: {
          g: info({ state: 'not_covered', marked: false, recipients: ['Qa'] }),
        },
      })
    ).toBe(true);
  });

  it('does not count an empty or malformed recipients list', () => {
    expect(
      groupEncrypts({
        ...on,
        keyState: { g: info({ marked: false, recipients: [] }) },
      })
    ).toBe(false);
    expect(
      groupEncrypts({
        ...on,
        keyState: {
          g: info({ marked: false, recipients: [7 as unknown as string] }),
        },
      })
    ).toBe(false);
  });

  it('is unknown while the record of encrypting groups is unreadable', () => {
    expect(
      groupEncrypts({
        ...on,
        keyState: { g: info({ state: 'covered', marked: null }) },
      })
    ).toBeNull();
  });

  it("is unknown during the list's first load in an unrecorded group", () => {
    expect(
      groupEncrypts({
        ...on,
        keyState: { g: { state: 'loading', marked: false } },
      })
    ).toBeNull();
  });

  it('is false for a group with only older key files or none', () => {
    for (const g of [
      info({ state: 'covered', marked: false }),
      { state: 'no_key', marked: false } as GroupKeyStateInfo,
    ]) {
      expect(groupEncrypts({ ...on, keyState: { g } })).toBe(false);
    }
  });

  it('is unknown for a member the newest key file leaves out, recorded here or not', () => {
    // Whether that file lists its recipients (an updated Hub's key, which
    // turns encryption on) can be read only by those in it.
    for (const g of [
      info({ state: 'not_covered', marked: false }),
      info({ state: 'not_covered', marked: false, envelopeStored: false }),
      info({ state: 'not_covered', marked: null }),
    ]) {
      expect(groupEncrypts({ ...on, keyState: { g } })).toBeNull();
    }
    // Recorded, it encrypts as before.
    expect(
      groupEncrypts({
        ...on,
        keyState: { g: info({ state: 'not_covered', marked: true }) },
      })
    ).toBe(true);
    // With the switch off nothing changes: an unrecorded group stays plain.
    expect(
      groupEncrypts({
        sendSwitchOn: false,
        isPrivate: true,
        keyState: { g: info({ state: 'not_covered', marked: false }) },
      })
    ).toBe(false);
  });

  it("is unknown when an unrecorded group's key list couldn't be checked", () => {
    expect(
      groupEncrypts({
        ...on,
        keyState: {
          g: info({ state: 'error', errorReason: 'network', marked: false }),
        },
      })
    ).toBeNull();
    // With the switch off such a group never starts encrypting.
    expect(
      groupEncrypts({
        sendSwitchOn: false,
        isPrivate: true,
        keyState: {
          g: info({ state: 'error', errorReason: 'network', marked: false }),
        },
      })
    ).toBe(false);
  });
});

describe('decideGroupSend', () => {
  it('is plain with the send switch off in a group not recorded as encrypting', () => {
    hold('g', 3, 7);
    const keyState = { g: info({ marked: false, recipients: ['Qa'] }) };
    for (const over of [
      { isPrivate: true },
      { isPrivate: null },
      { locked: true },
      { wantScope: 'a' as const },
    ]) {
      expect(decide({ sendSwitchOn: false, keyState, ...over })).toEqual({
        mode: 'plain',
      });
    }
    expect(handedOut).toEqual([]);
  });

  it('keeps sealing a group whose sealed events were stored here with the send switch off', () => {
    hold('g', 3, 7);
    expect(
      decide({
        sendSwitchOn: false,
        keyState: { g: info({ envelopeStored: true }) },
      })
    ).toMatchObject({
      mode: 'seal',
      scope: 'g',
      key: { keyNumber: 3 },
    });
    expect(
      decide({
        sendSwitchOn: false,
        keyState: {
          g: info({
            state: 'error',
            errorReason: 'no_file',
            envelopeStored: true,
          }),
        },
      })
    ).toEqual({ mode: 'wait', reason: 'no_file' });
  });

  it('is plain with the send switch off in a group recorded only from a key or a notice', () => {
    hold('g', 3, 7);
    expect(
      decide({
        sendSwitchOn: false,
        keyState: { g: info({ envelopeStored: false, recipients: ['Qa'] }) },
      })
    ).toEqual({ mode: 'plain' });
    expect(handedOut).toEqual([]);
  });

  it("waits with the send switch off when a recorded group's flag can't be read", () => {
    hold('g', 3, 7);
    expect(decide({ sendSwitchOn: false })).toEqual({
      mode: 'wait',
      reason: 'check_failed',
    });
    expect(
      decide({
        sendSwitchOn: false,
        keyState: { g: info({ state: 'loading', envelopeStored: null }) },
      })
    ).toEqual({ mode: 'wait', reason: 'checking' });
    expect(handedOut).toEqual([]);
  });

  it("waits with the switch on when an unrecorded group's first load failed", () => {
    hold('g', 3, 7);
    expect(
      decide({
        keyState: {
          g: info({ state: 'error', errorReason: 'network', marked: false }),
        },
      })
    ).toEqual({ mode: 'wait', reason: 'check_failed' });
    expect(handedOut).toEqual([]);
  });

  it('is plain with the switch on in an unrecorded group none of whose admins has a registered name', () => {
    hold('g', 3, 7);
    const noNames = { state: 'error', errorReason: 'no_admin_names' } as const;
    expect(
      decide({ keyState: { g: info({ ...noNames, marked: false }) } })
    ).toEqual({ mode: 'plain' });
    expect(handedOut).toEqual([]);
    // A key kept here that lists recipients still turns it on; a group
    // recorded as encrypting, or whose record couldn't be read, waits. So
    // does one an admin's key notice names a key for while the notice's
    // wait runs (its file may be up under a name that admin no longer
    // holds; the loader records the group after a first-key notice:
    // groupE2eSendPolicy.noAdminNames.test.ts).
    for (const g of [
      info({ ...noNames, marked: false, recipients: ['Qa'] }),
      info({ ...noNames, marked: true }),
      info({ ...noNames, marked: null }),
      info({
        ...noNames,
        marked: false,
        awaitingKey: { keyNumber: 4, until: NOW + 60_000 },
      }),
    ])
      expect(decide({ keyState: { g } })).toEqual({
        mode: 'wait',
        reason: 'check_failed',
      });
    // A notice whose wait has ended no longer counts, as with the other
    // waits, even while it is still in the state (the loader's timer takes
    // it out at its end); nor does one whose end isn't a number, as for a
    // newer key's wait.
    for (const until of [NOW - 1, NOW, Number.NaN, Number.POSITIVE_INFINITY])
      expect(
        decide({
          keyState: {
            g: info({
              ...noNames,
              marked: false,
              awaitingKey: { keyNumber: 4, until },
            }),
          },
        })
      ).toEqual({ mode: 'plain' });
  });

  it('waits with the send switch off while the record is unknown', () => {
    expect(decide({ sendSwitchOn: false, keyState: null })).toEqual({
      mode: 'wait',
      reason: 'checking',
    });
  });

  it('is plain in a public group', () => {
    expect(decide({ isPrivate: false })).toEqual({ mode: 'plain' });
  });

  it('is plain in a private group that does not encrypt yet, also for admins only', () => {
    const keyState = { g: { state: 'no_key', marked: false } as const };
    expect(decide({ keyState })).toEqual({ mode: 'plain' });
    expect(decide({ keyState, wantScope: 'a' })).toEqual({ mode: 'plain' });
  });

  it('waits while privacy is unknown', () => {
    hold('g', 3, 7);
    expect(decide({ isPrivate: null })).toEqual({
      mode: 'wait',
      reason: 'privacy_unknown',
    });
  });

  it('waits while Hub is locked, and fails closed when the lock is unknown', () => {
    hold('g', 3, 7);
    expect(decide({ locked: true })).toEqual({
      mode: 'wait',
      reason: 'locked',
    });
    expect(decide({ locked: undefined as unknown as boolean })).toEqual({
      mode: 'wait',
      reason: 'locked',
    });
    expect(handedOut).toEqual([]);
  });

  it('seals with the sending key in a covered group', () => {
    hold('g', 3, 7);
    const decision = decide();
    expect(decision).toMatchObject({ mode: 'seal', scope: 'g' });
    if (decision.mode !== 'seal') throw new Error('not sealed');
    expect(decision.key.keyNumber).toBe(3);
    expect(decision.key.fingerprint).toBe(keyFingerprint(keyBytes(7)));
    expect([...decision.key.key]).toEqual([...keyBytes(7)]);
  });

  it('hands out a copy: zeroing it leaves the held key', () => {
    hold('g', 3, 7);
    const decision = decide();
    if (decision.mode !== 'seal') throw new Error('not sealed');
    decision.key.key.fill(0);
    const again = getGroupSendingKey({
      account: ACCOUNT,
      groupId: GROUP,
      scope: 'g',
    });
    expect([...(again?.key ?? [])]).toEqual([...keyBytes(7)]);
  });

  it('never seals with another account or group key', () => {
    hold('g', 3, 7, { account: 'QotherBBBBBBBBBBBBBBBBBBBBBBBBBBBB' });
    hold('g', 3, 8, { groupId: GROUP + 1 });
    expect(decide()).toEqual({ mode: 'wait', reason: 'checking' });
  });

  it('waits when the group encrypts but no sending key is held yet', () => {
    expect(decide()).toEqual({ mode: 'wait', reason: 'checking' });
  });

  it('waits while the key list loads, even with a key held', () => {
    hold('g', 3, 7);
    expect(
      decide({ keyState: { g: { state: 'loading', marked: true } } })
    ).toEqual({ mode: 'wait', reason: 'checking' });
    expect(handedOut.every((key) => key.key.every((b) => b === 0))).toBe(true);
  });

  it("waits during an unrecorded group's first load", () => {
    expect(
      decide({ keyState: { g: { state: 'loading', marked: false } } })
    ).toEqual({ mode: 'wait', reason: 'checking' });
  });

  it('waits without any key state', () => {
    expect(decide({ keyState: null })).toEqual({
      mode: 'wait',
      reason: 'checking',
    });
  });

  it('says the check failed when the record is unreadable', () => {
    expect(
      decide({
        keyState: {
          g: info({ state: 'error', errorReason: 'marker', marked: null }),
        },
      })
    ).toEqual({ mode: 'wait', reason: 'check_failed' });
  });

  it('waits with "check failed" on an error in a group that encrypts, even with a key held', () => {
    hold('g', 3, 7);
    for (const errorReason of ['network', 'no_admin_names'] as const) {
      expect(
        decide({ keyState: { g: info({ state: 'error', errorReason }) } })
      ).toEqual({ mode: 'wait', reason: 'check_failed' });
    }
    expect(handedOut.length).toBeGreaterThan(0);
    expect(handedOut.every((key) => key.key.every((b) => b === 0))).toBe(true);
  });

  it('waits with "no file" when a group that encrypts has no key file', () => {
    expect(
      decide({
        keyState: { g: info({ state: 'error', errorReason: 'no_file' }) },
      })
    ).toEqual({ mode: 'wait', reason: 'no_file' });
    expect(
      decide({ keyState: { g: { state: 'no_key', marked: true } } })
    ).toEqual({ mode: 'wait', reason: 'no_file' });
  });

  it('waits for a member the newest key does not include and who holds none', () => {
    expect(
      decide({
        keyState: {
          g: info({ state: 'not_covered', marked: false, recipients: ['Qa'] }),
        },
      })
    ).toEqual({ mode: 'wait', reason: 'not_covered' });
  });

  it('waits for a member the newest file leaves out in a group this PC has not recorded, switch on', () => {
    hold('g', 2, 7);
    const left = info({
      state: 'not_covered',
      marked: false,
      envelopeStored: false,
      keyNumber: 2,
    });
    expect(decide({ keyState: { g: left } })).toEqual({
      mode: 'wait',
      reason: 'not_covered',
    });
    // Also while the record can't be read: the key decides, never plain.
    expect(decide({ keyState: { g: { ...left, marked: null } } })).toEqual({
      mode: 'wait',
      reason: 'not_covered',
    });
    // Every key copy handed out for the decision is zeroed.
    expect(handedOut.length).toBeGreaterThan(0);
    expect(handedOut.every((key) => key.key.every((b) => b === 0))).toBe(true);
    // With the switch off nothing changes: plain as before encryption.
    expect(decide({ sendSwitchOn: false, keyState: { g: left } })).toEqual({
      mode: 'plain',
    });
  });

  describe("where it can't be told whether the group encrypts", () => {
    const left = info({
      state: 'not_covered',
      marked: false,
      envelopeStored: false,
      keyNumber: 2,
    });
    const allZeroed = () =>
      handedOut.every((key) => key.key.every((b) => b === 0));

    it('never seals admins-only events, with an admin key held: they wait for the group key', () => {
      hold('g', 2, 7);
      hold('a', 1, 4);
      const adminKeyList = info({ keyNumber: 1, marked: false });
      for (const g of [left, { ...left, marked: null }]) {
        expect(
          decide({ wantScope: 'a', keyState: { g, a: adminKeyList } })
        ).toEqual({ mode: 'wait', reason: 'not_covered' });
      }
      expect(decide({ wantScope: 'a', keyState: { g: left } })).toEqual({
        mode: 'wait',
        reason: 'not_covered',
      });
      expect(allZeroed()).toBe(true);
      // The held keys themselves stay.
      expect(
        getGroupSendingKey({ account: ACCOUNT, groupId: GROUP, scope: 'a' })
          ?.keyNumber
      ).toBe(1);
    });

    it("waits with the group key list's own wait, for either scope", () => {
      hold('a', 1, 4);
      const adminKeyList = info({ keyNumber: 1, marked: false });
      const until = NOW + 60_000;
      for (const [g, expected] of [
        [
          { ...left, sendingKeyWithheld: 'newest_key_not_current' as const },
          { mode: 'wait', reason: 'newest_key_not_current' },
        ],
        [
          { ...left, awaitingKey: { keyNumber: 3, until } },
          { mode: 'wait', reason: 'awaiting_key', until },
        ],
      ] as const) {
        for (const wantScope of ['g', 'a'] as const) {
          expect(
            decide({ wantScope, keyState: { g, a: adminKeyList } })
          ).toEqual(expected);
        }
      }
      expect(allZeroed()).toBe(true);
    });

    it("doesn't seal even with the list's current key held (the number-and-fingerprint belt is for groups that encrypt)", () => {
      hold('g', 2, 7);
      const belt = {
        ...left,
        currentKeyNumber: 2,
        currentFingerprint: keyFingerprint(keyBytes(7)),
      };
      expect(decide({ keyState: { g: belt } })).toEqual({
        mode: 'wait',
        reason: 'not_covered',
      });
      expect(allZeroed()).toBe(true);
      // Recorded, the same state seals with it.
      expect(
        decide({ keyState: { g: { ...belt, marked: true } } })
      ).toMatchObject({ mode: 'seal', scope: 'g', key: { keyNumber: 2 } });
    });

    it('a covered admin of the same group sends plain, the admin it leaves out never seals', () => {
      hold('a', 1, 4);
      const adminKeyList = info({ keyNumber: 1, marked: false });
      expect(
        decide({
          wantScope: 'a',
          keyState: {
            g: info({ marked: false, envelopeStored: false }),
            a: adminKeyList,
          },
        })
      ).toEqual({ mode: 'plain' });
      expect(
        decide({ wantScope: 'a', keyState: { g: left, a: adminKeyList } })
      ).toEqual({ mode: 'wait', reason: 'not_covered' });
    });

    it("with the switch off, a record that can't be read waits as a failed check, for either scope", () => {
      hold('g', 2, 7);
      hold('a', 1, 4);
      const adminKeyList = info({ keyNumber: 1 });
      for (const g of [
        { ...left, marked: null, envelopeStored: null },
        { ...left, marked: true, envelopeStored: null },
      ]) {
        for (const wantScope of ['g', 'a'] as const) {
          expect(
            decide({
              sendSwitchOn: false,
              wantScope,
              keyState: { g, a: adminKeyList },
            })
          ).toEqual({ mode: 'wait', reason: 'check_failed' });
        }
      }
      expect(handedOut).toEqual([]);
      // With the switch on, the same states wait for the group key.
      expect(decide({ keyState: { g: { ...left, marked: null } } })).toEqual({
        mode: 'wait',
        reason: 'not_covered',
      });
    });
  });

  describe("a newest key held only in a former admin's kept file", () => {
    const withheld = { sendingKeyWithheld: 'newest_key_not_current' } as const;

    it('waits for a new key before any other key rule, never with a lower key', () => {
      // A lower current key is held (as a registry that wasn't cleared):
      // it never seals, and no copy of it is left behind.
      hold('g', 3, 7);
      for (const g of [
        info({ keyNumber: 5, currentKeyNumber: 3, ...withheld }),
        // before the wait for a newer key a notice named
        info({
          keyNumber: 5,
          currentKeyNumber: 3,
          awaitingKey: { keyNumber: 6, until: NOW + 60_000 },
          ...withheld,
        }),
        // and before the not-covered belt (the list's current key by number
        // and fingerprint), even with its key
        info({
          state: 'not_covered',
          newerKeptFile: true,
          keyNumber: 3,
          currentKeyNumber: 3,
          currentFingerprint: keyFingerprint(keyBytes(7)),
          ...withheld,
        }),
      ]) {
        expect(decide({ keyState: { g } })).toEqual({
          mode: 'wait',
          reason: 'newest_key_not_current',
        });
      }
      expect(handedOut.length).toBeGreaterThan(0);
      expect(handedOut.every((key) => key.key.every((b) => b === 0))).toBe(
        true
      );
    });

    it('applies to the admin key list alone for admins-only messages', () => {
      hold('g', 3, 7);
      hold('a', 2, 5);
      expect(
        decide({
          wantScope: 'a',
          keyState: { g: info({}), a: info({ keyNumber: 4, ...withheld }) },
        })
      ).toEqual({ mode: 'wait', reason: 'newest_key_not_current' });
      // The group key list's own state doesn't hold back the admin key.
      expect(
        decide({
          wantScope: 'a',
          keyState: {
            g: info({ keyNumber: 4, ...withheld }),
            a: info({ keyNumber: 2 }),
          },
        })
      ).toMatchObject({ mode: 'seal', scope: 'a', key: { keyNumber: 2 } });
      // Nor the other way round.
      expect(
        decide({
          keyState: { g: info({}), a: info({ keyNumber: 4, ...withheld }) },
        })
      ).toMatchObject({ mode: 'seal', scope: 'g', key: { keyNumber: 3 } });
    });

    it('waits, never plain, in a group whose sealed events were stored here with the switch off', () => {
      hold('g', 3, 7);
      expect(
        decide({
          sendSwitchOn: false,
          keyState: {
            g: info({ marked: true, envelopeStored: true, ...withheld }),
          },
        })
      ).toEqual({ mode: 'wait', reason: 'newest_key_not_current' });
      // A group that doesn't encrypt stays as on develop.
      expect(
        decide({
          sendSwitchOn: false,
          keyState: { g: info({ marked: false, ...withheld }) },
        })
      ).toEqual({ mode: 'plain' });
    });

    it('seals again once a current admin made the new key (the state carries no mark)', () => {
      hold('g', 6, 9);
      expect(
        decide({ keyState: { g: info({ keyNumber: 6, currentKeyNumber: 6 }) } })
      ).toMatchObject({ mode: 'seal', key: { keyNumber: 6 } });
    });
  });

  it('waits for a member not in the newest file even with the newest key it can open', () => {
    // A key held while the newest file doesn't name this account isn't known
    // to be the newest: the group key loader sets none, and the state names
    // none.
    hold('g', 3, 7);
    expect(
      decide({ keyState: { g: info({ state: 'not_covered', keyNumber: 3 }) } })
    ).toEqual({ mode: 'wait', reason: 'not_covered' });
    expect(handedOut.every((key) => key.key.every((b) => b === 0))).toBe(true);
  });

  it("seals for a member not in the newest file only with the list's current key, by number and fingerprint", () => {
    hold('g', 3, 7);
    const fingerprint = keyFingerprint(keyBytes(7));
    expect(
      decide({
        keyState: {
          g: info({
            state: 'not_covered',
            keyNumber: 3,
            currentKeyNumber: 3,
            currentFingerprint: fingerprint,
          }),
        },
      })
    ).toMatchObject({ mode: 'seal', scope: 'g', key: { keyNumber: 3 } });
    for (const current of [
      // Same number, another key (two admins' keys at one number).
      { currentKeyNumber: 3, currentFingerprint: keyFingerprint(keyBytes(8)) },
      // Another number.
      { currentKeyNumber: 4, currentFingerprint: fingerprint },
      // A number without a fingerprint.
      { currentKeyNumber: 3 },
    ]) {
      expect(
        decide({
          keyState: {
            g: info({ state: 'not_covered', keyNumber: 3, ...current }),
          },
        })
      ).toEqual({ mode: 'wait', reason: 'not_covered' });
    }
  });

  it('waits for a member not in the newest file whose held key is older than one it can open', () => {
    hold('g', 3, 7);
    expect(
      decide({ keyState: { g: info({ state: 'not_covered', keyNumber: 4 }) } })
    ).toEqual({ mode: 'wait', reason: 'not_covered' });
    expect(
      decide({
        keyState: { g: info({ state: 'not_covered', keyNumber: undefined }) },
      })
    ).toEqual({ mode: 'wait', reason: 'not_covered' });
  });

  it('waits for a newer key a notice named, until it is held or the wait ends', () => {
    hold('g', 3, 7);
    const awaitingKey = { keyNumber: 4, until: NOW + 60_000 };
    expect(decide({ keyState: { g: info({ awaitingKey }) } })).toEqual({
      mode: 'wait',
      reason: 'awaiting_key',
      until: NOW + 60_000,
    });
    expect(handedOut.every((key) => key.key.every((b) => b === 0))).toBe(true);
    // The wait ended: the newest key held seals.
    expect(
      decide({ keyState: { g: info({ awaitingKey }) }, now: NOW + 60_000 })
    ).toMatchObject({ mode: 'seal', key: { keyNumber: 3 } });
    // The awaited key arrived.
    hold('g', 4, 9);
    expect(
      decide({ keyState: { g: info({ keyNumber: 4, awaitingKey }) } })
    ).toMatchObject({ mode: 'seal', key: { keyNumber: 4 } });
  });

  it('shows the wait for a newer key to a member who has none yet', () => {
    expect(
      decide({
        keyState: {
          g: info({
            state: 'not_covered',
            awaitingKey: { keyNumber: 2, until: NOW + 1 },
          }),
        },
      })
    ).toEqual({ mode: 'wait', reason: 'awaiting_key', until: NOW + 1 });
  });

  it('ignores a wait with no usable end', () => {
    hold('g', 3, 7);
    expect(
      decide({
        keyState: {
          g: info({ awaitingKey: { keyNumber: 9, until: Number.NaN } }),
        },
      })
    ).toMatchObject({ mode: 'seal' });
    expect(
      decide({
        keyState: {
          g: info({
            awaitingKey: { keyNumber: 9, until: Number.POSITIVE_INFINITY },
          }),
        },
      })
    ).toMatchObject({ mode: 'seal' });
  });

  describe('admins only', () => {
    it('seals with the admin key, not the group key', () => {
      hold('g', 3, 7);
      hold('a', 2, 5);
      const decision = decide({
        wantScope: 'a',
        keyState: { g: info({}), a: info({ keyNumber: 2 }) },
      });
      expect(decision).toMatchObject({ mode: 'seal', scope: 'a' });
      if (decision.mode !== 'seal') throw new Error('not sealed');
      expect(decision.key.keyNumber).toBe(2);
      expect([...decision.key.key]).toEqual([...keyBytes(5)]);
    });

    it('waits for the admin key, never the group key or plain', () => {
      hold('g', 3, 7);
      for (const a of [
        undefined,
        { state: 'no_key', marked: true } as GroupKeyStateInfo,
        info({ state: 'error', errorReason: 'no_file' }),
        info({ state: 'not_covered' }),
      ]) {
        expect(
          decide({ wantScope: 'a', keyState: { g: info({}), a } })
        ).toEqual({ mode: 'wait', reason: 'no_admin_key' });
      }
      expect(handedOut).toEqual([]);
    });

    it('says the admin key is loading or could not be checked', () => {
      expect(
        decide({
          wantScope: 'a',
          keyState: { g: info({}), a: { state: 'loading', marked: true } },
        })
      ).toEqual({ mode: 'wait', reason: 'checking' });
      expect(
        decide({
          wantScope: 'a',
          keyState: {
            g: info({}),
            a: info({ state: 'error', errorReason: 'network' }),
          },
        })
      ).toEqual({ mode: 'wait', reason: 'check_failed' });
    });

    it('waits for an admin not in the newest admin file, unless the key is the current one', () => {
      hold('a', 2, 5);
      expect(
        decide({
          wantScope: 'a',
          keyState: {
            g: info({}),
            a: info({ state: 'not_covered', keyNumber: 2 }),
          },
        })
      ).toEqual({ mode: 'wait', reason: 'no_admin_key' });
      expect(
        decide({
          wantScope: 'a',
          keyState: {
            g: info({}),
            a: info({
              state: 'not_covered',
              keyNumber: 2,
              currentKeyNumber: 2,
              currentFingerprint: keyFingerprint(keyBytes(5)),
            }),
          },
        })
      ).toMatchObject({ mode: 'seal', scope: 'a', key: { keyNumber: 2 } });
    });

    it('waits for a newer admin key a notice named', () => {
      hold('a', 2, 5);
      expect(
        decide({
          wantScope: 'a',
          keyState: {
            g: info({}),
            a: info({
              keyNumber: 2,
              awaitingKey: { keyNumber: 3, until: NOW + 5 },
            }),
          },
        })
      ).toEqual({ mode: 'wait', reason: 'awaiting_key', until: NOW + 5 });
    });
  });
});
