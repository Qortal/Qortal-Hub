import { resourceIdentifierKey } from './resourceIdentifier';

/** One part of a key: '%' is written '%25' and '|' '%7C'. */
export const keyPart = (value: string) =>
  value.replace(/%/g, '%25').replace(/\|/g, '%7C');

const text = (value: unknown) => (typeof value === 'string' ? value : '');

/**
 * The key of a QDN resource, `SERVICE|name|identifier`, that tells resources
 * apart across devices: saved apps key pins and bookmarks by it, and a
 * private app's bookmark finds its pin by it.
 *
 * The service is in upper case and the name trimmed and in lower case, since
 * Qortal names don't differ by case. The identifier is kept as it is, except
 * that a missing one, '', 'null' and 'default' all mean the name's default
 * resource. Each part goes through `keyPart`, so no part can run into the
 * next.
 */
export const resourceKey = (
  service: unknown,
  name: unknown,
  identifier?: unknown
): string =>
  [
    text(service).trim().toUpperCase(),
    text(name).trim().toLowerCase(),
    resourceIdentifierKey(identifier),
  ]
    .map(keyPart)
    .join('|');
