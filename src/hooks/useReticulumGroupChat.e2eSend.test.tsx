import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { sealPayload } from '../../electron/src/reticulum-e2e';
import { useReticulumGroupChat } from './useReticulumGroupChat';

vi.mock('../components/Group/groupApi', () => ({
  getPrimaryNamesForAddresses: vi.fn(async () => ({})),
}));

const KEY = new Uint8Array(32).fill(5);
const PLAINTEXT = '{"messageText":"opened text"}';

function signedEvent(eventId: string, encryptedPayload: string) {
  return {
    eventId,
    groupId: 42,
    channelId: 'general',
    timestamp: 500,
    authorAddress: 'Qme',
    eventType: 'message',
    encryptedPayload,
    payloadHash: 'hash',
    signature: 'sig',
  };
}

const sealed = (eventId: string) =>
  sealPayload({
    plaintext: PLAINTEXT,
    scope: 'g',
    key: KEY,
    keyNumber: 1,
    info: {
      groupId: 42,
      channelId: 'general',
      eventId,
      authorAddress: 'Qme',
      eventType: 'message',
    },
  });

describe('useReticulumGroupChat publishing a sealed event', () => {
  let publishEvent: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    publishEvent = vi.fn(async () => ({ success: true }));
    Object.defineProperty(window, 'reticulumChat', {
      configurable: true,
      value: {
        isEnabled: vi.fn(async () => true),
        subscribeGroup: vi.fn(async () => ({ success: true })),
        subscribeChannel: vi.fn(async () => ({ success: true })),
        unsubscribeChannel: vi.fn(async () => ({ success: true })),
        getMessageHistory: vi.fn(async () => []),
        onEvent: vi.fn(() => () => undefined),
        onTyping: vi.fn(() => () => undefined),
        onSilenceChanged: vi.fn(() => () => undefined),
        publishEvent,
      },
    });
  });

  it("shows the sender's own copy opened, and hands main only the signed event", async () => {
    const { result } = renderHook(() => useReticulumGroupChat(42, 'general'));
    await waitFor(() => expect(result.current.initialHistoryReady).toBe(true));
    const event = signedEvent('own-1', sealed('own-1'));
    await act(async () => {
      await result.current.publishEvent(event, { openedPayload: PLAINTEXT });
    });
    expect(publishEvent).toHaveBeenCalledTimes(1);
    const handed = publishEvent.mock.calls[0][0];
    expect(handed).toBe(event);
    expect(handed).not.toHaveProperty('openedPayload');
    expect(handed).not.toHaveProperty('payloadState');
    await waitFor(() =>
      expect(result.current.events).toEqual([
        expect.objectContaining({
          eventId: 'own-1',
          openedPayload: PLAINTEXT,
          payloadState: 'opened',
        }),
      ])
    );
  });

  it('never puts opened text on a plain event', async () => {
    const { result } = renderHook(() => useReticulumGroupChat(42, 'general'));
    await waitFor(() => expect(result.current.initialHistoryReady).toBe(true));
    const event = signedEvent('own-2', '{"messageText":"plain"}');
    await act(async () => {
      await result.current.publishEvent(event, {
        openedPayload: '{"messageText":"something else"}',
      });
    });
    await waitFor(() => expect(result.current.events).toHaveLength(1));
    expect(result.current.events[0]).not.toHaveProperty('openedPayload');
    expect(result.current.events[0]).not.toHaveProperty('payloadState');
  });
});
