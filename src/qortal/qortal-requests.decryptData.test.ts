import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// DECRYPT_DATA as a Q-App asks for it: Hub's own window answers through
// qortal-requests and get.ts, with the real encryption. A group's key list
// stays in Hub; everything else decrypts as before.

// src/test/setup.ts stubs asmcrypto out; the older format needs SHA-256.
vi.mock('asmcrypto.js/asmcrypto.all.js', async (importOriginal) =>
  importOriginal()
);
vi.mock('../background/background', async () =>
  (await import('./__tests__/common')).backgroundFactory()
);
vi.mock('../encryption/encryption', async () =>
  (await import('./__tests__/common')).encryptionFactory()
);
vi.mock('../components/Chat/AdminSpaceInner', async () =>
  (await import('./__tests__/common')).adminSpaceFactory()
);
vi.mock('../components/Chat/MessageDisplay', async () =>
  (await import('./__tests__/common')).messageDisplayFactory()
);
vi.mock('../components/Group/Group', async () =>
  (await import('./__tests__/common')).groupFactory()
);
vi.mock('../qdn/publish/publish', async () =>
  (await import('./__tests__/common')).publishFactory()
);
vi.mock('../transactions/TradeBotCreateRequest', async () =>
  (await import('./__tests__/common')).tradeBotCreateFactory()
);
vi.mock('../transactions/TradeBotDeleteRequest', async () =>
  (await import('./__tests__/common')).tradeBotDeleteFactory()
);
vi.mock('../transactions/signTradeBotTransaction', async () =>
  (await import('./__tests__/common')).signTradeBotFactory()
);
vi.mock('../transactions/transactions', async () =>
  (await import('./__tests__/common')).transactionsFactory()
);
vi.mock('../utils/events', async () =>
  (await import('./__tests__/common')).eventsFactory()
);
vi.mock('../utils/fileReading/index', async () =>
  (await import('./__tests__/common')).fileReadingFactory()
);
vi.mock('../utils/memeTypes', async () =>
  (await import('./__tests__/common')).mimeTypesFactory()
);
vi.mock('../utils/queue/queue', async () =>
  (await import('./__tests__/common')).queueFactory()
);
vi.mock('../utils/utils', async () =>
  (await import('./__tests__/common')).utilsFactory()
);
vi.mock('short-unique-id', async () =>
  (await import('./__tests__/common')).shortUidFactory()
);
vi.mock('../utils/decode', async () =>
  (await import('./__tests__/common')).decodeFactory()
);
vi.mock('i18next', async () =>
  (await import('./__tests__/common')).i18nFactory()
);
vi.mock('../i18n/i18n', async () =>
  (await import('./__tests__/common')).i18nFactory()
);
vi.mock('aes-js', async () =>
  (await import('./__tests__/common')).aesFactory()
);
vi.mock('../hooks/useQortalMessageListener', async () =>
  (await import('./__tests__/common')).messageListenerFactory()
);
vi.mock('./qapp-save-file', async () =>
  (await import('./__tests__/common')).messageListenerFactory()
);
vi.mock('../subscriptions/useInitializeMySubscriptions', () => ({
  triggerMemberGroupsFetch: vi.fn(),
}));
vi.mock('../utils/chromeStorage', () => ({
  getData: vi.fn(),
  storeData: vi.fn(),
  getSigningContextRevision: vi.fn(() => 0),
}));

import { Sha256 } from 'asmcrypto.js';
import { getKeyPair } from '../background/background';
import Base58Untyped from '../encryption/Base58';
import ed2curve from '../encryption/ed2curve';
import naclUntyped from '../encryption/nacl-fast';
import {
  base64ToUint8Array,
  createSymmetricKeyAndNonce,
  encryptDataGroup,
  objectToBase64,
  uint8ArrayToBase64,
} from '../qdn/encryption/group-encryption';
import { decryptData } from './get';
import './qortal-requests';

const Base58 = Base58Untyped as any;
const nacl = naclUntyped as any;
const REFUSED = 'question:message.error.group_key_not_for_apps';

interface Account {
  seed: Uint8Array;
  privateKey: string;
  publicKey: string;
}

const account = (fill: number): Account => {
  const seed = new Uint8Array(32).fill(fill);
  const pair = nacl.sign.keyPair.fromSeed(seed);
  return {
    seed,
    privateKey: Base58.encode(seed),
    publicKey: Base58.encode(pair.publicKey),
  };
};

// The signed-in account, the admin who published the file, another member.
const me = account(1);
const admin = account(2);
const member = account(3);

const bytesOf = (text: string) => new TextEncoder().encode(text);
const base64OfText = (text: string) => uint8ArrayToBase64(bytesOf(text));
const join = (...parts: Uint8Array[]) => {
  const all = new Uint8Array(
    parts.reduce((size, part) => size + part.length, 0)
  );
  let at = 0;
  for (const part of parts) {
    all.set(part, at);
    at += part.length;
  }
  return all;
};

// Sealed as a group's key file is: to every recipient, by the publisher.
const sealForGroup = (data64: string, recipients = [me, member]) =>
  encryptDataGroup({
    data64,
    publicKeys: recipients.map((recipient) => recipient.publicKey),
    privateKey: admin.privateKey,
    userPublicKey: admin.publicKey,
  }) as string;

const keyFileOf = async (keyList: object, recipients?: Account[]) =>
  sealForGroup((await objectToBase64(keyList)) as string, recipients);

// The older one-recipient format ('qortalEncryptedData').
const sealForOne = (plaintext: Uint8Array) => {
  const shared = new Uint8Array(32);
  nacl.lowlevel.crypto_scalarmult(
    shared,
    ed2curve.convertSecretKey(admin.seed),
    ed2curve.convertPublicKey(Base58.decode(me.publicKey))
  );
  const key = new Sha256().process(shared).finish().result;
  const nonce = new Uint8Array(24).fill(7);
  return uint8ArrayToBase64(
    join(
      bytesOf('qortalEncryptedData'),
      nonce,
      nacl.secretbox(plaintext, nonce, key)
    )
  );
};

// Random bytes behind a PNG header, as a picture or file starts.
const pictureFile = (size: number) => {
  const file = new Uint8Array(size);
  for (let at = 0; at < file.length; at += 65536) {
    crypto.getRandomValues(file.subarray(at, at + 65536));
  }
  file.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return file;
};

const keyList = () => ({
  '1': createSymmetricKeyAndNonce(),
  '2': createSymmetricKeyAndNonce(),
});

let answers: any[];

const ask = async (payload: Record<string, unknown>) => {
  window.dispatchEvent(
    new MessageEvent('message', {
      data: {
        type: 'backgroundMessage',
        action: 'DECRYPT_DATA',
        requestId: `DECRYPT_DATA-${answers.length}`,
        payload,
        isExtension: true,
        appInfo: { name: 'Opened-App', service: 'APP', tabId: 'tab-1' },
      },
      origin: window.location.origin,
      source: window,
    })
  );
  await vi.waitFor(() => expect(answers).toHaveLength(1), { timeout: 5000 });
  return answers[0];
};

// The older format's decrypt reads Base58 and Sha256 from the window, which
// Hub doesn't set, so in Hub it fails before it opens anything. Where they are
// set, it opens.
const withOlderFormatGlobals = async <T>(run: () => Promise<T>) => {
  Object.assign(window.parent, { Base58, Sha256 });
  try {
    return await run();
  } finally {
    delete (window.parent as any).Base58;
    delete (window.parent as any).Sha256;
  }
};

beforeEach(() => {
  answers = [];
  vi.mocked(getKeyPair).mockResolvedValue({
    privateKey: me.privateKey,
    publicKey: me.publicKey,
  });
  vi.spyOn(window, 'postMessage').mockImplementation((data: any) => {
    if (data?.type === 'backgroundMessageResponse') answers.push(data);
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('DECRYPT_DATA from a Q-App refuses a group’s key list', () => {
  it('a group’s key file', async () => {
    const answer = await ask({ encryptedData: await keyFileOf(keyList()) });

    expect(answer.error).toBe(REFUSED);
    expect(answer.payload).toBeUndefined();
  });

  it('a key file whose entries also carry a nonce or recipients', async () => {
    const withNonce = await keyFileOf({
      '1': { messageKey: 'a2V5LW9uZQ==', nonce: 'bm9uY2Utb25l' },
    });
    expect((await ask({ encryptedData: withNonce })).error).toBe(REFUSED);

    answers = [];
    const withRecipients = await keyFileOf({
      '3': { messageKey: 'a2V5LXRocmVl', recipients: [member.publicKey] },
    });
    expect((await ask({ encryptedData: withRecipients })).error).toBe(REFUSED);
  });

  it('an admins’ key file, sealed to the admins only', async () => {
    const adminsFile = await keyFileOf({ '1': createSymmetricKeyAndNonce() }, [
      me,
      admin,
    ]);

    expect((await ask({ encryptedData: adminsFile })).error).toBe(REFUSED);
  });

  it('a key list with a byte order mark and white space before it', async () => {
    // Hub's own key-file reader (TextDecoder, then JSON.parse) takes this too.
    const text = `\uFEFF \n\t ${JSON.stringify(keyList())}`;

    const answer = await ask({
      encryptedData: sealForGroup(base64OfText(text)),
    });

    expect(answer.error).toBe(REFUSED);
  });

  it('a key list sealed as base64 text of its JSON', async () => {
    const asBase64Text = base64OfText(JSON.stringify(keyList()));
    expect(asBase64Text.startsWith('ey')).toBe(true);

    const answer = await ask({
      encryptedData: sealForGroup(base64OfText(asBase64Text)),
    });

    expect(answer.error).toBe(REFUSED);
  });

  it('a key list written as an array, which Hub’s key-file reader takes too', async () => {
    const asArray = Object.values(keyList());

    const sealed = await keyFileOf(asArray);
    expect((await ask({ encryptedData: sealed })).error).toBe(REFUSED);

    answers = [];
    const asBase64Text = base64OfText(JSON.stringify(asArray));
    expect(
      (await ask({ encryptedData: sealForGroup(base64OfText(asBase64Text)) }))
        .error
    ).toBe(REFUSED);
  });

  // A reader that skips the entries it can't use still takes this key.
  const keyEntry = () => ({
    messageKey: createSymmetricKeyAndNonce().messageKey,
  });

  it.each([
    ['a field that is not a key number', { '1': keyEntry(), title: 'Notes' }],
    ['a version field', { '1': keyEntry(), version: 2 }],
    ['an empty entry', { '1': keyEntry(), '2': null }],
    [
      'an entry whose messageKey is a number',
      { '1': keyEntry(), '2': { messageKey: 5 } },
    ],
    ['an entry that is text', { '1': keyEntry(), '2': 'x' }],
    ['an array entry without a messageKey', [keyEntry(), { subject: 'x' }]],
    ['an empty array entry', [keyEntry(), null]],
  ])('a key entry beside %s', async (_name, value) => {
    const answer = await ask({ encryptedData: await keyFileOf(value) });

    expect(answer.error).toBe(REFUSED);
    expect(answer.payload).toBeUndefined();
  });

  it('a key entry beside other fields, sealed as base64 text of its JSON', async () => {
    const asBase64Text = base64OfText(
      JSON.stringify({ '1': keyEntry(), version: 2, '2': null })
    );

    const answer = await ask({
      encryptedData: sealForGroup(base64OfText(asBase64Text)),
    });

    expect(answer.error).toBe(REFUSED);
  });

  it('a key list in the older one-recipient format, where it opens', async () => {
    const answer = await withOlderFormatGlobals(() =>
      ask({
        encryptedData: sealForOne(bytesOf(JSON.stringify(keyList()))),
        publicKey: admin.publicKey,
      })
    );

    expect(answer.error).toBe(REFUSED);
  });
});

describe('DECRYPT_DATA from a Q-App decrypts everything else as before', () => {
  it('an app’s own group-encrypted JSON', async () => {
    const mail = { subject: 'Hello', body: 'See the file.', attachments: [] };
    const data64 = (await objectToBase64(mail)) as string;

    const answer = await ask({ encryptedData: sealForGroup(data64) });

    expect(answer.error).toBeUndefined();
    expect(answer.payload).toBe(data64);
  });

  it('data in the older one-recipient format, as decryptData answers it', async () => {
    const payload = {
      encryptedData: sealForOne(bytesOf('{"note":"for one reader"}')),
      publicKey: admin.publicKey,
    };
    const expected = await decryptData(payload).then(
      (decrypted) => ({ payload: decrypted, error: undefined }),
      (error) => ({ payload: undefined, error: error.message })
    );

    const answer = await ask(payload);

    expect({ payload: answer.payload, error: answer.error }).toEqual(expected);
  });

  it.each([
    ['numbered entries without a messageKey', { '1': { subject: 'first' } }],
    ['numbered entries that are not objects', { '1': null, '2': 'second' }],
    [
      'numbered entries whose messageKey is not text',
      { '1': { messageKey: 5 }, '2': { messageKey: null } },
    ],
    [
      'a messageKey under a name that is not a key number',
      { notes: { messageKey: 'a2V5LW9uZQ==' }, title: 'Notes' },
    ],
    ['an empty object', {}],
    [
      'an array of entries without a messageKey',
      [{ subject: 'first' }, { subject: 'second' }],
    ],
    ['an empty array', []],
  ])('JSON with %s', async (_name, value) => {
    const data64 = (await objectToBase64(value)) as string;

    const answer = await ask({ encryptedData: sealForGroup(data64) });

    expect(answer.error).toBeUndefined();
    expect(answer.payload).toBe(data64);
  });

  it('a large file, without reading it as JSON', async () => {
    const data64 = uint8ArrayToBase64(pictureFile(2 * 1024 * 1024));
    const parse = vi.spyOn(JSON, 'parse');

    const answer = await ask({ encryptedData: sealForGroup(data64) });

    expect(answer.error).toBeUndefined();
    expect(answer.payload).toBe(data64);
    expect(
      parse.mock.calls.filter(([text]) => String(text).length > 4096)
    ).toEqual([]);
  });

  it('a large file kept as base64 text, without reading it as JSON', async () => {
    // Apps often keep a picture or file as base64 text inside their data.
    const asText = uint8ArrayToBase64(pictureFile(1024 * 1024));
    expect(asText.startsWith('iVBORw0KGg')).toBe(true);
    const data64 = base64OfText(asText);
    const parse = vi.spyOn(JSON, 'parse');

    const answer = await ask({ encryptedData: sealForGroup(data64) });

    expect(answer.error).toBeUndefined();
    expect(answer.payload).toBe(data64);
    expect(
      parse.mock.calls.filter(([text]) => String(text).length > 4096)
    ).toEqual([]);
  });
});

describe('Hub’s own decryptData', () => {
  it('still opens a group’s key file', async () => {
    const list = keyList();

    const opened = await decryptData({ encryptedData: await keyFileOf(list) });

    expect(
      JSON.parse(new TextDecoder().decode(base64ToUint8Array(opened)))
    ).toEqual(list);
  });
});
