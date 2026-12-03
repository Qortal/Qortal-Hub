import { getDefaultStore } from 'jotai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '../../i18n/i18n';

// A model from QDN_OTHER_MODELS downloads through the user's own node only.
// The real download loop (download.ts) and its retries (qdnModelDownload.ts)
// against two simulated nodes: requests go to whichever node Hub is on at
// that moment, as createEndpoint and createNativeNodeRequest send them.

const OWN_NODE = 'http://127.0.0.1:12391';
const PUBLIC_NODE = 'https://ext-node.qortal.link';
const node = vi.hoisted(() => ({ base: 'http://127.0.0.1:12391' }));

/** Fake storage: relative path -> { size, sha256 }. */
const disk = new Map<string, { size: number; sha256: string }>();

const llm = vi.hoisted(() => ({
  addListener: vi.fn(async () => ({ remove: async () => undefined })),
  cancelDownload: vi.fn(async () => undefined),
  downloadUrl: vi.fn(),
  fileExists: vi.fn(),
  getStoragePaths: vi.fn(async () => ({
    knowledgeDir: '/agent/knowledge',
    modelsDir: '/agent/models',
    rootDir: '/agent',
  })),
  removeOtherModel: vi.fn(async () => undefined),
  sha256File: vi.fn(),
}));
const discovery = vi.hoisted(() => ({
  discoverQortinoQshareFiles: vi.fn(),
  knownPublishedEntry: vi.fn(),
  listQortinoResources: vi.fn(),
  resourcePublishState: vi.fn(),
}));

vi.mock('../../background/background', () => ({
  createEndpoint: async (path: string) => `${node.base}${path}`,
  getApiKeyFromStorage: async () => null,
  getBaseApi: async () => node.base,
}));
vi.mock('../qortinoLlm', () => ({
  default: llm,
  isQortinoLlmNativeAvailable: () => true,
}));
vi.mock('../qshareDiscovery', async () => {
  const actual =
    await vi.importActual<typeof import('../qshareDiscovery')>(
      '../qshareDiscovery'
    );
  return {
    ...discovery,
    matchQshareEntry: actual.matchQshareEntry,
    matchResourceBySize: actual.matchResourceBySize,
  };
});
vi.mock('../../utils/events', () => ({ executeEvent: vi.fn() }));
vi.mock('../deviceTier', () => ({
  readDeviceTier: async () => ({
    totalRamBytes: 64 * 1024 ** 3,
    availRamBytes: 32 * 1024 ** 3,
    availStorageBytes: 500 * 1024 ** 3,
    totalStorageBytes: 1_000 * 1024 ** 3,
    lowMemory: false,
  }),
  checkDeviceForModel: (tier: unknown) => ({
    tier,
    neededBytes: 0,
    enoughStorage: true,
    lowRam: false,
  }),
}));

import { isRunningPublicNodeAtom } from '../../atoms/global';
import type { QortinoModelSpec } from '../manifest';
import {
  downloadQdnModelWithRetries,
  QdnModelDownloadError,
} from '../qdnModelDownload';

const BIG: QortinoModelSpec = {
  id: 'big-model',
  label: 'Big',
  license: 'Apache-2.0',
  parts: [1, 2, 3].map((n) => ({
    filename: `big-0000${n}-of-00003.gguf`,
    sizeBytes: 1_000 * n,
    sha256: `sha-${n}`,
  })),
  recommendedRamBytes: 0,
  contextTokens: 4096,
  folder: 'other-models/big-model',
};

const partOfUrl = (url: string) => {
  const match = /_part(\d)(?:[/?]|$)/.exec(url);
  return BIG.parts[Number(match?.[1]) - 1];
};

/** Hub goes to the public node, as its node settings do. */
const switchToPublicNode = () => {
  node.base = PUBLIC_NODE;
  getDefaultStore().set(isRunningPublicNodeAtom, true);
};

/** Every URL Hub asked a node for: its own requests and the saves. */
const requested = () => [
  ...vi.mocked(fetch).mock.calls.map(([url]) => String(url)),
  ...llm.downloadUrl.mock.calls.map(([options]) =>
    String((options as { url: string }).url)
  ),
];

// Every wait for another try the download announced.
let retries: unknown[] = [];

const download = () =>
  downloadQdnModelWithRetries(BIG, {
    signal: new AbortController().signal,
    onProgress: () => undefined,
    onRetry: (retry) => {
      if (retry) retries.push(retry);
    },
    onWait: (wake) => wake(),
  });

/** Part 2's next status answer comes after Hub went to the public node. */
const switchWhilePart2Answers = (answer: object) => {
  let switched = false;
  return (url: string) => {
    if (!url.includes('_part2') || switched) return { status: 'READY' };
    switched = true;
    switchToPublicNode();
    return answer;
  };
};

/** The download gave up for the public node, at once and asking it nothing. */
const expectStoppedForPublicNode = (failure: unknown) => {
  expect(failure).toBeInstanceOf(QdnModelDownloadError);
  expect((failure as QdnModelDownloadError).failure).toEqual({
    code: 'public_node',
  });
  expect(retries).toEqual([]);
  expect(requested().filter((url) => url.startsWith(PUBLIC_NODE))).toEqual([]);
};

describe('a model from QDN, with the real download, when Hub goes to the public node', () => {
  let statusFor: (url: string) => object;

  beforeEach(() => {
    vi.useFakeTimers();
    disk.clear();
    retries = [];
    node.base = OWN_NODE;
    getDefaultStore().set(isRunningPublicNodeAtom, false);
    statusFor = () => ({ status: 'READY' });
    discovery.discoverQortinoQshareFiles.mockResolvedValue(
      new Map(
        BIG.parts.map((part, index) => [
          part.filename.toLowerCase(),
          {
            filename: part.filename,
            identifier: `qshare_file_big_part${index + 1}`,
            service: 'FILE',
          },
        ])
      )
    );
    discovery.knownPublishedEntry.mockReturnValue(undefined);
    discovery.listQortinoResources.mockResolvedValue([]);
    discovery.resourcePublishState.mockResolvedValue('published');
    llm.fileExists.mockImplementation(
      async ({ relativePath }: { relativePath: string }) => {
        const hit = disk.get(relativePath);
        return {
          exists: !!hit,
          path: `/agent/${relativePath}`,
          size: hit?.size ?? 0,
        };
      }
    );
    llm.sha256File.mockImplementation(
      async ({ relativePath }: { relativePath: string }) => {
        const hit = disk.get(relativePath);
        return { sha256: hit?.sha256 ?? '', size: hit?.size ?? 0 };
      }
    );
    llm.downloadUrl.mockImplementation(
      async ({ relativePath, url }: { relativePath: string; url: string }) => {
        const part = partOfUrl(url);
        disk.set(relativePath, { size: part.sizeBytes, sha256: part.sha256 });
        return { bytesWritten: part.sizeBytes, path: `/agent/${relativePath}` };
      }
    );
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        String(url).includes('/arbitrary/resource/status/')
          ? new Response(JSON.stringify(statusFor(String(url))))
          : new Response('')
      )
    );
  });

  afterEach(() => {
    getDefaultStore().set(isRunningPublicNodeAtom, false);
    vi.clearAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('downloads every part through the own node', async () => {
    await expect(download()).resolves.toEqual({
      path: '/agent/other-models/big-model/big-00001-of-00003.gguf',
    });
    expect(llm.downloadUrl).toHaveBeenCalledTimes(3);
    expect(requested().every((url) => url.startsWith(OWN_NODE))).toBe(true);
  });

  it('stops after part 1 when Hub went to the public node, and asks it for nothing', async () => {
    const save = llm.downloadUrl.getMockImplementation();
    llm.downloadUrl.mockImplementationOnce(async (options) => {
      const saved = await save(options);
      switchToPublicNode();
      return saved;
    });

    const failure = await download().catch((error: unknown) => error);

    expectStoppedForPublicNode(failure);
    expect(llm.downloadUrl).toHaveBeenCalledTimes(1);
  });

  it('stops while it waits for part 2 when Hub went to the public node', async () => {
    statusFor = switchWhilePart2Answers({
      status: 'DOWNLOADING',
      localChunkCount: 1,
      totalChunkCount: 9,
    });

    const result = download().catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(10_000);

    expectStoppedForPublicNode(await result);
    expect(llm.downloadUrl).toHaveBeenCalledTimes(1);
  });

  it("doesn't ask the public node to build part 2", async () => {
    statusFor = switchWhilePart2Answers({ status: 'DOWNLOADED' });

    const result = download().catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(10_000);

    expectStoppedForPublicNode(await result);
  });

  it("doesn't save part 2 from the public node when it was ready as Hub switched", async () => {
    statusFor = switchWhilePart2Answers({ status: 'READY' });

    expectStoppedForPublicNode(
      await download().catch((error: unknown) => error)
    );
    expect(llm.downloadUrl).toHaveBeenCalledTimes(1);
  });
});
