import { useEffect, useRef, useState } from 'react';
import { useAtomValue } from 'jotai';
import {
  buildGroupKeyUpdateSystem,
  dropGroupKeyUpdateNotice,
  groupKeyUpdateFallbackHtml,
  groupKeyUpdateNoticesRevisionAtom,
  isPostedGroupKeyUpdate,
  pendingGroupKeyUpdateNotices,
} from '../Group/groupKeyUpdateNotice';
import type { GroupEventPayloadSource, GroupSendPreview } from './groupE2eSend';

export type GroupKeyUpdateNoticePublish = (input: {
  channelId: string;
  eventType: 'message';
  payload: GroupEventPayloadSource;
}) => Promise<{ success?: boolean; error?: string } | null | undefined>;

/**
 * Posts this account's notes about the keys it published (key updates of the
 * open group) in the group's general channel, oldest first, one at a time.
 * A group key's note waits until this Hub seals with that key (or newer), so
 * the members it added can read it; a send that would wait isn't tried. A
 * note found among the loaded messages isn't posted again. Tried again when
 * the notes, the messages, the keys or the send clock change.
 */
export function useGroupKeyUpdateNoticeSender({
  enabled,
  groupId,
  myAddress,
  generalChannelId,
  messages,
  preview,
  publish,
  wake,
}: {
  enabled: boolean;
  groupId: number;
  myAddress: string;
  generalChannelId: string;
  messages: any[];
  /** What a group-key send would do now. */
  preview: () => GroupSendPreview;
  publish: GroupKeyUpdateNoticePublish;
  /** Anything that changes when a send may go now (keys, send clock). */
  wake: unknown;
}) {
  const revision = useAtomValue(groupKeyUpdateNoticesRevisionAtom);
  const runningRef = useRef(false);
  // A change while a run was busy: run again once it ends.
  const againRef = useRef(false);
  const [retry, setRetry] = useState(0);
  const latest = useRef({ messages, preview, publish });
  latest.current = { messages, preview, publish };

  useEffect(() => {
    if (
      !enabled ||
      !myAddress ||
      !Number.isSafeInteger(groupId) ||
      groupId <= 0
    )
      return;
    if (runningRef.current) {
      againRef.current = true;
      return;
    }
    let alive = true;
    runningRef.current = true;
    void (async () => {
      try {
        for (const item of pendingGroupKeyUpdateNotices(myAddress, groupId)) {
          if (!alive) return;
          const { messages: loaded, preview: decide } = latest.current;
          if (loaded.some((m) => isPostedGroupKeyUpdate(m, myAddress, item))) {
            dropGroupKeyUpdateNotice(myAddress, item);
            continue;
          }
          const now = decide();
          if (now.mode === 'wait') return;
          if (
            item.scope === 'g' &&
            now.mode === 'seal' &&
            !(now.keyNumber >= item.keyNumber)
          )
            return;
          const system = await buildGroupKeyUpdateSystem(item);
          if (!alive) return;
          const result = await latest.current
            .publish({
              channelId: generalChannelId,
              eventType: 'message',
              payload: () =>
                JSON.stringify({
                  messageText: groupKeyUpdateFallbackHtml(system),
                  qchatSystem: system,
                  version: 3,
                }),
            })
            .catch(() => null);
          if (!result?.success) return;
          dropGroupKeyUpdateNotice(myAddress, item);
        }
      } catch (error) {
        console.warn('Group key update note not posted yet', error);
      } finally {
        runningRef.current = false;
        if (againRef.current) {
          againRef.current = false;
          setRetry((n) => n + 1);
        }
      }
    })();
    return () => {
      alive = false;
    };
  }, [
    enabled,
    generalChannelId,
    groupId,
    myAddress,
    revision,
    messages,
    wake,
    retry,
  ]);
}
