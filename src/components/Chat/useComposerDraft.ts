import { useCallback, useEffect, useRef } from 'react';
import type { Editor } from '@tiptap/core';
import { throttle } from 'lodash';
import {
  clearChatDraft,
  getChatDraft,
  isEmptyChatHtml,
  setChatDraft,
} from '../../utils/chatDrafts';

/** The conversation, and account, a composer's draft belongs to. */
export type ComposerDraftTarget = { account: string; key: string };

export type ComposerDraftSwitch = {
  /** The conversation the composer leaves; null the first time. */
  from: ComposerDraftTarget | null;
  /** The conversation it opens; null when it keeps no draft (a new DM). */
  to: ComposerDraftTarget | null;
  /** False when only the editor was replaced, for the same conversation. */
  targetChanged: boolean;
  /**
   * The conversation left is gone and the one opened took its place
   * (`carriesOver`): its draft went along, and so does what else the
   * composer holds for it.
   */
  carriesOver: boolean;
};

type UseComposerDraftOptions = {
  account: string | null | undefined;
  /** The draft key (utils/chatDrafts) of the conversation on screen. */
  draftKey: string | null | undefined;
  /** The composer's editor, once TipTap has made it. */
  editor: Editor | null | undefined;
  /** While a message is being edited its text is never stored as a draft. */
  isEditing: boolean;
  /**
   * A read-only composer is emptied by TipTap; the draft stays stored and
   * comes back once it can be written in again.
   */
  readOnly?: boolean;
  /**
   * The composer moves to another conversation, or its editor was replaced:
   * runs before that conversation's draft goes in, so the caller can move
   * what belongs to the conversation left (attachments, a reply, an edit).
   */
  onSwitch?: (change: ComposerDraftSwitch) => void;
  /**
   * Whether the conversation the composer leaves is gone for good and the
   * one it opens took its place (a group channel that was archived). Then
   * its draft goes along, after any draft the new one has, rather than being
   * lost with it.
   */
  carriesOver?: (from: ComposerDraftTarget, to: ComposerDraftTarget) => boolean;
  /**
   * A stored draft was put into the editor, or the editor was emptied for a
   * conversation without one. Neither emits an editor update.
   */
  onRestored?: (editor: Editor, html: string) => void;
};

const DRAFT_SAVE_THROTTLE_MS = 400;

// Text that did not go out, for whichever composer has its conversation open
// (keepUnsent): the one it was sent from can be gone by then.
const UNSENT_TEXT_EVENT = 'qchat-composer-unsent-text';
type UnsentText = {
  target: ComposerDraftTarget;
  html: string;
  taken: boolean;
};

const tokenOf = (target: ComposerDraftTarget | null) =>
  target ? `${target.account}\n${target.key}` : '';

const sameTarget = (
  a: ComposerDraftTarget | null | undefined,
  b: ComposerDraftTarget | null | undefined
) => Boolean(a && b && a.account === b.account && a.key === b.key);

const usable = (editor: Editor | null | undefined): editor is Editor =>
  Boolean(editor && !editor.isDestroyed);

/**
 * Keeps a chat composer's unsent text per conversation (utils/chatDrafts):
 * what is typed is stored under the conversation it was typed in, and the
 * composer shows each conversation's own draft, so text typed for one chat or
 * channel is never sent in another. Only when a conversation is gone for good
 * does its draft move, into the composer of the one that took its place
 * (`carriesOver`), where it shows before anything is sent.
 */
export function useComposerDraft({
  account,
  draftKey,
  editor,
  isEditing,
  readOnly = false,
  onSwitch,
  carriesOver,
  onRestored,
}: UseComposerDraftOptions) {
  const owner = typeof account === 'string' ? account.trim() : '';
  const target: ComposerDraftTarget | null =
    owner && draftKey ? { account: owner, key: draftKey } : null;
  const targetToken = tokenOf(target);

  // The conversation whose draft the editor holds; null while switching, so
  // an editor update cannot store one conversation's text under another's.
  const contextRef = useRef<ComposerDraftTarget | null>(null);
  // The conversation the composer was last switched to.
  const switchedRef = useRef<{
    token: string;
    target: ComposerDraftTarget;
  } | null>(null);
  // Which draft went into which editor.
  const restoredRef = useRef<{ token: string; editor: Editor } | null>(null);
  const editorRef = useRef(editor);
  editorRef.current = editor;
  const isEditingRef = useRef(isEditing);
  isEditingRef.current = isEditing;
  const callbacksRef = useRef({ onSwitch, carriesOver, onRestored });
  callbacksRef.current = { onSwitch, carriesOver, onRestored };

  // Each save carries the conversation and text of its keystroke, so one that
  // runs late cannot store what the composer shows by then.
  const saveRef = useRef<ReturnType<typeof throttle> | null>(null);
  if (!saveRef.current) {
    saveRef.current = throttle(
      (draftTarget: ComposerDraftTarget, html: string) => {
        setChatDraft(draftTarget.account, draftTarget.key, html);
      },
      DRAFT_SAVE_THROTTLE_MS
    );
  }

  useEffect(() => {
    if (!usable(editor)) return;
    const saveTypedDraft = ({
      transaction,
    }: {
      transaction?: { docChanged?: boolean };
    }) => {
      // Typed changes only: setEditable() reports an update without one.
      if (!transaction?.docChanged) return;
      const context = contextRef.current;
      if (!context || isEditingRef.current) return;
      saveRef.current?.(context, editor.getHTML());
    };
    editor.on('update', saveTypedDraft);
    return () => {
      editor.off('update', saveTypedDraft);
    };
  }, [editor]);

  // The last keystrokes still go to the draft they were typed for, also when
  // Hub closes or reloads.
  useEffect(() => {
    const flush = () => saveRef.current?.flush();
    window.addEventListener('pagehide', flush);
    window.addEventListener('beforeunload', flush);
    return () => {
      window.removeEventListener('pagehide', flush);
      window.removeEventListener('beforeunload', flush);
      flush();
    };
  }, []);

  const putDraftIn = useCallback(
    (into: Editor, draftTarget: ComposerDraftTarget): string => {
      // A save still waiting is the newest text of this draft.
      saveRef.current?.flush();
      const draft = getChatDraft(draftTarget.account, draftTarget.key);
      if (draft) into.commands.setContent(draft, false);
      else into.commands.clearContent(false);
      callbacksRef.current.onRestored?.(into, draft);
      return draft;
    },
    []
  );

  useEffect(() => {
    const restored = restoredRef.current;
    const switched = switchedRef.current;
    const targetChanged = (switched?.token ?? null) !== targetToken;
    const editorReplaced =
      !targetChanged &&
      usable(editor) &&
      Boolean(restored) &&
      restored.editor !== editor;

    if (targetChanged || editorReplaced) {
      saveRef.current?.flush();
      contextRef.current = null;
      const from = switched?.target ?? null;
      const carryOver = Boolean(
        targetChanged &&
        from &&
        target &&
        from.account === target.account &&
        callbacksRef.current.carriesOver?.(from, target)
      );
      if (carryOver && from && target) {
        // The draft of the conversation left, as stored: the flush above
        // stored its last keystrokes, and the editor may hold something else
        // by now (a message being edited, or nothing once it turned
        // read-only for the conversation opened). The editor's text only
        // when nothing could be stored.
        const heldEditor =
          restored && restored.token === switched?.token
            ? restored.editor
            : null;
        const html =
          getChatDraft(from.account, from.key) ||
          (!isEditingRef.current && usable(heldEditor)
            ? heldEditor.getHTML()
            : '');
        clearChatDraft(from.account, from.key);
        if (!isEmptyChatHtml(html)) {
          const waiting = getChatDraft(target.account, target.key);
          setChatDraft(target.account, target.key, waiting + html);
        }
      }
      switchedRef.current = { token: targetToken, target };
      callbacksRef.current.onSwitch?.({
        from,
        to: target,
        targetChanged,
        carriesOver: carryOver,
      });
    }
    if (!usable(editor)) return;

    if (!target) {
      // Nothing is kept here (a new DM): one conversation's text must not
      // stay in the composer of another.
      if (restored?.token !== '' || restored.editor !== editor) {
        editor.commands.clearContent(false);
        restoredRef.current = { token: '', editor };
        callbacksRef.current.onRestored?.(editor, '');
      }
      return;
    }
    if (readOnly) {
      // TipTap empties a read-only composer itself; the draft waits.
      contextRef.current = target;
      restoredRef.current = null;
      return;
    }
    if (restored?.token === targetToken && restored.editor === editor) {
      contextRef.current = target;
      return;
    }
    putDraftIn(editor, target);
    restoredRef.current = { token: targetToken, editor };
    contextRef.current = target;
    // `target` is rebuilt every render; targetToken stands for it.
  }, [targetToken, editor, readOnly, putDraftIn]);

  /** The conversation the composer's text belongs to now. */
  const currentTarget = useCallback(
    (): ComposerDraftTarget | null => contextRef.current,
    []
  );

  /** Whether the composer still holds `draftTarget`'s text. */
  const isCurrent = useCallback(
    (draftTarget: ComposerDraftTarget | null) =>
      sameTarget(contextRef.current, draftTarget),
    []
  );

  /** The composer's text was sent or thrown away: its draft goes too. */
  const discard = useCallback(() => {
    // A save still waiting would put that text back as the draft.
    saveRef.current?.cancel();
    const context = contextRef.current;
    if (context) clearChatDraft(context.account, context.key);
  }, []);

  /**
   * A send finished after the composer moved to another conversation: the
   * draft of the one it was sent in goes, the composer's text stays.
   */
  const discardFor = useCallback((draftTarget: ComposerDraftTarget | null) => {
    if (!draftTarget) return;
    if (sameTarget(contextRef.current, draftTarget)) {
      saveRef.current?.cancel();
    }
    clearChatDraft(draftTarget.account, draftTarget.key);
  }, []);

  /**
   * Puts the stored draft back into the composer, as after an edit ends: the
   * edited message took the composer, the draft waited in storage.
   */
  const restore = useCallback((): string => {
    const current = editorRef.current;
    const context = contextRef.current;
    if (!usable(current) || !context) return '';
    return putDraftIn(current, context);
  }, [putDraftIn]);

  // Puts text that did not go out ahead of what the composer holds, when it
  // is on that conversation and can be typed in. A typed change: the
  // composer stores it as the draft itself.
  const takeUnsent = useCallback(
    (draftTarget: ComposerDraftTarget, html: string): boolean => {
      const current = editorRef.current;
      if (
        !usable(current) ||
        !current.isEditable ||
        isEditingRef.current ||
        !sameTarget(contextRef.current, draftTarget)
      ) {
        return false;
      }
      if (current.isEmpty) current.commands.setContent(html, true);
      else current.commands.insertContentAt(0, html);
      return true;
    },
    []
  );

  useEffect(() => {
    const onUnsentText = (event: Event) => {
      const unsent = (event as CustomEvent<UnsentText>).detail;
      if (unsent.taken) return;
      if (takeUnsent(unsent.target, unsent.html)) {
        unsent.taken = true;
      } else if (sameTarget(contextRef.current, unsent.target)) {
        // The text goes to the stored draft: this composer's last
        // keystrokes are stored first, so they are not lost and do not
        // overwrite it.
        saveRef.current?.flush();
      }
    };
    window.addEventListener(UNSENT_TEXT_EVENT, onUnsentText);
    return () => {
      window.removeEventListener(UNSENT_TEXT_EVENT, onUnsentText);
    };
  }, [takeUnsent]);

  /**
   * Text that did not go out (the rest of a split message) goes back ahead
   * of what its conversation holds now: into a composer that is on that
   * conversation and can be typed in, this one or another (a new DM's first
   * message goes from a view that is gone once the DM opens in its own),
   * otherwise into the stored draft.
   */
  const keepUnsent = useCallback(
    (draftTarget: ComposerDraftTarget | null, html: string) => {
      if (!draftTarget || isEmptyChatHtml(html)) return;
      if (takeUnsent(draftTarget, html)) return;
      const unsent: UnsentText = { target: draftTarget, html, taken: false };
      window.dispatchEvent(
        new CustomEvent<UnsentText>(UNSENT_TEXT_EVENT, { detail: unsent })
      );
      if (unsent.taken) return;
      const saved = getChatDraft(draftTarget.account, draftTarget.key);
      setChatDraft(
        draftTarget.account,
        draftTarget.key,
        html + (isEmptyChatHtml(saved) ? '' : saved)
      );
    },
    [takeUnsent]
  );

  return {
    currentTarget,
    isCurrent,
    discard,
    discardFor,
    restore,
    keepUnsent,
  };
}
