// Unsent chat messages, kept per conversation so they survive switching chats
// and restarting Hub: one draft per DM, per legacy group and per Reticulum
// group channel.
//
// Drafts are stored per account in localStorage, so switching accounts never
// shows one account's drafts to another. Only the text is kept; attachments
// stay with their conversation only while the chat is open
// (composerAttachmentParking).
//
// Same storage and keys as Qortal GO, so the two share this module's API.

import { executeEvent } from './events';

const DRAFTS_PREFIX = 'qortal-chat-drafts';

/**
 * Sent on the event bus (utils/events) whenever the stored drafts change, so
 * the chat lists showing a "Draft" marker refresh without polling.
 */
export const DRAFTS_CHANGED_EVENT = 'qortal-chat-drafts-changed';

type DraftMap = Record<string, string>;

const draftsStorageKey = (account: string) => `${DRAFTS_PREFIX}:${account}`;

const accountOf = (account?: string | null): string =>
  typeof account === 'string' ? account.trim() : '';

function readDrafts(account: string): DraftMap {
  try {
    const raw = localStorage.getItem(draftsStorageKey(account));
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as DraftMap;
    }
  } catch {
    /* unreadable: no drafts */
  }
  return {};
}

function writeDrafts(account: string, map: DraftMap): void {
  try {
    if (Object.keys(map).length === 0) {
      localStorage.removeItem(draftsStorageKey(account));
    } else {
      localStorage.setItem(draftsStorageKey(account), JSON.stringify(map));
    }
  } catch {
    // Storage full or unavailable: the draft stays in the composer only.
    return;
  }
  executeEvent(DRAFTS_CHANGED_EVENT, { account });
}

/** Raw drafts JSON string for an account (a stable value for store reads). */
export function getDraftsRaw(account?: string | null): string {
  const owner = accountOf(account);
  if (!owner) return '';
  try {
    return localStorage.getItem(draftsStorageKey(owner)) || '';
  } catch {
    return '';
  }
}

const EMPTY_HTML = new Set(['', '<p></p>', '<p><br></p>', '<p><br/></p>']);

/** Whether composer HTML holds nothing worth keeping as a draft. */
export function isEmptyChatHtml(html?: string | null): boolean {
  if (!html) return true;
  const trimmed = html.trim();
  if (EMPTY_HTML.has(trimmed)) return true;
  // Strip tags and non-breaking spaces and see whether anything is left, so
  // an empty paragraph with formatting marks still counts as empty.
  const text = trimmed
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/g, '')
    .replace(/\s+/g, '');
  return text.length === 0;
}

export const groupDraftKey = (groupId: string | number) => `group:${groupId}`;
export const directDraftKey = (address: string) => `direct:${address}`;

// The channel a group chat opens in when nothing else is chosen. Its draft
// keeps the group's own key, as does a group chat without channels.
const GROUP_MAIN_CHANNEL_ID = 'general';

/** One draft per group channel: "group:<id>" or "group:<id>/<channel>". */
export const groupChannelDraftKey = (
  groupId: string | number,
  channelId?: string | null
) =>
  !channelId || channelId === GROUP_MAIN_CHANNEL_ID
    ? groupDraftKey(groupId)
    : `${groupDraftKey(groupId)}/${channelId}`;

/** The group and channel a draft key belongs to; null for a DM's key. */
export function parseGroupDraftKey(
  key: string
): { groupId: string; channelId: string } | null {
  const match = /^group:([^/]+)(?:\/(.+))?$/.exec(key);
  if (!match) return null;
  return { groupId: match[1], channelId: match[2] || GROUP_MAIN_CHANNEL_ID };
}

/** The groups with a draft in any channel, from useChatDraftKeys' keys. */
export function groupIdsWithDrafts(keys: Iterable<string>): Set<string> {
  const groupIds = new Set<string>();
  for (const key of keys) {
    const parsed = parseGroupDraftKey(key);
    if (parsed) groupIds.add(parsed.groupId);
  }
  return groupIds;
}

/** The channels of one group that hold a draft, from useChatDraftKeys' keys. */
export function groupDraftChannelIds(
  keys: Iterable<string>,
  groupId: string | number
): Set<string> {
  const channelIds = new Set<string>();
  for (const key of keys) {
    const parsed = parseGroupDraftKey(key);
    if (parsed?.groupId === String(groupId)) channelIds.add(parsed.channelId);
  }
  return channelIds;
}

export function getChatDraft(
  account: string | null | undefined,
  key: string
): string {
  const owner = accountOf(account);
  if (!owner || !key) return '';
  const draft = readDrafts(owner)[key];
  return typeof draft === 'string' ? draft : '';
}

/** Stores the composer HTML as the draft for `key`; empty HTML removes it. */
export function setChatDraft(
  account: string | null | undefined,
  key: string,
  html: string
): void {
  const owner = accountOf(account);
  if (!owner || !key) return;
  const map = readDrafts(owner);
  if (isEmptyChatHtml(html)) {
    if (map[key] === undefined) return;
    delete map[key];
  } else {
    if (map[key] === html) return;
    // Moved to the end, so the order says which draft was typed in last.
    delete map[key];
    map[key] = html;
  }
  writeDrafts(owner, map);
}

export function clearChatDraft(
  account: string | null | undefined,
  key: string
): void {
  const owner = accountOf(account);
  if (!owner || !key) return;
  const map = readDrafts(owner);
  if (map[key] === undefined) return;
  delete map[key];
  writeDrafts(owner, map);
}
