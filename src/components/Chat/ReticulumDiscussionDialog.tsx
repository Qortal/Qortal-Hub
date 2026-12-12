import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import type { Editor } from '@tiptap/core';
import {
  Box,
  Button,
  CircularProgress,
  Dialog,
  IconButton,
  Tooltip,
  Typography,
} from '@mui/material';
import { useTranslation } from 'react-i18next';
import { alpha, useTheme } from '@mui/material/styles';
import CloseRoundedIcon from '@mui/icons-material/CloseRounded';
import ForumRoundedIcon from '@mui/icons-material/ForumRounded';
import ImageRoundedIcon from '@mui/icons-material/ImageRounded';
import InsertDriveFileRoundedIcon from '@mui/icons-material/InsertDriveFileRounded';
import SendRoundedIcon from '@mui/icons-material/SendRounded';
import { throttle } from 'lodash';
import {
  GROUP_MESSAGE_LIMIT_WARNING,
  MAX_SIZE_MESSAGE,
} from '../../constants/constants';
import {
  type ChatDocNode,
  type SplitChatDocumentError,
  chatDocumentToHtml,
  jsonPayloadFits,
  splitChatDocument,
  utf8ByteLength,
} from '../../utils/chat/splitLongMessage';
import { getComposerSizeLine } from './composerSizeLine';
import Tiptap, { type MentionSuggestionItem } from './TipTap';
import { normalizeExactReticulumMentions } from './reticulumMentionNormalization';
import { MessageItem } from './MessageItem';
import { reticulumItemE2eScope, reticulumItemPayloadState } from './ChatList';
import type { ReticulumChannelLinkAccess } from './MessageDisplay';
import { ReticulumGifCompressionStatus } from './ReticulumGifCompressionStatus';
import { ReticulumMessageExpiryButton } from './ReticulumMessageExpiryButton';
import {
  loadReticulumMessageExpiryPreference,
  resolveReticulumPreferredMessageExpiryDurationMs,
  saveReticulumMessageExpiryPreference,
} from './reticulumMessageExpiry';
import { ReactionPicker } from '../ReactionPicker';
import { MessageSizeLimitLip } from './MessageSizeLimitLip';
import { AdminsOnlyBadge } from './AdminsOnlyBadge';
import { GroupE2eComposerNotice } from './GroupE2eComposerNotice';
import { GroupE2eNotCoveredPanel } from './GroupE2eNotCoveredPanel';
import type { ThreadReplyE2e } from './groupE2eUi';
import { plainBytesWithin } from './groupE2eSend';

const RETICULUM_BLUE = '#2563eb';

export type ReticulumDiscussionFile = {
  base64?: string;
  fileName: string;
  filePath?: string;
  height?: number;
  isImage: boolean;
  mimeType: string;
  previewUrl?: string;
  sizeBytes: number;
  temporaryFilePath?: string;
  width?: number;
};

export type ReticulumDiscussionDraft = {
  expiryDurationMs?: number | null;
  htmlContent: string;
  messageText: Record<string, unknown>;
};

/**
 * The thread composer's size of a reply document: the larger of its own rule
 * (JSON.stringify length + 300) and the UTF-8 bytes of that JSON, which the
 * parent's send handler refuses above MAX_SIZE_MESSAGE. For ASCII text this is
 * exactly the old `JSON.stringify(json).length + 300`, so every reply that
 * went out as one message before still does, unchanged.
 */
export const reticulumDiscussionPayloadSize = (doc: unknown): number => {
  const json = JSON.stringify(doc) ?? '';
  return Math.max(json.length + 300, utf8ByteLength(json));
};

// Parts are cut by the stricter byte rule of the group composer (UTF-8 bytes
// + 300), which also satisfies both checks above. `maxBytes` is below the
// limit when replies are sealed: each part must still fit as an envelope.
const fitsReticulumDiscussionPart = (maxBytes: number) =>
  jsonPayloadFits(maxBytes);

export type ReticulumDiscussionSplitPlan = {
  /** How many replies the over-limit text goes out as; null within limit. */
  splitParts: number | null;
  /** Why the over-limit text cannot be sent, even split. */
  splitError: SplitChatDocumentError | null;
};

const NO_SPLIT_PLAN: ReticulumDiscussionSplitPlan = {
  splitParts: null,
  splitError: null,
};

/** How the composer text will be sent, for the size notice. */
export const planReticulumDiscussionSplit = (
  doc: Record<string, unknown>,
  maxBytes: number = MAX_SIZE_MESSAGE
): ReticulumDiscussionSplitPlan => {
  if (reticulumDiscussionPayloadSize(doc) <= maxBytes) {
    return NO_SPLIT_PLAN;
  }
  const result = splitChatDocument(
    doc as ChatDocNode,
    fitsReticulumDiscussionPart(maxBytes)
  );
  return result.error
    ? { splitParts: null, splitError: result.error }
    : { splitParts: result.parts.length, splitError: null };
};

export type ReticulumDiscussionDraftPlan =
  | { drafts: ReticulumDiscussionDraft[]; error?: undefined }
  | { drafts?: undefined; error: SplitChatDocumentError };

/**
 * The thread replies one composer text is sent as. Within the limit it is the
 * single draft it always was (the same JSON object and the editor's own HTML).
 * A longer text becomes one draft per part, in order, each with the HTML of
 * its own part (so the parent resolves its mentions from that part alone) and
 * the same expiry.
 */
export const planReticulumDiscussionDrafts = ({
  expiryDurationMs,
  htmlContent,
  maxBytes = MAX_SIZE_MESSAGE,
  messageText,
  partToHtml,
}: ReticulumDiscussionDraft & {
  /** The largest plain part (below the limit when replies are sealed). */
  maxBytes?: number;
  /** The HTML editor.getHTML() would give for a part. */
  partToHtml: (part: ChatDocNode) => string;
}): ReticulumDiscussionDraftPlan => {
  if (reticulumDiscussionPayloadSize(messageText) <= maxBytes) {
    return { drafts: [{ expiryDurationMs, htmlContent, messageText }] };
  }
  const result = splitChatDocument(
    messageText as ChatDocNode,
    fitsReticulumDiscussionPart(maxBytes)
  );
  if (result.error) return { error: result.error };
  return {
    drafts: result.parts.map((part) => ({
      expiryDurationMs,
      htmlContent: partToHtml(part),
      messageText: part as Record<string, unknown>,
    })),
  };
};

/** The drafts not sent yet, as one composer document. */
export const mergeReticulumDiscussionDrafts = (
  drafts: ReticulumDiscussionDraft[]
): ChatDocNode => ({
  type: 'doc',
  content: drafts.flatMap((draft) =>
    Array.isArray(draft.messageText?.content)
      ? (draft.messageText.content as ChatDocNode[])
      : []
  ),
});

/** Least time between two split plans while the text stays over the limit. */
const SPLIT_PLAN_THROTTLE_MS = 300;

type ReticulumDiscussionDialogProps = {
  canWrite: boolean;
  channelExpiryDurationMs?: number;
  channelId: string;
  compressingGif: boolean;
  /**
   * The reply's encryption state in a group that encrypts, worked out with
   * the root's scope (groupE2eUi.threadReplyE2eState): a wait shows its
   * notice with its action and keeps the reply (Send refused), a member the
   * group key leaves out gets the not-covered panel in place of the reply
   * box, and an admins-only reply says so. None: nothing to show.
   */
  e2e?: ThreadReplyE2e | null;
  files: ReticulumDiscussionFile[];
  loading: boolean;
  membersWithNames: unknown[];
  mentionSuggestions?: MentionSuggestionItem[];
  messages: any[];
  myAddress: string;
  onClose: () => void;
  onRemoveFile: (index: number) => void;
  onSelectFiles: (files: File[]) => void | Promise<void>;
  /**
   * Sends the replies in order, the thread's files with the first, and stops
   * at the first that fails; resolves to how many were sent.
   */
  onSend: (drafts: ReticulumDiscussionDraft[]) => Promise<number>;
  onTypingChange: (active: boolean) => void;
  open: boolean;
  replyCount: number;
  reticulumGroupAvatarOwnerName?: string;
  reticulumGroupDisplayName?: string;
  reticulumMemberJoinedByAddress?: Record<string, number>;
  reticulumMemberRolesByAddress?: Record<string, 'owner' | 'admin'>;
  reticulumMemberRolesReady?: boolean;
  reticulumMentionUsers?: Record<
    string,
    { address: string; joined?: number; name: string }
  >;
  reticulumChannelLinkAccess?: ReticulumChannelLinkAccess;
  preparingFile: boolean;
  selectedGroup: number | string;
  /**
   * The bytes a reply of `plainBytes` takes once sent (the envelope when it
   * would be sealed), for the size meter and the send check; plain without.
   */
  sentBytes?: (
    plainBytes: number,
    expiryDurationMs: number | null | undefined
  ) => number;
};

export const ReticulumDiscussionDialog = ({
  canWrite,
  channelExpiryDurationMs,
  channelId,
  compressingGif,
  e2e = null,
  files,
  loading,
  membersWithNames,
  mentionSuggestions,
  messages,
  myAddress,
  onClose,
  onRemoveFile,
  onSelectFiles,
  onSend,
  onTypingChange,
  open,
  replyCount,
  reticulumGroupAvatarOwnerName,
  reticulumGroupDisplayName,
  reticulumMemberJoinedByAddress,
  reticulumMemberRolesByAddress,
  reticulumMemberRolesReady = true,
  reticulumMentionUsers,
  reticulumChannelLinkAccess,
  preparingFile,
  selectedGroup,
  sentBytes,
}: ReticulumDiscussionDialogProps) => {
  const theme = useTheme();
  const { t } = useTranslation(['core', 'group', 'reticulum']);
  const e2eSendBlocked = e2e?.sendBlocked === true;
  const e2eShowsNotCoveredPanel = e2e?.showsNotCoveredPanel === true;
  const [editor, setEditor] = useState<Editor | null>(null);
  const [expiryDurationMs, setExpiryDurationMs] = useState<
    number | null | undefined
  >();
  const [formattingResetKey, setFormattingResetKey] = useState(0);
  const [focused, setFocused] = useState(false);
  const [messageSize, setMessageSize] = useState(0);
  const [messageSizeLimitShakeKey, setMessageSizeLimitShakeKey] = useState(0);
  const [splitPlan, setSplitPlan] =
    useState<ReticulumDiscussionSplitPlan>(NO_SPLIT_PLAN);
  const [sending, setSending] = useState(false);
  // A reply sent as several messages locks the composer until the last part.
  const [sendingSplit, setSendingSplit] = useState(false);
  // What a reply of `plainBytes` takes once sent (the envelope when it would
  // be sealed), and the largest plain reply that fits once sent: a long
  // text's parts are cut to it.
  const sentSize = (plainBytes: number) =>
    sentBytes ? sentBytes(plainBytes, expiryDurationMs) : plainBytes;
  const plainBudget = plainBytesWithin(sentSize, MAX_SIZE_MESSAGE);
  const sizingRef = useRef({ plainBudget, sentSize });
  sizingRef.current = { plainBudget, sentSize };
  const openRef = useRef(open);
  openRef.current = open;
  // Over the limit, how many replies the text would go out as.
  const planSplitLater = useMemo(
    () =>
      throttle((nextEditor: Editor) => {
        if (nextEditor.isDestroyed) return;
        setSplitPlan(
          planReticulumDiscussionSplit(
            nextEditor.getJSON() as Record<string, unknown>,
            sizingRef.current.plainBudget
          )
        );
      }, SPLIT_PLAN_THROTTLE_MS),
    []
  );
  useEffect(() => () => planSplitLater.cancel(), [planSplitLater]);
  const measureComposer = useCallback(
    (nextEditor: Editor) => {
      const size = reticulumDiscussionPayloadSize(nextEditor.getJSON());
      setMessageSize(sizingRef.current.sentSize(size));
      if (size > sizingRef.current.plainBudget) {
        planSplitLater(nextEditor);
      } else {
        planSplitLater.cancel();
        setSplitPlan(NO_SPLIT_PLAN);
      }
    },
    [planSplitLater]
  );
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const rootMessage = messages[0] || null;
  const messageById = useMemo(
    () =>
      new Map(
        messages.map((message) => [String(message?.signature || ''), message])
      ),
    [messages]
  );
  const rowVirtualizer = useVirtualizer({
    count: messages.length,
    estimateSize: () => 92,
    getItemKey: (index) =>
      String(messages[index]?.signature || `discussion-message-${index}`),
    getScrollElement: () => scrollRef.current,
    overscan: 8,
  });

  useEffect(() => {
    if (!open) {
      editor?.commands.clearContent();
      setExpiryDurationMs(undefined);
      setMessageSize(0);
      planSplitLater.cancel();
      setSplitPlan(NO_SPLIT_PLAN);
      setFormattingResetKey((key) => key + 1);
      return;
    }
    const preferred = loadReticulumMessageExpiryPreference(
      myAddress,
      selectedGroup,
      channelId
    );
    setExpiryDurationMs(
      resolveReticulumPreferredMessageExpiryDurationMs(
        preferred,
        channelExpiryDurationMs
      )
    );
  }, [
    channelExpiryDurationMs,
    channelId,
    editor,
    myAddress,
    open,
    selectedGroup,
  ]);

  const handleExpiryChange = useCallback(
    (durationMs: number | null | undefined) => {
      saveReticulumMessageExpiryPreference(
        myAddress,
        selectedGroup,
        durationMs,
        channelId
      );
      setExpiryDurationMs(durationMs);
    },
    [myAddress, selectedGroup, channelId]
  );

  useEffect(() => {
    if (!open || messages.length === 0) return;
    window.requestAnimationFrame(() => {
      rowVirtualizer.scrollToIndex(messages.length - 1, { align: 'end' });
    });
  }, [messages.length, open, rowVirtualizer]);

  const send = async () => {
    if (!canWrite || !editor || sending || preparingFile || loading) return;
    // A reply that would wait isn't sent: the notice says why, and the reply
    // stays in the box.
    if (e2eSendBlocked) return;
    const normalizedMentions = normalizeExactReticulumMentions(
      editor.getJSON() as Record<string, unknown>,
      mentionSuggestions
    );
    if (normalizedMentions.changed) {
      editor.commands.setContent(normalizedMentions.document, false);
    }
    const htmlContent = editor.getHTML();
    const hasText = Boolean(editor.getText().trim());
    if (!hasText && files.length === 0) return;
    const messageText = editor.getJSON() as Record<string, unknown>;
    // Over the limit (once sent: a sealed reply counts its envelope), the
    // text goes out as several replies in the thread.
    const plan = planReticulumDiscussionDrafts({
      expiryDurationMs,
      htmlContent,
      maxBytes: plainBudget,
      messageText,
      partToHtml: (part) => chatDocumentToHtml(part, editor.schema),
    });
    if (plan.error) {
      planSplitLater.cancel();
      setMessageSize(sentSize(reticulumDiscussionPayloadSize(messageText)));
      setSplitPlan({ splitParts: null, splitError: plan.error });
      setMessageSizeLimitShakeKey((key) => key + 1);
      return;
    }
    const splitReply = plan.drafts.length > 1;
    setSending(true);
    if (splitReply) {
      // Sending every part takes a while, and nothing typed or attached
      // meanwhile would survive the clear (or the rest put back) at the end.
      setSendingSplit(true);
      editor.setEditable(false, false);
    }
    try {
      const sent = await onSend(plan.drafts);
      // The thread may have closed meanwhile: its composer was emptied then.
      const composerKept = openRef.current && !editor.isDestroyed;
      if (!composerKept) return;
      if (sent === plan.drafts.length) {
        editor.commands.clearContent();
        setExpiryDurationMs(
          resolveReticulumPreferredMessageExpiryDurationMs(
            loadReticulumMessageExpiryPreference(
              myAddress,
              selectedGroup,
              channelId
            ),
            channelExpiryDurationMs
          )
        );
        setMessageSize(0);
        planSplitLater.cancel();
        setSplitPlan(NO_SPLIT_PLAN);
        setFormattingResetKey((key) => key + 1);
      } else if (sent > 0) {
        // Some parts went out: keep only the rest, so sending again does not
        // repeat them.
        editor.commands.setContent(
          mergeReticulumDiscussionDrafts(plan.drafts.slice(sent)),
          false
        );
        measureComposer(editor);
      }
    } finally {
      if (splitReply) {
        if (!editor.isDestroyed) editor.setEditable(true, false);
        setSendingSplit(false);
      }
      setSending(false);
    }
  };

  const composerSizeLine =
    messageSize > GROUP_MESSAGE_LIMIT_WARNING
      ? getComposerSizeLine({
          maximum: MAX_SIZE_MESSAGE,
          size: messageSize,
          splitError: splitPlan.splitError,
          splitParts: splitPlan.splitParts,
        })
      : null;
  const closeDisabled = sending || preparingFile;
  const sendDisabled =
    loading ||
    !canWrite ||
    closeDisabled ||
    e2eSendBlocked ||
    (!editor?.getText().trim() && files.length === 0);

  return (
    <Dialog
      BackdropProps={{
        sx: {
          backdropFilter: 'blur(3px)',
          backgroundColor: 'rgba(3, 6, 12, 0.76)',
        },
      }}
      fullWidth
      maxWidth={false}
      onClose={closeDisabled ? undefined : onClose}
      open={open}
      PaperProps={{
        sx: {
          background:
            theme.palette.mode === 'dark'
              ? 'linear-gradient(180deg, rgba(15, 19, 27, 0.98) 0%, rgba(9, 12, 18, 0.98) 100%)'
              : 'linear-gradient(180deg, rgba(250, 251, 253, 0.98) 0%, rgba(242, 245, 249, 0.98) 100%)',
          border: '1px solid',
          borderColor:
            theme.palette.mode === 'dark'
              ? 'rgba(126, 139, 166, 0.2)'
              : 'rgba(38, 52, 74, 0.16)',
          borderRadius: '14px',
          boxShadow:
            theme.palette.mode === 'dark'
              ? '0 22px 70px rgba(0, 0, 0, 0.45), inset 0 1px 0 rgba(255, 255, 255, 0.02)'
              : '0 22px 70px rgba(27, 39, 58, 0.2), inset 0 1px 0 rgba(255, 255, 255, 0.72)',
          height: 'min(782px, calc(100vh - 24px))',
          m: { xs: 1, sm: 1.5 },
          maxWidth: 935,
          overflow: 'hidden',
          width: 'min(935px, calc(100vw - 32px))',
        },
      }}
    >
      <Box
        sx={{
          alignItems: 'center',
          borderBottom: '1px solid',
          borderColor: 'divider',
          display: 'flex',
          justifyContent: 'space-between',
          minHeight: 92,
          px: '22px',
          pb: '15px',
          pt: '18px',
        }}
      >
        <Box sx={{ alignItems: 'center', display: 'flex', gap: 2 }}>
          <Box
            sx={{
              alignItems: 'center',
              backgroundColor: alpha(theme.palette.text.primary, 0.06),
              border: `1px solid ${alpha(theme.palette.text.primary, 0.12)}`,
              borderRadius: '12px',
              color: alpha(theme.palette.text.primary, 0.58),
              display: 'flex',
              height: 42,
              justifyContent: 'center',
              width: 42,
            }}
          >
            <ForumRoundedIcon sx={{ fontSize: 22 }} />
          </Box>
          <Box>
            <Typography
              sx={{
                color: 'text.primary',
                fontSize: 24,
                fontWeight: 700,
                letterSpacing: '-0.025em',
                lineHeight: '30px',
              }}
            >
              Discussion
            </Typography>
            <Typography
              sx={{
                color: 'text.secondary',
                fontSize: 14,
                fontWeight: 500,
                lineHeight: '18px',
                mt: '2px',
              }}
            >
              {replyCount} {replyCount === 1 ? 'reply' : 'replies'}
            </Typography>
          </Box>
        </Box>
        <IconButton
          aria-label={t('reticulum:discussion.close', {
            postProcess: 'capitalizeFirstChar',
          })}
          disabled={closeDisabled}
          onClick={closeDisabled ? undefined : onClose}
          size="small"
          sx={{
            backgroundColor: alpha(theme.palette.text.primary, 0.025),
            border: `1px solid ${alpha(theme.palette.text.primary, 0.14)}`,
            color: 'text.primary',
            height: 40,
            width: 40,
            '&:hover': {
              backgroundColor: alpha(theme.palette.text.primary, 0.07),
            },
          }}
        >
          <CloseRoundedIcon />
        </IconButton>
      </Box>

      <Box
        data-reticulum-chat-root="true"
        ref={scrollRef}
        sx={{
          '--discussion-body-text-color': theme.palette.text.primary,
          flex: 1,
          minHeight: 0,
          overflowX: 'hidden',
          overflowY: 'auto',
          py: 0,
        }}
      >
        {loading ? (
          <Box sx={{ display: 'grid', height: '100%', placeItems: 'center' }}>
            <CircularProgress size={26} />
          </Box>
        ) : messages.length === 0 ? (
          <Box sx={{ display: 'grid', height: '100%', placeItems: 'center' }}>
            <Typography sx={{ color: 'text.secondary', fontSize: 14 }}>
              This discussion is no longer available.
            </Typography>
          </Box>
        ) : (
          <Box
            sx={{
              height: rowVirtualizer.getTotalSize(),
              position: 'relative',
              width: '100%',
            }}
          >
            {rowVirtualizer.getVirtualItems().map((virtualRow) => {
              const index = virtualRow.index;
              const message = messages[index];
              const reply = message?.repliedTo
                ? messageById.get(String(message.repliedTo)) || rootMessage
                : null;
              return (
                <Box
                  data-index={index}
                  key={virtualRow.key}
                  ref={rowVirtualizer.measureElement}
                  sx={{
                    boxSizing: 'border-box',
                    left: 0,
                    maxWidth: '100%',
                    overflow: 'hidden',
                    px: '22px',
                    pb: index === 0 ? '24px' : '10px',
                    pt: index === 0 ? '20px' : 0,
                    position: 'absolute',
                    top: 0,
                    transform: `translateY(${virtualRow.start}px)`,
                    width: '100%',
                  }}
                >
                  {(index === 0 || index === 1) && (
                    <Typography
                      sx={{
                        color: 'text.secondary',
                        fontSize: 12,
                        fontWeight: 700,
                        letterSpacing: '0.11em',
                        lineHeight: '16px',
                        mb: '14px',
                        textTransform: 'uppercase',
                      }}
                    >
                      {index === 0
                        ? t('reticulum:discussion.initial_post', {
                            postProcess: 'capitalizeEachFirstChar',
                          })
                        : t('reticulum:discussion.replies', {
                            postProcess: 'capitalizeFirstChar',
                          })}
                    </Typography>
                  )}
                  <Box
                    className={`reticulum-discussion-message ${
                      index === 0
                        ? 'reticulum-discussion-message--initial'
                        : 'reticulum-discussion-message--reply'
                    }`}
                    sx={{
                      backgroundColor:
                        index === 0
                          ? theme.palette.mode === 'dark'
                            ? '#1b1f27'
                            : '#eef2f6'
                          : theme.palette.mode === 'dark'
                            ? '#171a21'
                            : '#f5f7fa',
                      border: '1px solid',
                      borderColor:
                        index === 0
                          ? alpha(theme.palette.primary.main, 0.22)
                          : alpha(theme.palette.text.primary, 0.08),
                      borderRadius: '14px',
                      boxShadow:
                        index === 0
                          ? 'inset 0 1px 0 rgba(255, 255, 255, 0.02)'
                          : 'none',
                      maxWidth: '100%',
                      minWidth: 0,
                      overflow: 'hidden',
                      p: index === 0 ? '18px' : '16px 18px',
                    }}
                  >
                    <MessageItem
                      handleReaction={() => undefined}
                      isLast={index === messages.length - 1}
                      // The encryption marks, as in the channel's list: the
                      // "Admins only" badge, "Not encrypted" on a plain
                      // message in a group that encrypts, and the waiting
                      // and can't-open placeholders.
                      isNotEncrypted={message?.isNotEncrypted === true}
                      e2eScope={reticulumItemE2eScope(message)}
                      payloadState={reticulumItemPayloadState(message)}
                      isPrivate={false}
                      isTemp={false}
                      isUpdating={false}
                      lastSignature={String(messages.at(-1)?.signature || '')}
                      message={message}
                      myAddress={myAddress}
                      onDelete={() => undefined}
                      onEdit={() => undefined}
                      onReply={() => undefined}
                      onSeen={() => undefined}
                      reactions={null}
                      reply={reply}
                      replyIndex={0}
                      reticulumChatEnabled
                      reticulumDiscussionRootId={String(
                        rootMessage?.signature || ''
                      )}
                      reticulumDiscussionView
                      reticulumGroupAvatarOwnerName={
                        reticulumGroupAvatarOwnerName
                      }
                      reticulumGroupDisplayName={reticulumGroupDisplayName}
                      reticulumMemberJoinedByAddress={
                        reticulumMemberJoinedByAddress
                      }
                      reticulumMemberRolesByAddress={
                        reticulumMemberRolesByAddress
                      }
                      reticulumMemberRolesReady={reticulumMemberRolesReady}
                      reticulumMentionUsers={reticulumMentionUsers}
                      reticulumChannelLinkAccess={reticulumChannelLinkAccess}
                      scrollToItem={() => undefined}
                      selectedGroup={selectedGroup}
                    />
                  </Box>
                </Box>
              );
            })}
          </Box>
        )}
      </Box>

      <Box
        className="reticulum-discussion-composer"
        sx={{
          '--discussion-composer-field-bg':
            theme.palette.mode === 'dark' ? '#131720' : '#ffffff',
          '--discussion-composer-field-border': alpha(
            theme.palette.text.primary,
            0.16
          ),
          backgroundColor:
            theme.palette.mode === 'dark'
              ? 'rgba(15, 18, 25, 0.82)'
              : 'rgba(247, 249, 252, 0.94)',
          borderTop: '1px solid',
          borderColor: 'divider',
          p: '16px 18px',
        }}
      >
        <Box sx={{ mb: messageSize > MAX_SIZE_MESSAGE ? 1.25 : 0 }}>
          <MessageSizeLimitLip
            maximum={MAX_SIZE_MESSAGE}
            shakeKey={messageSizeLimitShakeKey}
            size={messageSize}
            splitError={splitPlan.splitError}
            splitParts={splitPlan.splitParts}
          />
        </Box>
        {(files.length > 0 || preparingFile) && (
          <Box
            sx={{ display: 'flex', flexWrap: 'wrap', gap: 1, mb: 1, px: 0.25 }}
          >
            {compressingGif ? (
              <ReticulumGifCompressionStatus />
            ) : preparingFile ? (
              <Box
                sx={{ alignItems: 'center', display: 'flex', gap: 1, px: 0.5 }}
              >
                <CircularProgress size={16} />
                <Typography sx={{ color: 'text.secondary', fontSize: 12 }}>
                  Preparing attachment…
                </Typography>
              </Box>
            ) : null}
            {files.map((file, index) => (
              <Box
                key={`${file.fileName}-${index}`}
                sx={{
                  alignItems: 'center',
                  backgroundColor: alpha(
                    theme.palette.background.default,
                    0.72
                  ),
                  border: '1px solid',
                  borderColor: 'divider',
                  borderRadius: '8px',
                  display: 'flex',
                  gap: 1,
                  maxWidth: 280,
                  minHeight: 48,
                  p: 0.75,
                }}
              >
                {file.previewUrl ? (
                  <Box
                    component="img"
                    src={file.previewUrl}
                    sx={{
                      borderRadius: '5px',
                      height: 36,
                      objectFit: 'cover',
                      width: 36,
                    }}
                  />
                ) : file.isImage ? (
                  <ImageRoundedIcon sx={{ color: 'text.secondary' }} />
                ) : (
                  <InsertDriveFileRoundedIcon
                    sx={{ color: 'text.secondary' }}
                  />
                )}
                <Typography
                  sx={{
                    flex: 1,
                    fontSize: 12,
                    fontWeight: 600,
                    minWidth: 0,
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                  }}
                >
                  {file.fileName}
                </Typography>
                <Tooltip
                  title={t('reticulum:discussion.remove_attachment', {
                    postProcess: 'capitalizeFirstChar',
                  })}
                >
                  <IconButton
                    aria-label={t('reticulum:discussion.remove_file', {
                      fileName: file.fileName,
                      postProcess: 'capitalizeFirstChar',
                    })}
                    onClick={() => onRemoveFile(index)}
                    size="small"
                  >
                    <CloseRoundedIcon sx={{ fontSize: 17 }} />
                  </IconButton>
                </Tooltip>
              </Box>
            ))}
          </Box>
        )}

        {e2e && e2e.waitReason !== null && !e2eShowsNotCoveredPanel && (
          <GroupE2eComposerNotice
            groupId={e2e.groupId}
            isAdmin={e2e.isAdmin}
            onRetry={e2e.onRetry}
            reason={e2e.waitReason}
            scope={e2e.scope}
          />
        )}
        {e2e && e2eShowsNotCoveredPanel && (
          // Not in the group key yet: no key to write with, so the reply box
          // waits here; it comes back when the key arrives.
          <GroupE2eNotCoveredPanel groupId={e2e.groupId} />
        )}
        <Box
          sx={{
            alignItems: 'center',
            display: e2eShowsNotCoveredPanel ? 'none' : 'flex',
            gap: 1,
            minHeight: 44,
          }}
        >
          <Tiptap
            collapseFormattingTraySignal={formattingResetKey}
            compactChat
            disableEnter={
              !canWrite || loading || closeDisabled || e2eSendBlocked
            }
            enableMentions
            insertFiles={sendingSplit ? undefined : onSelectFiles}
            isChat
            isFocusedParent={focused}
            membersWithNames={membersWithNames}
            mentionSuggestions={mentionSuggestions}
            onContentUpdate={(nextEditor) => {
              measureComposer(nextEditor);
              onTypingChange(Boolean(nextEditor.getText().trim()));
            }}
            onEnter={send}
            placeholder={
              e2e?.adminsOnly
                ? t('group:chat_e2e.composer_admins_only')
                : t('reticulum:discussion.reply_placeholder', {
                    postProcess: 'capitalizeFirstChar',
                  })
            }
            setEditorRef={setEditor}
            setIsFocusedParent={setFocused}
          />
          {e2e?.adminsOnly && <AdminsOnlyBadge variant="chip" />}
          <Tooltip
            title={t('reticulum:discussion.choose_emoji', {
              postProcess: 'capitalizeFirstChar',
            })}
          >
            <Box
              sx={{
                alignItems: 'center',
                display: 'inline-flex',
                flexShrink: 0,
                justifyContent: 'center',
              }}
            >
              <ReactionPicker
                compactComposer
                neutralIcon
                onReaction={(emoji: string) => {
                  editor?.chain().focus().insertContent(emoji).run();
                }}
              />
            </Box>
          </Tooltip>
          <Box
            sx={{
              alignItems: 'stretch',
              border: '1px solid',
              borderColor: 'divider',
              borderRadius: '10px',
              display: 'inline-flex',
              flexShrink: 0,
              height: 38,
              overflow: 'hidden',
            }}
          >
            <ReticulumMessageExpiryButton
              channelExpiryDurationMs={channelExpiryDurationMs}
              disabled={loading || closeDisabled}
              disabledReason={t('reticulum:discussion.wait_until_ready', {
                postProcess: 'capitalizeFirstChar',
              })}
              onChange={handleExpiryChange}
              segmented
              value={expiryDurationMs}
            />
            <Button
              disabled={sendDisabled}
              onClick={() => void send()}
              startIcon={
                sending ? (
                  <CircularProgress color="inherit" size={16} />
                ) : (
                  <SendRoundedIcon sx={{ fontSize: 18 }} />
                )
              }
              sx={{
                backgroundColor: RETICULUM_BLUE,
                borderRadius: 0,
                color: 'common.white',
                flexShrink: 0,
                fontWeight: 650,
                height: 38,
                minWidth: 82,
                px: '14px',
                textTransform: 'none',
                '&:hover': { backgroundColor: '#1e40af' },
                '&.Mui-focusVisible': {
                  boxShadow: (theme) =>
                    `inset 0 0 0 2px ${theme.palette.common.white}`,
                },
              }}
              variant="contained"
            >
              Send
            </Button>
          </Box>
        </Box>
        {!canWrite && (
          <Typography
            sx={{ color: 'text.secondary', fontSize: 11.5, mt: 0.5, pl: 0.5 }}
          >
            Only group admins can write in this channel.
          </Typography>
        )}
        {composerSizeLine && (
          <Typography
            sx={{
              color:
                composerSizeLine.tone === 'error'
                  ? 'error.main'
                  : composerSizeLine.tone === 'notice'
                    ? 'primary.main'
                    : 'text.secondary',
              fontSize: 11,
              mt: 0.5,
              pl: 0.5,
            }}
          >
            {t(composerSizeLine.key, composerSizeLine.options)}
          </Typography>
        )}
      </Box>
    </Dialog>
  );
};
