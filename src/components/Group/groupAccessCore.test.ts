import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../App', () => ({ getBaseApiReact: () => 'http://node' }));

import { readCore } from './groupAccessCore';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('readCore', () => {
  it('reads nothing for a view that already went', async () => {
    // As fetch does: an aborted signal fails at once.
    vi.stubGlobal(
      'fetch',
      vi.fn((_url: string, init: { signal: AbortSignal }) =>
        init.signal.aborted
          ? Promise.reject(new Error('aborted'))
          : Promise.resolve({ ok: true, status: 200, json: async () => [] })
      )
    );
    const gone = new AbortController();
    gone.abort();
    await expect(readCore('/groups/7', gone.signal)).rejects.toThrow();
    await expect(readCore('/groups/7')).resolves.toEqual([]);
  });
});
