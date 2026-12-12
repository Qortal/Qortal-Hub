import { PUBLIC_NOTIFICATION_CODE_FIRST_SECRET_KEY } from '../constants/constants';
import type { PublishedGroupKey } from '../encryption/encryption.ts';
import { sendChatGroup, sendChatNotification } from './background.ts';

/**
 * The legacy notices Hubs with Reticulum chat off read, sent as before: the
 * first-key code for a first key, else the new-key notice sealed with the key
 * list those Hubs hold (the newest admin file's, as it opened).
 */
export const sendLegacyGroupKeyNotices = (
  groupId: number,
  published: PublishedGroupKey,
  legacyNoticeKeys: unknown
) => {
  if (published.first) {
    try {
      sendChatGroup({
        groupId,
        typeMessage: undefined,
        chatReference: undefined,
        messageText: PUBLIC_NOTIFICATION_CODE_FIRST_SECRET_KEY,
      });
    } catch {
      // error in sending chat message
    }
    return;
  }
  if (!legacyNoticeKeys || typeof legacyNoticeKeys !== 'object') return;
  try {
    sendChatNotification(
      published.data,
      groupId,
      legacyNoticeKeys,
      published.numberOfMembers
    );
  } catch {
    // error in sending notification
  }
};
