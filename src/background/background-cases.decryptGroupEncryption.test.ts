import { afterEach, describe, expect, it, vi } from 'vitest';

// The window asks the background to open a group key file. When the account
// isn't in the file, the answer carries a code, so the window can tell it
// apart from other failures without reading the (translated) text.

vi.mock('../background/background.ts', () => ({}));
vi.mock('../qortal/get.ts', () => ({}));
vi.mock('../encryption/encryption.ts', () => ({
  decryptGroupEncryption: vi.fn(),
}));
vi.mock('../qdn/encryption/group-encryption', () => ({}));
vi.mock('../utils/chromeStorage', () => ({}));

import { decryptGroupEncryptionCase } from './background-cases';
import { decryptGroupEncryption } from '../encryption/encryption.ts';
import { notInKeyFileError } from '../qdn/encryption/groupKeyFileErrors';

const messageEvent = () => ({
  source: { postMessage: vi.fn() },
  origin: 'app://hub',
});
const request = { requestId: 'request-1', payload: { data: 'sealed' } };

afterEach(() => vi.clearAllMocks());

describe('decryptGroupEncryptionCase', () => {
  it('answers with the code when the account is not in the key file', async () => {
    vi.mocked(decryptGroupEncryption).mockRejectedValue(
      notInKeyFileError('Unable to decrypt')
    );
    const event = messageEvent();
    await decryptGroupEncryptionCase(request, event);
    expect(event.source.postMessage).toHaveBeenCalledWith(
      {
        requestId: 'request-1',
        action: 'decryptGroupEncryption',
        error: 'Unable to decrypt',
        code: 'not_in_key_file',
        type: 'backgroundMessageResponse',
      },
      'app://hub'
    );
  });

  it('answers with the error alone for other failures', async () => {
    vi.mocked(decryptGroupEncryption).mockRejectedValue(
      new Error('Wallet not authenticated')
    );
    const event = messageEvent();
    await decryptGroupEncryptionCase(request, event);
    expect(event.source.postMessage.mock.calls[0][0]).toEqual({
      requestId: 'request-1',
      action: 'decryptGroupEncryption',
      error: 'Wallet not authenticated',
      type: 'backgroundMessageResponse',
    });
  });
});
