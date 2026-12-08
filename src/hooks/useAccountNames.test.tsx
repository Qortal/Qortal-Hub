import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  chooseName,
  chosenNameFor,
  rememberAccountNames,
  resetChosenNameMemory,
} from '../utils/chosenName';
import { useAccountNames, useChosenName } from './useAccountNames';

vi.mock('../utils/globalApi', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../utils/globalApi')>()),
  getBaseApiReact: () => 'http://node.test',
}));

const OWN = 'QOwnAddress0000000000000000000000';
const OTHER = 'QOtherAddress00000000000000000000';

/** Core's answers, in the order the test gives them. */
type NamesRequest = {
  answer: (names: string[]) => void;
  fail: () => void;
  url: string;
};
let requests: NamesRequest[] = [];
const fetchMock = vi.fn(
  (url: string) =>
    new Promise<Response>((resolve) => {
      requests.push({
        answer: (names) =>
          resolve({
            ok: true,
            json: async () => names.map((name) => ({ name, owner: OWN })),
          } as Response),
        fail: () =>
          resolve({
            ok: false,
            status: 500,
            json: async () => ({}),
          } as Response),
        url: String(url),
      });
    })
);

describe('useAccountNames', () => {
  beforeEach(() => {
    localStorage.clear();
    resetChosenNameMemory();
    requests = [];
    fetchMock.mockClear();
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("reads the account's names from Core", async () => {
    const { result } = renderHook(() => useAccountNames(OWN));
    expect(result.current.status).toBe('loading');
    expect(requests[0].url).toBe(
      `http://node.test/names/address/${OWN}?limit=0`
    );
    await act(async () => requests[0].answer(['Publisher', 'Second']));
    expect(result.current).toMatchObject({
      names: ['Publisher', 'Second'],
      status: 'ready',
    });
  });

  it('drops a chosen name the account no longer owns', async () => {
    chooseName(OWN, 'Sold Name', 'Publisher');
    renderHook(() => useAccountNames(OWN));
    await act(async () => requests[0].answer(['Publisher', 'Second']));
    expect(chosenNameFor(OWN)).toBeNull();
  });

  it('keeps the choice and the names read before when a read fails', async () => {
    chooseName(OWN, 'Second', 'Publisher');
    const { result } = renderHook(() => useAccountNames(OWN));
    await act(async () => requests[0].answer(['Publisher', 'Second']));

    act(() => result.current.reload());
    await act(async () => requests[1].fail());
    expect(result.current).toMatchObject({
      names: ['Publisher', 'Second'],
      status: 'failed',
    });
    expect(chosenNameFor(OWN)).toBe('Second');
  });

  it('keeps the newest read when an older one answers last', async () => {
    const { result } = renderHook(() => useAccountNames(OWN));
    act(() => result.current.reload());
    await act(async () => requests[1].answer(['Publisher', 'New Name']));
    await act(async () => requests[0].answer(['Publisher']));
    expect(result.current.names).toEqual(['Publisher', 'New Name']);
  });

  it("ignores an earlier account's answer arriving after a switch", async () => {
    chooseName(OTHER, 'Their Second', 'Them');
    const { result, rerender } = renderHook(
      ({ address }) => useAccountNames(address),
      { initialProps: { address: OWN } }
    );
    rerender({ address: OTHER });
    // The first account's names arrive late.
    await act(async () => requests[0].answer(['Publisher']));
    expect(result.current.status).toBe('loading');
    expect(result.current.names).toEqual([]);

    await act(async () => requests[1].answer(['Them', 'Their Second']));
    expect(result.current.names).toEqual(['Them', 'Their Second']);
    expect(chosenNameFor(OTHER)).toBe('Their Second');
  });
});

describe('useChosenName', () => {
  beforeEach(() => {
    localStorage.clear();
    resetChosenNameMemory();
  });

  it('follows the choice made for the account', async () => {
    rememberAccountNames(OWN, ['Publisher', 'Second']);
    const { result } = renderHook(() => useChosenName(OWN));
    expect(result.current).toBeNull();
    act(() => chooseName(OWN, 'Second', 'Publisher'));
    await waitFor(() => expect(result.current).toBe('Second'));
    act(() => chooseName(OWN, 'Publisher', 'Publisher'));
    await waitFor(() => expect(result.current).toBeNull());
  });
});
