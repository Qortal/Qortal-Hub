import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

// Every Q-Chat composer sends a new message, a reaction or a file offer with
// the name chosen in the account panel, and an edit with the name its message
// was sent as. The composers are too large to drive in a test, so this reads
// their source; ChatDirect.reactionSentAs.test.tsx drives a DM reaction.
const source = (file: string) =>
  readFileSync(resolve(__dirname, file), 'utf8').replace(/\s+/g, ' ');

const NEW_MESSAGES_ONLY =
  'const sentAs: { asName?: string } = chatReference ? {} : sentAsNamePayload(myAddress, myName);';
const SHOWN_WHILE_SENDING = 'senderName: sentAs.asName || myName,';

describe('Q-Chat composers send the chosen name', () => {
  it.each([
    'ChatGroup.tsx',
    'ChatDirect.tsx',
    'MiniGroupThread.tsx',
    'MiniDirectThread.tsx',
  ])('%s: with new messages, not edits', (file) => {
    const code = source(file);
    expect(code).toContain(NEW_MESSAGES_ONLY);
    expect(code).toContain('...sentAs,');
    expect(code).toContain(SHOWN_WHILE_SENDING);
  });

  it('ChatGroup.tsx: with replies in a discussion', () => {
    expect(source('ChatGroup.tsx')).toContain(
      'messageText: draft.messageText, ...messageExpiryPayload, ...sentAsNamePayload(myAddress, myName),'
    );
  });

  it.each([
    'ChatGroup.tsx',
    'ChatDirect.tsx',
    'MiniGroupThread.tsx',
    'MiniDirectThread.tsx',
  ])('%s: with reactions, added and taken back', (file) => {
    const code = source(file);
    expect(code).toContain(
      "type: 'reaction', content: reaction, contentState: reactionState, ...sentAsNamePayload(myAddress, myName), };"
    );
    // The reaction shown while it is sent (it refers to its message).
    expect(code).toContain(
      'senderName: otherData.asName || myName, sender: myAddress, ...(otherData || {}), }, chatReference: chatMessage'
    );
  });

  it('ChatDirect.tsx: with file offers', () => {
    const code = source('ChatDirect.tsx');
    expect(code).toContain(
      "reticulumIdentity.identityPublicKeyBase64, ...sentAsNamePayload(myAddress, myName), data: { status: 'offer',"
    );
    // The offer shown while it is sent.
    expect(code).toContain(
      'senderName: otherData.asName || myName, sender: myAddress, ...otherData, }, },'
    );
  });

  it('ChatDirect.tsx: with the first message of a new chat', () => {
    const code = source('ChatDirect.tsx');
    expect(code).toContain(
      'const sentAs = sentAsNamePayload(myAddress, myName); await sendChatDirect( { messageText: htmlContent, ...(sentAs.asName ? { otherData: sentAs } : {}),'
    );
  });
});
