import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';

// Hub's own publishes (avatars, app pages, saved settings, group pictures,
// the video publisher) go through publishOnQDN, which reads the account's
// QORT balance and the fee before anything is signed. These tests check what
// a balance read that gives no balance says, and which failures the video
// publisher tries again.

const NODE = 'http://127.0.0.1:12391';
const ADDRESS = 'QselfAddress';
// Core's fee for one ARBITRARY transaction: 0.01 QORT.
const FEE = '1000000';

vi.mock('../background/background.ts', () => ({
  getBaseApi: vi.fn(async () => 'http://127.0.0.1:12391'),
}));
vi.mock('../background/background', () => ({
  getBaseApi: vi.fn(async () => 'http://127.0.0.1:12391'),
}));
vi.mock('../qdn/publish/publish.ts', () => ({
  publishData: vi.fn(async () => ({ signature: 'PUBLISHED' })),
}));
vi.mock('../utils/chromeStorage.ts', () => ({
  getData: vi.fn(async (key: string) => {
    if (key === 'walletInfo') return { address0: 'QselfAddress' };
    throw new Error(`No ${key}`);
  }),
}));

import i18n from 'i18next';
import { classifyPublishError } from '../lib/videoPublisher/runner';
import { NodeAnswerError } from '../qdn/publish/nodeAnswer';
import { publishData } from '../qdn/publish/publish.ts';
import { BalanceReadFailedError } from '../transactions/paymentSafety';
import { publishOnQDN } from './encryption';

/** A node's answer: its status and the text it sends. */
const answer = (status: number, body: string) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => JSON.parse(body),
  text: async () => body,
});

type Answer = ReturnType<typeof answer>;

/**
 * A node that answers the balance with `balance`, and the fee with `fee`
 * (as Core does when not given).
 */
function stubNode(balance: Answer | Error, fee: Answer = answer(200, FEE)) {
  const fetchMock = vi.fn(async (url: string) => {
    if (url.startsWith(`${NODE}/transactions/unitfee?txType=ARBITRARY&`)) {
      return fee;
    }
    if (url === `${NODE}/addresses/balance/${ADDRESS}`) {
      if (balance instanceof Error) throw balance;
      return balance;
    }
    throw new Error(`Nothing stubbed for ${url}`);
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

const publish = () =>
  publishOnQDN({
    data: 'UHVibGlzaGVkIHRleHQ=',
    identifier: 'test-document',
    name: 'Publisher',
    service: 'DOCUMENT',
  });

/** What the publish rejects with, or null when it publishes. */
const publishError = (): Promise<unknown> =>
  publish().then(
    () => null,
    (error: unknown) => error
  );

const messageOf = (error: unknown) =>
  error instanceof Error ? error.message : error;

afterEach(() => {
  vi.unstubAllGlobals();
  vi.mocked(publishData).mockClear();
});

describe('publishOnQDN reads the QORT balance before it signs', () => {
  it.each(['3.25000000', '0.01000000'])(
    'publishes when the balance the node answers covers the fee: %s',
    async (body) => {
      const fetchMock = stubNode(answer(200, body));
      await expect(publish()).resolves.toEqual({ signature: 'PUBLISHED' });
      expect(publishData).toHaveBeenCalledTimes(1);
      expect(fetchMock.mock.calls.map(([url]) => url)).toContain(
        `${NODE}/addresses/balance/${ADDRESS}`
      );
    }
  );

  // 0E-8 is Core's answer for an address that never held QORT.
  it.each(['0E-8', '1E-8', '0.00999999'])(
    'says the balance is too low when the node answers %s',
    async (body) => {
      stubNode(answer(200, body));
      expect(messageOf(await publishError())).toBe(
        'Your QORT balance is insufficient'
      );
      expect(publishData).not.toHaveBeenCalled();
    }
  );

  it('compares the balance it read, by the rule payments read it with', async () => {
    // Core writes 8 decimals. Text with more is rounded as payments round it,
    // half-up to 1e-8 QORT: 0.009999995 is 0.01, which pays the 0.01 fee.
    stubNode(answer(200, '"0.009999995"'));
    await expect(publish()).resolves.toEqual({ signature: 'PUBLISHED' });
  });

  it('takes the fee also as text of whole 1e-8 units', async () => {
    stubNode(answer(200, '0.01000000'), answer(200, '"1000000"'));
    await expect(publish()).resolves.toEqual({ signature: 'PUBLISHED' });
  });

  // Core answers the fee as a whole number of 1e-8 units. With an empty
  // wallet, a fee read as 0 would let the publish go on.
  it.each([
    ['an error object', '{"fee":1000000}'],
    ['null', 'null'],
    ['an empty text', '""'],
    ['an empty list', '[]'],
    ['false', 'false'],
    ['a part of a unit', '0.5'],
    ['a page that is not JSON', '<html><body>OK</body></html>'],
  ])(
    'says the fee could not be read, and stops before it signs, for %s',
    async (_label, body) => {
      stubNode(answer(200, '0E-8'), answer(200, body));
      expect(messageOf(await publishError())).toBe('Unable to get fee');
      expect(publishData).not.toHaveBeenCalled();
    }
  );

  // What a busy node or the public gateway answers: worth another try.
  const busyAnswers: [string, Answer][] = [
    [
      'a 502 page from the gateway',
      answer(502, '<html><body><h1>502 Bad Gateway</h1></body></html>'),
    ],
    [
      'a 503 page',
      answer(503, '<html><body>Service Unavailable</body></html>'),
    ],
    [
      'too many requests',
      answer(429, '<html><body>Too Many Requests</body></html>'),
    ],
    [
      "Core's repository error",
      answer(500, '{"error":5,"message":"repository error"}'),
    ],
  ];

  it.each(busyAnswers)(
    'says the balance could not be read, not that it is 0, and the video publisher tries again, for %s',
    async (_label, busy) => {
      stubNode(busy);
      const error = await publishError();
      expect(messageOf(error)).toBe('Unable to fetch balance');
      expect(error).toBeInstanceOf(NodeAnswerError);
      expect(classifyPublishError(error).retry).toBe(true);
      expect(publishData).not.toHaveBeenCalled();
    }
  );

  // Answers that give no balance, where another try wouldn't help.
  const noBalance: [string, Answer][] = [
    ['a missing page', answer(404, '<html><body>Not Found</body></html>')],
    [
      'a page that is not JSON',
      answer(200, '<html><body>Welcome</body></html>'),
    ],
    [
      'an answer that is not a balance',
      answer(200, '{"error":5,"message":"repository error"}'),
    ],
    ['null', answer(200, 'null')],
    ['text that is not a number', answer(200, '"abc"')],
  ];

  it.each(noBalance)(
    'says the balance could not be read, and stops there, for %s',
    async (_label, given) => {
      stubNode(given);
      const error = await publishError();
      expect(messageOf(error)).toBe('Unable to fetch balance');
      expect(error).toBeInstanceOf(BalanceReadFailedError);
      expect(classifyPublishError(error).retry).toBe(false);
      expect(publishData).not.toHaveBeenCalled();
    }
  );

  it("passes fetch's own error on when the node doesn't answer, so the video publisher tries again", async () => {
    const offline = new TypeError('Failed to fetch');
    stubNode(offline);
    const error = await publishError();
    expect(error).toBe(offline);
    expect(classifyPublishError(error).retry).toBe(true);
    expect(publishData).not.toHaveBeenCalled();
  });

  it('passes a network error on when the answer is cut off while it is read, so the video publisher tries again', async () => {
    const cut = new TypeError('network error');
    stubNode({
      ok: true,
      status: 200,
      json: async () => {
        throw cut;
      },
      text: async () => '',
    });
    const error = await publishError();
    expect(error).toBe(cut);
    expect(classifyPublishError(error).retry).toBe(true);
    expect(publishData).not.toHaveBeenCalled();
  });

  it("says it in the user's language", async () => {
    await i18n.changeLanguage('de');
    onTestFinished(async () => {
      await i18n.changeLanguage('en');
    });
    stubNode(answer(503, '<html><body>Service Unavailable</body></html>'));
    await expect(publish()).rejects.toThrow(
      'Saldo konnte nicht abgerufen werden'
    );
  });
});
