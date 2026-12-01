import { describe, expect, it } from 'vitest';
import {
  adminSearchNames,
  isAdminKeyFile,
  isNoAdminNames,
  keepAdminKeyFiles,
  noAdminNames,
} from './adminKeyFiles';

describe('admin key file rules', () => {
  it('tells the no-admin-names answer apart from a key file, a list and nothing', () => {
    expect(isNoAdminNames(noAdminNames())).toBe(true);
    expect(isNoAdminNames({ ...noAdminNames() })).toBe(true);
    expect(
      isNoAdminNames({ name: 'Admin', identifier: 'symmetric-qchat-group-1' })
    ).toBe(false);
    expect(isNoAdminNames([])).toBe(false);
    expect(isNoAdminNames(false)).toBe(false);
    expect(isNoAdminNames(null)).toBe(false);
    expect(isNoAdminNames('no_admin_names')).toBe(false);
  });

  it('searches only with non-empty names', () => {
    expect(adminSearchNames(['Admin', '', null, 7, 'Other'])).toEqual([
      'Admin',
      'Other',
    ]);
    expect(adminSearchNames(undefined)).toEqual([]);
  });

  it('keeps only the admins’ files of that identifier, newest first by updated or created', () => {
    const identifier = 'admins-symmetric-qchat-group-1';
    const kept = keepAdminKeyFiles(
      [
        { name: 'Admin', identifier, created: 10, updated: 40 },
        { name: 'Publisher', identifier, created: 50 },
        { name: 'Other', identifier, created: 30 },
        { name: 'Admin', identifier: 'symmetric-qchat-group-1', created: 60 },
        null,
        { identifier, created: 70 },
      ],
      ['Admin', 'Other'],
      identifier
    );
    expect(kept).toEqual([
      { name: 'Admin', identifier, created: 10, updated: 40 },
      { name: 'Other', identifier, created: 30 },
    ]);
  });

  it('trusts a stored key file only under one of the admin names it was searched with', () => {
    const identifier = 'symmetric-qchat-group-1';
    expect(isAdminKeyFile({ name: 'Admin', identifier }, ['Admin'])).toBe(true);
    expect(isAdminKeyFile({ name: 'Admin2', identifier }, ['Admin'])).toBe(
      false
    );
    expect(isAdminKeyFile({ name: 'admin', identifier }, ['Admin'])).toBe(
      false
    );
    expect(isAdminKeyFile({ name: '', identifier }, ['', 'Admin'])).toBe(false);
    expect(isAdminKeyFile({ identifier }, ['Admin'])).toBe(false);
    expect(isAdminKeyFile({ name: 'Admin', identifier }, undefined)).toBe(
      false
    );
    expect(isAdminKeyFile(undefined, ['Admin'])).toBe(false);
  });
});
