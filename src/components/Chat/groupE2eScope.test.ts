import { describe, expect, it } from 'vitest';
import { groupEnvelopeScopeOf, groupEventScope } from './groupE2eScope';

const MEMBERS = { channelId: 'ch-members', channelReadMode: 'members' };
const ADMINS = { channelId: 'ch-admins', channelReadMode: 'admins' };

describe('groupEventScope', () => {
  it('seals what members read with the group key', () => {
    for (const eventType of [
      'message',
      'attachment_manifest',
      'edit',
      'delete',
      'reaction_add',
      'reaction_remove',
    ]) {
      expect(groupEventScope({ eventType, ...MEMBERS })).toBe('g');
    }
  });

  it('seals everything in a channel only admins read with the admin key', () => {
    for (const eventType of [
      'message',
      'edit',
      'delete',
      'reaction_add',
      'reaction_remove',
    ]) {
      expect(groupEventScope({ eventType, ...ADMINS })).toBe('a');
    }
  });

  it('seals a message an admin marks "Admins only" with the admin key', () => {
    expect(
      groupEventScope({ eventType: 'message', ...MEMBERS, adminsOnly: true })
    ).toBe('a');
    expect(
      groupEventScope({
        eventType: 'attachment_manifest',
        ...MEMBERS,
        adminsOnly: true,
      })
    ).toBe('a');
  });

  it('keeps an edit or delete in its message scope, whatever the mark says', () => {
    expect(
      groupEventScope({
        eventType: 'edit',
        ...MEMBERS,
        adminsOnly: true,
        targetScope: 'g',
      })
    ).toBe('g');
    expect(
      groupEventScope({ eventType: 'delete', ...MEMBERS, adminsOnly: true })
    ).toBe('g');
  });

  it('inherits admins only from the target of a reply, edit, reaction or delete', () => {
    for (const eventType of [
      'message',
      'edit',
      'delete',
      'reaction_add',
      'reaction_remove',
    ]) {
      expect(groupEventScope({ eventType, ...MEMBERS, targetScope: 'a' })).toBe(
        'a'
      );
    }
  });

  it('never makes the built-in channels channels only admins read', () => {
    for (const channelId of ['general', 'qortal-land', ' General ']) {
      expect(
        groupEventScope({
          eventType: 'message',
          channelId,
          channelReadMode: 'admins',
        })
      ).toBe('g');
      expect(
        groupEventScope({
          eventType: 'channel_update',
          channelId,
          nextReadMode: 'admins',
        })
      ).toBe('g');
      expect(
        groupEventScope({
          eventType: 'channel_reorder',
          channelId,
          channelReadMode: 'admins',
        })
      ).toBe('g');
    }
  });

  it('still seals an admins-only message in a built-in channel, and what targets one, for admins', () => {
    for (const channelId of ['general', 'qortal-land', ' General ']) {
      // Decision 3: "Admins only" works in any channel.
      for (const eventType of ['message', 'attachment_manifest']) {
        expect(
          groupEventScope({
            eventType,
            channelId,
            channelReadMode: 'members',
            adminsOnly: true,
          })
        ).toBe('a');
      }
      // Its replies, edits, reactions and deletes stay admins only there too.
      for (const eventType of [
        'message',
        'edit',
        'delete',
        'reaction_add',
        'reaction_remove',
      ]) {
        expect(
          groupEventScope({
            eventType,
            channelId,
            channelReadMode: 'members',
            targetScope: 'a',
          })
        ).toBe('a');
      }
    }
  });

  it('seals a channel create or update for its new readers', () => {
    // Made admins only: the admin key, so members never learn its settings.
    expect(
      groupEventScope({
        eventType: 'channel_update',
        ...MEMBERS,
        nextReadMode: 'admins',
      })
    ).toBe('a');
    // Opened to members: the group key, whatever it was before.
    expect(
      groupEventScope({
        eventType: 'channel_update',
        ...ADMINS,
        nextReadMode: 'members',
      })
    ).toBe('g');
    expect(
      groupEventScope({
        eventType: 'channel_create',
        channelId: 'ch-new',
        nextReadMode: 'admins',
      })
    ).toBe('a');
    expect(
      groupEventScope({
        eventType: 'channel_create',
        channelId: 'ch-new',
        nextReadMode: 'members',
      })
    ).toBe('g');
  });

  it('seals archive, restore and reorder of an admins-only channel with the admin key', () => {
    for (const eventType of [
      'channel_archive',
      'channel_restore',
      'channel_reorder',
    ]) {
      expect(groupEventScope({ eventType, ...ADMINS })).toBe('a');
      expect(groupEventScope({ eventType, ...MEMBERS })).toBe('g');
    }
  });

  it('seals categories with the group key', () => {
    for (const eventType of [
      'category_create',
      'category_update',
      'category_delete',
    ]) {
      expect(
        groupEventScope({
          eventType,
          ...ADMINS,
          adminsOnly: true,
          targetScope: 'a',
        })
      ).toBe('g');
      expect(
        groupEventScope({ eventType, ...MEMBERS, categoryAdminsOnly: false })
      ).toBe('g');
    }
  });

  it('seals a category only admins see with the admin key', () => {
    for (const eventType of [
      'category_create',
      'category_update',
      'category_delete',
    ]) {
      expect(
        groupEventScope({
          eventType,
          channelId: 'general',
          categoryAdminsOnly: true,
        })
      ).toBe('a');
    }
  });

  it("doesn't let the category mark change any other event's scope", () => {
    for (const eventType of ['message', 'edit', 'reaction_add']) {
      expect(
        groupEventScope({ eventType, ...MEMBERS, categoryAdminsOnly: true })
      ).toBe('g');
    }
    expect(
      groupEventScope({
        eventType: 'channel_update',
        ...MEMBERS,
        nextReadMode: 'members',
        categoryAdminsOnly: true,
      })
    ).toBe('g');
  });
});

describe('groupEnvelopeScopeOf', () => {
  it('takes only g and a', () => {
    expect(groupEnvelopeScopeOf('g')).toBe('g');
    expect(groupEnvelopeScopeOf('a')).toBe('a');
    for (const value of ['d', '', null, undefined, 'A', 1]) {
      expect(groupEnvelopeScopeOf(value)).toBeNull();
    }
  });
});
