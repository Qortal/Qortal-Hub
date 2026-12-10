import { describe, expect, it } from 'vitest';
import { isSamePrivateApp, upsertPrivatePinnedApp } from './privatePinnedApps';

const privateApp = (identifier: string, appName = identifier) => ({
  isPrivate: true,
  isPreview: true,
  privateAppProperties: {
    name: 'alice',
    service: 'DOCUMENT',
    identifier,
    groupId: 7,
    appName,
  },
});

describe('isSamePrivateApp', () => {
  const app = (name: string, identifier?: string, service = 'DOCUMENT') => ({
    name,
    service,
    identifier,
  });

  it('is the same app however its name’s case or default identifier is written', () => {
    expect(
      isSamePrivateApp(app('alice', 'pinnic'), app('Alice', 'pinnic'))
    ).toBe(true);
    for (const identifier of ['', 'null', 'default']) {
      expect(isSamePrivateApp(app('alice'), app('alice', identifier))).toBe(
        true
      );
    }
    expect(
      isSamePrivateApp(app('alice', 'x'), app('alice', 'x', 'document'))
    ).toBe(true);
  });

  it('tells apart another identifier, service or name, and nothing', () => {
    expect(
      isSamePrivateApp(app('alice', 'pinnic'), app('alice', 'notes'))
    ).toBe(false);
    expect(
      isSamePrivateApp(app('alice', 'Pinnic'), app('alice', 'pinnic'))
    ).toBe(false);
    expect(isSamePrivateApp(app('alice', 'x'), app('alice', 'x', 'APP'))).toBe(
      false
    );
    expect(isSamePrivateApp(app('alice', 'x'), app('bob', 'x'))).toBe(false);
    expect(isSamePrivateApp(app('alice', 'x'), null)).toBe(false);
    expect(isSamePrivateApp(undefined, undefined)).toBe(false);
  });
});

describe('upsertPrivatePinnedApp', () => {
  it('appends an app that is not pinned yet', () => {
    const existing = [privateApp('notes')];

    expect(upsertPrivatePinnedApp(existing, privateApp('pinnic'))).toEqual([
      privateApp('notes'),
      privateApp('pinnic'),
    ]);
  });

  it('refreshes an already pinned app in place instead of duplicating it', () => {
    const existing = [privateApp('pinnic', 'old name'), privateApp('notes')];

    expect(
      upsertPrivatePinnedApp(existing, privateApp('pinnic', 'new name'))
    ).toEqual([privateApp('pinnic', 'new name'), privateApp('notes')]);
  });

  it('refreshes the pin of the same app written another way, as it is written there', () => {
    // Pinned as typed in lower case where it was first opened; an update
    // pins it with its name as the node writes it.
    const named = (name: string, appName: string) => {
      const app = privateApp('pinnic', appName);
      app.privateAppProperties.name = name;
      return app;
    };

    expect(
      upsertPrivatePinnedApp(
        [named('alice', 'old name'), privateApp('notes')],
        named('Alice', 'new name')
      )
    ).toEqual([named('alice', 'new name'), privateApp('notes')]);
  });

  it('drops another pin of the same app, as an older Hub could leave', () => {
    const existing = [
      privateApp('pinnic', 'first'),
      privateApp('notes'),
      privateApp('pinnic', 'second'),
    ];

    expect(
      upsertPrivatePinnedApp(existing, privateApp('pinnic', 'new name'))
    ).toEqual([privateApp('pinnic', 'new name'), privateApp('notes')]);
  });

  describe('with a pin that can’t be shown (no identifier)', () => {
    const withoutIdentifier = privateApp('', 'old name');

    it('refreshes the app’s pin that can be shown, and leaves that one', () => {
      expect(
        upsertPrivatePinnedApp(
          [withoutIdentifier, privateApp('default', 'old name')],
          privateApp('default', 'new name')
        )
      ).toEqual([withoutIdentifier, privateApp('default', 'new name')]);
    });

    it('pins the app again when that is its only pin', () => {
      expect(
        upsertPrivatePinnedApp(
          [withoutIdentifier],
          privateApp('default', 'new name')
        )
      ).toEqual([withoutIdentifier, privateApp('default', 'new name')]);
    });

    it('keeps the app’s pin that can be shown when an update comes without an identifier', () => {
      expect(
        upsertPrivatePinnedApp(
          [withoutIdentifier, privateApp('default', 'old name')],
          privateApp('', 'new name')
        )
      ).toEqual([privateApp('default', 'new name')]);
    });

    it('refreshes it when written exactly as the app, as before', () => {
      expect(
        upsertPrivatePinnedApp([withoutIdentifier], privateApp('', 'new name'))
      ).toEqual([privateApp('', 'new name')]);
    });
  });

  it('does not match a public app with the same name and identifier', () => {
    const publicApp = {
      isPrivate: false,
      privateAppProperties: {
        name: 'alice',
        service: 'DOCUMENT',
        identifier: 'pinnic',
      },
    };

    expect(
      upsertPrivatePinnedApp([publicApp], privateApp('pinnic'))
    ).toHaveLength(2);
  });

  it('handles a missing pinned list', () => {
    expect(upsertPrivatePinnedApp(null, privateApp('pinnic'))).toEqual([
      privateApp('pinnic'),
    ]);
  });
});
