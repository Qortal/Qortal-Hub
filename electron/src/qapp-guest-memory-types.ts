/**
 * Dev Mode's memory figures for a tab's hover card: the channel and messages
 * between Hub's page (src/components/Apps/tabMemory.ts) and the preload in a
 * Q-App's or website's webview (qapp-guest-memory.ts). Hub's page imports
 * this file, so it holds no Electron types.
 */
export const QAPP_MEMORY_CHANNEL = 'qapp:memory';

export type QAppMemoryRequest = { requestId: number };

/** Without the figures when the process could not be read. */
export type QAppMemoryAnswer = {
  requestId: number;
  /**
   * The process's private memory footprint, in KB: what Chromium's task
   * manager calls its memory footprint.
   */
  footprintKB?: number;
  /** The JavaScript heap in use, in KB. */
  heapUsedKB?: number;
};
