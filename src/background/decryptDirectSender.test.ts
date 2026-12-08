import { describe, expect, it, vi } from 'vitest';

vi.mock('../utils/chromeStorage', () => ({
  getData: vi.fn(async () => {
    throw new Error('no storage');
  }),
  storeData: vi.fn(async () => undefined),
  removeKeysAndLogout: vi.fn(async () => undefined),
}));
vi.mock('../qortal/qortal-requests.ts', () => ({
  getNotificationOsPushDisabled: vi.fn(() => false),
}));
vi.mock('../qortal/qortal-requests', () => ({
  getNotificationOsPushDisabled: vi.fn(() => false),
}));
vi.mock('./background-cases', () => ({}));
vi.mock('../chatComputePow.worker.js?worker', () => ({
  default: class {
    postMessage() {}
  },
}));
vi.mock('../utils/decryptChatMessage', () => ({
  decryptChatMessage: (data: string) => data,
}));

describe('decryptDirectMessages', () => {
  it("keeps the transaction's sender, name and time over the payload's", async () => {
    const { decryptDirectMessages } =
      await vi.importActual<typeof import('./background')>('./background');
    const inner = {
      message: 'hello',
      sender: 'QPublisher',
      senderName: 'Publisher',
      timestamp: 9999,
      signature: 'forged',
    };
    const out = decryptDirectMessages(
      [
        {
          sender: 'QMemberA',
          senderName: 'Member-A',
          timestamp: 1000,
          signature: 'sigA',
          reference: 'r',
          data: JSON.stringify(inner),
        },
      ],
      { privateKey: new Uint8Array(), publicKey: new Uint8Array() },
      'pk'
    );
    expect(out).toHaveLength(1);
    expect(out[0].sender).toBe('QMemberA');
    expect(out[0].senderName).toBe('Member-A');
    expect(out[0].timestamp).toBe(1000);
    expect(out[0].signature).toBe('sigA');
    expect(out[0].message).toBe('hello');
  });
});
