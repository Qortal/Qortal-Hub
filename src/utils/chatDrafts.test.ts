import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearChatDraft,
  directDraftKey,
  DRAFTS_CHANGED_EVENT,
  getChatDraft,
  getDraftsRaw,
  groupChannelDraftKey,
  groupDraftChannelIds,
  groupDraftKey,
  groupIdsWithDrafts,
  isEmptyChatHtml,
  parseGroupDraftKey,
  setChatDraft,
} from './chatDrafts';
import { subscribeToEvent, unsubscribeFromEvent } from './events';

const ME = 'QaccountOne';
const OTHER = 'QaccountTwo';

describe('chat drafts', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('keeps General on the group key and gives other channels their own', () => {
    expect(groupChannelDraftKey(12)).toBe('group:12');
    expect(groupChannelDraftKey('12', 'general')).toBe('group:12');
    expect(groupChannelDraftKey(12, null)).toBe('group:12');
    expect(groupChannelDraftKey(12, 'ch-a1')).toBe('group:12/ch-a1');
    expect(groupChannelDraftKey(12, 'ch-a1')).not.toBe(groupDraftKey(12));
  });

  it('reads the group and channel back from a key', () => {
    expect(parseGroupDraftKey('group:12')).toEqual({
      groupId: '12',
      channelId: 'general',
    });
    expect(parseGroupDraftKey('group:12/ch-a1')).toEqual({
      groupId: '12',
      channelId: 'ch-a1',
    });
    expect(parseGroupDraftKey(directDraftKey(OTHER))).toBeNull();
    expect(parseGroupDraftKey('group:')).toBeNull();
  });

  it('keeps a draft in the conversation it was typed in', () => {
    setChatDraft(ME, groupChannelDraftKey(12, 'ch-a1'), '<p>for a1</p>');
    setChatDraft(ME, directDraftKey(OTHER), '<p>for a DM</p>');
    expect(getChatDraft(ME, groupChannelDraftKey(12, 'ch-a1'))).toBe(
      '<p>for a1</p>'
    );
    expect(getChatDraft(ME, directDraftKey(OTHER))).toBe('<p>for a DM</p>');
    expect(getChatDraft(ME, groupChannelDraftKey(12, 'general'))).toBe('');
    expect(getChatDraft(ME, groupChannelDraftKey(12, 'ch-b2'))).toBe('');
  });

  it("keeps each account's drafts to itself", () => {
    setChatDraft(ME, groupDraftKey(12), '<p>mine</p>');
    expect(getChatDraft(OTHER, groupDraftKey(12))).toBe('');
    setChatDraft(OTHER, groupDraftKey(12), '<p>theirs</p>');
    expect(getChatDraft(ME, groupDraftKey(12))).toBe('<p>mine</p>');
    clearChatDraft(OTHER, groupDraftKey(12));
    expect(getChatDraft(ME, groupDraftKey(12))).toBe('<p>mine</p>');
  });

  it('stores nothing without an account', () => {
    setChatDraft('', groupDraftKey(12), '<p>nobody</p>');
    setChatDraft(null, groupDraftKey(12), '<p>nobody</p>');
    expect(localStorage.length).toBe(0);
    expect(getChatDraft('', groupDraftKey(12))).toBe('');
    expect(getDraftsRaw(undefined)).toBe('');
  });

  it('removes a draft emptied in the composer', () => {
    setChatDraft(ME, groupDraftKey(12), '<p>half done</p>');
    setChatDraft(ME, groupDraftKey(12), '<p></p>');
    expect(getChatDraft(ME, groupDraftKey(12))).toBe('');
    expect(getDraftsRaw(ME)).toBe('');
  });

  it('counts formatting without text as empty', () => {
    expect(isEmptyChatHtml('')).toBe(true);
    expect(isEmptyChatHtml('<p></p>')).toBe(true);
    expect(isEmptyChatHtml('<p><strong></strong></p><p>&nbsp; </p>')).toBe(
      true
    );
    expect(isEmptyChatHtml('<p>a</p>')).toBe(false);
  });

  it('survives unreadable storage', () => {
    localStorage.setItem(`qortal-chat-drafts:${ME}`, '{not json');
    expect(getChatDraft(ME, groupDraftKey(12))).toBe('');
    setChatDraft(ME, groupDraftKey(12), '<p>fresh</p>');
    expect(getChatDraft(ME, groupDraftKey(12))).toBe('<p>fresh</p>');
  });

  it('marks a group with a draft in any channel, and which channels', () => {
    const keys = [
      groupChannelDraftKey(12, 'ch-a1'),
      groupChannelDraftKey(12, 'general'),
      groupChannelDraftKey(7, 'ch-b2'),
      directDraftKey(OTHER),
    ];
    expect([...groupIdsWithDrafts(keys)].sort()).toEqual(['12', '7']);
    expect([...groupDraftChannelIds(keys, 12)].sort()).toEqual([
      'ch-a1',
      'general',
    ]);
    expect([...groupDraftChannelIds(keys, '7')]).toEqual(['ch-b2']);
    expect(groupDraftChannelIds(keys, 1).size).toBe(0);
  });
});

describe('the drafts-changed event', () => {
  const listener = vi.fn();

  beforeEach(() => {
    localStorage.clear();
    listener.mockClear();
    subscribeToEvent(DRAFTS_CHANGED_EVENT, listener);
  });

  afterEach(() => {
    unsubscribeFromEvent(DRAFTS_CHANGED_EVENT, listener);
  });

  it('fires when a draft is stored, changed or removed', () => {
    setChatDraft(ME, groupDraftKey(12), '<p>a</p>');
    setChatDraft(ME, groupDraftKey(12), '<p>ab</p>');
    clearChatDraft(ME, groupDraftKey(12));
    expect(listener).toHaveBeenCalledTimes(3);
  });

  it('stays quiet when nothing changes', () => {
    setChatDraft(ME, groupDraftKey(12), '<p>a</p>');
    listener.mockClear();
    setChatDraft(ME, groupDraftKey(12), '<p>a</p>');
    clearChatDraft(ME, groupDraftKey(13));
    setChatDraft(ME, groupDraftKey(13), '<p></p>');
    expect(listener).not.toHaveBeenCalled();
  });
});
