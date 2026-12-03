/**
 * A group this PC records as encrypting (sealed events were stored here)
 * whose key-file search succeeds and finds no file: the real group
 * key loader (as Group.tsx runs it, on the real merged-list loader) says
 * `no_file`, the chat's send policy waits, and the composer notice gives an
 * admin the button that makes the group's first key. Pressing it runs the real
 * `publishGroupKeyUpdate`: a first key (no earlier keys carried, key 1, a
 * first-key notice), and once its file is found the chat seals with it.
 * Only the node (fetch), the kept-file store, opening a file, the window's
 * publish to the background and main's IPC are stand-ins.
 */
import { Provider, createStore, useAtomValue } from 'jotai';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { storage, decrypt, mocks } = vi.hoisted(() => ({
  storage: new Map<string, unknown>(),
  decrypt: vi.fn(),
  mocks: { fee: vi.fn(), show: vi.fn() },
}));

vi.mock('../../App', async () => ({
  QORTAL_APP_CONTEXT: (await import('react')).createContext(null),
  pauseAllQueues: vi.fn(),
  resumeAllQueues: vi.fn(),
  getBaseApiReact: () => 'http://node',
  getBaseApiReactForPrimaryName: () => 'http://node',
  getArbitrarySearchSimpleEndpointReact: () =>
    '/arbitrary/resources/searchsimple',
}));
vi.mock('../../utils/chromeStorage', () => ({
  getData: vi.fn(async (key: string) =>
    storage.has(key) ? JSON.parse(JSON.stringify(storage.get(key))) : null
  ),
  storeData: vi.fn(async (key: string, value: unknown) => {
    storage.set(key, JSON.parse(JSON.stringify(value)));
    return 'ok';
  }),
}));
vi.mock('../Group/groupDataPublishes', () => ({ decryptResource: decrypt }));
vi.mock('../../background/background.ts', () => ({
  getFee: mocks.fee,
  getSaveWallet: vi.fn(async () => ({ address0: 'QAdminOne' })),
}));
vi.mock('../Group/NotifyAdminsButton', () => ({
  NotifyAdminsButton: () => null,
}));

// Initialises the shared i18n instance so the real strings resolve.
import '../../i18n/i18n';
import { QORTAL_APP_CONTEXT } from '../../App';
import { memberGroupsAtom, userInfoAtom } from '../../atoms/global';
import { groupE2eKeyStatesAtom } from '../../atoms/groupE2eKeys';
import { nextGroupKeyList } from '../../encryption/encryption';
import { dropGroupSendingKeys } from '../../lib/reticulum/e2eGroupKeys';
import { useGroupE2eKeyLoader } from '../Group/useGroupE2eKeyLoader';
import { GroupE2eComposerNotice } from './GroupE2eComposerNotice';
import { decideGroupSend } from './groupE2eSendPolicy';

const ACCOUNT = 'QAdminOne';
const GROUP = 5;
const KEY_FILE = 'symmetric-qchat-group-5';
const ADMIN_KEY_FILE = 'admins-symmetric-qchat-group-5';

const sealed = (recipients: string[], keys: Record<string, unknown>) =>
  btoa(JSON.stringify({ recipients, keys }));

let search: Record<string, unknown>[];
let files: Record<string, string>;
let backgroundCalls: { type: string; payload: any }[];
let notices: Record<string, unknown>[];
let published: { keyNumber: number; fingerprint: string } | null;
let store: ReturnType<typeof createStore>;

beforeEach(() => {
  storage.clear();
  search = [];
  files = {};
  backgroundCalls = [];
  notices = [];
  published = null;
  store = createStore();
  // An account with a registered name: a key is published under one.
  store.set(userInfoAtom, { address: ACCOUNT, name: 'Tester' } as never);
  store.set(memberGroupsAtom, [
    { groupId: GROUP, groupName: 'qchat-e2e-test-1' },
  ] as never);
  mocks.fee.mockReset().mockResolvedValue({ fee: '0.01' });
  mocks.show.mockReset().mockResolvedValue(undefined);
  // A file opens only for an account it was sealed for, as a real one does.
  decrypt.mockReset().mockImplementation(async (data: string) => {
    const file = JSON.parse(atob(data));
    if (!file.recipients.includes(ACCOUNT))
      throw { error: 'x', message: 'x', code: 'not_in_key_file' };
    return {
      data: btoa(JSON.stringify(file.keys)),
      count: file.recipients.length,
    };
  });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      // One admin, with a registered name: the search can be made.
      if (url.includes('/groups/members/'))
        return new Response(
          JSON.stringify({
            members: [{ member: ACCOUNT, primaryName: 'Admin One' }],
          })
        );
      if (url.includes('/arbitrary/resources/searchsimple'))
        return new Response(
          JSON.stringify(
            search.filter(
              (item) =>
                item.identifier === new URL(url).searchParams.get('identifier')
            )
          )
        );
      const path = decodeURIComponent(
        new URL(url).pathname.replace('/arbitrary/DOCUMENT_PRIVATE/', '')
      );
      const data = files[path];
      if (data === undefined) return new Response('', { status: 404 });
      return new Response(data);
    })
  );
  // The background's publish: its own numbering, and the new file on QDN.
  (window as unknown as { sendMessage: unknown }).sendMessage = vi.fn(
    async (type: string, payload: any) => {
      backgroundCalls.push({ type, payload });
      const next = nextGroupKeyList(payload.previousData, [ACCOUNT]);
      const identifier = type.endsWith('ForAdmins') ? ADMIN_KEY_FILE : KEY_FILE;
      if (identifier === KEY_FILE)
        published = {
          keyNumber: next.keyNumber,
          fingerprint: next.fingerprint,
        };
      files[`Admin One/${identifier}`] = sealed([ACCOUNT], next.keys);
      search = [
        ...search.filter((item) => item.identifier !== identifier),
        { name: 'Admin One', identifier, updated: 200 },
      ];
      return {
        signature: 'TX',
        groupKey: {
          keyNumber: next.keyNumber,
          fingerprint: next.fingerprint,
          memberCount: 1,
          first: next.first,
        },
      };
    }
  );
  // Main: this PC stored sealed events of the group (it encrypts, also with
  // the send switch off), and takes the key notice.
  (window as unknown as { reticulumChat: unknown }).reticulumChat = {
    setE2eKeys: vi.fn(async () => ({ success: true })),
    onKeysNeeded: vi.fn(() => () => {}),
    getE2eGroups: vi.fn(async () => ({
      success: true,
      groupIds: [GROUP],
      envelopeStoredGroupIds: [GROUP],
    })),
    markE2eGroup: vi.fn(async () => ({ success: true })),
    onReadinessChanged: vi.fn(() => () => {}),
    onGroupKeyNotice: vi.fn(() => () => {}),
    sendGroupKeyNotice: vi.fn(async (notice: Record<string, unknown>) => {
      notices.push(notice);
      return { success: true, routed: true, direct: 0 };
    }),
  };
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
  cleanup();
  dropGroupSendingKeys();
  delete (window as unknown as { reticulumChat?: unknown }).reticulumChat;
  delete (window as unknown as { sendMessage?: unknown }).sendMessage;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** The group's send decision as the chat makes it, from the loader's state. */
const decide = (sendSwitchOn: boolean) =>
  decideGroupSend({
    sendSwitchOn,
    isPrivate: true,
    keyState: store.get(groupE2eKeyStatesAtom).states?.[String(GROUP)] ?? null,
    wantScope: 'g',
    account: ACCOUNT,
    groupId: GROUP,
    locked: false,
    now: Date.now(),
  });

/**
 * Group.tsx's key loader and, below it, what the chat shows for a send that
 * waits: the composer notice for the decision's reason. The send switch is
 * off, as shipped.
 */
function Chat() {
  const { reload } = useGroupE2eKeyLoader({
    account: ACCOUNT,
    groups: [{ groupId: GROUP, isAdmin: true }],
    locked: false,
  });
  useAtomValue(groupE2eKeyStatesAtom);
  const decision = decide(false);
  if (decision.mode === 'seal') decision.key.key.fill(0);
  return decision.mode === 'wait' ? (
    <GroupE2eComposerNotice
      groupId={GROUP}
      isAdmin
      onRetry={() => reload(GROUP)}
      reason={decision.reason}
    />
  ) : (
    <span data-testid="composer">{decision.mode}</span>
  );
}

describe('no key file in a group that encrypts', () => {
  it("an admin's button in the composer notice makes the group's first key, and the chat then seals with it", async () => {
    await act(async () => {
      render(
        <Provider store={store}>
          <QORTAL_APP_CONTEXT.Provider value={{ show: mocks.show } as never}>
            <Chat />
          </QORTAL_APP_CONTEXT.Provider>
        </Provider>
      );
    });
    // The real loader: the search succeeded and found no key file.
    await waitFor(() =>
      expect(
        store.get(groupE2eKeyStatesAtom).states?.[String(GROUP)]?.g
      ).toMatchObject({
        state: 'error',
        errorReason: 'no_file',
        marked: true,
        envelopeStored: true,
      })
    );
    // Nothing goes out plain, whatever the switch: the send waits.
    for (const sendSwitchOn of [false, true])
      expect(decide(sendSwitchOn)).toEqual({ mode: 'wait', reason: 'no_file' });
    const notice = await screen.findByTestId('group-e2e-composer-notice');
    expect(notice.getAttribute('data-reason')).toBe('no_file');
    // No admin key file either: the same click makes the admin key too.
    const button = await within(notice).findByRole('button', {
      name: 'Turn on encryption (0.01 QORT + 0.01 QORT)',
    });
    expect(backgroundCalls).toHaveLength(0);

    await act(async () => {
      fireEvent.click(button);
    });

    // The real publish: the list read again (still no file), then a first
    // key with no earlier keys carried.
    await waitFor(() => expect(backgroundCalls).toHaveLength(2));
    expect(backgroundCalls).toEqual([
      {
        type: 'encryptAndPublishSymmetricKeyGroupChat',
        payload: {
          account: 'QAdminOne',
          groupId: GROUP,
          previousData: null,
          legacyNoticeKeys: null,
        },
      },
      {
        type: 'encryptAndPublishSymmetricKeyGroupChatForAdmins',
        payload: {
          account: 'QAdminOne',
          groupId: GROUP,
          previousData: null,
          legacyNoticeKeys: null,
        },
      },
    ]);
    expect(published?.keyNumber).toBe(1);
    await waitFor(() => expect(notices).toHaveLength(2));
    expect(notices[0]).toEqual({
      groupId: GROUP,
      scope: 'g',
      keyNumber: 1,
      fingerprint: published?.fingerprint,
      memberCount: 1,
      kind: 'f',
    });
    expect(notices[1]).toMatchObject({ scope: 'a', keyNumber: 1, kind: 'f' });

    // The loader finds the new file: the chat seals with the first key.
    await waitFor(
      () => expect(screen.getByTestId('composer').textContent).toBe('seal'),
      { timeout: 3_000 }
    );
    const decision = decide(false);
    expect(decision).toMatchObject({ mode: 'seal', scope: 'g' });
    if (decision.mode === 'seal') {
      expect(decision.key.keyNumber).toBe(1);
      expect(decision.key.fingerprint).toBe(published?.fingerprint);
      decision.key.key.fill(0);
    }
    expect(
      store.get(groupE2eKeyStatesAtom).states?.[String(GROUP)]?.g
    ).toMatchObject({ state: 'covered', keyNumber: 1, currentKeyNumber: 1 });
  });
});
