import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import nacl from 'tweetnacl';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import componentSource from './QortalLand.tsx?raw';
import {
  buildReticulumChatSignedFields,
  pickWireFields,
  ReticulumChatManager,
  type ReticulumChatEvent,
} from '../../../electron/src/reticulum-chat';
import {
  base58Encode,
  canonicalizeForSigning,
  deriveAddressFromPublicKey,
} from '../../../electron/src/presence';
import { keyFingerprint } from '../../../electron/src/reticulum-e2e';
import {
  dropGroupSendingKeys,
  setGroupSendingKey,
} from '../../lib/reticulum/e2eGroupKeys';
import { reticulumGroupPayloadText } from '../../utils/reticulumOpenedPayload';
import { decideGroupSend } from '../Chat/groupE2eSendPolicy';
import { publishQortalLandEvent } from './qortalLandChatPublish';

// Q-Land's real publisher, opened by main's real opener and read by Q-Land's
// own reader (docs/qchat-encryption.md, "Encrypted group messages").

const GROUP = 1226;

function identity() {
  const kp = nacl.sign.keyPair();
  const publicKey = base58Encode(kp.publicKey);
  return {
    address: deriveAddressFromPublicKey(publicKey),
    publicKey,
    secretKey: kp.secretKey,
  };
}

function tempDbPath(): string {
  return path.join(
    fs.mkdtempSync(path.join(os.tmpdir(), 'qortal-land-cross-')),
    'reticulum-chat.db'
  );
}

// Q-Land's chat reader, lifted out of QortalLand.tsx as
// QortalLand.openedPayload.test.ts does.
function landReader() {
  const source = ts.createSourceFile(
    'QortalLand.tsx',
    componentSource,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX
  );
  let found: ts.VariableDeclaration | null = null;
  const visit = (node: ts.Node) => {
    if (
      ts.isVariableDeclaration(node) &&
      node.name.getText(source) === 'parseQortalLandChatEvent'
    ) {
      found = node;
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  expect(found).not.toBeNull();
  return runInNewContext(
    ts.transpileModule(
      `(${(found as unknown as ts.VariableDeclaration).initializer!.getText(source)})`,
      { compilerOptions: { target: ts.ScriptTarget.ES2020 } }
    ).outputText,
    { isLandSocialActionType: () => false, reticulumGroupPayloadText }
  );
}

afterEach(() => {
  dropGroupSendingKeys();
});

describe("Q-Land's publisher and main's opener", () => {
  it('seals with the group key, and a member with that key reads it in Q-Land', async () => {
    const author = identity();
    const groupKey = new Uint8Array(32).fill(8);
    groupKey[0] = 1;
    setGroupSendingKey({
      account: author.address,
      groupId: GROUP,
      scope: 'g',
      key: {
        keyNumber: 2,
        fingerprint: keyFingerprint(groupKey),
        key: new Uint8Array(groupKey),
      },
    });
    const decide = () =>
      decideGroupSend({
        sendSwitchOn: true,
        isPrivate: true,
        keyState: {
          g: { state: 'covered', marked: true, keyNumber: 2 },
        },
        wantScope: 'g',
        account: author.address,
        groupId: GROUP,
        locked: false,
        now: Date.now(),
      });
    const published: Array<Record<string, unknown>> = [];
    const result = await publishQortalLandEvent({
      deps: {
        reserveAuthorSequence: async () => ({
          authorStreamId: 'c'.repeat(32),
          authorSeq: 1,
        }),
        releaseAuthorSequence: async () => true,
        // As the background signs a Reticulum chat event.
        sign: async (fields) => {
          const event = {
            ...fields,
            authorAddress: author.address,
            authorPublicKey: author.publicKey,
          } as unknown as ReticulumChatEvent;
          return {
            authorAddress: author.address,
            authorPublicKey: author.publicKey,
            signature: base58Encode(
              nacl.sign.detached(
                new Uint8Array(
                  canonicalizeForSigning(buildReticulumChatSignedFields(event))
                ),
                author.secretKey
              )
            ),
          };
        },
        publishEvent: async (event) => {
          published.push(event);
          return { success: true };
        },
        sha256Hex: async (value) =>
          createHash('sha256').update(value, 'utf8').digest('hex'),
        createEventId: () => 'b5f1d6a0-55d4-4c8e-9f0a-3b2c1d0e9f81',
        now: () => Date.now(),
      },
      groupId: GROUP,
      myAddress: author.address,
      sessionId: 'session-7',
      payload: {
        qortalLandType: 'chat',
        messageText: 'meet at the fountain',
        chatMode: 'say',
        landSequence: 4,
      },
      decide,
    });
    expect(result.sealed).toBe(true);
    expect(published).toHaveLength(1);
    const event = published[0] as unknown as ReticulumChatEvent;
    expect(event.encryptedPayload).not.toContain('fountain');
    // Exactly the signed wire fields: nothing local rides along.
    expect(pickWireFields(event)).toEqual(event);

    // A member's Hub: verifies, stores and opens it with the group key.
    const member = identity();
    const manager = new ReticulumChatManager({
      dbPath: tempDbPath(),
      validateGroupMember: async () => true,
      validateGroupAdmin: async () => false,
    });
    vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      manager.setLocalDmAddresses([member.address]);
      manager.setLocalGroupMemberships([
        { groupId: GROUP, isAdmin: false, localAddress: member.address } as any,
      ]);
      expect((manager as any).acceptEvent(event, false)).toBe(true);
      expect(manager.openEventPayload(event).state).toBe('waiting_key');
      expect(
        manager.setE2eKeys({
          group: [{ groupId: GROUP, scope: 'g', keyNumber: 2, key: groupKey }],
        }).ok
      ).toBe(true);
      const rendered = (manager as any).eventForRenderer(
        (manager as any).db.getEvent(event.eventId)
      );
      expect(rendered.payloadState).toBe('opened');
      expect(JSON.parse(rendered.openedPayload)).toMatchObject({
        qortalLand: true,
        messageText: 'meet at the fountain',
      });
      expect(landReader()(rendered, '')).toMatchObject({
        messageId: event.eventId,
        authorAddress: author.address,
        text: 'meet at the fountain',
        sessionId: 'session-7',
        sequence: 4,
      });
    } finally {
      manager.close();
    }
  });
});
