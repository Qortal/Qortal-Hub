import { describe, expect, it, vi } from 'vitest';

// Saved apps' keys reach the bookmark store, whose links go through a chat
// component with a long import chain; these keys don't use it.
vi.mock('../../Chat/MessageDisplay', () => ({ extractComponents: vi.fn() }));

import type { PinnedApp } from '../../../utils/pinnedAppsSettings';
import { pinKeyOf } from '../AppsLauncher/savedAppsKeys';
import type { AppBookmark } from './bookmarkTypes';
import {
  findPinnedPrivateApp,
  privateAppKeyOfBookmark,
  privateAppKeyOfPin,
  privateAppOfBookmark,
} from './privateAppBookmarks';

const privatePin = (name: string, identifier: string): PinnedApp => ({
  isPrivate: true,
  privateAppProperties: {
    service: 'DOCUMENT',
    name,
    identifier,
    groupId: 5,
    appName: 'Team notes',
  },
});

const privateBookmark = (fields: Partial<AppBookmark> = {}): AppBookmark => ({
  id: 'p1',
  name: 'Team notes',
  service: 'DOCUMENT',
  appName: 'Publisher',
  identifier: 'helper',
  path: '',
  link: 'qortal://DOCUMENT/Publisher?identifier=helper',
  folderId: null,
  createdAt: 1,
  updatedAt: 1,
  privateApp: { groupId: 5 },
  ...fields,
});

describe('private app bookmarks', () => {
  it('keys a private app as saved apps key its pin, also with | and % in it', () => {
    const app = privatePin('Publisher', 'notes|v2 100%');

    expect(privateAppKeyOfPin(app)).toBe(pinKeyOf(app));
    expect(
      privateAppKeyOfBookmark(privateBookmark({ identifier: 'notes|v2 100%' }))
    ).toBe(pinKeyOf(app));
  });

  it('doesn’t take another private app for a bookmark’s when a | falls elsewhere', () => {
    // The same text, split differently between the name and the identifier.
    const other = privatePin('Publisher|team', 'notes');
    const own = privatePin('Publisher', 'team|notes');
    const bookmark = privateBookmark({ identifier: 'team|notes' });

    expect(findPinnedPrivateApp([other], bookmark)).toBeNull();
    expect(findPinnedPrivateApp([other, own], bookmark)).toBe(own);
  });

  it('makes the pin a private app’s bookmark stands for', () => {
    expect(privateAppOfBookmark(privateBookmark())).toEqual({
      isPrivate: true,
      privateAppProperties: {
        name: 'Publisher',
        service: 'DOCUMENT',
        identifier: 'helper',
        groupId: 5,
        appName: 'Team notes',
      },
    });
  });

  it.each([
    ['no group', { privateApp: {} as AppBookmark['privateApp'] }],
    ['a blank group', { privateApp: { groupId: ' ' } }],
    ['no identifier', { identifier: '' }],
    ['no publisher', { appName: '' }],
  ])(
    'makes no pin for a bookmark with %s, as nothing could open it',
    (_, fields) => {
      expect(privateAppOfBookmark(privateBookmark(fields))).toBeNull();
    }
  );
});
