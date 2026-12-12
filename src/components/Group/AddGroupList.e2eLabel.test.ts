import { describe, expect, it } from 'vitest';
import { findGroupsPrivateLabelKey } from './AddGroupList';
import type { GroupKeyStates } from './groupE2eKeyLoader';

// Find groups calls a private group "end-to-end encrypted" only when this PC
// knows it encrypts (docs/qchat-encryption.md, "Encrypted group messages").

const ACCOUNT = 'QaccountAAAAAAAAAAAAAAAAAAAAAAAAAA';
const ENCRYPTED = 'group:chat_e2e_ui.find_groups_encrypted';
const PRIVATE = 'group:groups_widget.private_group';

const states = (
  states: GroupKeyStates,
  account = ACCOUNT
): { account: string; states: GroupKeyStates } => ({ account, states });

describe('findGroupsPrivateLabelKey', () => {
  it('says encrypted for a group the account is in that encrypts', () => {
    expect(
      findGroupsPrivateLabelKey(
        1224,
        states({ '1224': { g: { state: 'covered', marked: true } } }),
        ACCOUNT,
        true
      )
    ).toBe(ENCRYPTED);
    expect(
      findGroupsPrivateLabelKey(
        '1224',
        states({ '1224': { g: { state: 'covered', marked: true } } }),
        ACCOUNT,
        true
      )
    ).toBe(ENCRYPTED);
  });

  it('says only "Private group" with the send switch off, as the chat header', () => {
    // A recorded group keeps encrypting with the switch off, but labels that
    // depend on key coverage show only with it on.
    expect(
      findGroupsPrivateLabelKey(
        '1224',
        states({ '1224': { g: { state: 'covered', marked: true } } }),
        ACCOUNT,
        false
      )
    ).toBe(PRIVATE);
  });

  it('says only "Private group" when the group does not encrypt or nothing is known', () => {
    for (const [groupId, keyStates, account, switchOn] of [
      // Only older key files.
      [
        1224,
        states({ '1224': { g: { state: 'covered', marked: false } } }),
        ACCOUNT,
        true,
      ],
      // A key with recipients but the switch off: not started here.
      [
        1224,
        states({
          '1224': {
            g: { state: 'covered', marked: false, recipients: ['Qa'] },
          },
        }),
        ACCOUNT,
        false,
      ],
      // A group the account isn't in.
      [55, states({}), ACCOUNT, true],
      // A group this PC records (perhaps for another account on it) whose
      // key lists aren't loaded here: the record alone says nothing.
      [
        55,
        states({
          '55': {
            g: {
              state: 'loading',
              recordOnly: true,
              marked: true,
              envelopeStored: true,
            },
          },
        }),
        ACCOUNT,
        true,
      ],
      // Another account's states.
      [
        1224,
        states(
          { '1224': { g: { state: 'covered', marked: true } } },
          'QotherBBBBBBBBBBBBBBBBBBBBBBBBBBBB'
        ),
        ACCOUNT,
        true,
      ],
      // Signed out, no states, no group ID.
      [
        1224,
        states({ '1224': { g: { state: 'covered', marked: true } } }),
        '',
        true,
      ],
      [1224, null, ACCOUNT, true],
      [undefined, states({}), ACCOUNT, true],
    ] as const) {
      expect(
        findGroupsPrivateLabelKey(groupId, keyStates, account, switchOn)
      ).toBe(PRIVATE);
    }
  });

  it('says encrypted for a key with recipients when the switch is on', () => {
    expect(
      findGroupsPrivateLabelKey(
        1224,
        states({
          '1224': {
            g: { state: 'covered', marked: false, recipients: ['Qa'] },
          },
        }),
        ACCOUNT,
        true
      )
    ).toBe(ENCRYPTED);
  });
});
