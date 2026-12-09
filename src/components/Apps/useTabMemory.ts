import { useEffect, useRef, useState } from 'react';
import {
  readTabMemory,
  type TabMemory,
  type TabMemoryReading,
} from './tabMemory';

export type TabMemoryState =
  /** Nothing to show: not asked, or its page gave no figures. */
  | { status: 'off' }
  /** Asked; no answer yet. */
  | { status: 'measuring' }
  | { status: 'measured'; memory: TabMemory }
  /** The page did not answer in time. */
  | { status: 'no-answer' }
  /** No page to ask yet: the figures come once it has loaded. */
  | { status: 'not-loaded' };

/** How often the figures are read again while the card shows. */
export const TAB_MEMORY_EVERY_MS = 2_000;

const OFF: TabMemoryState = { status: 'off' };

/** What a reading without figures shows. */
const STATE_OF: Record<
  Exclude<TabMemoryReading['kind'], 'measured'>,
  TabMemoryState
> = {
  'no-answer': { status: 'no-answer' },
  'not-loaded': { status: 'not-loaded' },
  unavailable: OFF,
};

/**
 * A tab's memory, read while `active` (the pointer on the tab, or its card
 * showing the figures) and again every TAB_MEMORY_EVERY_MS, one read at a
 * time. `getView` gives the tab's webview when the read starts, as the tab
 * may load or replace it meanwhile. Without `getView` (Dev Mode off),
 * nothing is read.
 * Once inactive the figures go, so a later look never shows old ones.
 */
export function useTabMemory(
  getView: (() => unknown) | undefined,
  active: boolean
): TabMemoryState {
  const [state, setState] = useState<TabMemoryState>(OFF);
  const getViewRef = useRef(getView);
  getViewRef.current = getView;
  const reads = active && !!getView;

  useEffect(() => {
    if (!reads) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const read = async () => {
      const reading = await readTabMemory(getViewRef.current?.());
      if (stopped) return;
      setState(
        reading.kind === 'measured'
          ? { status: 'measured', memory: reading.memory }
          : (STATE_OF[reading.kind] ?? OFF)
      );
      timer = setTimeout(read, TAB_MEMORY_EVERY_MS);
    };
    setState({ status: 'measuring' });
    void read();
    return () => {
      stopped = true;
      clearTimeout(timer);
      setState(OFF);
    };
  }, [reads]);

  return reads ? state : OFF;
}
