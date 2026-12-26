import { beforeEach, describe, expect, it, vi } from 'vitest';

// Every publish of Hub goes through publishData: it checks the service name
// before anything is sent to the node.

vi.mock('../../background/background', () => ({
  getBaseApi: vi.fn(async () => 'http://node'),
  createEndpoint: vi.fn(async (path: string) => `http://node${path}`),
}));
vi.mock('../../utils/chromeStorage', () => ({ getData: vi.fn() }));
vi.mock('../../utils/events', () => ({ executeEvent: vi.fn() }));

import i18n from '../../i18n/i18n';
import { executeEvent } from '../../utils/events';
import { publishData } from './publish';

const fetchMock = vi.fn(
  async (_url: string) => new Response('{}', { status: 400 })
);

beforeEach(async () => {
  await i18n.changeLanguage('en');
  vi.mocked(executeEvent).mockClear();
  fetchMock.mockClear();
  vi.stubGlobal('fetch', fetchMock);
});

const publish = (service: unknown, more = {}) =>
  publishData({
    registeredName: 'Publisher',
    data: 'QQ==',
    service,
    identifier: 'post-1',
    uploadType: 'base64',
    withFee: true,
    feeAmount: 1000000,
    appInfo: { tabId: 'tab-1' },
    ...more,
  });

describe('publishData and the service name', () => {
  it.each(['base64', 'file', 'zip'])(
    'sends nothing for a service that is not one (%s)',
    async (uploadType) => {
      await expect(
        publish('Blog post', { uploadType, data: new Blob(['A']) })
      ).rejects.toThrow('Invalid service name');
      expect(fetchMock).not.toHaveBeenCalled();
      expect(executeEvent).not.toHaveBeenCalled();
    }
  );

  it('sends nothing for a list with a service in it', async () => {
    await expect(publish(['BLOG_POST'])).rejects.toThrow(
      'Invalid service name'
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('asks the node about a service this Hub does not list', async () => {
    await expect(publish('NEW_SERVICE_2')).rejects.toThrow();
    expect(fetchMock.mock.calls.map(([url]) => url)).toContain(
      'http://node/arbitrary/NEW_SERVICE_2/Publisher/post-1/base64?fee=1000000'
    );
  });
});
