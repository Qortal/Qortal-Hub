import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

// Every Q-Chat composer sends a new message, a reaction or a file offer with
// the name chosen in the account panel, and an edit with the name its message
// was sent as. The composers are too large to drive in a test, so this reads
// their source; ChatDirect.reactionSentAs.test.tsx drives a DM reaction, and
// the long message tests (ChatDirect.longMessages.test.tsx and the others)
// drive every part of a text sent as several messages.
const source = (file: string) =>
  readFileSync(resolve(__dirname, file), 'utf8').replace(/\s+/g, ' ');

const NEW_MESSAGES_ONLY =
  'const sentAs: { asName?: string } = chatReference ? {} : sentAsNamePayload(myAddress, myName);';
const SHOWN_WHILE_SENDING = 'senderName: sentAs.asName || myName,';

describe('Q-Chat composers send the chosen name', () => {
  it.each(['MiniGroupThread.tsx', 'MiniDirectThread.tsx'])(
    '%s: with new messages, not edits',
    (file) => {
      const code = source(file);
      expect(code).toContain(NEW_MESSAGES_ONLY);
      expect(code).toContain('...sentAs,');
      expect(code).toContain(SHOWN_WHILE_SENDING);
    }
  );

  // A text over the size limit goes out as several messages: each of them
  // carries the name (chatGroupMessageParts.ts, directMessageParts.ts).
  it('ChatGroup.tsx: with new messages, every part of a long one, not edits', () => {
    const code = source('ChatGroup.tsx');
    expect(code).toContain(NEW_MESSAGES_ONLY);
    expect(code).toContain('repliedTo, sentAs, specialId: uid.rnd(), });');
    expect(code).toContain(SHOWN_WHILE_SENDING);
  });

  it('ChatDirect.tsx: with new messages, every part of a long one, not edits', () => {
    const code = source('ChatDirect.tsx');
    expect(code).toContain(
      'const sentAs: { asName?: string } = onEditMessage?.signature ? {} : sentAsNamePayload(myAddress, myName);'
    );
    // Planned with room in each message for the name.
    expect(code).toContain(
      'Boolean(onEditMessage), directMessagePartMaximum(sentAs) );'
    );
    // The messages of a text in an open conversation, and the rest of a
    // new chat's long first text, each shown while it is sent.
    expect(code.split('sentAs, });')).toHaveLength(3);
    expect(code.split(SHOWN_WHILE_SENDING)).toHaveLength(3);
  });

  it('ChatGroup.tsx: with replies in a discussion, every part of a long one', () => {
    const code = source('ChatGroup.tsx');
    expect(code).toContain(
      'const sentAs = sentAsNamePayload(myAddress, myName); for (const draft of drafts) {'
    );
    expect(code).toContain(
      'messageText: draft.messageText, ...messageExpiryPayload, ...sentAs, version: 3,'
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

  it('ChatDirect.tsx: with the first messages of a new chat', () => {
    const code = source('ChatDirect.tsx');
    // On-chain the first message opens the chat (the rest is queued).
    expect(code).toContain(
      'messageText: messageParts[0].html, ...(sentAs.asName ? { otherData: sentAs } : {}),'
    );
    // Over Reticulum every message of the text goes out from this view.
    expect(code).toContain(
      'messageText: part.html, ...(sentAs.asName ? { otherData: sentAs } : {}),'
    );
  });
});
