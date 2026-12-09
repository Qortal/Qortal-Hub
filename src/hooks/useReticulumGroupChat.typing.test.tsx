import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useReticulumGroupChat } from './useReticulumGroupChat';

vi.mock('../components/Group/groupApi', () => ({
  getPrimaryNamesForAddresses: vi.fn(async () => ({})),
}));

// The chat hook's typing rule (docs/qchat-encryption.md, "Admins only"):
// no typing goes out in a channel only admins read, so typing never tells
// anyone that admins write there.
describe('typing in a channel only admins read', () => {
  let sendTyping: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    sendTyping = vi.fn(async () => ({ success: true }));
    Object.defineProperty(window, 'reticulumChat', {
      configurable: true,
      value: {
        isEnabled: vi.fn(async () => true),
        subscribeGroup: vi.fn(async () => ({ success: true })),
        subscribeChannel: vi.fn(async () => ({ success: true })),
        unsubscribeChannel: vi.fn(async () => ({ success: true })),
        getMessageHistory: vi.fn(async () => []),
        getDiscussionIndex: vi.fn(async () => ({})),
        onEvent: vi.fn(() => () => undefined),
        onTyping: vi.fn(() => () => undefined),
        onSilenceChanged: vi.fn(() => () => undefined),
        sendTyping,
      },
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const ready = async (channelId: string, channelReadMode?: string | null) => {
    const view = renderHook(
      ({ readMode }) =>
        useReticulumGroupChat(42, channelId, { channelReadMode: readMode }),
      { initialProps: { readMode: channelReadMode } }
    );
    await waitFor(() => expect(view.result.current.enabled).toBe(true));
    return view;
  };

  it('sends nothing, "stopped" included, in an admins-only channel', async () => {
    const { result } = await ready('ch-admins', 'admins');
    await act(async () => {
      await result.current.sendTyping('Qadmin', true);
      await result.current.sendTyping('Qadmin', false);
    });
    expect(sendTyping).not.toHaveBeenCalled();
  });

  it('sends typing in a channel members read, as before', async () => {
    const { result } = await ready('ch-members', 'members');
    await act(async () => {
      await result.current.sendTyping('Qadmin', true);
    });
    expect(sendTyping).toHaveBeenCalledWith(42, 'ch-members', 'Qadmin', true);
  });

  it('sends typing in the built-in channels whatever a row says', async () => {
    const { result } = await ready('general', 'admins');
    await act(async () => {
      await result.current.sendTyping('Qadmin', true);
    });
    expect(sendTyping).toHaveBeenCalledWith(42, 'general', 'Qadmin', true);
  });

  it('stops sending once the channel becomes admins only', async () => {
    const { result, rerender } = await ready('ch-1', 'members');
    await act(async () => {
      await result.current.sendTyping('Qadmin', true);
    });
    expect(sendTyping).toHaveBeenCalledTimes(1);
    rerender({ readMode: 'admins' });
    await act(async () => {
      await result.current.sendTyping('Qadmin', true);
    });
    expect(sendTyping).toHaveBeenCalledTimes(1);
  });
});
