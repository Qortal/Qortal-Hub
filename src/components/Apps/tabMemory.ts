import {
  QAPP_MEMORY_CHANNEL,
  type QAppMemoryAnswer,
} from '../../../electron/src/qapp-guest-memory-types';

/**
 * How much memory a tab's page uses, for the tab's hover card in Dev Mode.
 *
 * The figures come from the page's own process: Hub's page asks the preload
 * in the tab's webview, which reads its process and answers Hub's page alone
 * (electron/src/qapp-guest-memory.ts). Both are in KB of 1,024 bytes, as
 * Electron gives them.
 */
export type TabMemory = {
  /** The process's private memory footprint. */
  footprintKB: number;
  /** The JavaScript heap in use. */
  heapUsedKB: number;
};

export type TabMemoryReading =
  | { kind: 'measured'; memory: TabMemory }
  /** It has a page, which did not answer in time: busy, or hung. */
  | { kind: 'no-answer' }
  /** No page to ask yet: not loaded, still loading, failed or replaced. */
  | { kind: 'not-loaded' }
  /** Its page answered without figures. */
  | { kind: 'unavailable' };

/** How long a page has to answer. */
export const TAB_MEMORY_ANSWER_MS = 1_500;

// 1 TB, in KB: a larger figure isn't one.
const MAX_KB = 1024 ** 3;

type GuestView = {
  isConnected: boolean;
  send: (channel: string, ...args: unknown[]) => unknown;
  addEventListener: (type: string, listener: (event: any) => void) => void;
  removeEventListener: (type: string, listener: (event: any) => void) => void;
};

const isGuestView = (view: unknown): view is GuestView =>
  !!view &&
  typeof view === 'object' &&
  typeof (view as GuestView).send === 'function' &&
  typeof (view as GuestView).addEventListener === 'function' &&
  typeof (view as GuestView).removeEventListener === 'function';

// NaN and Infinity fail these too.
const isFigure = (value: unknown): value is number =>
  typeof value === 'number' && value >= 0 && value <= MAX_KB;

/** The figures of a page's answer, or null when it has none. */
export function memoryOfAnswer(answer: unknown): TabMemory | null {
  const { footprintKB, heapUsedKB } = (answer ?? {}) as QAppMemoryAnswer;
  return isFigure(footprintKB) && isFigure(heapUsedKB)
    ? { footprintKB, heapUsedKB }
    : null;
}

let lastRequestId = 0;

/** Asks the page in a tab's webview how much memory its process uses. */
export function readTabMemory(
  view: unknown,
  answerMs = TAB_MEMORY_ANSWER_MS
): Promise<TabMemoryReading> {
  if (!isGuestView(view) || !view.isConnected) {
    return Promise.resolve({ kind: 'not-loaded' });
  }
  lastRequestId += 1;
  const requestId = lastRequestId;
  return new Promise((resolve) => {
    let settled = false;
    const finish = (reading: TabMemoryReading) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      view.removeEventListener('ipc-message', onAnswer);
      resolve(reading);
    };
    const onAnswer = (event) => {
      if (event?.target !== view || event.channel !== QAPP_MEMORY_CHANNEL) {
        return;
      }
      const answer = event.args?.[0];
      if (answer?.requestId !== requestId) return;
      const memory = memoryOfAnswer(answer);
      finish(memory ? { kind: 'measured', memory } : { kind: 'unavailable' });
    };
    // A webview taken away meanwhile (the tab moved to another node, or a
    // private app's new build: AppViewer puts in a new webview) hasn't
    // stopped answering: its tab has a new one, still loading. A page that
    // reloads in the same webview gives no answer until it has loaded, and
    // shows as not responding.
    const timer = setTimeout(
      () =>
        finish(
          view.isConnected ? { kind: 'no-answer' } : { kind: 'not-loaded' }
        ),
      answerMs
    );
    view.addEventListener('ipc-message', onAnswer);
    try {
      Promise.resolve(view.send(QAPP_MEMORY_CHANNEL, { requestId })).catch(() =>
        finish({ kind: 'not-loaded' })
      );
    } catch {
      // A webview takes messages once its first page is ready.
      finish({ kind: 'not-loaded' });
    }
  });
}
