/**
 * The identifiers of a group's key files: the group key
 * (`symmetric-qchat-group-<id>`) and the admin key
 * (`admins-symmetric-qchat-group-<id>`). Only Hub itself publishes these; a
 * Q-App may not, whatever it is approved for.
 */
export const GROUP_KEY_FILE_PREFIXES = [
  'symmetric-qchat-group-',
  'admins-symmetric-qchat-group-',
] as const;

/** Whether an identifier names a group key file (any case, spaces trimmed). */
export const isGroupKeyFileIdentifier = (identifier: unknown): boolean => {
  if (typeof identifier !== 'string') return false;
  const value = identifier.trim().toLowerCase();
  return GROUP_KEY_FILE_PREFIXES.some((prefix) => value.startsWith(prefix));
};
