import { describe, expect, it, vi } from 'vitest';
import { createStore } from 'jotai';
import {
  type CheckedAppStatus,
  answersFromNode,
  appStatusKey,
  checkedAppStatusesAtom,
  fetchAppStatus,
  isAppOnNode,
  isListedKindOfApp,
  withAnswer,
  withCheckedStatus,
  withCheckedStatuses,
} from './appNodeStatus';
import { allQappsAtom, availableQappsAtom } from '../../atoms/appsAtoms';

const status = (value: string) => ({
  status: value,
  id: value,
  title: value,
  description: value,
});

const answer = (
  value: string,
  extra: Partial<CheckedAppStatus> = {}
): CheckedAppStatus => ({
  node: 'http://node',
  status: status(value),
  signature: 'sig-1',
  listedStatus: 'PUBLISHED',
  at: 1_000,
  ...extra,
});

const listed = (value: string, extra: Record<string, unknown> = {}) => ({
  name: 'Opened-App',
  service: 'APP',
  latestSignature: 'sig-1',
  status: status(value),
  ...extra,
});

describe('isAppOnNode', () => {
  it.each(['READY', 'DOWNLOADED', 'BUILDING'])(
    'counts %s: all the files are on the node',
    (value) => expect(isAppOnNode({ status: { status: value } })).toBe(true)
  );

  it.each([
    'PUBLISHED',
    'DOWNLOADING',
    'MISSING_DATA',
    'BUILD_FAILED',
    'NOT_PUBLISHED',
    'BLOCKED',
    undefined,
  ])('does not count %s', (value) =>
    expect(isAppOnNode({ status: { status: value } })).toBe(false)
  );

  it('does not count an app without a status', () => {
    expect(isAppOnNode({})).toBe(false);
    expect(isAppOnNode(null)).toBe(false);
  });
});

describe('Core’s answer in place of the listed status', () => {
  const checked = { [appStatusKey('APP', 'Opened-App')]: answer('READY') };

  it('replaces the status of the version the list showed', () => {
    const shown = withCheckedStatus(listed('PUBLISHED'), checked);
    expect(shown.status.status).toBe('READY');
    expect(isAppOnNode(shown)).toBe(true);
  });

  it('matches the name in any letter case', () => {
    const app = listed('PUBLISHED', { name: 'opened-app', service: 'app' });
    expect(withCheckedStatus(app, checked).status.status).toBe('READY');
  });

  it('leaves a newer version to the list', () => {
    const app = listed('PUBLISHED', { latestSignature: 'sig-2' });
    expect(withCheckedStatus(app, checked)).toBe(app);
  });

  it('applies when the list showed no version', () => {
    const unversioned = {
      [appStatusKey('APP', 'Opened-App')]: answer('READY', {
        signature: null,
      }),
    };
    const app = listed('PUBLISHED', { latestSignature: 'sig-9' });
    expect(withCheckedStatus(app, unversioned).status.status).toBe('READY');
  });

  it('leaves the list’s status once it shows another one', () => {
    const app = listed('DOWNLOADING');
    expect(withCheckedStatus(app, checked)).toBe(app);
  });

  it('replaces a list entry without a status only when it had none', () => {
    const none = {
      [appStatusKey('APP', 'Opened-App')]: answer('READY', {
        listedStatus: null,
      }),
    };
    const app = { ...listed('PUBLISHED'), status: undefined };
    expect(withCheckedStatus(app, none).status.status).toBe('READY');
    expect(withCheckedStatus(listed('PUBLISHED'), none).status.status).toBe(
      'PUBLISHED'
    );
  });

  it.each([null, '', 'null', 'default'])(
    'applies to the default resource (identifier %j)',
    (identifier) => {
      const app = listed('PUBLISHED', { identifier });
      expect(withCheckedStatus(app, checked).status.status).toBe('READY');
    }
  );

  it('does not apply to another resource of the name', () => {
    const app = listed('PUBLISHED', { identifier: 'other' });
    expect(withCheckedStatus(app, checked)).toBe(app);
  });

  it('does not apply to the website of the same name', () => {
    const app = listed('PUBLISHED', { service: 'WEBSITE' });
    expect(withCheckedStatus(app, checked)).toBe(app);
  });

  it('keeps the same list when no answer applies', () => {
    const apps = [listed('READY'), listed('PUBLISHED', { name: 'Other' })];
    expect(withCheckedStatuses(apps, checked)).toBe(apps);
    expect(withCheckedStatuses(apps, {})).toBe(apps);
  });

  it('gives a new list with the answer applied', () => {
    const other = listed('PUBLISHED', { name: 'Other' });
    const apps = [listed('PUBLISHED'), other];
    const shown = withCheckedStatuses(apps, checked);
    expect(shown).not.toBe(apps);
    expect(shown[0].status.status).toBe('READY');
    expect(shown[1]).toBe(other);
  });
});

describe('the app list atoms', () => {
  it('show Core’s answer in the library’s list and in the full list', () => {
    const store = createStore();
    store.set(availableQappsAtom, [listed('PUBLISHED')]);
    expect(isAppOnNode(store.get(availableQappsAtom)[0])).toBe(false);

    store.set(checkedAppStatusesAtom, {
      [appStatusKey('APP', 'Opened-App')]: answer('READY', {
        at: Date.now(),
      }),
    });
    expect(isAppOnNode(store.get(availableQappsAtom)[0])).toBe(true);
    expect(isAppOnNode(store.get(allQappsAtom)[0])).toBe(true);
  });
});

describe('fetchAppStatus', () => {
  const ok = (body: unknown) =>
    vi.fn<typeof fetch>().mockResolvedValue({
      ok: true,
      json: async () => body,
    } as Response);

  it('asks for the default resource’s status without building it', async () => {
    const fetchImpl = ok({
      status: 'READY',
      id: 'READY',
      title: 'Ready',
      description: 'Ready',
      localChunkCount: 3,
    });
    const result = await fetchAppStatus({
      node: 'http://node',
      service: 'app',
      name: 'Opened App+1',
      signature: 'sig-1',
      listedStatus: 'BUILDING',
      fetchImpl,
      now: () => 42,
    });
    expect(fetchImpl).toHaveBeenCalledWith(
      'http://node/arbitrary/resource/status/APP/Opened%20App%2B1'
    );
    expect(result).toEqual({
      node: 'http://node',
      status: {
        status: 'READY',
        id: 'READY',
        title: 'Ready',
        description: 'Ready',
      },
      signature: 'sig-1',
      listedStatus: 'BUILDING',
      at: 42,
    });
  });

  it('keeps the time it was asked, not the time Core answered', async () => {
    let clock = 10;
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () => {
      clock = 99;
      return { ok: true, json: async () => ({ status: 'READY' }) } as Response;
    });
    const result = await fetchAppStatus({
      node: 'http://node',
      service: 'APP',
      name: 'Opened-App',
      fetchImpl,
      now: () => clock,
    });
    expect(result?.at).toBe(10);
    expect(result?.signature).toBe(null);
    expect(result?.listedStatus).toBe(null);
    expect(result?.status.title).toBe('READY');
  });

  it.each([
    ['a failed request', vi.fn<typeof fetch>().mockRejectedValue(new Error())],
    [
      'an error answer',
      vi.fn<typeof fetch>().mockResolvedValue({ ok: false } as Response),
    ],
    [
      'an answer that is not JSON',
      vi.fn<typeof fetch>().mockResolvedValue({
        ok: true,
        json: async () => {
          throw new Error('not JSON');
        },
      } as unknown as Response),
    ],
    ['no status', ok({ error: 1 })],
    ['a status that is not one of Core’s', ok({ status: 'ready <b>' })],
  ])('gives nothing for %s', async (_label, fetchImpl) => {
    await expect(
      fetchAppStatus({
        node: 'http://node',
        service: 'APP',
        name: 'Opened-App',
        fetchImpl,
      })
    ).resolves.toBe(null);
  });

  it.each([
    ['another service', { service: 'DOCUMENT', name: 'Opened-App' }],
    ['a dot segment', { service: 'APP', name: '..' }],
    ['an encoded dot segment', { service: 'APP', name: '%2e%2e' }],
    ['a slash', { service: 'APP', name: 'a/b' }],
    ['no name', { service: 'APP', name: '' }],
  ])('asks nothing for %s', async (_label, resource) => {
    const fetchImpl = ok({ status: 'READY' });
    await expect(
      fetchAppStatus({ node: 'http://node', fetchImpl, ...resource })
    ).resolves.toBe(null);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('keeping answers', () => {
  const key = appStatusKey('APP', 'Opened-App');

  it('keeps the answer asked last, whichever arrives last', () => {
    const later = answer('READY', { at: 20 });
    const earlier = answer('PUBLISHED', { at: 10 });
    const kept = withAnswer({}, key, later);
    expect(withAnswer(kept, key, earlier)).toBe(kept);
    expect(withAnswer({ [key]: earlier }, key, later)[key]).toBe(later);
  });

  it('replaces an answer from another node', () => {
    const before = answer('READY', { node: 'http://other', at: 50 });
    const now = answer('PUBLISHED', { at: 10 });
    expect(withAnswer({ [key]: before }, key, now)[key]).toBe(now);
  });

  it('drops the answers of a node no longer in use', () => {
    const checked = {
      a: answer('READY'),
      b: answer('READY', { node: 'http://other' }),
    };
    expect(Object.keys(answersFromNode(checked, 'http://node'))).toEqual(['a']);
    const same = { a: answer('READY') };
    expect(answersFromNode(same, 'http://node')).toBe(same);
  });
});

describe('isListedKindOfApp', () => {
  it('takes a named Q-App or website', () => {
    expect(isListedKindOfApp({ service: 'APP', name: 'Opened-App' })).toBe(
      true
    );
    expect(isListedKindOfApp({ service: 'website', name: 'Opened-App' })).toBe(
      true
    );
  });

  it.each([
    ['another resource', { identifier: 'other' }],
    ['a preview', { isPreview: true }],
    ['a private app', { isPrivate: true }],
    ['a private app by its details', { privateAppProperties: {} }],
    ['another service', { service: 'DOCUMENT' }],
    ['a dot segment', { name: '..' }],
  ])('leaves out %s', (_label, extra) => {
    expect(
      isListedKindOfApp({ service: 'APP', name: 'Opened-App', ...extra })
    ).toBe(false);
  });
});
