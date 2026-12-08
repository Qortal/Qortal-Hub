import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { afterEach, describe, expect, it } from 'vitest';
import componentSource from './QortalLand.tsx?raw';
import {
  isE2eEnvelope,
  keyFingerprint,
} from '../../../electron/src/reticulum-e2e';
import { dropGroupSendingKeys } from '../../lib/reticulum/e2eGroupKeys';
import type { GroupSendDecision } from '../Chat/groupE2eSendPolicy';
import {
  isQortalLandSendError,
  publishQortalLandEvent,
  waitForGroupKeyDecision,
} from './qortalLandChatPublish';
import { setGroupSendingKey } from '../../lib/reticulum/e2eGroupKeys';

// QortalLand.tsx's own send callbacks, lifted out of the source as
// ChatGroup.blockIsolation.test.ts does with ChatGroup's: they must hand the
// group's send decision to the publisher, and wait for an awaited key.

const source = ts.createSourceFile(
  'QortalLand.tsx',
  componentSource,
  ts.ScriptTarget.Latest,
  true,
  ts.ScriptKind.TSX
);

function callbackSource(name: string): string {
  const found: ts.VariableDeclaration[] = [];
  const visit = (node: ts.Node) => {
    if (
      ts.isVariableDeclaration(node) &&
      node.name.getText(source) === name &&
      node.initializer &&
      ts.isCallExpression(node.initializer)
    ) {
      found.push(node);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  expect(found).toHaveLength(1);
  const call = found[0].initializer as ts.CallExpression;
  return ts.transpileModule(`(${call.arguments[0].getText(source)})`, {
    compilerOptions: { target: ts.ScriptTarget.ES2020 },
  }).outputText;
}

const ME = 'QmeDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDD';
const GROUP = 1227;

function sendingKey(keyNumber: number) {
  const key = new Uint8Array(32).fill(keyNumber + 2);
  key[0] = 1;
  return { keyNumber, fingerprint: keyFingerprint(key), key };
}

function fakeWindow() {
  const published: Array<Record<string, unknown>> = [];
  return {
    published,
    window: {
      reticulumChat: {
        reserveAuthorSequence: async () => ({
          authorStreamId: 'd'.repeat(32),
          authorSeq: 3,
        }),
        releaseAuthorSequence: async () => true,
        publishEvent: async (event: Record<string, unknown>) => {
          published.push(event);
          return { success: true };
        },
      },
      sendMessage: async () => ({
        authorAddress: ME,
        authorPublicKey: 'pub',
        signature: 'sig',
      }),
    },
  };
}

function publisher(
  decide: () => GroupSendDecision,
  win: ReturnType<typeof fakeWindow>['window']
) {
  return runInNewContext(callbackSource('publishLandEventPayload'), {
    window: win,
    publishQortalLandEvent,
    sha256Hex: async (value: string) => `h${value.length}`,
    createLandChatMessageId: () => '0f6a2c8e-1111-4c2d-8e3b-5a4f3e2d1c0b',
    Date,
    groupId: GROUP,
    myAddress: ME,
    sessionId: 's1',
    decideLandSend: decide,
  });
}

afterEach(() => {
  dropGroupSendingKeys();
});

describe('Q-Land chat sends with the group decision', () => {
  it('seals when the group encrypts', async () => {
    const { window, published } = fakeWindow();
    const publish = publisher(
      () => ({ mode: 'seal', scope: 'g', key: sendingKey(2) }),
      window
    );
    await publish({ qortalLandType: 'chat', messageText: 'hello' });
    expect(published).toHaveLength(1);
    expect(isE2eEnvelope(published[0].encryptedPayload)).toBe(true);
  });

  it('waits for an awaited group key, then seals with it', async () => {
    const { window, published } = fakeWindow();
    let held = false;
    // Every key copy handed out, the one the wait resolves with included.
    const copies: Uint8Array[] = [];
    const decide = (): GroupSendDecision => {
      if (!held)
        return {
          mode: 'wait',
          reason: 'awaiting_key',
          until: Date.now() + 60_000,
        };
      const key = sendingKey(5);
      copies.push(key.key);
      return { mode: 'seal', scope: 'g', key };
    };
    const reasons: Array<string | null> = [];
    const publishLandEventPayload = publisher(decide, window);
    const withWait = runInNewContext(
      callbackSource('publishLandEventWithKeyWait'),
      {
        landSendRunRef: { current: 0 },
        publishLandEventPayload,
        isQortalLandSendError,
        waitForGroupKeyDecision,
        setLandSendWaitReason: (reason: string | null) => reasons.push(reason),
        decideLandSend: decide,
        Number,
      }
    );
    const sending = withWait({ qortalLandType: 'chat', messageText: 'hi' });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(published).toEqual([]);
    expect(reasons).toEqual(['awaiting_key']);
    held = true;
    const key = sendingKey(5);
    setGroupSendingKey({ account: ME, groupId: GROUP, scope: 'g', key });
    await sending;
    expect(published).toHaveLength(1);
    expect(isE2eEnvelope(published[0].encryptedPayload)).toBe(true);
    expect(reasons).toEqual(['awaiting_key', null]);
    // No copy of the key is left readable after the send.
    expect(copies.length).toBeGreaterThanOrEqual(2);
    for (const copy of copies)
      expect(copy.every((byte) => byte === 0)).toBe(true);
  });
});
