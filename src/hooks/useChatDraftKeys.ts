import { useCallback, useMemo, useRef, useSyncExternalStore } from 'react';
import {
  DRAFTS_CHANGED_EVENT,
  getDraftsRaw,
  isEmptyChatHtml,
} from '../utils/chatDrafts';
import { subscribeToEvent, unsubscribeFromEvent } from '../utils/events';

/** The keys holding a non-empty draft, sorted, one per line. */
function draftKeysSnapshot(raw: string): string {
  if (!raw) return '';
  try {
    const map = JSON.parse(raw) as Record<string, string>;
    if (!map || typeof map !== 'object') return '';
    return Object.keys(map)
      .filter((key) => !isEmptyChatHtml(map[key]))
      .sort()
      .join('\n');
  } catch {
    return ''; // malformed
  }
}

/**
 * The draft keys (e.g. "group:12", "group:12/<channel>", "direct:<address>")
 * that hold an unsent draft for the given account. Updates whenever a draft
 * appears or goes; typing on in a draft re-renders nobody.
 */
export function useChatDraftKeys(account?: string | null): Set<string> {
  const subscribe = useCallback((onChange: () => void) => {
    subscribeToEvent(DRAFTS_CHANGED_EVENT, onChange);
    window.addEventListener('storage', onChange);
    return () => {
      unsubscribeFromEvent(DRAFTS_CHANGED_EVENT, onChange);
      window.removeEventListener('storage', onChange);
    };
  }, []);

  // Parsed once per stored version, not on every render.
  const lastRef = useRef<{ raw: string; keys: string } | null>(null);
  const getSnapshot = useCallback(() => {
    const raw = getDraftsRaw(account);
    if (lastRef.current?.raw !== raw) {
      lastRef.current = { raw, keys: draftKeysSnapshot(raw) };
    }
    return lastRef.current.keys;
  }, [account]);
  const keys = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  return useMemo(() => new Set(keys ? keys.split('\n') : []), [keys]);
}
