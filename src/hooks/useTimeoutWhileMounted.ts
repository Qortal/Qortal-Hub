import { useCallback, useEffect, useRef } from 'react';

/**
 * setTimeout for a view's own late work, such as an update sent a moment
 * after a message goes out. Timers still waiting when the view unmounts are
 * cleared, and none starts once it has unmounted (a send that ends after its
 * chat was closed): nothing runs for a view that is gone.
 */
export function useTimeoutWhileMounted() {
  const timersRef = useRef(new Set<ReturnType<typeof setTimeout>>());
  const mountedRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    const timers = timersRef.current;
    return () => {
      mountedRef.current = false;
      timers.forEach((timer) => clearTimeout(timer));
      timers.clear();
    };
  }, []);

  return useCallback((run: () => void, delayMs: number) => {
    if (!mountedRef.current) return;
    const timer = setTimeout(() => {
      timersRef.current.delete(timer);
      run();
    }, delayMs);
    timersRef.current.add(timer);
  }, []);
}
