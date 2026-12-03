import { beforeEach, describe, expect, it, vi } from 'vitest';

const { storage } = vi.hoisted(() => ({ storage: new Map<string, unknown>() }));

vi.mock('../../utils/chromeStorage', () => ({
  getData: vi.fn(async (key: string) =>
    storage.has(key) ? JSON.parse(JSON.stringify(storage.get(key))) : null
  ),
  storeData: vi.fn(async (key: string, value: unknown) => {
    storage.set(key, JSON.parse(JSON.stringify(value)));
    return 'ok';
  }),
}));

import {
  KEPT_KEY_FILE_MAX_CHARS,
  KEPT_KEY_FILES_MAX_CHARS,
  keepStoredGroupKeyFiles,
  readStoredGroupKeyFiles,
} from './groupKeyFileStore';

const ACCOUNT = 'QaccountOne';
const file = (publishedAt: number, size = 100) => ({
  publisher: 'Admin One',
  identifier: 'symmetric-qchat-group-5',
  publishedAt,
  data: 'A'.repeat(size),
});

beforeEach(() => {
  storage.clear();
});

describe('the key files kept for an account', () => {
  it('keeps files and reads them back', async () => {
    await keepStoredGroupKeyFiles(ACCOUNT, 5, 'g', [file(1), file(2)]);
    expect(
      (await readStoredGroupKeyFiles(ACCOUNT, 5, 'g')).map(
        (kept) => kept.publishedAt
      )
    ).toEqual([1, 2]);
  });

  it("doesn't keep a file above the size limit", async () => {
    await keepStoredGroupKeyFiles(ACCOUNT, 5, 'g', [
      file(1),
      file(2, KEPT_KEY_FILE_MAX_CHARS + 1),
    ]);
    expect(
      (await readStoredGroupKeyFiles(ACCOUNT, 5, 'g')).map(
        (kept) => kept.publishedAt
      )
    ).toEqual([1]);
  });

  it("doesn't write past the account's limit, and keeps what was there", async () => {
    const big = KEPT_KEY_FILE_MAX_CHARS - 1_000;
    const lists = Math.ceil(KEPT_KEY_FILES_MAX_CHARS / big);
    for (let group = 1; group < lists; group++) {
      await keepStoredGroupKeyFiles(ACCOUNT, group, 'g', [file(group, big)]);
    }
    const before = JSON.stringify(storage.get(`group-key-files-${ACCOUNT}`));
    await keepStoredGroupKeyFiles(ACCOUNT, lists + 1, 'g', [file(9, big)]);
    expect(JSON.stringify(storage.get(`group-key-files-${ACCOUNT}`))).toBe(
      before
    );
    expect(await readStoredGroupKeyFiles(ACCOUNT, lists + 1, 'g')).toEqual([]);
    expect(await readStoredGroupKeyFiles(ACCOUNT, 1, 'g')).toHaveLength(1);
  });
});
