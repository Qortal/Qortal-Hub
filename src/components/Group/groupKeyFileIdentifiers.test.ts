import { describe, expect, it } from 'vitest';
import { isGroupKeyFileIdentifier } from './groupKeyFileIdentifiers';

describe('group key file identifiers', () => {
  it.each([
    'symmetric-qchat-group-5',
    'admins-symmetric-qchat-group-5',
    '  admins-symmetric-qchat-group-5',
    'Admins-Symmetric-Qchat-Group-5',
    'symmetric-qchat-group-',
  ])('%j names a key file', (identifier) => {
    expect(isGroupKeyFileIdentifier(identifier)).toBe(true);
  });

  it.each([
    'my-symmetric-qchat-group-5',
    'qchat-group-5',
    'admins-symmetric-qchat',
    '',
    undefined,
    5,
  ])('%j does not', (identifier) => {
    expect(isGroupKeyFileIdentifier(identifier)).toBe(false);
  });
});
