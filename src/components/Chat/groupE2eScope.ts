/**
 * Which key list a new group event is sealed for (docs/qchat-encryption.md,
 * "Encrypted group messages"): `g`, the group key, which every member opens,
 * or `a`, the admin key, which only admins open.
 *
 * - Messages, edits, thread replies, reactions and deletes in a channel
 *   members read: `g`.
 * - A message an admin marks "Admins only": `a`.
 * - Any event that targets one with scope `a` (a reply, edit, reaction or
 *   delete): `a`. An edit or delete keeps its message's scope whatever the
 *   composer's mark says: it changes that message.
 * - Everything in a channel only admins read: `a`.
 * - `channel_create` and `channel_update`: the scope of the channel's new
 *   readers (only admins: `a`); archive, restore and reorder of an admins-only
 *   channel: `a`.
 * - Categories: `a` for a category only admins see (every channel in it is
 *   admins only, or it holds none yet, and an admin key file exists: the
 *   caller works that out), else `g`. A category gets `g` again, sealed anew,
 *   before a channel members read goes into it.
 * - The built-in `general` and `qortal-land` channels can't be made channels
 *   only admins read; an admins-only message there, and what targets one,
 *   is still `a`.
 *
 * Pure: the caller passes what it knows of the channel and the target.
 */
import type { GroupSendScope } from './groupE2eSendPolicy';

export type GroupChatEventType =
  | 'message'
  | 'edit'
  | 'delete'
  | 'reaction_add'
  | 'reaction_remove'
  | 'attachment_manifest'
  | 'channel_create'
  | 'channel_update'
  | 'channel_archive'
  | 'channel_restore'
  | 'channel_reorder'
  | 'category_create'
  | 'category_update'
  | 'category_delete';

export type GroupChannelReadMode = 'members' | 'admins';

export const GROUP_SYSTEM_CHANNEL_IDS: readonly string[] = [
  'general',
  'qortal-land',
];

export type GroupEventScopeInput = {
  eventType: GroupChatEventType | string;
  /** The event's channel ID, as the sender signs it. */
  channelId: string;
  /** The channel's read mode as the sender knows it now (none: members). */
  channelReadMode?: GroupChannelReadMode | string | null;
  /** `channel_create` / `channel_update`: the read mode after the change. */
  nextReadMode?: GroupChannelReadMode | string | null;
  /** The composer's "Admins only" mark (offered to admins only). */
  adminsOnly?: boolean;
  /** The scope of the event this one targets or replies to, when known. */
  targetScope?: string | null;
  /** `category_*`: the category is for admins only (see above). */
  categoryAdminsOnly?: boolean;
};

export function isGroupSystemChannel(channelId: unknown): boolean {
  return (
    typeof channelId === 'string' &&
    GROUP_SYSTEM_CHANNEL_IDS.includes(channelId.trim().toLowerCase())
  );
}

/** The scope of an envelope payload (`g` or `a`), or null for anything else. */
export function groupEnvelopeScopeOf(value: unknown): GroupSendScope | null {
  return value === 'g' || value === 'a' ? value : null;
}

export function groupEventScope(input: GroupEventScopeInput): GroupSendScope {
  const eventType = String(input?.eventType || '');
  const system = isGroupSystemChannel(input?.channelId);
  if (eventType.startsWith('category_')) {
    return input.categoryAdminsOnly === true ? 'a' : 'g';
  }
  if (eventType === 'channel_create' || eventType === 'channel_update') {
    return !system && input.nextReadMode === 'admins' ? 'a' : 'g';
  }
  if (eventType.startsWith('channel_')) {
    return !system && input.channelReadMode === 'admins' ? 'a' : 'g';
  }
  if (input.targetScope === 'a') return 'a';
  if (!system && input.channelReadMode === 'admins') return 'a';
  if (
    input.adminsOnly === true &&
    (eventType === 'message' || eventType === 'attachment_manifest')
  ) {
    return 'a';
  }
  return 'g';
}
