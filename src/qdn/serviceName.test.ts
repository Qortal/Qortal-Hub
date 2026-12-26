import { describe, expect, it, vi } from 'vitest';

vi.mock('i18next', () => ({ default: { t: (key: string) => key } }));

import { QDN_SERVICES } from '../lib/explorer/qdnServices';
import { isServiceName, requireServiceName } from './serviceName';

describe('the name of a QDN service', () => {
  it.each(Object.values(QDN_SERVICES))('takes %s, which Core has', (name) => {
    expect(isServiceName(name)).toBe(true);
    expect(requireServiceName(name)).toBe(name);
  });

  it('takes a service this Hub does not list, written like one', () => {
    expect(requireServiceName('NEW_SERVICE_2')).toBe('NEW_SERVICE_2');
  });

  it.each([
    'document',
    'Document',
    'BLOG POST',
    'BLOG-POST',
    ' DOCUMENT',
    'DOCUMENT\n',
    '2024',
    '',
    800,
    ['DOCUMENT'],
    { name: 'DOCUMENT' },
    null,
    undefined,
  ])('refuses %j', (value) => {
    expect(isServiceName(value)).toBe(false);
    expect(() => requireServiceName(value)).toThrow(
      'question:message.error.invalid_service'
    );
  });
});
