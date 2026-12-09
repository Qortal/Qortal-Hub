import { describe, expect, it } from 'vitest';
import type { GroupKeyStateInfo } from './groupE2eKeyLoader';
import { groupKeyPromptFor } from './groupKeyPrompt';
import {
  groupKeyWaitingFor,
  groupKeyWaitingKey,
  groupKeyWaitingShownNames,
  groupKeyWaitingText,
  parseGroupMemberRows,
  type GroupMemberRow,
} from './groupKeyWaiting';

const ME = 'QAdmin';
const covered = (fields: Partial<GroupKeyStateInfo>): GroupKeyStateInfo => ({
  state: 'covered',
  marked: true,
  keyNumber: 2,
  currentKeyNumber: 2,
  newestPublishedAt: 1_000,
  ...fields,
});
const rows = (...items: Array<[string, number?]>): GroupMemberRow[] =>
  items.map(([address, joined]) =>
    joined === undefined ? { address } : { address, joined }
  );

describe("Core's member list", () => {
  it('keeps each address once, with its join time when given', () => {
    expect(
      parseGroupMemberRows({
        members: [
          { member: 'QA', joined: 5 },
          { member: 'QA', joined: 6 },
          { member: 'QB' },
          { member: '' },
          null,
        ],
      })
    ).toEqual([{ address: 'QA', joined: 5 }, { address: 'QB' }]);
  });

  it('is never an empty list when Core answered something else', () => {
    expect(parseGroupMemberRows({ error: 1 })).toBeNull();
    expect(parseGroupMemberRows(null)).toBeNull();
  });
});

describe('who waits for the group key', () => {
  it('names the members the newest key was not sealed for, in Core’s order', () => {
    expect(
      groupKeyWaitingFor({
        group: covered({ recipients: [ME, 'QA'] }),
        members: rows([ME], ['QC'], ['QA'], ['QB']),
        me: ME,
      })
    ).toEqual({ addresses: ['QC', 'QB'], unnamed: 0 });
  });

  it('says nothing when the newest key covers every member', () => {
    expect(
      groupKeyWaitingFor({
        group: covered({ recipients: [ME, 'QA', 'QGone'] }),
        members: rows([ME], ['QA']),
        me: ME,
      })
    ).toBeNull();
  });

  it('says nothing to an admin the newest key leaves out, or before keys load', () => {
    for (const state of ['not_covered', 'loading', 'error', 'no_key'] as const)
      expect(
        groupKeyWaitingFor({
          group: covered({ state, recipients: [ME] }),
          members: rows([ME], ['QA']),
          me: ME,
        })
      ).toBeNull();
    expect(
      groupKeyWaitingFor({ group: undefined, members: rows(['QA']), me: ME })
    ).toBeNull();
  });

  it('with a key from an older Hub, names the members who joined after it', () => {
    expect(
      groupKeyWaitingFor({
        group: covered({ memberCount: 2 }),
        members: rows([ME, 10], ['QA', 500], ['QLate', 2_000]),
        me: ME,
      })
    ).toEqual({ addresses: ['QLate'], unnamed: 0 });
  });

  it("with a key from an older Hub, counts a shortfall it can't name", () => {
    expect(
      groupKeyWaitingFor({
        group: covered({ memberCount: 2 }),
        members: rows([ME, 10], ['QA', 500], ['QB', 600], ['QLate', 2_000]),
        me: ME,
      })
    ).toEqual({ addresses: ['QLate'], unnamed: 1 });
    expect(
      groupKeyWaitingFor({
        group: covered({ memberCount: 1 }),
        members: rows([ME], ['QA']),
        me: ME,
      })
    ).toEqual({ addresses: [], unnamed: 1 });
  });

  it('never names the admin itself, as when it rejoined after an older key', () => {
    expect(
      groupKeyWaitingFor({
        group: covered({ memberCount: 2 }),
        members: rows([ME, 2_000], ['QA', 500]),
        me: ME,
      })
    ).toBeNull();
  });

  it('agrees with the key prompt on whether members wait', () => {
    const cases: Array<[GroupKeyStateInfo, GroupMemberRow[]]> = [
      [covered({ recipients: [ME, 'QA'] }), rows([ME], ['QA'])],
      [covered({ recipients: [ME] }), rows([ME], ['QA'])],
      [covered({ recipients: [ME, 'QA'] }), rows([ME])],
      [covered({ memberCount: 2 }), rows([ME, 1], ['QA', 2])],
      [covered({ memberCount: 2 }), rows([ME, 1], ['QA', 2], ['QB', 3])],
      [covered({ memberCount: 2 }), rows([ME, 1], ['QA', 5_000])],
      [covered({ memberCount: 3 }), rows([ME, 1], ['QA', 2])],
      [covered({}), rows([ME, 1], ['QA', 2])],
    ];
    for (const [group, members] of cases) {
      const joined = members
        .map((row) => row.joined)
        .filter((time): time is number => typeof time === 'number');
      const prompt = groupKeyPromptFor({
        scope: 'g',
        group,
        core: {
          members: members.map((row) => row.address),
          admins: [ME],
          ...(joined.length ? { latestJoined: Math.max(...joined) } : {}),
        },
        now: 0,
      });
      const promptAsks =
        prompt?.action === 'publish' &&
        prompt.reasons.includes('members_waiting');
      expect(
        groupKeyWaitingFor({ group, members, me: ME }) !== null,
        JSON.stringify([group, members])
      ).toBe(promptAsks);
    }
  });
});

describe('the sentence naming who waits', () => {
  const text = (addresses: string[], unnamed = 0) => {
    const waiting = { addresses, unnamed };
    const shown = groupKeyWaitingShownNames(waiting);
    return groupKeyWaitingText(
      waiting,
      addresses.slice(0, shown).map((address) => `name of ${address}`),
      'G'
    );
  };

  it('names one, two or three members', () => {
    expect(text(['QA'])).toEqual({
      key: 'group:access_requests.key_waiting_one_name',
      options: { name: 'name of QA', group: 'G' },
    });
    expect(text(['QA', 'QB']).options).toEqual({
      first: 'name of QA',
      second: 'name of QB',
      group: 'G',
    });
    expect(text(['QA', 'QB', 'QC'])).toMatchObject({
      key: 'group:access_requests.key_waiting_three_names',
      options: { third: 'name of QC' },
    });
  });

  it('names two and counts the rest from four on', () => {
    expect(text(['QA', 'QB', 'QC', 'QD', 'QE'])).toEqual({
      key: 'group:access_requests.key_waiting_two_names_and_others',
      options: {
        first: 'name of QA',
        second: 'name of QB',
        count: 3,
        group: 'G',
      },
    });
  });

  it('counts members it has no address for', () => {
    expect(text([], 4)).toEqual({
      key: 'group:access_requests.key_waiting_unnamed',
      options: { count: 4, group: 'G' },
    });
    expect(text(['QA'], 2)).toEqual({
      key: 'group:access_requests.key_waiting_name_and_others',
      options: { name: 'name of QA', count: 2, group: 'G' },
    });
    expect(text(['QA', 'QB'], 1)).toMatchObject({
      key: 'group:access_requests.key_waiting_two_names_and_others',
      options: { count: 1 },
    });
  });

  it('every key it names exists in English, with its plural forms', async () => {
    const en = (await import('../../i18n/locales/en/group.json')).default as {
      access_requests: Record<string, string>;
    };
    const keys = [
      text(['QA']),
      text(['QA', 'QB']),
      text(['QA', 'QB', 'QC']),
      text(['QA'], 1),
      text(['QA', 'QB', 'QC', 'QD']),
      text([], 2),
    ].map((item) => item.key.replace('group:access_requests.', ''));
    for (const key of keys) {
      const forms = Object.keys(en.access_requests).filter(
        (name) => name === key || name.startsWith(`${key}_`)
      );
      expect(forms.length, key).toBeGreaterThan(0);
    }
  });
});

describe('comparing who waits between checks', () => {
  it('ignores order and keeps the count of unnamed members', () => {
    expect(groupKeyWaitingKey({ addresses: ['QB', 'QA'], unnamed: 0 })).toEqual(
      ['QA', 'QB']
    );
    expect(groupKeyWaitingKey({ addresses: ['QA'], unnamed: 2 })).toEqual([
      'QA',
      '#2',
    ]);
  });
});
