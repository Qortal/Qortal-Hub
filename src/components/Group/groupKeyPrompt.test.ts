import { afterEach, describe, expect, it } from 'vitest';
import {
  bytesToBase64,
  keyFingerprint,
} from '../../../electron/src/reticulum-e2e';
import { dropGroupSendingKeys } from '../../lib/reticulum/e2eGroupKeys';
import {
  GroupE2eKeyLoader,
  type GroupKeyStateInfo,
  type GroupKeyStates,
} from './groupE2eKeyLoader';
import { groupKeyPromptFor, type GroupKeyPromptCore } from './groupKeyPrompt';
import type { GroupKeyUnionEntry } from './groupKeyUnion';
import type { GroupKeyUnionResult } from './groupKeyUnionLoader';

const NOW = 1_000_000;

const covered = (over: Partial<GroupKeyStateInfo> = {}): GroupKeyStateInfo => ({
  state: 'covered',
  keyNumber: 2,
  currentKeyNumber: 2,
  newestPublishedAt: 500,
  marked: true,
  ...over,
});

const core = (over: Partial<GroupKeyPromptCore> = {}): GroupKeyPromptCore => ({
  members: ['Qowner', 'Qadmin', 'Qmember'],
  admins: ['Qowner', 'Qadmin'],
  latestJoined: 100,
  ...over,
});

const group = (
  info: GroupKeyStateInfo | undefined,
  lists = core(),
  extra: Record<string, unknown> = {}
) =>
  groupKeyPromptFor({
    scope: 'g',
    group: info,
    core: lists,
    now: NOW,
    ...extra,
  });

const adminKey = (
  info: GroupKeyStateInfo | undefined,
  lists = core(),
  extra: Record<string, unknown> = {}
) =>
  groupKeyPromptFor({
    scope: 'a',
    admin: info,
    core: lists,
    now: NOW,
    ...extra,
  });

describe('the group key prompt', () => {
  it('asks nothing when the newest key was sealed for exactly the members', () => {
    expect(
      group(covered({ recipients: ['Qmember', 'Qadmin', 'Qowner'] }))
    ).toBeNull();
  });

  it('says new members are waiting when Core lists someone the key missed', () => {
    expect(group(covered({ recipients: ['Qowner', 'Qadmin'] }))).toEqual({
      action: 'publish',
      reasons: ['members_waiting'],
    });
  });

  it('says someone left when the key was sealed for someone no longer a member', () => {
    expect(
      group(covered({ recipients: ['Qowner', 'Qadmin', 'Qmember', 'Qgone'] }))
    ).toEqual({ action: 'publish', reasons: ['someone_left'] });
  });

  it('sees a removal plus a join that a count would miss', () => {
    expect(
      group(covered({ recipients: ['Qowner', 'Qadmin', 'Qgone'] }))
    ).toEqual({
      action: 'publish',
      reasons: ['members_waiting', 'someone_left'],
    });
  });

  describe('a key from an older Hub (no recipients)', () => {
    it('compares its sealed-for count with Core', () => {
      expect(group(covered({ memberCount: 2 }))).toEqual({
        action: 'publish',
        reasons: ['members_waiting'],
      });
      expect(group(covered({ memberCount: 4 }))).toEqual({
        action: 'publish',
        reasons: ['someone_left'],
      });
      expect(group(covered({ memberCount: 3 }))).toBeNull();
    });

    it('counts a member who joined after the file was published as waiting', () => {
      expect(
        group(
          covered({ memberCount: 3, newestPublishedAt: 500 }),
          core({ latestJoined: 600 })
        )
      ).toEqual({ action: 'publish', reasons: ['members_waiting'] });
    });
  });

  it("asks an admin the newest file doesn't cover to ask another admin", () => {
    expect(group({ state: 'not_covered', marked: false })).toEqual({
      action: 'ask',
    });
  });

  it.each([
    ['no key yet', { state: 'no_key', marked: false }],
    ['loading', { state: 'loading', marked: null }],
    [
      "couldn't check",
      { state: 'error', errorReason: 'network', marked: true },
    ],
  ] as const)('asks nothing while %s', (_name, info) => {
    expect(group(info as GroupKeyStateInfo)).toBeNull();
  });

  it("asks nothing before Core's lists are read", () => {
    expect(group(covered({ recipients: ['Qowner'] }), null)).toBeNull();
  });

  describe('held back while a newer key spreads', () => {
    const waiting = covered({ recipients: ['Qowner'] });

    it('until the hold ends', () => {
      const hold = { keyNumber: 3, until: NOW + 1 };
      expect(group(waiting, core(), { hold })).toBeNull();
      expect(
        group(waiting, core(), { hold: { keyNumber: 3, until: NOW } })
      ).toEqual({ action: 'publish', reasons: ['members_waiting'] });
    });

    it('or until the newer key is held', () => {
      expect(
        group(
          covered({ recipients: ['Qowner'], currentKeyNumber: 3 }),
          core(),
          {
            hold: { keyNumber: 3, until: NOW + 60_000 },
          }
        )
      ).toEqual({ action: 'publish', reasons: ['members_waiting'] });
    });

    it('also for an admin not covered yet', () => {
      expect(
        group({ state: 'not_covered', marked: true }, core(), {
          hold: { keyNumber: 3, until: NOW + 60_000 },
        })
      ).toBeNull();
    });
  });

  describe('an admin demoted or removed', () => {
    const adminInfo = covered({
      recipients: ['Qowner', 'Qadmin', 'Qdemoted'],
      newestPublishedAt: 400,
    });

    it('asks for a new group key too', () => {
      expect(
        groupKeyPromptFor({
          scope: 'g',
          group: covered({
            recipients: ['Qowner', 'Qadmin', 'Qmember'],
            newestPublishedAt: 300,
          }),
          admin: adminInfo,
          core: core(),
          now: NOW,
        })
      ).toEqual({ action: 'publish', reasons: ['admin_removed'] });
    });

    it('not once the group key is newer than the admin key', () => {
      expect(
        groupKeyPromptFor({
          scope: 'g',
          group: covered({
            recipients: ['Qowner', 'Qadmin', 'Qmember'],
            newestPublishedAt: 450,
          }),
          admin: adminInfo,
          core: core(),
          now: NOW,
        })
      ).toBeNull();
    });

    it('keeps asking for it, once asked, after the admin key alone was updated', () => {
      const ask = (groupPublishedAt: number) =>
        groupKeyPromptFor({
          scope: 'g',
          group: covered({
            recipients: ['Qowner', 'Qadmin', 'Qmember'],
            newestPublishedAt: groupPublishedAt,
          }),
          // The new admin key lists only the current admins.
          admin: covered({
            recipients: ['Qowner', 'Qadmin'],
            newestPublishedAt: 700,
          }),
          core: core(),
          adminRemovalGroupAt: 300,
          now: NOW,
        });
      expect(ask(300)).toEqual({
        action: 'publish',
        reasons: ['admin_removed'],
      });
      // A newer group key file ends it.
      expect(ask(800)).toBeNull();
    });

    it('by count, for an admin key from an older Hub', () => {
      expect(
        groupKeyPromptFor({
          scope: 'g',
          group: covered({
            recipients: ['Qowner', 'Qadmin', 'Qmember'],
            newestPublishedAt: 300,
          }),
          admin: covered({ memberCount: 3, newestPublishedAt: 400 }),
          core: core(),
          now: NOW,
        })
      ).toEqual({ action: 'publish', reasons: ['admin_removed'] });
    });
  });
});

describe('the admin key prompt', () => {
  it("compares the newest admin key with Core's admins", () => {
    expect(adminKey(covered({ recipients: ['Qowner', 'Qadmin'] }))).toBeNull();
    expect(adminKey(covered({ recipients: ['Qowner'] }))).toEqual({
      action: 'publish',
      reasons: ['admins_waiting'],
    });
    expect(
      adminKey(covered({ recipients: ['Qowner', 'Qadmin', 'Qdemoted'] }))
    ).toEqual({ action: 'publish', reasons: ['admin_removed'] });
  });

  it('compares the count of an admin key from an older Hub', () => {
    expect(adminKey(covered({ memberCount: 1 }))).toEqual({
      action: 'publish',
      reasons: ['admins_waiting'],
    });
    expect(adminKey(covered({ memberCount: 3 }))).toEqual({
      action: 'publish',
      reasons: ['admin_removed'],
    });
    // Joining the group says nothing about the admin key.
    expect(
      adminKey(covered({ memberCount: 2 }), core({ latestJoined: NOW }))
    ).toBeNull();
  });

  it.each([
    ['no file', { state: 'no_key', marked: true }],
    [
      'no file in a group that encrypts',
      { state: 'error', errorReason: 'no_file', marked: true },
    ],
  ] as const)(
    "doesn't ask for an admin key where none exists yet (%s): it is made where it is needed",
    (_name, info) => {
      expect(
        groupKeyPromptFor({
          scope: 'a',
          group: covered({ marked: true }),
          admin: info as GroupKeyStateInfo,
          core: core(),
          now: NOW,
        })
      ).toBeNull();
    }
  );

  it("doesn't offer an admin key in a group that doesn't encrypt", () => {
    expect(
      groupKeyPromptFor({
        scope: 'a',
        group: { state: 'no_key', marked: false },
        admin: { state: 'no_key', marked: false },
        core: core(),
        now: NOW,
      })
    ).toBeNull();
  });

  it("asks an admin the newest admin key doesn't cover to ask another admin", () => {
    expect(adminKey({ state: 'not_covered', marked: true })).toEqual({
      action: 'ask',
    });
  });

  it("asks nothing when the admin key couldn't be checked", () => {
    expect(
      adminKey({ state: 'error', errorReason: 'network', marked: true })
    ).toBeNull();
  });
});

describe('a newest key held only by a former admin', () => {
  it("asks for a new group key when a kept file's key is above every current admin's", () => {
    // Admin B published key 3 and was demoted: the search no longer finds
    // B's file, so key 3 is known only from the file this account kept.
    expect(
      group(
        covered({
          keyNumber: 3,
          currentKeyNumber: 2,
          recipients: ['Qmember', 'Qadmin', 'Qowner'],
          sendingKeyWithheld: 'newest_key_not_current',
        })
      )
    ).toEqual({ action: 'publish', reasons: ['newest_key_not_current'] });
  });

  it("asks nothing once a current admin's newer key ended the wait, whatever its number", () => {
    // The kept key 3 stays the highest number known here, but a current
    // admin's newer key 2 that file doesn't hold seals: no wait, no ask.
    expect(
      group(
        covered({
          keyNumber: 3,
          currentKeyNumber: 2,
          recipients: ['Qmember', 'Qadmin', 'Qowner'],
        })
      )
    ).toBeNull();
  });

  it('asks for a new key when only kept keys are left (their only publisher is gone)', () => {
    expect(
      group(
        covered({
          keyNumber: 4,
          currentKeyNumber: undefined,
          recipients: ['Qmember', 'Qadmin', 'Qowner'],
          sendingKeyWithheld: 'newest_key_not_current',
        })
      )
    ).toEqual({ action: 'publish', reasons: ['newest_key_not_current'] });
    expect(
      adminKey(
        covered({
          keyNumber: 4,
          currentKeyNumber: undefined,
          recipients: ['Qadmin', 'Qowner'],
          sendingKeyWithheld: 'newest_key_not_current',
        })
      )
    ).toEqual({ action: 'publish', reasons: ['newest_key_not_current'] });
  });

  it('names both reasons when the newest key also lists a removed admin', () => {
    expect(
      adminKey(
        covered({
          keyNumber: 4,
          currentKeyNumber: 2,
          recipients: ['Qadmin', 'Qowner', 'Qformer'],
          sendingKeyWithheld: 'newest_key_not_current',
        })
      )
    ).toEqual({
      action: 'publish',
      reasons: ['newest_key_not_current', 'admin_removed'],
    });
  });

  it("asks an admin the newest current file doesn't cover to update when a newer kept file holds every key", () => {
    for (const ask of [group, adminKey])
      expect(
        ask({
          state: 'not_covered',
          marked: true,
          keyNumber: 9,
          newerKeptFile: true,
        })
      ).toEqual({ action: 'publish', reasons: ['newest_key_not_current'] });
  });

  it('still asks such an admin to ask another admin without a newer kept file', () => {
    for (const ask of [group, adminKey])
      expect(ask({ state: 'not_covered', marked: true, keyNumber: 9 })).toEqual(
        { action: 'ask' }
      );
  });
});

// ── With the key loader's own states ────────────────────────────────────────

const keyBytes = (fill: number) => new Uint8Array(32).fill(fill);
const unionEntry = (
  keyNumber: number,
  fill: number,
  current: boolean,
  extra: Record<string, unknown> = {}
): GroupKeyUnionEntry => ({
  keyNumber,
  fingerprint: keyFingerprint(keyBytes(fill)),
  entry: { messageKey: bytesToBase64(keyBytes(fill)), ...extra },
  publisher: current ? 'Admin One' : 'Ex Admin',
  publishedAt: 100,
  current,
});
const unionResult = (
  scope: 'g' | 'a',
  status: GroupKeyUnionResult['status'],
  entries: GroupKeyUnionEntry[] = [],
  extra: Partial<GroupKeyUnionResult> = {}
): GroupKeyUnionResult => ({
  status,
  groupId: 5,
  scope,
  entries,
  collisions: [],
  ...extra,
});

const loaders: GroupE2eKeyLoader[] = [];
afterEach(() => {
  for (const loader of loaders.splice(0)) loader.dispose();
  dropGroupSendingKeys();
});

/** Runs the real key loader on fixed answers; `states()` reads its states. */
const runLoader = async (
  answers: { g?: GroupKeyUnionResult; a?: GroupKeyUnionResult },
  recorded: boolean
) => {
  let states: GroupKeyStates = {};
  const loader = new GroupE2eKeyLoader({
    account: 'Qadmin',
    load: async (groupId, scope) =>
      answers[scope] ?? unionResult(scope, 'no_file'),
    sendKeys: async () => ({ ok: true }),
    getMarked: async () => ({ ok: true, groupIds: recorded ? [5] : [] }),
    mark: async () => true,
    onStates: (next) => {
      states = next;
    },
  });
  loaders.push(loader);
  const settle = async () => {
    for (let i = 0; i < 40; i++) await Promise.resolve();
  };
  loader.setGroups([{ groupId: 5, isAdmin: true }]);
  await settle();
  return {
    loader,
    settle,
    states: () => states['5'],
  };
};
const promptsFor = (
  state: GroupKeyStates[string] | undefined,
  extra: Record<string, unknown> = {}
) =>
  (['g', 'a'] as const).map((scope) =>
    groupKeyPromptFor({
      scope,
      group: state?.g,
      admin: state?.a,
      core: core(),
      now: NOW,
      ...extra,
    })
  );

describe('a group that encrypts with no group key at all', () => {
  it('asks an admin to make it, from the loader\'s "no key file" state', async () => {
    const run = await runLoader({}, true);
    expect(run.states().g).toMatchObject({
      state: 'error',
      errorReason: 'no_file',
      marked: true,
    });
    const [g, a] = promptsFor(run.states());
    expect(g).toEqual({ action: 'publish', reasons: ['no_key_yet'] });
    // The admin key isn't asked for here.
    expect(a).toBeNull();
  });

  it('asks nothing once a search fails, and again once one succeeds', async () => {
    const answers: { g?: GroupKeyUnionResult } = {};
    const run = await runLoader(answers, true);
    expect(promptsFor(run.states())[0]).not.toBeNull();
    answers.g = unionResult('g', 'network');
    run.loader.reload(5, 'g');
    await run.settle();
    expect(run.states().g).toMatchObject({
      state: 'error',
      errorReason: 'network',
    });
    expect(promptsFor(run.states())[0]).toBeNull();
    answers.g = unionResult('g', 'no_file');
    run.loader.reload(5, 'g');
    await run.settle();
    expect(promptsFor(run.states())[0]).toEqual({
      action: 'publish',
      reasons: ['no_key_yet'],
    });
  });

  it('isn\'t asked in a group that doesn\'t encrypt (that is "Turn on encryption")', async () => {
    const run = await runLoader({}, false);
    expect(run.states().g).toMatchObject({ state: 'no_key', marked: false });
    expect(promptsFor(run.states())).toEqual([null, null]);
  });

  it('asks it of a list recorded after its load found no file', () => {
    expect(group({ state: 'no_key', marked: true })).toEqual({
      action: 'publish',
      reasons: ['no_key_yet'],
    });
  });

  it.each(['network', 'no_admin_names', 'marker'] as const)(
    "asks nothing when the key couldn't be checked (%s)",
    (errorReason) => {
      expect(group({ state: 'error', errorReason, marked: true })).toBeNull();
    }
  );

  it('asks nothing for a missing admin key', () => {
    expect(
      adminKey({ state: 'error', errorReason: 'no_file', marked: true })
    ).toBeNull();
  });

  it("is held back while another admin's first key spreads, and only for the hold's time", () => {
    const none = {
      state: 'error',
      errorReason: 'no_file',
      marked: true,
    } as const;
    expect(
      group(none, core(), { hold: { keyNumber: 1, until: NOW + 1 } })
    ).toBeNull();
    expect(group(none, core(), { hold: { keyNumber: 1, until: NOW } })).toEqual(
      { action: 'publish', reasons: ['no_key_yet'] }
    );
  });
});

describe("a newest key held only in a former admin's kept file", () => {
  const everyone = ['Qowner', 'Qadmin', 'Qmember'];

  it('asks a covered admin for a new key while the list has no sending key', async () => {
    const run = await runLoader(
      {
        g: unionResult('g', 'ok', [
          unionEntry(5, 5, false),
          unionEntry(4, 4, true, { recipients: everyone }),
        ]),
        a: unionResult('a', 'ok', [
          unionEntry(3, 3, false),
          unionEntry(2, 2, true, { recipients: ['Qowner', 'Qadmin'] }),
        ]),
      },
      true
    );
    expect(run.states().g?.sendingKeyWithheld).toBe('newest_key_not_current');
    expect(run.states().a?.sendingKeyWithheld).toBe('newest_key_not_current');
    expect(promptsFor(run.states())).toEqual([
      { action: 'publish', reasons: ['newest_key_not_current'] },
      { action: 'publish', reasons: ['newest_key_not_current'] },
    ]);
  });

  it('asks for it when only kept keys are known', async () => {
    const run = await runLoader(
      { g: unionResult('g', 'ok', [unionEntry(3, 3, false)]) },
      true
    );
    expect(run.states().g?.sendingKeyWithheld).toBe('newest_key_not_current');
    expect(promptsFor(run.states())[0]).toEqual({
      action: 'publish',
      reasons: ['newest_key_not_current'],
    });
  });

  it('asks an admin the newest current file leaves out, when a newer kept file holds every key', async () => {
    const run = await runLoader(
      {
        g: unionResult('g', 'not_in_file', [unionEntry(9, 9, false)], {
          newerKeptFile: true,
        }),
      },
      true
    );
    expect(run.states().g?.sendingKeyWithheld).toBe('newest_key_not_current');
    expect(promptsFor(run.states())[0]).toEqual({
      action: 'publish',
      reasons: ['newest_key_not_current'],
    });
  });

  it("asks nothing more once a current admin's newer key ended the wait, numbered below the kept key", async () => {
    // This Hub saw the kept key 10 and key 4 in its first load (1).
    const kept = {
      ...unionEntry(10, 10, false),
      publishedAt: 200,
      heldIn: [{ publisher: 'Ex Admin', publishedAt: 200, current: false }],
      firstSeen: 1,
      firstPublishedAt: 200,
    };
    const four = {
      ...unionEntry(4, 4, true, { recipients: everyone }),
      firstSeen: 1,
      firstPublishedAt: 100,
    };
    const answers = {
      g: unionResult('g', 'ok', [kept, four]),
    };
    const run = await runLoader(answers, true);
    expect(promptsFor(run.states())[0]).toEqual({
      action: 'publish',
      reasons: ['newest_key_not_current'],
    });
    // Another current admin, whose Hub never kept the file, made key 5 in a
    // newer file (first seen here in a later load): chat seals with it, and
    // this admin isn't asked again.
    answers.g = unionResult('g', 'ok', [
      kept,
      {
        ...unionEntry(5, 55, true, { recipients: everyone }),
        publishedAt: 300,
        heldIn: [{ publisher: 'Admin One', publishedAt: 300, current: true }],
        firstSeen: 2,
        firstPublishedAt: 300,
      },
      four,
    ]);
    run.loader.reload(5, 'g');
    await run.settle();
    expect(run.states().g).toMatchObject({
      keyNumber: 10,
      currentKeyNumber: 5,
    });
    expect(run.states().g).not.toHaveProperty('sendingKeyWithheld');
    expect(promptsFor(run.states())[0]).toBeNull();
  });

  it("is held back by a notice's hold only until the hold ends", async () => {
    const run = await runLoader(
      {
        g: unionResult('g', 'ok', [
          unionEntry(5, 5, false),
          unionEntry(4, 4, true, { recipients: everyone }),
        ]),
      },
      true
    );
    const g = run.states().g;
    // Another admin's key 6 is on its way.
    expect(
      group(g, core(), { hold: { keyNumber: 6, until: NOW + 1 } })
    ).toBeNull();
    expect(group(g, core(), { hold: { keyNumber: 6, until: NOW } })).toEqual({
      action: 'publish',
      reasons: ['newest_key_not_current'],
    });
    // A hold for a key the list already reached never hides it.
    expect(
      group(g, core(), { hold: { keyNumber: 4, until: NOW + 60_000 } })
    ).toEqual({ action: 'publish', reasons: ['newest_key_not_current'] });
  });
});
