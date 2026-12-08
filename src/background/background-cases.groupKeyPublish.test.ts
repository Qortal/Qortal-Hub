import { afterEach, describe, expect, it, vi } from 'vitest';

// The window asks the background to publish a group or admin key file. The
// window's own word about who may (an owner flag) isn't used: the publish
// checks with Core. The answer carries the new key's number and fingerprint
// for the key notice, and the legacy notices go out as before.

vi.mock('../background/background.ts', () => ({
  sendChatGroup: vi.fn(),
  sendChatNotification: vi.fn(),
}));
vi.mock('../qortal/get.ts', () => ({}));
vi.mock('../encryption/encryption.ts', () => ({
  encryptAndPublishSymmetricKeyGroupChat: vi.fn(),
  encryptAndPublishSymmetricKeyGroupChatForAdmins: vi.fn(),
}));
vi.mock('../qdn/encryption/group-encryption', () => ({}));
vi.mock('../utils/chromeStorage', () => ({}));

import {
  encryptAndPublishSymmetricKeyGroupChatCase,
  encryptAndPublishSymmetricKeyGroupChatForAdminsCase,
} from './background-cases';
import { sendLegacyGroupKeyNotices } from './groupKeyLegacyNotices';
import {
  encryptAndPublishSymmetricKeyGroupChat,
  encryptAndPublishSymmetricKeyGroupChatForAdmins,
} from '../encryption/encryption.ts';
import { sendChatGroup, sendChatNotification } from './background.ts';
import { PUBLIC_NOTIFICATION_CODE_FIRST_SECRET_KEY } from '../constants/constants';

const messageEvent = () => ({
  source: { postMessage: vi.fn() },
  origin: 'app://hub',
});
const published = (first = false) => ({
  data: { signature: 'TX', timestamp: 5 },
  numberOfMembers: 2,
  keyNumber: first ? 1 : 4,
  fingerprint: '0011223344556677',
  memberCount: 3,
  recipients: ['Qa', 'Qb', 'Qc'],
  first,
});
// The merged list (with a key only a kept file held) and the newest admin
// file's own list differ.
const merged = {
  '5': { messageKey: 'k5' },
  '3': { messageKey: 'k3', nonce: 'n' },
};
const legacy = { '3': { messageKey: 'k3' } };

afterEach(() => vi.clearAllMocks());

describe('publishing the group key file', () => {
  it('publishes on the list given, ignoring any owner flag, and answers the new key', async () => {
    vi.mocked(encryptAndPublishSymmetricKeyGroupChat).mockResolvedValue(
      published() as any
    );
    const event = messageEvent();
    await encryptAndPublishSymmetricKeyGroupChatCase(
      {
        requestId: 'r1',
        payload: {
          groupId: 9,
          previousData: merged,
          legacyNoticeKeys: legacy,
          isOwner: true,
          addKey: false,
        },
      },
      event
    );
    expect(encryptAndPublishSymmetricKeyGroupChat).toHaveBeenCalledWith({
      groupId: 9,
      previousData: merged,
    });
    expect(event.source.postMessage).toHaveBeenCalledWith(
      {
        requestId: 'r1',
        action: 'encryptAndPublishSymmetricKeyGroupChat',
        payload: {
          signature: 'TX',
          timestamp: 5,
          groupKey: {
            keyNumber: 4,
            fingerprint: '0011223344556677',
            memberCount: 3,
            recipients: ['Qa', 'Qb', 'Qc'],
            first: false,
          },
        },
        type: 'backgroundMessageResponse',
      },
      'app://hub'
    );
    // Sealed with the list Hubs that read only the newest file hold.
    expect(sendChatNotification).toHaveBeenCalledWith(
      { signature: 'TX', timestamp: 5 },
      9,
      legacy,
      2
    );
    expect(sendChatGroup).not.toHaveBeenCalled();
  });

  it("answers the publish's error, and sends no notice", async () => {
    vi.mocked(encryptAndPublishSymmetricKeyGroupChat).mockRejectedValue(
      new Error('Only an admin of this group can do this.')
    );
    const event = messageEvent();
    await encryptAndPublishSymmetricKeyGroupChatCase(
      { requestId: 'r2', payload: { groupId: 9, previousData: null } },
      event
    );
    expect(event.source.postMessage.mock.calls[0][0]).toEqual({
      requestId: 'r2',
      action: 'encryptAndPublishSymmetricKeyGroupChat',
      error: 'Only an admin of this group can do this.',
      type: 'backgroundMessageResponse',
    });
    expect(sendChatGroup).not.toHaveBeenCalled();
    expect(sendChatNotification).not.toHaveBeenCalled();
  });
});

describe('publishing the admin key file', () => {
  it('publishes with no admin list from the window, and answers under its own action', async () => {
    vi.mocked(
      encryptAndPublishSymmetricKeyGroupChatForAdmins
    ).mockResolvedValue(published(true) as any);
    const event = messageEvent();
    await encryptAndPublishSymmetricKeyGroupChatForAdminsCase(
      {
        requestId: 'r3',
        payload: {
          groupId: 9,
          previousData: null,
          admins: [{ address: 'Qonly-named' }],
        },
      },
      event
    );
    expect(
      encryptAndPublishSymmetricKeyGroupChatForAdmins
    ).toHaveBeenCalledWith({ groupId: 9, previousData: null });
    expect(event.source.postMessage.mock.calls[0][0]).toMatchObject({
      action: 'encryptAndPublishSymmetricKeyGroupChatForAdmins',
      payload: {
        groupKey: {
          keyNumber: 1,
          first: true,
          recipients: ['Qa', 'Qb', 'Qc'],
        },
      },
    });
    // The admin key has no legacy notice.
    expect(sendChatGroup).not.toHaveBeenCalled();
    expect(sendChatNotification).not.toHaveBeenCalled();
  });

  it('answers a failure under its own action', async () => {
    vi.mocked(
      encryptAndPublishSymmetricKeyGroupChatForAdmins
    ).mockRejectedValue(new Error('failed'));
    const event = messageEvent();
    await encryptAndPublishSymmetricKeyGroupChatForAdminsCase(
      { requestId: 'r4', payload: { groupId: 9, previousData: null } },
      event
    );
    expect(event.source.postMessage.mock.calls[0][0]).toMatchObject({
      action: 'encryptAndPublishSymmetricKeyGroupChatForAdmins',
      error: 'failed',
    });
  });
});

describe('the legacy key notices', () => {
  it("send the first-key code for a group's first key", () => {
    sendLegacyGroupKeyNotices(9, published(true) as any, null);
    expect(sendChatGroup).toHaveBeenCalledWith({
      groupId: 9,
      typeMessage: undefined,
      chatReference: undefined,
      messageText: PUBLIC_NOTIFICATION_CODE_FIRST_SECRET_KEY,
    });
    expect(sendChatNotification).not.toHaveBeenCalled();
  });

  it("send nothing for a new key without the newest file's list", () => {
    sendLegacyGroupKeyNotices(9, published() as any, null);
    expect(sendChatGroup).not.toHaveBeenCalled();
    expect(sendChatNotification).not.toHaveBeenCalled();
  });
});
