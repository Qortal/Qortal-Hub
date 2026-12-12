import { act, renderHook } from '@testing-library/react';
import { getDefaultStore } from 'jotai';
import { createHash } from 'crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { reticulumDirectSummariesAtom } from '../atoms/global';
import { appLockedAtom } from '../atoms/presence';
import {
  dropReticulumDmKeys,
  hasReticulumDmKey,
  setReticulumDmKeyAccount,
} from '../lib/reticulum/e2eDmKeys';
import {
  peerPublicKeyFromEvents,
  RETICULUM_DM_KEYS_RESEND_MS,
  useReticulumDmKeys,
} from './useReticulumDmKeys';

const ACCOUNT = 'Account-A';
const OTHER_ACCOUNT = 'Account-Z';
const PEER_B = 'Account-B';
const PEER_C = 'Account-C';
const PEER_D = 'Account-D';

function conversationIdOf(a: string, b: string): string {
  const [x, y] = [a, b].sort();
  return createHash('sha256').update(`rchat-dm-v1:${x}:${y}`).digest('hex');
}

function key(fill: number): string {
  const bytes = new Uint8Array(32).fill(fill);
  bytes[0] = 1;
  return Buffer.from(bytes).toString('base64');
}

let signedInThere = ACCOUNT;
let sendMessage: ReturnType<typeof vi.fn>;
let setE2eKeys: ReturnType<typeof vi.fn>;
let readyListener: ((status: unknown) => void) | undefined;
let originalSendMessage: typeof window.sendMessage;
let originalReticulumChat: typeof window.reticulumChat;
const store = getDefaultStore();

function summaries(entries: Record<string, unknown>) {
  act(() => {
    store.set(reticulumDirectSummariesAtom, entries);
  });
}

function lastFrom(sender: string, eventId: string, publicKey = '') {
  return {
    eventId,
    senderAddress: sender,
    senderPublicKey: publicKey || `${sender}-key`,
    timestamp: Number(eventId.replace(/\D/g, '')) || 1,
  };
}

/** Lets a pass of the hook run to its end. */
async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
}

const sentConversations = () =>
  setE2eKeys.mock.calls.flatMap(([input]) =>
    (input.dm ?? []).map(
      (entry: { conversationId: string }) => entry.conversationId
    )
  );

function mount(
  props: Partial<Parameters<typeof useReticulumDmKeys>[0]> = {},
  getDirectHistory: (
    me: string,
    peer: string,
    limit?: number
  ) => Promise<unknown[]> = vi.fn(async () => [] as unknown[])
) {
  const hook = renderHook(
    (current: Parameters<typeof useReticulumDmKeys>[0]) =>
      useReticulumDmKeys(current),
    {
      initialProps: {
        managed: true,
        authenticated: true,
        enabled: true,
        address: ACCOUNT,
        getDirectHistory,
        ...props,
      },
    }
  );
  return { ...hook, getDirectHistory };
}

beforeEach(() => {
  originalSendMessage = window.sendMessage;
  originalReticulumChat = window.reticulumChat;
  signedInThere = ACCOUNT;
  sendMessage = vi.fn(
    async (
      _action: string,
      payload: { peerAddress: string; peerPublicKey: string }
    ) => {
      if (payload.peerPublicKey !== `${payload.peerAddress}-key`) {
        return { error: 'mismatch', code: 'bad_peer_key' };
      }
      return {
        conversationId: conversationIdOf(signedInThere, payload.peerAddress),
        key: key(payload.peerAddress.charCodeAt(8)),
      };
    }
  );
  setE2eKeys = vi.fn(async () => ({ success: true }));
  window.sendMessage = sendMessage as never;
  (window as { reticulumChat?: unknown }).reticulumChat = {
    setE2eKeys,
    onReadinessChanged: vi.fn((cb) => {
      readyListener = cb;
      return () => {
        readyListener = undefined;
      };
    }),
  };
  store.set(appLockedAtom, false);
  store.set(reticulumDirectSummariesAtom, {});
  setReticulumDmKeyAccount(null);
  dropReticulumDmKeys();
});

afterEach(() => {
  vi.useRealTimers();
  window.sendMessage = originalSendMessage;
  (window as { reticulumChat?: unknown }).reticulumChat = originalReticulumChat;
  store.set(appLockedAtom, false);
  store.set(reticulumDirectSummariesAtom, {});
  setReticulumDmKeyAccount(null);
});

describe('peerPublicKeyFromEvents', () => {
  it("takes the newest of the peer's own events", () => {
    expect(
      peerPublicKeyFromEvents(PEER_B, [
        { senderAddress: PEER_B, senderPublicKey: 'old' },
        { senderAddress: PEER_B, senderPublicKey: ' new ' },
        { senderAddress: ACCOUNT, senderPublicKey: 'mine' },
      ])
    ).toBe('new');
    expect(
      peerPublicKeyFromEvents(PEER_B, [
        null,
        { senderAddress: ACCOUNT, senderPublicKey: 'mine' },
        { senderAddress: PEER_B, senderPublicKey: 7 },
      ])
    ).toBe('');
  });
});

describe('useReticulumDmKeys', () => {
  it('derives keys for the DM list from keys known on this PC only', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const getDirectHistory = vi.fn(async (_me: string, peer: string) =>
      peer === PEER_C
        ? [lastFrom(PEER_C, 'c1'), lastFrom(ACCOUNT, 'c2', 'mine')]
        : [lastFrom(ACCOUNT, 'd1', 'mine')]
    );
    mount({}, getDirectHistory);
    summaries({
      [PEER_B]: { peerAddress: PEER_B, lastEvent: lastFrom(PEER_B, 'b3') },
      [PEER_C]: {
        peerAddress: PEER_C,
        lastEvent: lastFrom(ACCOUNT, 'c2', 'mine'),
      },
      [PEER_D]: {
        peerAddress: PEER_D,
        lastEvent: lastFrom(ACCOUNT, 'd1', 'mine'),
      },
    });
    await vi.waitFor(() =>
      expect(
        hasReticulumDmKey(ACCOUNT, conversationIdOf(ACCOUNT, PEER_C))
      ).toBe(true)
    );
    expect(hasReticulumDmKey(ACCOUNT, conversationIdOf(ACCOUNT, PEER_B))).toBe(
      true
    );
    expect(hasReticulumDmKey(ACCOUNT, conversationIdOf(ACCOUNT, PEER_D))).toBe(
      false
    );
    expect(sendMessage).toHaveBeenCalledTimes(2);
    expect(getDirectHistory).not.toHaveBeenCalledWith(
      ACCOUNT,
      PEER_B,
      expect.anything()
    );
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(sentConversations()).toEqual(
      expect.arrayContaining([
        conversationIdOf(ACCOUNT, PEER_B),
        conversationIdOf(ACCOUNT, PEER_C),
      ])
    );

    // The same list again: nothing is looked at again.
    summaries({ ...store.get(reticulumDirectSummariesAtom) });
    await settle();
    expect(getDirectHistory).toHaveBeenCalledTimes(2);
    expect(sendMessage).toHaveBeenCalledTimes(2);
  });

  it('derives the self-DM key from its own messages', async () => {
    mount();
    summaries({
      [ACCOUNT]: { peerAddress: ACCOUNT, lastEvent: lastFrom(ACCOUNT, 's1') },
    });
    await vi.waitFor(() =>
      expect(
        hasReticulumDmKey(ACCOUNT, conversationIdOf(ACCOUNT, ACCOUNT))
      ).toBe(true)
    );
  });

  it('does nothing in another window, signed out or with chat off', async () => {
    summaries({
      [PEER_B]: { peerAddress: PEER_B, lastEvent: lastFrom(PEER_B, 'b1') },
    });
    for (const props of [
      { managed: false },
      { authenticated: false },
      { enabled: false },
    ]) {
      const { unmount } = mount(props);
      await settle();
      unmount();
    }
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it('drops the keys on lock and derives them again after unlock', async () => {
    mount();
    summaries({
      [PEER_B]: { peerAddress: PEER_B, lastEvent: lastFrom(PEER_B, 'b1') },
    });
    const conversationId = conversationIdOf(ACCOUNT, PEER_B);
    await vi.waitFor(() =>
      expect(hasReticulumDmKey(ACCOUNT, conversationId)).toBe(true)
    );
    act(() => {
      store.set(appLockedAtom, true);
    });
    expect(hasReticulumDmKey(ACCOUNT, conversationId)).toBe(false);
    await settle();
    expect(sendMessage).toHaveBeenCalledTimes(1);
    act(() => {
      store.set(appLockedAtom, false);
    });
    await vi.waitFor(() =>
      expect(hasReticulumDmKey(ACCOUNT, conversationId)).toBe(true)
    );
    expect(sendMessage).toHaveBeenCalledTimes(2);
  });

  it('drops the keys when the account signs out or another signs in', async () => {
    const { rerender, getDirectHistory } = mount();
    summaries({
      [PEER_B]: { peerAddress: PEER_B, lastEvent: lastFrom(PEER_B, 'b1') },
    });
    const conversationId = conversationIdOf(ACCOUNT, PEER_B);
    await vi.waitFor(() =>
      expect(hasReticulumDmKey(ACCOUNT, conversationId)).toBe(true)
    );
    const props = {
      managed: true,
      authenticated: true,
      enabled: true,
      address: ACCOUNT,
      getDirectHistory,
    };
    rerender({ ...props, authenticated: false });
    expect(hasReticulumDmKey(ACCOUNT, conversationId)).toBe(false);

    rerender(props);
    await vi.waitFor(() =>
      expect(hasReticulumDmKey(ACCOUNT, conversationId)).toBe(true)
    );
    signedInThere = OTHER_ACCOUNT;
    rerender({ ...props, address: OTHER_ACCOUNT });
    expect(hasReticulumDmKey(ACCOUNT, conversationId)).toBe(false);
    await vi.waitFor(() =>
      expect(
        hasReticulumDmKey(
          OTHER_ACCOUNT,
          conversationIdOf(OTHER_ACCOUNT, PEER_B)
        )
      ).toBe(true)
    );
  });

  it('hands every key to main again when main starts again', async () => {
    mount();
    summaries({
      [PEER_B]: { peerAddress: PEER_B, lastEvent: lastFrom(PEER_B, 'b1') },
      [PEER_C]: { peerAddress: PEER_C, lastEvent: lastFrom(PEER_C, 'c1') },
    });
    await vi.waitFor(() => expect(sentConversations()).toHaveLength(2));
    setE2eKeys.mockClear();
    await act(async () => {
      readyListener?.({ state: 'ready', revision: 2 });
    });
    await vi.waitFor(() => expect(setE2eKeys).toHaveBeenCalledTimes(1));
    expect(setE2eKeys.mock.calls[0][0].dm).toHaveLength(2);
    expect(sendMessage).toHaveBeenCalledTimes(2);
  });

  it('hands a key main refused over again a little later', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    setE2eKeys.mockResolvedValue({ success: false, error: 'not_running' });
    mount();
    summaries({
      [PEER_B]: { peerAddress: PEER_B, lastEvent: lastFrom(PEER_B, 'b1') },
    });
    // Refused when derived, and again at the end of the pass; then tried
    // again after each wait until main takes it.
    await vi.waitFor(() => expect(setE2eKeys).toHaveBeenCalledTimes(2));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(RETICULUM_DM_KEYS_RESEND_MS);
    });
    await vi.waitFor(() => expect(setE2eKeys).toHaveBeenCalledTimes(3));
    setE2eKeys.mockResolvedValue({ success: true });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(RETICULUM_DM_KEYS_RESEND_MS);
    });
    await vi.waitFor(() => expect(setE2eKeys).toHaveBeenCalledTimes(4));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(RETICULUM_DM_KEYS_RESEND_MS * 3);
    });
    expect(setE2eKeys).toHaveBeenCalledTimes(4);
    expect(sendMessage).toHaveBeenCalledTimes(1);
  });

  it("doesn't try a refused peer key again until the conversation changes", async () => {
    mount();
    summaries({
      [PEER_B]: {
        peerAddress: PEER_B,
        lastEvent: lastFrom(PEER_B, 'b1', 'wrong-key'),
      },
    });
    await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(1));
    summaries({
      [PEER_B]: {
        peerAddress: PEER_B,
        lastEvent: lastFrom(PEER_B, 'b1', 'wrong-key'),
      },
    });
    await settle();
    expect(sendMessage).toHaveBeenCalledTimes(1);
    summaries({
      [PEER_B]: { peerAddress: PEER_B, lastEvent: lastFrom(PEER_B, 'b2') },
    });
    await vi.waitFor(() =>
      expect(
        hasReticulumDmKey(ACCOUNT, conversationIdOf(ACCOUNT, PEER_B))
      ).toBe(true)
    );
  });
});
