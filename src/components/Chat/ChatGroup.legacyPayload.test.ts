/**
 * Older private-group payloads (the `encryptSingle` format from before
 * 5673f3ca) in ChatGroup: main opens them, and the renderer reads them like
 * envelopes (reticulumOpenedPayload.ts), so ChatGroup's fallback for text that
 * isn't JSON never shows one as its raw base64. Other text that isn't JSON
 * still shows, as before.
 */
import ts from 'typescript';
import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import componentSource from './ChatGroup.tsx?raw';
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
      // The conversion reads the group's sending state and the envelope's
      // scope; an older payload is no envelope, so neither changes it.
      groupE2eEncryptsRef: { current: true },
      groupEnvelopeScopeOf,
      isPrivate: true,
      reticulumSeesAdminsOnly: false,
      reticulumNoLongerMember: false,
      reticulumChannelAccessReady: true,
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

/** An older private-group payload: key number 3, type 002, nonce and box. */
const LEGACY = btoa(
  '0000000003002' +
    String.fromCharCode(...Array.from({ length: 60 }, (_, i) => (i * 37) % 256))
);

const shown = (item: Record<string, unknown> | null) =>
  item === null
    ? ''
    : JSON.stringify([
        item.text,
        item.message,
        item.messageText,
        item.decryptedData,
      ]);

describe('ChatGroup and older private-group payloads', () => {
  it('never shows an older payload as its raw base64', async () => {
    const { convert } = converter();
    const opened = await convert(
      groupEvent({
        encryptedPayload: LEGACY,
        payloadState: 'opened',
        openedPayload: JSON.stringify({
          message: '<p>older text</p>',
          version: 3,
        }),
      })
    );
    expect(opened).toMatchObject({
      text: '<p>older text</p>',
      reticulumPayloadState: 'opened',
      isNotEncrypted: false,
    });
    for (const payloadState of ['waiting_key', 'unreadable', 'plain']) {
      const item = await convert(
        groupEvent({ encryptedPayload: LEGACY, payloadState })
      );
      expect(shown(item)).not.toContain(LEGACY);
      if (payloadState !== 'plain') {
        expect(item).toMatchObject({ reticulumPayloadPending: payloadState });
      }
    }
  });

  it('still shows other text that is not JSON', async () => {
    const { convert } = converter();
    for (const payloadState of ['plain', undefined]) {
      const item = await convert(
        groupEvent({ encryptedPayload: 'hello there', payloadState })
      );
      expect(item).toMatchObject({ text: 'hello there' });
    }
  });
});
