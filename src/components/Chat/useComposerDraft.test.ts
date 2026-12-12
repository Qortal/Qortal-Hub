import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Editor } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import {
  directDraftKey,
  getChatDraft,
  groupChannelDraftKey,
  setChatDraft,
} from '../../utils/chatDrafts';
import { useComposerDraft, type ComposerDraftSwitch } from './useComposerDraft';

const ME = 'QaccountOne';
const OTHER = 'QaccountTwo';
const GENERAL = groupChannelDraftKey(12, 'general');
const DEV = groupChannelDraftKey(12, 'ch-dev');

type Props = {
  account: string;
  draftKey: string | null;
  editor: Editor | null;
  isEditing?: boolean;
  readOnly?: boolean;
  carriesOver?: () => boolean;
};

const editors: Editor[] = [];
const newEditor = () => {
  const editor = new Editor({ extensions: [StarterKit], content: '' });
  editors.push(editor);
  return editor;
};

/** Types at the end of the composer, as a keystroke does. */
const type = (editor: Editor, text: string) => {
  act(() => {
    editor.chain().focus('end').insertContent(text).run();
  });
};

function renderDraft(initial: Props) {
  const switches: ComposerDraftSwitch[] = [];
  const restored: string[] = [];
  const hook = renderHook(
    (props: Props) =>
      useComposerDraft({
        ...props,
        isEditing: props.isEditing ?? false,
        onSwitch: (change) => switches.push(change),
        onRestored: (_editor, html) => restored.push(html),
      }),
    { initialProps: initial }
  );
  return { ...hook, switches, restored };
}

describe('useComposerDraft', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    editors.splice(0).forEach((editor) => editor.destroy());
  });

  it('stores what is typed under the conversation it was typed in', () => {
    const editor = newEditor();
    renderDraft({ account: ME, draftKey: DEV, editor });
    type(editor, 'half done');
    act(() => vi.advanceTimersByTime(500));
    expect(getChatDraft(ME, DEV)).toBe('<p>half done</p>');
    expect(getChatDraft(ME, GENERAL)).toBe('');
  });

  it("shows each conversation's own draft when the composer moves", () => {
    setChatDraft(ME, GENERAL, '<p>for general</p>');
    const editor = newEditor();
    const view = renderDraft({ account: ME, draftKey: DEV, editor });
    type(editor, 'for dev');

    view.rerender({ account: ME, draftKey: GENERAL, editor });
    expect(editor.getHTML()).toBe('<p>for general</p>');

    view.rerender({ account: ME, draftKey: DEV, editor });
    expect(editor.getHTML()).toBe('<p>for dev</p>');
    expect(getChatDraft(ME, GENERAL)).toBe('<p>for general</p>');
  });

  it('empties the composer for a conversation without a draft', () => {
    const editor = newEditor();
    const view = renderDraft({ account: ME, draftKey: DEV, editor });
    type(editor, 'not for the next chat');
    view.rerender({ account: ME, draftKey: GENERAL, editor });
    expect(editor.isEmpty).toBe(true);
    expect(view.restored[view.restored.length - 1]).toBe('');
  });

  it('keeps the last keystrokes with the draft they were typed for', () => {
    const editor = newEditor();
    const view = renderDraft({ account: ME, draftKey: DEV, editor });
    type(editor, 'a');
    // Typed within the save throttle, then the composer moves at once.
    type(editor, 'bc');
    view.rerender({ account: ME, draftKey: GENERAL, editor });
    act(() => vi.advanceTimersByTime(1_000));
    expect(getChatDraft(ME, DEV)).toBe('<p>abc</p>');
    expect(getChatDraft(ME, GENERAL)).toBe('');
  });

  it('stores the draft of the conversation left for a new DM at once', () => {
    const editor = newEditor();
    const view = renderDraft({ account: ME, draftKey: DEV, editor });
    type(editor, 'a');
    type(editor, 'b');
    view.rerender({ account: ME, draftKey: null, editor });
    // No timer has run: the conversation left shows its draft right away.
    expect(getChatDraft(ME, DEV)).toBe('<p>ab</p>');
  });

  it('tells the caller which conversation the composer leaves and opens', () => {
    const editor = newEditor();
    const view = renderDraft({ account: ME, draftKey: DEV, editor });
    view.rerender({ account: ME, draftKey: GENERAL, editor });
    expect(view.switches).toEqual([
      {
        from: null,
        to: { account: ME, key: DEV },
        targetChanged: true,
        carriesOver: false,
      },
      {
        from: { account: ME, key: DEV },
        to: { account: ME, key: GENERAL },
        targetChanged: true,
        carriesOver: false,
      },
    ]);
  });

  it('never stores the text of a message being edited', () => {
    setChatDraft(ME, DEV, '<p>my draft</p>');
    const editor = newEditor();
    const view = renderDraft({ account: ME, draftKey: DEV, editor });
    view.rerender({ account: ME, draftKey: DEV, editor, isEditing: true });
    act(() => {
      editor.commands.setContent('<p>an older message</p>');
    });
    type(editor, ' fixed');
    act(() => vi.advanceTimersByTime(1_000));
    expect(getChatDraft(ME, DEV)).toBe('<p>my draft</p>');

    // The edit ends: the draft takes the composer again.
    act(() => {
      view.result.current.restore();
    });
    view.rerender({ account: ME, draftKey: DEV, editor, isEditing: false });
    expect(editor.getHTML()).toBe('<p>my draft</p>');
  });

  it('drops the draft once its text is sent, also a save still waiting', () => {
    const editor = newEditor();
    const view = renderDraft({ account: ME, draftKey: DEV, editor });
    type(editor, 'a');
    type(editor, 'b');
    act(() => {
      view.result.current.discard();
      editor.commands.clearContent();
    });
    act(() => vi.advanceTimersByTime(1_000));
    expect(getChatDraft(ME, DEV)).toBe('');
  });

  it('lets a send that ends after a switch drop only its own draft', () => {
    setChatDraft(ME, GENERAL, '<p>for general</p>');
    const editor = newEditor();
    const view = renderDraft({ account: ME, draftKey: DEV, editor });
    type(editor, 'sent from dev');
    const sentFrom = view.result.current.currentTarget();

    view.rerender({ account: ME, draftKey: GENERAL, editor });
    expect(view.result.current.isCurrent(sentFrom)).toBe(false);
    act(() => {
      view.result.current.discardFor(sentFrom);
    });

    expect(getChatDraft(ME, DEV)).toBe('');
    expect(getChatDraft(ME, GENERAL)).toBe('<p>for general</p>');
    expect(editor.getHTML()).toBe('<p>for general</p>');
  });

  it('brings the draft back once a read-only composer can be written in', () => {
    const editor = newEditor();
    const view = renderDraft({ account: ME, draftKey: DEV, editor });
    type(editor, 'kept');
    act(() => vi.advanceTimersByTime(500));

    // TipTap empties a composer that turns read-only.
    act(() => {
      editor.setEditable(false);
      editor.commands.clearContent();
    });
    view.rerender({ account: ME, draftKey: DEV, editor, readOnly: true });
    // Turning editable again reports an update for the emptied composer.
    act(() => {
      editor.setEditable(true);
    });
    act(() => vi.advanceTimersByTime(1_000));
    expect(getChatDraft(ME, DEV)).toBe('<p>kept</p>');

    view.rerender({ account: ME, draftKey: DEV, editor, readOnly: false });
    expect(editor.getHTML()).toBe('<p>kept</p>');
  });

  it('keeps nothing for a new DM and empties its composer', () => {
    const peer = directDraftKey('QpeerOne');
    const editor = newEditor();
    const view = renderDraft({ account: ME, draftKey: peer, editor });
    type(editor, 'for the peer');

    view.rerender({ account: ME, draftKey: null, editor });
    expect(editor.isEmpty).toBe(true);
    type(editor, 'to someone new');
    act(() => vi.advanceTimersByTime(1_000));

    view.rerender({ account: ME, draftKey: peer, editor });
    expect(editor.getHTML()).toBe('<p>for the peer</p>');
  });

  it("keeps each account's drafts apart", () => {
    const editor = newEditor();
    const view = renderDraft({ account: ME, draftKey: DEV, editor });
    type(editor, 'mine');
    view.rerender({ account: OTHER, draftKey: DEV, editor });
    expect(editor.isEmpty).toBe(true);
    type(editor, 'theirs');
    act(() => vi.advanceTimersByTime(1_000));
    expect(getChatDraft(ME, DEV)).toBe('<p>mine</p>');
    expect(getChatDraft(OTHER, DEV)).toBe('<p>theirs</p>');
  });

  it('puts the draft into a new editor for the same conversation', () => {
    const first = newEditor();
    const view = renderDraft({ account: ME, draftKey: DEV, editor: first });
    type(first, 'still here');
    const second = newEditor();
    view.rerender({ account: ME, draftKey: DEV, editor: second });
    expect(second.getHTML()).toBe('<p>still here</p>');
    expect(view.switches[view.switches.length - 1]).toEqual({
      from: { account: ME, key: DEV },
      to: { account: ME, key: DEV },
      targetChanged: false,
      carriesOver: false,
    });
  });

  it('waits for the editor before putting a draft in', () => {
    setChatDraft(ME, DEV, '<p>waiting</p>');
    const view = renderDraft({ account: ME, draftKey: DEV, editor: null });
    const editor = newEditor();
    view.rerender({ account: ME, draftKey: DEV, editor });
    expect(editor.getHTML()).toBe('<p>waiting</p>');
    expect(view.switches).toHaveLength(1);
  });

  it('stores the last keystrokes when Hub closes or reloads', () => {
    const editor = newEditor();
    renderDraft({ account: ME, draftKey: DEV, editor });
    type(editor, 'a');
    type(editor, 'b');
    expect(getChatDraft(ME, DEV)).toBe('<p>a</p>');
    act(() => {
      window.dispatchEvent(new Event('pagehide'));
    });
    expect(getChatDraft(ME, DEV)).toBe('<p>ab</p>');
    type(editor, 'c');
    act(() => {
      window.dispatchEvent(new Event('beforeunload'));
    });
    expect(getChatDraft(ME, DEV)).toBe('<p>abc</p>');
  });

  it('puts text that did not go out back ahead of what is typed since', () => {
    const editor = newEditor();
    const view = renderDraft({ account: ME, draftKey: DEV, editor });
    type(editor, 'typed since');
    act(() => {
      view.result.current.keepUnsent(
        { account: ME, key: DEV },
        '<p>not sent</p>'
      );
    });
    expect(editor.getHTML()).toBe('<p>not sent</p><p>typed since</p>');
    act(() => vi.advanceTimersByTime(500));
    expect(getChatDraft(ME, DEV)).toBe('<p>not sent</p><p>typed since</p>');
  });

  it('puts text that did not go out into an empty composer', () => {
    const editor = newEditor();
    const view = renderDraft({ account: ME, draftKey: DEV, editor });
    act(() => {
      view.result.current.keepUnsent(
        { account: ME, key: DEV },
        '<p>not sent</p>'
      );
    });
    expect(editor.getHTML()).toBe('<p>not sent</p>');
    act(() => vi.advanceTimersByTime(500));
    expect(getChatDraft(ME, DEV)).toBe('<p>not sent</p>');
  });

  it("keeps text that did not go out in its conversation's draft", () => {
    setChatDraft(ME, DEV, '<p>dev draft</p>');
    const editor = newEditor();
    const view = renderDraft({ account: ME, draftKey: GENERAL, editor });
    type(editor, 'for general');
    act(() => {
      view.result.current.keepUnsent(
        { account: ME, key: DEV },
        '<p>not sent</p>'
      );
    });
    expect(editor.getHTML()).toBe('<p>for general</p>');
    expect(getChatDraft(ME, DEV)).toBe('<p>not sent</p><p>dev draft</p>');
  });

  it('keeps text that did not go out in the draft while editing', () => {
    setChatDraft(ME, DEV, '<p>my draft</p>');
    const editor = newEditor();
    const view = renderDraft({ account: ME, draftKey: DEV, editor });
    view.rerender({ account: ME, draftKey: DEV, editor, isEditing: true });
    act(() => {
      editor.commands.setContent('<p>an older message</p>');
    });
    act(() => {
      view.result.current.keepUnsent(
        { account: ME, key: DEV },
        '<p>not sent</p>'
      );
    });
    expect(editor.getHTML()).toBe('<p>an older message</p>');
    expect(getChatDraft(ME, DEV)).toBe('<p>not sent</p><p>my draft</p>');
  });

  it('puts text that did not go out into another composer that has its conversation open', () => {
    // The composer the text was sent from is gone (a new DM, shown in a view
    // of its own once its first message went); its conversation is open in
    // another composer.
    const sentFrom = renderDraft({
      account: ME,
      draftKey: null,
      editor: newEditor(),
    });
    const editor = newEditor();
    renderDraft({ account: ME, draftKey: DEV, editor });
    type(editor, 'typed since');
    act(() => {
      sentFrom.result.current.keepUnsent(
        { account: ME, key: DEV },
        '<p>not sent</p>'
      );
    });
    expect(editor.getHTML()).toBe('<p>not sent</p><p>typed since</p>');
    type(editor, '!');
    act(() => vi.advanceTimersByTime(500));
    expect(getChatDraft(ME, DEV)).toBe('<p>not sent</p><p>typed since!</p>');
  });

  it("keeps text that did not go out in the draft of another account's open composer", () => {
    const sentFrom = renderDraft({
      account: ME,
      draftKey: null,
      editor: newEditor(),
    });
    const editor = newEditor();
    renderDraft({ account: OTHER, draftKey: DEV, editor });
    act(() => {
      sentFrom.result.current.keepUnsent(
        { account: ME, key: DEV },
        '<p>not sent</p>'
      );
    });
    expect(editor.isEmpty).toBe(true);
    expect(getChatDraft(ME, DEV)).toBe('<p>not sent</p>');
    expect(getChatDraft(OTHER, DEV)).toBe('');
  });

  describe('when the conversation left is gone', () => {
    const gone = () => true;

    it('moves the text typed there to the conversation that took its place', () => {
      const editor = newEditor();
      const view = renderDraft({
        account: ME,
        draftKey: DEV,
        editor,
        carriesOver: gone,
      });
      type(editor, 'typed');
      view.rerender({
        account: ME,
        draftKey: GENERAL,
        editor,
        carriesOver: gone,
      });
      expect(editor.getHTML()).toBe('<p>typed</p>');
      expect(getChatDraft(ME, GENERAL)).toBe('<p>typed</p>');
      expect(getChatDraft(ME, DEV)).toBe('');
      expect(view.switches[view.switches.length - 1].carriesOver).toBe(true);
    });

    it('puts it after the draft the other conversation has', () => {
      setChatDraft(ME, GENERAL, '<p>waiting</p>');
      const editor = newEditor();
      const view = renderDraft({
        account: ME,
        draftKey: DEV,
        editor,
        carriesOver: gone,
      });
      type(editor, 'typed');
      view.rerender({
        account: ME,
        draftKey: GENERAL,
        editor,
        carriesOver: gone,
      });
      expect(editor.getHTML()).toBe('<p>waiting</p><p>typed</p>');
      expect(getChatDraft(ME, DEV)).toBe('');
    });

    it('moves a draft that was only shown as well', () => {
      setChatDraft(ME, DEV, '<p>stored</p>');
      const editor = newEditor();
      const view = renderDraft({
        account: ME,
        draftKey: DEV,
        editor,
        carriesOver: gone,
      });
      view.rerender({
        account: ME,
        draftKey: GENERAL,
        editor,
        carriesOver: gone,
      });
      expect(editor.getHTML()).toBe('<p>stored</p>');
      expect(getChatDraft(ME, GENERAL)).toBe('<p>stored</p>');
      expect(getChatDraft(ME, DEV)).toBe('');
    });

    it('moves the stored draft of a read-only conversation', () => {
      setChatDraft(ME, DEV, '<p>kept</p>');
      const editor = newEditor();
      const view = renderDraft({
        account: ME,
        draftKey: DEV,
        editor,
        readOnly: true,
        carriesOver: gone,
      });
      view.rerender({
        account: ME,
        draftKey: GENERAL,
        editor,
        carriesOver: gone,
      });
      expect(editor.getHTML()).toBe('<p>kept</p>');
      expect(getChatDraft(ME, DEV)).toBe('');
    });

    it('moves the stored draft when the editor was emptied before the switch', () => {
      const editor = newEditor();
      const view = renderDraft({
        account: ME,
        draftKey: DEV,
        editor,
        carriesOver: gone,
      });
      type(editor, 'abc');
      // As TipTap empties a composer that turns read-only: no update.
      act(() => {
        editor.commands.clearContent(false);
      });
      view.rerender({
        account: ME,
        draftKey: GENERAL,
        editor,
        carriesOver: gone,
      });
      expect(getChatDraft(ME, GENERAL)).toBe('<p>abc</p>');
      expect(getChatDraft(ME, DEV)).toBe('');
    });

    it('moves the stored draft, not a message being edited', () => {
      const editor = newEditor();
      const view = renderDraft({
        account: ME,
        draftKey: DEV,
        editor,
        carriesOver: gone,
      });
      type(editor, 'my draft');
      view.rerender({
        account: ME,
        draftKey: DEV,
        editor,
        isEditing: true,
        carriesOver: gone,
      });
      act(() => {
        editor.commands.setContent('<p>an older message</p>');
      });
      view.rerender({
        account: ME,
        draftKey: GENERAL,
        editor,
        isEditing: true,
        carriesOver: gone,
      });
      expect(getChatDraft(ME, GENERAL)).toBe('<p>my draft</p>');
      expect(getChatDraft(ME, DEV)).toBe('');
    });

    it('moves nothing when the conversation left is still there', () => {
      const editor = newEditor();
      const view = renderDraft({ account: ME, draftKey: DEV, editor });
      type(editor, 'for dev');
      view.rerender({ account: ME, draftKey: GENERAL, editor });
      expect(editor.isEmpty).toBe(true);
      expect(getChatDraft(ME, DEV)).toBe('<p>for dev</p>');
    });
  });

  it('stores the last keystrokes when the composer goes away', () => {
    const editor = newEditor();
    const view = renderDraft({ account: ME, draftKey: DEV, editor });
    type(editor, 'a');
    type(editor, 'b');
    view.unmount();
    expect(getChatDraft(ME, DEV)).toBe('<p>ab</p>');
  });
});
