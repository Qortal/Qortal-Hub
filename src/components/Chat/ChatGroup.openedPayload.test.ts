import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import componentSource from './ChatGroup.tsx?raw';
import directSource from './ChatDirect.tsx?raw';
import { normalizeReticulumChatHtmlContent } from './reticulumMessageHtml';
import { mergeReticulumPayloadWithVerifiedEnvelope } from '../../utils/reticulumEventEnvelope';
import {
  reticulumGroupPayloadText,
  reticulumPayloadState,
} from '../../utils/reticulumOpenedPayload';

// ChatGroup's own conversion callback, lifted out of the component as
// ChatGroup.blockIsolation.test.ts does, so the test runs the code that ships
// without mounting the component's transports, editors and providers.
const source = ts.createSourceFile(
  'ChatGroup.tsx',
  componentSource,
  ts.ScriptTarget.Latest,
  true,
  ts.ScriptKind.TSX
);

const declarationOf = (name: string, file: ts.SourceFile = source) => {
  const found: ts.VariableDeclaration[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node) && node.name.getText(file) === name) {
      found.push(node);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  expect(found).toHaveLength(1);
  return found[0];
};

/** A useCallback's function, evaluated with `scope` as its closure. */
const callbackOf = (
  name: string,
  scope: Record<string, unknown>,
  file: ts.SourceFile = source
) => {
  const initializer = declarationOf(name, file)
    .initializer as ts.CallExpression;
  return runInNewContext(
    ts.transpileModule(`(${initializer.arguments[0].getText(file)})`, {
      compilerOptions: { target: ts.ScriptTarget.ES2020 },
    }).outputText,
    scope
  );
};

const SEALED =
  '{"e2e":1,"s":"g","kn":1,"kf":"0123456789abcdef","n":"AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA","c":"AAAAAAAAAAAAAAAAAAAAAA=="}';

const converter = () => {
  const applyChannelMetadata = vi.fn(async () => ({ success: true }));
  const refreshReticulumChannels = vi.fn(async () => true);
  const initializer = declarationOf('convertReticulumEventToChatItem')
    .initializer as ts.CallExpression;
  const convert = runInNewContext(
    ts.transpileModule(`(${initializer.arguments[0].getText(source)})`, {
      compilerOptions: { target: ts.ScriptTarget.ES2020 },
    }).outputText,
    {
      appliedReticulumChannelMetadataEventIdsRef: { current: new Set() },
      DEFAULT_RETICULUM_CHANNEL_ID: 'general',
      isPrivate: true,
      isReticulumChannelAdmin: false,
      isReticulumHiddenAuthor: () => false,
      mergeReticulumPayloadWithVerifiedEnvelope,
      myAddress: 'Qreader',
      myName: 'Reader',
      normalizeReticulumChannelName: (value: string) =>
        String(value || '')
          .trim()
          .toLowerCase(),
      normalizeReticulumChatHtmlContent,
      refreshReticulumChannels,
      reticulumAllChannelsForSelectedGroup: [],
      RETICULUM_CHANNEL_READ_MODE_ADMINS: 'admins',
      reticulumChatEnabled: true,
      reticulumGroupPayloadText,
      reticulumMemberNameByAddress: new Map(),
      reticulumPayloadState,
      secretKeyRef: { current: null },
      selectedGroup: 42,
      selectedReticulumChannelId: 'general',
      window: { reticulumChat: { applyChannelMetadata } },
    }
  );
  return { convert, applyChannelMetadata, refreshReticulumChannels };
};

const groupEvent = (overrides: Record<string, unknown> = {}) => ({
  eventId: 'event-1',
  groupId: 42,
  channelId: 'general',
  authorAddress: 'Qauthor',
  timestamp: 100,
  eventType: 'message',
  encryptedPayload: JSON.stringify({ messageText: '<p>plain text</p>' }),
  payloadState: 'plain',
  ...overrides,
});

describe('ChatGroup reading end-to-end envelopes', () => {
  it('shows the text main opened, marked as encrypted', async () => {
    const { convert } = converter();
    const item = await convert(
      groupEvent({
        encryptedPayload: SEALED,
        payloadState: 'opened',
        openedPayload: JSON.stringify({ messageText: '<p>opened text</p>' }),
      })
    );
    expect(item).toMatchObject({
      text: '<p>opened text</p>',
      reticulumPayloadState: 'opened',
      isNotEncrypted: false,
    });
    expect(item.reticulumPayloadPending).toBeUndefined();
  });

  it('shows an envelope that is not open as waiting, never as its raw text', async () => {
    const { convert } = converter();
    for (const payloadState of ['waiting_key', 'unreadable']) {
      const item = await convert(
        groupEvent({ encryptedPayload: SEALED, payloadState })
      );
      expect(item).toMatchObject({
        signature: 'event-1',
        text: '',
        messageText: '',
        reticulumPayloadPending: payloadState,
        reticulumPayloadState: payloadState,
        isNotEncrypted: false,
      });
      expect(JSON.stringify(item.decryptedData)).toBe('{}');
    }
  });

  it('marks a plain message as not encrypted', async () => {
    const { convert } = converter();
    const item = await convert(groupEvent());
    expect(item).toMatchObject({
      text: '<p>plain text</p>',
      reticulumPayloadState: 'plain',
      isNotEncrypted: true,
    });
  });

  it('applies a delete without its key, and waits with edits and reactions', async () => {
    const { convert } = converter();
    const deleted = await convert(
      groupEvent({
        eventId: 'delete-1',
        eventType: 'delete',
        targetEventId: 'event-0',
        encryptedPayload: SEALED,
        payloadState: 'waiting_key',
      })
    );
    expect(deleted).toMatchObject({
      eventType: 'delete',
      chatReference: 'event-0',
    });
    for (const eventType of ['edit', 'reaction_add', 'reaction_remove']) {
      expect(
        await convert(
          groupEvent({
            eventType,
            targetEventId: 'event-0',
            encryptedPayload: SEALED,
            payloadState: 'waiting_key',
          })
        )
      ).toBeNull();
    }
  });

  it('lets main read channel settings from its own copy of the event', async () => {
    const { convert, applyChannelMetadata, refreshReticulumChannels } =
      converter();
    await convert(
      groupEvent({
        eventId: 'channel-sealed',
        eventType: 'channel_update',
        encryptedPayload: SEALED,
        payloadState: 'waiting_key',
      })
    );
    expect(applyChannelMetadata).not.toHaveBeenCalled();

    expect(
      await convert(
        groupEvent({
          eventId: 'channel-plain',
          eventType: 'channel_update',
          encryptedPayload: JSON.stringify({ channelId: 'news', name: 'News' }),
        })
      )
    ).toBeNull();
    expect(applyChannelMetadata).toHaveBeenCalledTimes(1);
    expect(applyChannelMetadata.mock.calls[0]).toEqual(['channel-plain']);
    expect(refreshReticulumChannels).toHaveBeenCalledTimes(1);
  });

  it('never opens the editor on a message whose text is not open here', () => {
    const direct = ts.createSourceFile(
      'ChatDirect.tsx',
      directSource,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TSX
    );
    const chain = {
      chain: () => chain,
      focus: () => chain,
      setContent: () => chain,
      run: () => true,
    };
    const pending = {
      signature: 'event-1',
      sender: 'Qreader',
      text: '',
      reticulumPayloadPending: 'waiting_key',
    };
    for (const file of [source, direct]) {
      const setOnEditMessage = vi.fn();
      const onEdit = callbackOf(
        'onEdit',
        {
          editorRef: { current: chain },
          normalizeEditContent: (value: unknown) => value,
          normalizeReticulumChatHtmlContent: (value: unknown) => value,
          setOnEditMessage,
          setReplyMessage: vi.fn(),
          // The draft's picked files step aside for an edit.
          draftAttachmentsHeldForEditRef: { current: null },
          draftFilesHeldForEditRef: { current: null },
          pendingReticulumFilesRef: { current: [] },
          chatImagesToSaveRef: { current: [] },
          setPendingReticulumFiles: vi.fn(),
          setChatImagesToSave: vi.fn(),
        },
        file
      );
      onEdit(pending);
      expect(setOnEditMessage).not.toHaveBeenCalled();
      onEdit({ ...pending, reticulumPayloadPending: undefined, text: 'x' });
      expect(setOnEditMessage).toHaveBeenCalledTimes(1);
    }

    // The up-arrow shortcut edits the latest own message it can open.
    const latest = callbackOf('getLatestOwnEditableMessage', {
      chatReferences: {},
      DEFAULT_RETICULUM_CHANNEL_ID: 'general',
      messages: [
        { signature: 'older', sender: 'Qreader', timestamp: 1 },
        { ...pending, signature: 'newer', timestamp: 2 },
      ],
      myAddress: 'Qreader',
      normalizeReticulumChannelName: (value: string) => value,
      reticulumChatEnabled: false,
      selectedReticulumChannelId: 'general',
    });
    expect(latest()?.signature).toBe('older');
  });
});
