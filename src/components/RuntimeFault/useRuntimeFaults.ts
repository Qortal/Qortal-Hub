import { useCallback, useEffect, useRef, useState } from 'react';
import {
  describeRuntimeFault,
  isIgnorableRuntimeFault,
  type RuntimeFault,
  type RuntimeFaultSource,
} from './runtimeFaultReport';

const MAX_FAULTS = 10;

/**
 * Uncaught errors and failed promises. Each is logged; while `active` they
 * are kept for the notice too, every message once until `active` ends.
 */
export const useRuntimeFaults = (active: boolean) => {
  const [faults, setFaults] = useState<RuntimeFault[]>([]);
  const activeRef = useRef(active);
  const shownRef = useRef(new Set<string>());

  useEffect(() => {
    activeRef.current = active;
    if (!active) {
      shownRef.current.clear();
      setFaults([]);
    }
  }, [active]);

  useEffect(() => {
    const keep = (
      value: unknown,
      source: RuntimeFaultSource,
      stack?: unknown
    ) => {
      if (!activeRef.current) return;
      const fault = describeRuntimeFault(value, source, stack);
      if (shownRef.current.has(fault.title)) return;
      shownRef.current.add(fault.title);
      setFaults((kept) => [...kept, fault].slice(-MAX_FAULTS));
    };

    const handleWindowError = (event: ErrorEvent) => {
      const value = event.error ?? event.message;
      if (isIgnorableRuntimeFault(value)) {
        console.warn('Ignoring non-fatal runtime fault', value, event);
        return;
      }
      console.error('Global runtime error', value, event);
      keep(
        value,
        'error',
        event.error?.stack ??
          `at ${event.filename}:${event.lineno}:${event.colno}`
      );
    };

    const handleUnhandledRejection = (event: PromiseRejectionEvent) => {
      const reason = event.reason;
      if (isIgnorableRuntimeFault(reason)) {
        console.warn('Ignoring non-fatal runtime fault', reason, event);
        return;
      }
      console.error('Unhandled promise rejection', reason, event);
      keep(reason, 'promise');
    };

    window.addEventListener('error', handleWindowError);
    window.addEventListener('unhandledrejection', handleUnhandledRejection);

    return () => {
      window.removeEventListener('error', handleWindowError);
      window.removeEventListener(
        'unhandledrejection',
        handleUnhandledRejection
      );
    };
  }, []);

  const dismiss = useCallback(() => setFaults([]), []);

  return { faults, dismiss };
};
