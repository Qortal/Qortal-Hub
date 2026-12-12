import i18n from '../../i18n/i18n';

/**
 * How publishing reads the node's error answers. A request is tried again only
 * when that can help: after a network error, a 5xx, a 408 or a 429. A 401 or
 * 403 means the node wants its API key, which no retry fixes; any other 4xx is
 * Core refusing the request, and its own message says why.
 */

export const isRetryableStatus = (status: number): boolean =>
  status >= 500 || status === 408 || status === 429;

export const needsApiKey = (status: number): boolean =>
  status === 401 || status === 403;

/**
 * Core answers a transaction it couldn't get its blockchain lock for, within
 * its minute, as invalid (400), before taking it in: busy, not a refusal.
 * The result's name stays in brackets in every language.
 */
const isBlockchainBusy = (status: number, message: string): boolean =>
  status === 400 && message.includes('(NO_BLOCKCHAIN_LOCK)');

export class NodeAnswerError extends Error {
  readonly status: number;
  readonly retryable: boolean;
  /** Core's own error number (`{ error }`), when it gave one. */
  readonly coreCode: number | null;

  constructor(message: string, status: number, coreCode: number | null = null) {
    super(message);
    this.name = 'NodeAnswerError';
    this.status = status;
    this.retryable =
      isRetryableStatus(status) || isBlockchainBusy(status, message);
    this.coreCode = coreCode;
  }
}

/** Core's error number in its JSON answer (`{ error }`), or null. */
const coreErrorCode = (text: string): number | null => {
  try {
    const code = Number(JSON.parse(text)?.error);
    return Number.isInteger(code) ? code : null;
  } catch {
    return null;
  }
};

/**
 * Core already holds the transaction: it answers TRANSACTION_INVALID (312)
 * with the reason's name in brackets, in every language. An earlier try
 * reached it even though its answer was lost.
 */
export const isAlreadyOnNode = (error: unknown): boolean =>
  error instanceof NodeAnswerError &&
  error.coreCode === 312 &&
  error.message.includes('(TRANSACTION_ALREADY_EXISTS)');

/** Core answers errors as JSON (`{ error, message }`); otherwise the text. */
export const coreErrorMessage = (text: string): string => {
  try {
    const parsed = JSON.parse(text);
    if (typeof parsed?.message === 'string' && parsed.message) {
      return parsed.message;
    }
  } catch {
    // Not JSON: use the text as it is.
  }
  return text;
};

export const nodeAnswerErrorFromStatus = (
  status: number,
  text = ''
): NodeAnswerError => {
  const message = needsApiKey(status)
    ? i18n.t('auth:message.error.publish_needs_api_key', {
        postProcess: 'capitalizeFirstChar',
      })
    : coreErrorMessage(text) || `HTTP ${status}`;
  return new NodeAnswerError(message, status, coreErrorCode(text));
};

export const nodeAnswerError = async (response: {
  status: number;
  text: () => Promise<string>;
}): Promise<NodeAnswerError> => {
  const text = await response.text().catch(() => '');
  return nodeAnswerErrorFromStatus(response.status, text);
};

/** Network errors and retryable answers are worth another try. */
export const isWorthRetrying = (error: unknown): boolean =>
  !(error instanceof NodeAnswerError) || error.retryable;
