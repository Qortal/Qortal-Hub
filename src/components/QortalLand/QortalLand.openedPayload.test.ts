import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import componentSource from './QortalLand.tsx?raw';
import { reticulumGroupPayloadText } from '../../utils/reticulumOpenedPayload';

// The Q-Land chat reader, lifted out of QortalLand.tsx as
// ChatGroup.blockIsolation.test.ts does with ChatGroup's callbacks.
const source = ts.createSourceFile(
  'QortalLand.tsx',
  componentSource,
  ts.ScriptTarget.Latest,
  true,
  ts.ScriptKind.TSX
);

const parser = () => {
  const found: ts.VariableDeclaration[] = [];
  const visit = (node: ts.Node) => {
    if (
      ts.isVariableDeclaration(node) &&
      node.name.getText(source) === 'parseQortalLandChatEvent'
    ) {
      found.push(node);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  expect(found).toHaveLength(1);
  return runInNewContext(
    ts.transpileModule(`(${found[0].initializer!.getText(source)})`, {
      compilerOptions: { target: ts.ScriptTarget.ES2020 },
    }).outputText,
    { isLandSocialActionType: () => false, reticulumGroupPayloadText }
  );
};

const SEALED =
  '{"e2e":1,"s":"g","kn":1,"kf":"0123456789abcdef","n":"AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA","c":"AAAAAAAAAAAAAAAAAAAAAA=="}';

const landEvent = (overrides: Record<string, unknown>) => ({
  eventId: 'land-1',
  authorAddress: 'Qauthor',
  timestamp: 100,
  encryptedPayload: SEALED,
  ...overrides,
});

describe('Q-Land chat and end-to-end envelopes', () => {
  it('reads a Q-Land message main opened, and none waiting for its key', () => {
    expect(parser()(landEvent({ payloadState: 'waiting_key' }), '')).toBeNull();
    const message = parser()(
      landEvent({
        payloadState: 'opened',
        openedPayload: JSON.stringify({
          qortalLand: true,
          messageText: 'hello from the plaza',
          sessionId: 'session-1',
          landSequence: 3,
        }),
      }),
      ''
    );
    expect(message).toMatchObject({
      messageId: 'land-1',
      text: 'hello from the plaza',
      sessionId: 'session-1',
      sequence: 3,
    });
  });
});
