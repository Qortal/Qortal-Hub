import { Editor, getSchema } from '@tiptap/core';
import Mention from '@tiptap/extension-mention';
import StarterKit from '@tiptap/starter-kit';
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { useCallback, useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import '../../i18n/i18n';
import {
  GROUP_MESSAGE_LIMIT_WARNING,
  MAX_SIZE_MESSAGE,
  MAX_SPLIT_MESSAGE_PARTS,
} from '../../constants/constants';
import {
  type ChatDocNode,
  chatDocumentText,
  chatDocumentToHtml,
} from '../../utils/chat/splitLongMessage';
import {
  type ReticulumDiscussionDraft,
  type ReticulumDiscussionFile,
  ReticulumDiscussionDialog,
  mergeReticulumDiscussionDrafts,
  planReticulumDiscussionDrafts,
  planReticulumDiscussionSplit,
  reticulumDiscussionPayloadSize,
} from './ReticulumDiscussionDialog';

// The dialog's composer, reduced to a real headless TipTap editor so the test
// drives the dialog's own size, split and send logic.
const composer = vi.hoisted(() => ({
  editor: null as any,
  props: null as any,
}));

vi.mock('./TipTap', async () => {
  const { useEffect, useRef } = await import('react');
  const { Editor: TiptapEditor } = await import('@tiptap/core');
  const { default: Starter } = await import('@tiptap/starter-kit');
  const { default: MentionNode } = await import('@tiptap/extension-mention');
  const MockTiptap = (props: any) => {
    const { onContentUpdate, setEditorRef } = props;
    composer.props = props;
    const onContentUpdateRef = useRef(onContentUpdate);
    onContentUpdateRef.current = onContentUpdate;
    useEffect(() => {
      const editor = new TiptapEditor({ extensions: [Starter, MentionNode] });
      editor.on('update', () => onContentUpdateRef.current?.(editor));
      composer.editor = editor;
      setEditorRef(editor);
      return () => {
        composer.editor = null;
        editor.destroy();
      };
    }, []);
    return null;
  };
  return { default: MockTiptap };
});
vi.mock('./MessageItem', () => ({ MessageItem: () => null }));
vi.mock('../ReactionPicker', () => ({ ReactionPicker: () => null }));
vi.mock('./ReticulumMessageExpiryButton', () => ({
  ReticulumMessageExpiryButton: () => null,
}));

const schema = getSchema([StarterKit, Mention]);

const text = (value: string): ChatDocNode => ({ type: 'text', text: value });
const paragraph = (...content: ChatDocNode[]): ChatDocNode => ({
  type: 'paragraph',
  content,
});
const mention = (id: string, label: string): ChatDocNode => ({
  type: 'mention',
  attrs: { id, label },
});
const doc = (...content: ChatDocNode[]): Record<string, unknown> => ({
  type: 'doc',
  content,
});
/** `count` paragraphs of about `length` ASCII characters each. */
const longDoc = (count: number, length = 300) =>
  doc(
    ...Array.from({ length: count }, (_, index) =>
      paragraph(
        text(
          `Paragraph ${index + 1}: ${'lorem ipsum dolor '.repeat(length / 18)}`.trim()
        )
      )
    )
  );
const partToHtml = (part: ChatDocNode) => chatDocumentToHtml(part, schema);
const htmlOf = (value: Record<string, unknown>) => {
  const editor = new Editor({
    extensions: [StarterKit, Mention],
    content: value,
  });
  try {
    return editor.getHTML();
  } finally {
    editor.destroy();
  }
};
const visibleText = (node: ChatDocNode) =>
  chatDocumentText(node).replace(/\s+/g, '');
const parentAccepts = (draft: ReticulumDiscussionDraft) =>
  new TextEncoder().encode(JSON.stringify(draft.messageText)).byteLength <=
  MAX_SIZE_MESSAGE;

describe('reticulumDiscussionPayloadSize', () => {
  it('is the old JSON length + 300 for ASCII text', () => {
    const value = longDoc(2);
    expect(reticulumDiscussionPayloadSize(value)).toBe(
      JSON.stringify(value).length + 300
    );
  });

  it('counts UTF-8 bytes once they outgrow that rule', () => {
    // 1,500 three-byte characters: 4,500 bytes of JSON, 1,500 characters.
    const value = doc(paragraph(text('€'.repeat(1500))));
    const bytes = new TextEncoder().encode(JSON.stringify(value)).byteLength;
    expect(bytes).toBeGreaterThan(MAX_SIZE_MESSAGE);
    expect(reticulumDiscussionPayloadSize(value)).toBe(bytes);
  });
});

describe('planReticulumDiscussionDrafts', () => {
  it('keeps a reply within the limit as the one draft it always was', () => {
    const messageText = longDoc(3);
    const htmlContent = '<p>as the editor gave it</p>';
    const plan = planReticulumDiscussionDrafts({
      expiryDurationMs: 60_000,
      htmlContent,
      messageText,
      partToHtml,
    });
    expect(plan.drafts).toHaveLength(1);
    expect(plan.drafts[0].messageText).toBe(messageText);
    expect(plan.drafts[0].htmlContent).toBe(htmlContent);
    expect(plan.drafts[0].expiryDurationMs).toBe(60_000);
  });

  it('splits a long reply into ordered drafts the parent accepts', () => {
    const messageText = longDoc(30);
    const plan = planReticulumDiscussionDrafts({
      expiryDurationMs: 60_000,
      htmlContent: htmlOf(messageText),
      messageText,
      partToHtml,
    });
    expect(plan.error).toBeUndefined();
    expect(plan.drafts.length).toBeGreaterThan(1);
    for (const draft of plan.drafts) {
      expect(parentAccepts(draft)).toBe(true);
      expect(reticulumDiscussionPayloadSize(draft.messageText)).toBeLessThan(
        MAX_SIZE_MESSAGE + 1
      );
      expect(draft.htmlContent).toBe(htmlOf(draft.messageText));
      expect(draft.expiryDurationMs).toBe(60_000);
    }
    expect(
      plan.drafts.map((draft) => visibleText(draft.messageText)).join('')
    ).toBe(visibleText(messageText));
  });

  it('splits a text the parent would refuse by UTF-8 bytes alone', () => {
    const messageText = doc(paragraph(text('€ '.repeat(1500))));
    const plan = planReticulumDiscussionDrafts({
      htmlContent: htmlOf(messageText),
      messageText,
      partToHtml,
    });
    expect(plan.drafts.length).toBeGreaterThan(1);
    expect(plan.drafts.every(parentAccepts)).toBe(true);
  });

  it('refuses a text that needs more than the most parts', () => {
    const messageText = longDoc(MAX_SPLIT_MESSAGE_PARTS * 12, 400);
    expect(
      planReticulumDiscussionDrafts({
        htmlContent: '',
        messageText,
        partToHtml,
      })
    ).toEqual({ error: 'too_many_parts' });
  });

  it('refuses a mention that cannot fit in any part', () => {
    const messageText = doc(
      paragraph(mention('x'.repeat(MAX_SIZE_MESSAGE), 'Someone'))
    );
    expect(
      planReticulumDiscussionDrafts({
        htmlContent: '',
        messageText,
        partToHtml,
      })
    ).toEqual({ error: 'unsplittable' });
  });

  it('plans no split within the limit', () => {
    expect(planReticulumDiscussionSplit(longDoc(3))).toEqual({
      splitParts: null,
      splitError: null,
    });
  });
});

describe('mergeReticulumDiscussionDrafts', () => {
  it('joins the drafts back into one document', () => {
    expect(
      mergeReticulumDiscussionDrafts([
        { htmlContent: '', messageText: doc(paragraph(text('a'))) },
        { htmlContent: '', messageText: doc(paragraph(text('b'))) },
      ])
    ).toEqual(doc(paragraph(text('a')), paragraph(text('b'))));
  });
});

type SentReply = { draft: ReticulumDiscussionDraft; files: string[] };

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Stands in for ChatGroup's sendReticulumDiscussionReply: it sends the drafts
 * in order, the pending files with the first, stops at the one that fails and
 * resolves to how many went.
 */
const ParentHarness = ({
  failAtPart = -1,
  initialFiles = [],
  log,
  onPartStarted,
}: {
  failAtPart?: number;
  initialFiles?: ReticulumDiscussionFile[];
  log: SentReply[];
  onPartStarted?: () => void;
}) => {
  const [files, setFiles] = useState(initialFiles);
  const onSend = useCallback(
    async (drafts: ReticulumDiscussionDraft[]) => {
      let sent = 0;
      for (const draft of drafts) {
        onPartStarted?.();
        await delay(5);
        if (log.length === failAtPart) return sent;
        log.push({
          draft,
          files: sent === 0 ? files.map((file) => file.fileName) : [],
        });
        sent += 1;
        if (sent === 1) setFiles([]);
      }
      return sent;
    },
    [failAtPart, files, log, onPartStarted]
  );
  return (
    <ReticulumDiscussionDialog
      canWrite
      channelId="general"
      compressingGif={false}
      files={files}
      loading={false}
      membersWithNames={[]}
      messages={[]}
      myAddress="QaccountOne"
      onClose={() => undefined}
      onRemoveFile={() => undefined}
      onSelectFiles={() => undefined}
      onSend={onSend}
      onTypingChange={() => undefined}
      open
      preparingFile={false}
      replyCount={0}
      selectedGroup={7}
    />
  );
};

const renderDialog = async (props: Parameters<typeof ParentHarness>[0]) => {
  const view = render(<ParentHarness {...props} />);
  await waitFor(() => expect(composer.editor).not.toBeNull());
  return view;
};

const typeIntoComposer = (value: Record<string, unknown>) => {
  act(() => {
    composer.editor.commands.setContent(value, true);
  });
};

const image: ReticulumDiscussionFile = {
  fileName: 'photo.webp',
  isImage: true,
  mimeType: 'image/webp',
  sizeBytes: 1200,
};

describe('ReticulumDiscussionDialog long replies', () => {
  afterEach(() => {
    composer.editor = null;
    composer.props = null;
  });

  it('sends a reply within the limit as one draft, as before', async () => {
    const log: SentReply[] = [];
    await renderDialog({ initialFiles: [image], log });
    const value = longDoc(3);
    typeIntoComposer(value);
    const expectedHtml = composer.editor.getHTML();
    expect(screen.queryByRole('status')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(composer.editor.isEmpty).toBe(true));

    expect(log).toHaveLength(1);
    expect(log[0].files).toEqual(['photo.webp']);
    expect(log[0].draft.htmlContent).toBe(expectedHtml);
    expect(log[0].draft.messageText).toEqual(value);
    // A single reply never locks the composer.
    expect(composer.editor.isEditable).toBe(true);
  });

  it('sends a long reply as ordered thread replies, files on the first', async () => {
    const log: SentReply[] = [];
    await renderDialog({ initialFiles: [image], log });
    const value = longDoc(30);
    typeIntoComposer(value);
    const expectedParts = planReticulumDiscussionSplit(value).splitParts;
    expect(expectedParts).toBeGreaterThan(1);
    await waitFor(() =>
      expect(screen.getByRole('status')).toHaveTextContent(
        `Long message: it will be sent as ${expectedParts} messages.`
      )
    );

    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(composer.editor.isEmpty).toBe(true), {
      timeout: 5000,
    });

    expect(log).toHaveLength(expectedParts as number);
    expect(log.map((entry) => entry.files)).toEqual([
      ['photo.webp'],
      ...Array.from({ length: log.length - 1 }, () => []),
    ]);
    for (const { draft } of log) {
      expect(parentAccepts(draft)).toBe(true);
      expect(draft.htmlContent).toBe(htmlOf(draft.messageText));
    }
    expect(
      log.map(({ draft }) => visibleText(draft.messageText)).join('')
    ).toBe(visibleText(value));
    expect(screen.queryByRole('status')).toBeNull();
    expect(composer.editor.isEditable).toBe(true);
  });

  it('locks the composer and takes no attachment while a split reply goes out', async () => {
    const log: SentReply[] = [];
    const states: Array<{ editable: boolean; insertFiles: unknown }> = [];
    await renderDialog({
      log,
      onPartStarted: () =>
        states.push({
          editable: composer.editor.isEditable,
          insertFiles: composer.props.insertFiles,
        }),
    });
    expect(typeof composer.props.insertFiles).toBe('function');
    typeIntoComposer(longDoc(30));

    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(composer.editor.isEmpty).toBe(true), {
      timeout: 5000,
    });

    expect(states.length).toBeGreaterThan(1);
    expect(states.every((state) => !state.editable)).toBe(true);
    expect(states.slice(1).every((state) => !state.insertFiles)).toBe(true);
    expect(composer.editor.isEditable).toBe(true);
    expect(typeof composer.props.insertFiles).toBe('function');
  });

  it('keeps only the parts not sent when a later part fails', async () => {
    const log: SentReply[] = [];
    await renderDialog({ failAtPart: 1, log });
    const value = longDoc(30);
    typeIntoComposer(value);
    const totalParts = planReticulumDiscussionSplit(value).splitParts as number;
    expect(totalParts).toBeGreaterThan(2);

    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(composer.editor.isEditable).toBe(true), {
      timeout: 5000,
    });
    await waitFor(() =>
      expect(screen.getByRole('status')).toHaveTextContent(
        `Long message: it will be sent as ${totalParts - 1} messages.`
      )
    );

    expect(log).toHaveLength(1);
    const sentText = visibleText(log[0].draft.messageText);
    const leftText = visibleText(composer.editor.getJSON());
    expect(sentText + leftText).toBe(visibleText(value));
  });

  it('blocks a reply too long even split, with the reason', async () => {
    const log: SentReply[] = [];
    await renderDialog({ log });
    typeIntoComposer(longDoc(MAX_SPLIT_MESSAGE_PARTS * 12, 400));

    fireEvent.click(screen.getByRole('button', { name: 'Send' }));

    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent(
        `This message is too long to send, even split into ${MAX_SPLIT_MESSAGE_PARTS} messages.`
      )
    );
    expect(log).toHaveLength(0);
    expect(composer.editor.isEmpty).toBe(false);
  });

  it('shows the size only once the reply is over GROUP_MESSAGE_LIMIT_WARNING bytes', async () => {
    await renderDialog({ log: [] });
    const docOf = (letters: number) =>
      doc(paragraph(text('a'.repeat(letters))));
    const typeOfSize = (size: number) => {
      typeIntoComposer(
        docOf(1 + size - reticulumDiscussionPayloadSize(docOf(1)))
      );
      expect(reticulumDiscussionPayloadSize(composer.editor.getJSON())).toBe(
        size
      );
    };
    const sizeLine = () => screen.queryByText(/bytes out of a maximum of/);

    typeOfSize(GROUP_MESSAGE_LIMIT_WARNING + 1);
    expect(sizeLine()).toHaveTextContent(
      `Your message size is of ${GROUP_MESSAGE_LIMIT_WARNING + 1} bytes out of a maximum of ${MAX_SIZE_MESSAGE}`
    );

    typeOfSize(GROUP_MESSAGE_LIMIT_WARNING);
    expect(sizeLine()).toBeNull();
  });
});
