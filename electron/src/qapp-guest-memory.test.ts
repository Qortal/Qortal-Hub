import { describe, expect, it, vi } from 'vitest';
import {
  answerQAppMemoryRequest,
  installQAppMemoryGuest,
} from './qapp-guest-memory';
import {
  QAPP_MEMORY_CHANNEL,
  type QAppMemoryAnswer,
} from './qapp-guest-memory-types';

const sourcesWith = (
  processMemory: () => Promise<{ private: number }> = async () => ({
    private: 164_044,
  })
) => {
  const answers: QAppMemoryAnswer[] = [];
  return {
    answers,
    sources: {
      processMemory,
      heap: () => ({ usedHeapSize: 41_250 }),
      answer: (answer: QAppMemoryAnswer) => answers.push(answer),
    },
  };
};

describe('answerQAppMemoryRequest', () => {
  it("answers with the process's footprint and heap, in KB", async () => {
    const { answers, sources } = sourcesWith();

    await answerQAppMemoryRequest({ requestId: 7 }, sources);

    expect(answers).toEqual([
      { requestId: 7, footprintKB: 164_044, heapUsedKB: 41_250 },
    ]);
  });

  it('answers nothing to a request without a whole positive id', async () => {
    const { answers, sources } = sourcesWith();

    for (const request of [
      null,
      undefined,
      {},
      { requestId: 0 },
      { requestId: -3 },
      { requestId: 1.5 },
      { requestId: '7' },
      { requestId: Number.MAX_SAFE_INTEGER + 1 },
    ]) {
      await answerQAppMemoryRequest(request, sources);
    }

    expect(answers).toEqual([]);
  });

  it('answers without figures when the process cannot be read', async () => {
    const { answers, sources } = sourcesWith(() =>
      Promise.reject(new Error('not ready'))
    );

    await answerQAppMemoryRequest({ requestId: 3 }, sources);

    expect(answers).toEqual([{ requestId: 3 }]);
  });
});

describe('installQAppMemoryGuest', () => {
  it("answers Hub's page on the memory channel, and only it", async () => {
    const listeners = new Map<string, (...args: unknown[]) => void>();
    const ipc = {
      on: vi.fn((channel: string, listener: (...args: unknown[]) => void) => {
        listeners.set(channel, listener);
        return ipc;
      }),
      sendToHost: vi.fn(),
    };
    const readProcess = {
      getProcessMemoryInfo: vi.fn(async () => ({
        private: 2_048,
        residentSet: 9_000,
        shared: 10,
      })),
      getHeapStatistics: vi.fn(() => ({ usedHeapSize: 512 })),
    };

    installQAppMemoryGuest(ipc as never, readProcess as never);
    listeners.get(QAPP_MEMORY_CHANNEL)?.({}, { requestId: 5 });

    await vi.waitFor(() =>
      expect(ipc.sendToHost).toHaveBeenCalledWith(QAPP_MEMORY_CHANNEL, {
        requestId: 5,
        footprintKB: 2_048,
        heapUsedKB: 512,
      })
    );
    expect([...listeners.keys()]).toEqual([QAPP_MEMORY_CHANNEL]);
  });
});
