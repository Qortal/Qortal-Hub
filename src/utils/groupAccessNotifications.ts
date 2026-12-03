/**
 * Bell entries Hub makes itself from Core's group data: join requests,
 * members waiting for the group key, invites and accepted requests. The
 * notifications history from Core replaces the rest of the bell's list, so
 * these are kept beside it.
 */
export const isGroupAccessNotification = (notification: any): boolean =>
  notification?.data?.qChatJoinRequest === true ||
  notification?.data?.qChatKeyRequest === true ||
  notification?.data?.qChatGroupInvite === true ||
  notification?.data?.qChatJoinAccepted === true;
