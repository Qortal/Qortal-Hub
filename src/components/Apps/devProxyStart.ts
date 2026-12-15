import { createEndpoint } from '../../background/background.ts';
import { EXT_NODE_QORTAL_LINK } from '../../constants/constants';

/** Core's error code for an API key it doesn't accept (ApiError.UNAUTHORIZED). */
const CORE_UNAUTHORIZED = 4;

export type DevProxyStart =
  | { kind: 'started'; port: number }
  | { kind: 'needs_local_node' }
  | { kind: 'needs_api_key' }
  | { kind: 'failed'; detail: string };

/**
 * The node's answer to /developer/proxy/start: the proxy's port, or why it
 * gave none. `detail` is the node's own message when it sent one.
 */
export const readDevProxyAnswer = (
  status: number,
  ok: boolean,
  body: string
): DevProxyStart => {
  const text = body.trim();
  if (ok && /^\d{1,5}$/.test(text)) {
    const port = Number(text);
    if (port >= 1 && port <= 65535) return { kind: 'started', port };
  }
  let answer = null;
  try {
    answer = JSON.parse(text);
  } catch {
    // Not one of Core's JSON errors.
  }
  if (answer?.error === CORE_UNAUTHORIZED) return { kind: 'needs_api_key' };
  const message =
    typeof answer?.message === 'string' ? answer.message.trim() : '';
  return { kind: 'failed', detail: message || `HTTP ${status}` };
};

/**
 * Asks the node to start its developer proxy in front of the developer's own
 * server at `sourceHostAndPort` ("host:port"). Core refuses this without the
 * node's API key since 685d8686 (after 6.1.9); older Cores ignore the key.
 * Never throws: an unreachable node is a failure with the browser's message.
 */
export const startDevProxy = async (
  sourceHostAndPort: string
): Promise<DevProxyStart> => {
  try {
    const endpoint = await createEndpoint('/developer/proxy/start');
    // With no node stored, createEndpoint gives the public node. The proxy
    // runs on the developer's own node, so the server's address never goes
    // there, whatever the caller checked before.
    if (new URL(endpoint).hostname === EXT_NODE_QORTAL_LINK) {
      return { kind: 'needs_local_node' };
    }
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'text/plain',
      },
      body: sourceHostAndPort,
    });
    const body = await response.text();
    return readDevProxyAnswer(response.status, response.ok, body);
  } catch (error) {
    return { kind: 'failed', detail: error?.message || String(error) };
  }
};
