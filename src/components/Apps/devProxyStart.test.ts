import { describe, expect, it } from 'vitest';
import { readDevProxyAnswer } from './devProxyStart';

const coreError = (error: number, message: string) =>
  JSON.stringify({ error, message });

describe('readDevProxyAnswer', () => {
  it('reads the port the node answers with', () => {
    expect(readDevProxyAnswer(200, true, '12393')).toEqual({
      kind: 'started',
      port: 12393,
    });
    expect(readDevProxyAnswer(200, true, ' 12393\n')).toEqual({
      kind: 'started',
      port: 12393,
    });
  });

  it('takes no port from an answer that is not one', () => {
    for (const body of ['', '0', '65536', '12393abc', '<html></html>']) {
      expect(readDevProxyAnswer(200, true, body)).toEqual({
        kind: 'failed',
        detail: 'HTTP 200',
      });
    }
    expect(readDevProxyAnswer(500, false, '12393')).toEqual({
      kind: 'failed',
      detail: 'HTTP 500',
    });
  });

  it('knows a refused API key, whichever way the node words it', () => {
    for (const message of [
      "Missing 'X-API-KEY' header",
      'API key invalid',
      'API key not generated',
    ]) {
      expect(readDevProxyAnswer(403, false, coreError(4, message))).toEqual({
        kind: 'needs_api_key',
      });
    }
  });

  it("passes on the node's own message", () => {
    expect(
      readDevProxyAnswer(
        400,
        false,
        coreError(125, 'Failed to start developer proxy')
      )
    ).toEqual({ kind: 'failed', detail: 'Failed to start developer proxy' });
  });

  it('falls back to the status when the node sent no message', () => {
    expect(readDevProxyAnswer(500, false, 'Server Error')).toEqual({
      kind: 'failed',
      detail: 'HTTP 500',
    });
    expect(readDevProxyAnswer(404, false, '{}')).toEqual({
      kind: 'failed',
      detail: 'HTTP 404',
    });
  });
});
