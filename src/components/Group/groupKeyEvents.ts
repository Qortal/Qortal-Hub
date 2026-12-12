/**
 * Raised after this window published a key (detail `{ account, groupId,
 * scope, keyNumber }`): the key loader looks for the new file until it is
 * held, and the key prompt is held back meanwhile.
 */
export const GROUP_KEY_PUBLISHED_EVENT = 'qchatGroupKeyPublished';
