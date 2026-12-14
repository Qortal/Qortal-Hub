import { act, renderHook } from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../App', () => ({ handleSetGlobalApikey: vi.fn() }));
vi.mock('../background/background-cases', () => ({
  getLocalApiKeyNotElectronCase: vi.fn(),
  setLocalApiKeyNotElectronCase: vi.fn(),
}));

import { useAuth } from './useAuth';

/** What useAuth's reset says when the desktop app answers this. */
const resetAnswering = async (answer: () => Promise<unknown>) => {
  window.coreSetup = {
    resetApikey: vi.fn(answer),
  } as unknown as typeof window.coreSetup;
  const store = createStore();
  const wrapper = ({ children }: { children: ReactNode }) => (
    <Provider store={store}>{children}</Provider>
  );
  const { result } = renderHook(() => useAuth(), { wrapper });
  let worked: boolean | undefined;
  await act(async () => {
    worked = await result.current.resetApikey();
  });
  return worked;
};

describe('resetApikey', () => {
  afterEach(() => {
    delete (window as { coreSetup?: unknown }).coreSetup;
    vi.restoreAllMocks();
  });

  it('says the reset worked only when the desktop app says so', async () => {
    expect(await resetAnswering(async () => true)).toBe(true);
    expect(await resetAnswering(async () => false)).toBe(false);
    // What the desktop app answered for a failed reset before.
    expect(await resetAnswering(async () => undefined)).toBe(false);
  });

  it('says the reset failed when the desktop app can’t be asked', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(
      await resetAnswering(async () => {
        throw new Error('no answer');
      })
    ).toBe(false);
  });
});
