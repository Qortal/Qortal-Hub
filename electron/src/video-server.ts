import * as http from 'http';
import * as https from 'https';
import * as crypto from 'crypto';
import { URL } from 'url';
import type { IpcMain, IpcMainInvokeEvent } from 'electron';

import { log as loggerLog, error as loggerError } from './logger';
import { isLocalPrivateHost } from './local-https-cert';

/** An encrypted media file that a Q-App plays, as Hub's page registers it. */
interface MediaRegistration {
  /** The app's tab: its media goes when the tab goes. */
  tabId: string;
  /** The app's own name for the file. */
  mediaId: string;
  key: Uint8Array;
  iv: Uint8Array;
  /** The file on the node. */
  resourceUrl: string;
  totalSize: number;
  mimeType: string;
}

interface RegisteredMedia extends MediaRegistration {
  key: Buffer;
  iv: Buffer;
}

/** The registered media, by the random part of their stream address. */
const mediaByToken = new Map<string, RegisteredMedia>();

// A player may add a query or a file ending.
const STREAM_PATH = /^\/api\/video\/([0-9a-f]{64})\/stream(?:[./?]|$)/;

// Helper: Derive CTR counter
function deriveCtrCounter(iv: Buffer, blockOffset: bigint): Buffer {
  const counter = Buffer.from(iv);
  let carry = blockOffset;

  for (let i = 15; i >= 0 && carry > 0n; i--) {
    const sum = BigInt(counter[i]) + (carry & 0xffn);
    counter[i] = Number(sum & 0xffn);
    carry = (carry >> 8n) + (sum >> 8n);
  }

  return counter;
}

// Helper: Decrypt chunk
function decryptChunk(
  keyBuffer: Buffer,
  ivBuffer: Buffer,
  blockOffset: bigint,
  encryptedData: Buffer
): Buffer {
  const counter = deriveCtrCounter(ivBuffer, blockOffset);
  const decipher = crypto.createDecipheriv('aes-256-ctr', keyBuffer, counter);
  decipher.setAutoPadding(false);

  return Buffer.concat([decipher.update(encryptedData), decipher.final()]);
}

// Helper: Fetch data with range support
function fetchRange(url: string, start: number, end: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const urlObj = new URL(url);
    const client =
      urlObj.protocol === 'https:' && !isLocalPrivateHost(urlObj.hostname)
        ? https
        : http;

    const options: http.RequestOptions = {
      hostname: urlObj.hostname,
      port: urlObj.port,
      path: urlObj.pathname + urlObj.search,
      method: 'GET',
      headers: {
        Range: `bytes=${start}-${end}`,
      },
    };

    const req = client.request(options, (res) => {
      const chunks: Buffer[] = [];

      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        if (res.statusCode === 206 || res.statusCode === 200) {
          resolve(Buffer.concat(chunks));
        } else {
          reject(new Error(`HTTP ${res.statusCode}`));
        }
      });
      res.on('error', reject);
    });

    req.on('error', reject);
    req.setTimeout(30000, () => {
      req.destroy();
      reject(new Error('Request timeout'));
    });
    req.end();
  });
}

/** Lets the page that asks play the file and read the answer, uncached. */
function pageHeaders(req: http.IncomingMessage): http.OutgoingHttpHeaders {
  const { origin } = req.headers;
  return {
    ...(origin ? { 'Access-Control-Allow-Origin': origin } : {}),
    // A page with a Cross-Origin-Embedder-Policy plays only with this.
    'Cross-Origin-Resource-Policy': 'cross-origin',
    'Cache-Control': 'no-store',
    Vary: 'Origin',
  };
}

async function sendStream(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  media: RegisteredMedia
): Promise<void> {
  const { key, iv, resourceUrl, totalSize, mimeType } = media;
  const range = req.headers.range;

  try {
    let start = 0;
    let end = totalSize - 1;

    if (range) {
      const parts = range.replace(/bytes=/, '').split('-');
      start = parseInt(parts[0], 10);
      end = parts[1] ? parseInt(parts[1], 10) : totalSize - 1;
    }

    // Fetch encrypted data
    const encryptedData = await fetchRange(resourceUrl, start, end);

    // Decrypt
    const blockOffset = BigInt(start >> 4);
    const decryptedData = decryptChunk(key, iv, blockOffset, encryptedData);

    // Send response
    const headers: http.OutgoingHttpHeaders = {
      ...pageHeaders(req),
      'Content-Type': mimeType,
      'Content-Length': decryptedData.length,
      'Accept-Ranges': 'bytes',
    };

    if (range) {
      headers['Content-Range'] = `bytes ${start}-${end}/${totalSize}`;
    }

    res.writeHead(range ? 206 : 200, headers);
    res.end(decryptedData);
  } catch (error) {
    loggerError('[Stream] Error:', error);
    if (!res.headersSent) {
      res.writeHead(500, pageHeaders(req));
      res.end();
    }
  }
}

/** Answers a player's request for a registered file. */
function handleRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse
): void {
  const token = STREAM_PATH.exec(req.url ?? '')?.[1];
  const media = token ? mediaByToken.get(token) : undefined;

  if (!media) {
    res.writeHead(404, pageHeaders(req));
    res.end();
  } else if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      ...pageHeaders(req),
      'Access-Control-Allow-Methods': 'GET',
      'Access-Control-Allow-Headers': 'Content-Type, Range',
    });
    res.end();
  } else if (req.method === 'GET') {
    void sendStream(req, res, media);
  } else {
    res.writeHead(405, { ...pageHeaders(req), Allow: 'GET, OPTIONS' });
    res.end();
  }
}

const FIRST_PORT = 57000;

/** The running server, or the one being started. */
let running: Promise<{ server: http.Server; port: number }> | null = null;

function listen(port: number): Promise<{ server: http.Server; port: number }> {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handleRequest);
    server.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'EADDRINUSE' && port < 65535) {
        loggerLog(`Port ${port} in use, trying ${port + 1}`);
        listen(port + 1).then(resolve, reject);
      } else {
        reject(error);
      }
    });
    server.listen(port, '127.0.0.1', () => {
      loggerLog(`Video decryption server running on port ${port}`);
      resolve({ server, port });
    });
  });
}

function stopWhenUnused(): void {
  if (mediaByToken.size > 0 || !running) return;
  const stopping = running;
  running = null;
  void stopping.then(
    ({ server }) => {
      server.close(() => loggerLog('Video server stopped'));
      server.closeAllConnections();
    },
    () => undefined
  );
}

const byteArray = (value: unknown, length: number, name: string): Buffer => {
  if (!(value instanceof Uint8Array) || value.length !== length) {
    throw new Error(`${name} must be ${length} bytes`);
  }
  return Buffer.from(value);
};

/**
 * Takes a file to play and answers with the address of its stream. The same
 * file of the same tab keeps its address.
 */
export async function registerMedia(
  registration: MediaRegistration
): Promise<{ port: number; streamUrl: string }> {
  const { tabId, mediaId, resourceUrl, mimeType } = registration;
  http.validateHeaderValue('Content-Type', mimeType);
  const totalSize = Number(registration.totalSize);
  if (!Number.isSafeInteger(totalSize) || totalSize <= 0) {
    throw new Error('totalSize must be a whole number above 0');
  }
  const media: RegisteredMedia = {
    tabId,
    mediaId,
    key: byteArray(registration.key, 32, 'Key'),
    iv: byteArray(registration.iv, 16, 'IV'),
    resourceUrl,
    totalSize,
    mimeType,
  };

  const known = [...mediaByToken].find(
    ([, other]) => other.tabId === tabId && other.mediaId === mediaId
  )?.[0];
  const token = known ?? crypto.randomBytes(32).toString('hex');
  mediaByToken.set(token, media);
  const started = (running ??= listen(FIRST_PORT));
  let port: number;
  try {
    ({ port } = await started);
  } catch (error) {
    // The next file tries to start the server again.
    mediaByToken.delete(token);
    if (running === started) running = null;
    throw error;
  }
  // Closed while the server was starting: the address went with the tab.
  if (!mediaByToken.has(token)) throw new Error('The tab is closed');
  loggerLog(`[Register] Video registered: ${mediaId}`);
  return {
    port,
    streamUrl: `http://127.0.0.1:${port}/api/video/${token}/stream`,
  };
}

/** Takes a tab's media away. */
export function unregisterMedia(tabId: string): void {
  for (const [token, media] of mediaByToken) {
    if (media.tabId === tabId) mediaByToken.delete(token);
  }
  stopWhenUnused();
}

export function registerVideoServerIpc({
  ipcMain,
  checkSender,
  allowEndpoint,
  isTabOpen,
}: {
  ipcMain: Pick<IpcMain, 'handle'>;
  checkSender: (event: IpcMainInvokeEvent) => void;
  /** Whether the file's address can be a node's. */
  allowEndpoint: (endpoint: string) => boolean;
  isTabOpen: (tabId: string) => boolean;
}): void {
  ipcMain.handle(
    'videoServer:register',
    async (event, registration: MediaRegistration) => {
      checkSender(event);
      try {
        const tabId = String(registration?.tabId ?? '');
        const mediaId = String(registration?.mediaId ?? '');
        if (!mediaId) throw new Error('mediaId is missing');
        // Closed while Hub's page was still asking the node about the file.
        if (!isTabOpen(tabId)) throw new Error('The tab is closed');
        if (!allowEndpoint(registration.resourceUrl)) {
          throw new Error('The media is not on a node that Hub uses');
        }
        return {
          success: true,
          ...(await registerMedia({ ...registration, tabId, mediaId })),
        };
      } catch (error) {
        loggerError('[Register] Error:', error);
        return { success: false, error: (error as Error).message };
      }
    }
  );
}
