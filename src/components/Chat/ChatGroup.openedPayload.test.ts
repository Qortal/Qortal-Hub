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
import { parseE2eEnvelope } from '../../../electron/src/reticulum-e2e';
import { groupEnvelopeScopeOf } from './groupE2eScope';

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

/** ChatGroup's own rule for who sees what only admins read. */
const seesAdminsOnly = (isAdmin: boolean, noLongerMember: boolean) =>
  runInNewContext(
    ts.transpileModule(
      `(${declarationOf('reticulumSeesAdminsOnly').initializer!.getText(source)})`,
      { compilerOptions: { target: ts.ScriptTarget.ES2020 } }
    ).outputText,
    {
      isReticulumChannelAdmin: isAdmin,
      reticulumNoLongerMember: noLongerMember,
    }
  ) as boolean;

const converter = ({
  groupEncrypts = true,
  isAdmin = false,
  accessReady = true,
  noLongerMember = false,
}: {
  groupEncrypts?: boolean;
  isAdmin?: boolean;
  accessReady?: boolean;
  noLongerMember?: boolean;
} = {}) => {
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
      groupE2eEncryptsRef: { current: groupEncrypts },
      groupEnvelopeScopeOf,
      isPrivate: true,
      reticulumSeesAdminsOnly: seesAdminsOnly(isAdmin, noLongerMember),
      reticulumNoLongerMember: noLongerMember,
      reticulumChannelAccessReady: accessReady,
      isReticulumHiddenAuthor: () => false,
      mergeReticulumPayloadWithVerifiedEnvelope,
      myAddress: 'Qreader',
      myName: 'Reader',
      normalizeReticulumChannelName: (value: string) =>
        String(value || '')
          .trim()
          .toLowerCase(),
      normalizeReticulumChatHtmlContent,
      parseE2eEnvelope,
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

  it('marks a plain message as not encrypted in a group that encrypts', async () => {
    const { convert } = converter();
    const item = await convert(groupEvent());
    expect(item).toMatchObject({
      text: '<p>plain text</p>',
      reticulumPayloadState: 'plain',
      payloadState: 'plain',
      e2eScope: null,
      isNotEncrypted: true,
    });
    // A group that doesn't encrypt (yet): plain is all there is, no mark.
    const quiet = await converter({ groupEncrypts: false }).convert(
      groupEvent()
    );
    expect(quiet).toMatchObject({ isNotEncrypted: false });
  });

  it("carries the envelope's scope and the payload state on each item", async () => {
    const { convert } = converter({ isAdmin: true });
    const adminsOnly = SEALED.replace('"s":"g"', '"s":"a"');
    const opened = await convert(
      groupEvent({
        encryptedPayload: adminsOnly,
        payloadState: 'opened',
        openedPayload: JSON.stringify({
          messageText: '<p>admins</p>',
          // A payload can't make itself look admins only or plain.
          e2eScope: 'g',
          payloadState: 'plain',
        }),
      })
    );
    expect(opened).toMatchObject({
      e2eScope: 'a',
      payloadState: 'opened',
      isNotEncrypted: false,
    });
    const waiting = await convert(
      groupEvent({ encryptedPayload: adminsOnly, payloadState: 'waiting_key' })
    );
    expect(waiting).toMatchObject({
      e2eScope: 'a',
      payloadState: 'waiting_key',
    });
    const forged = await convert(
      groupEvent({
        encryptedPayload: JSON.stringify({
          messageText: 'plain',
          e2eScope: 'a',
        }),
      })
    );
    expect(forged).toMatchObject({ e2eScope: null, payloadState: 'plain' });
  });

  it("keeps admins-only messages out of a non-admin's chat", async () => {
    const { convert } = converter({ isAdmin: false });
    const adminsOnly = SEALED.replace('"s":"g"', '"s":"a"');
    for (const payloadState of ['opened', 'waiting_key']) {
      expect(
        await convert(
          groupEvent({
            encryptedPayload: adminsOnly,
            payloadState,
            openedPayload:
              payloadState === 'opened' ? '{"messageText":"x"}' : undefined,
          })
        )
      ).toBeNull();
    }
    // Before the admin status is known nothing is dropped: an admin's own
    // would not come back (a converted event isn't converted again).
    expect(
      await converter({ isAdmin: false, accessReady: false }).convert(
        groupEvent({
          encryptedPayload: adminsOnly,
          payloadState: 'waiting_key',
        })
      )
    ).toMatchObject({ e2eScope: 'a' });
    // The group key's messages still show.
    expect(
      await convert(
        groupEvent({ encryptedPayload: SEALED, payloadState: 'waiting_key' })
      )
    ).toMatchObject({ e2eScope: 'g' });
  });

  it('keeps them out once the account was removed from the group, whatever the admin list still says', async () => {
    const adminsOnly = SEALED.replace('"s":"g"', '"s":"a"');
    for (const accessReady of [true, false]) {
      const { convert } = converter({
        isAdmin: true,
        accessReady,
        noLongerMember: true,
      });
      expect(
        await convert(
          groupEvent({
            encryptedPayload: adminsOnly,
            payloadState: 'opened',
            openedPayload: '{"messageText":"x"}',
          })
        )
      ).toBeNull();
      expect(
        await convert(
          groupEvent({ encryptedPayload: SEALED, payloadState: 'waiting_key' })
        )
      ).toMatchObject({ e2eScope: 'g' });
    }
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
