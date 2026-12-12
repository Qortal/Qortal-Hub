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

  it('stops a read under way when the view that asked goes', async () => {
    // As fetch does: a read under way fails once its signal aborts.
    vi.stubGlobal(
      'fetch',
      vi.fn(
        (_url: string, init: { signal: AbortSignal }) =>
          new Promise((_resolve, reject) => {
            init.signal.addEventListener('abort', () =>
              reject(new Error('aborted'))
            );
          })
      )
    );
    const view = new AbortController();
    const added = vi.spyOn(view.signal, 'addEventListener');
    const removed = vi.spyOn(view.signal, 'removeEventListener');
    let outcome = 'under way';
    const read = readCore('/groups/7', view.signal).then(
      () => (outcome = 'read'),
      () => (outcome = 'stopped')
    );
    view.abort();
    await vi.waitFor(() => expect(outcome).toBe('stopped'), { timeout: 500 });
    await read;
    expect(added).toHaveBeenCalledTimes(1);
    expect(removed).toHaveBeenCalledWith('abort', added.mock.calls[0][1]);
  });
});
