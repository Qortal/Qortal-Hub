import type { IpcRenderer } from 'electron';
import {
  QAPP_MEMORY_CHANNEL,
  type QAppMemoryAnswer,
  type QAppMemoryRequest,
} from './qapp-guest-memory-types';

/*
 * Dev Mode's memory figures for a tab's hover card
 * (src/components/Apps/tabMemory.ts). Hub's page asks a Q-App's or website's
 * preload on QAPP_MEMORY_CHANNEL, and the preload answers Hub's page alone:
 * the page in the webview can neither ask nor answer, as it has no
 * ipcRenderer.
 */

type MemorySources = {
  processMemory: () => Promise<{ private: number }>;
  heap: () => { usedHeapSize: number };
  answer: (answer: QAppMemoryAnswer) => void;
};

export async function answerQAppMemoryRequest(
  request: unknown,
  { processMemory, heap, answer }: MemorySources
): Promise<void> {
  const requestId = (request as Partial<QAppMemoryRequest> | null)?.requestId;
  if (!Number.isSafeInteger(requestId) || requestId < 1) return;
  try {
    const memory = await processMemory();
    answer({
      requestId,
      footprintKB: memory.private,
      heapUsedKB: heap().usedHeapSize,
    });
  } catch {
    answer({ requestId });
  }
}

/** For the guest preload: answers the memory requests of Hub's page. */
export function installQAppMemoryGuest(
  ipc: Pick<IpcRenderer, 'on' | 'sendToHost'>,
  readProcess: Pick<
    NodeJS.Process,
    'getProcessMemoryInfo' | 'getHeapStatistics'
  > = process
): void {
  ipc.on(QAPP_MEMORY_CHANNEL, (_event, request) => {
    void answerQAppMemoryRequest(request, {
      processMemory: () => readProcess.getProcessMemoryInfo(),
      heap: () => readProcess.getHeapStatistics(),
      answer: (answer) => ipc.sendToHost(QAPP_MEMORY_CHANNEL, answer),
    });
  });
}
