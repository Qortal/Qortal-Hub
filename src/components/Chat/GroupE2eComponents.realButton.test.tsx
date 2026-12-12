/**
 * The real one-click key publish (`GroupKeyPublishButton`) in the chat's slots:
 * "Turn on encryption" in the header for admins of a private group that
 * doesn't encrypt yet, "Create the admin key" in the composer notice, and
 * ChatGroup's own create-admin-key places (composer row, channel dialogs).
 * Only the button's surroundings are stand-ins (the fee, the publish action,
 * the app context); the button and the strings are real.
 */
import type { ReactElement } from 'react';
import ts from 'typescript';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from '@testing-library/react';
import { Provider, createStore } from 'jotai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  fee: vi.fn(),
  publish: vi.fn(),
  show: vi.fn(),
}));
vi.mock('../../App', async () => ({
  QORTAL_APP_CONTEXT: (await import('react')).createContext(null),
  pauseAllQueues: vi.fn(),
  resumeAllQueues: vi.fn(),
  getBaseApiReact: () => 'http://node',
}));
vi.mock('../../background/background.ts', () => ({ getFee: mocks.fee }));
vi.mock('../Group/groupKeyPublish', () => ({
  publishGroupKeyUpdate: mocks.publish,
  groupKeyPublishFailureKey: (code: string) => `failure:${code}`,
}));
vi.mock('../Group/NotifyAdminsButton', () => ({
  NotifyAdminsButton: () => null,
}));

// Initialises the shared i18n instance so the real strings resolve.
import '../../i18n/i18n';
import componentSource from './ChatGroup.tsx?raw';
import { QORTAL_APP_CONTEXT } from '../../App';
import { memberGroupsAtom, userInfoAtom } from '../../atoms/global';
import { groupE2eKeyStatesAtom } from '../../atoms/groupE2eKeys';
import { GroupE2eComposerNotice } from './GroupE2eComposerNotice';
import { GroupE2eHeaderStatus } from './GroupE2eHeaderStatus';

const ACCOUNT = 'QaccountAAAAAAAAAAAAAAAAAAAAAAAAAA';
const GROUP = 1224;

let store: ReturnType<typeof createStore>;

async function show(ui: ReactElement) {
  await act(async () => {
    render(
      <Provider store={store}>
        <QORTAL_APP_CONTEXT.Provider value={{ show: mocks.show } as never}>
          {ui}
        </QORTAL_APP_CONTEXT.Provider>
      </Provider>
    );
  });
}

beforeEach(() => {
  store = createStore();
  // An account with a registered name: a key is published under one.
  store.set(userInfoAtom, { address: ACCOUNT, name: 'Tester' } as never);
  store.set(memberGroupsAtom, [
    { groupId: GROUP, groupName: 'qchat-e2e-test-1' },
  ] as never);
  mocks.fee.mockReset().mockResolvedValue({ fee: '0.01' });
  mocks.show.mockReset().mockResolvedValue(undefined);
  mocks.publish.mockReset().mockImplementation(async ({ scope }) => ({
    ok: true,
    account: ACCOUNT,
    groupId: GROUP,
    scope,
    keyNumber: 1,
    fingerprint: '0011223344556677',
    memberCount: 3,
    first: scope === 'g',
    response: { signature: 'TX' },
    notice: { ok: true },
  }));
});

afterEach(() => cleanup());

describe("the key publish button in the chat's places", () => {
  it('"Turn on encryption" in the header publishes the group key, fee shown', async () => {
    await show(
      <GroupE2eHeaderStatus
        groupId={GROUP}
        isAdmin
        status="not_encrypted_yet"
      />
    );
    const button = await screen.findByRole('button', {
      name: 'Turn on encryption (0.01 QORT)',
    });
    await act(async () => {
      fireEvent.click(button);
    });
    expect(mocks.publish).toHaveBeenCalledTimes(1);
    expect(mocks.publish).toHaveBeenCalledWith({ groupId: GROUP, scope: 'g' });
  });

  it('"Create the admin key" in the composer notice publishes the admin key', async () => {
    store.set(groupE2eKeyStatesAtom, {
      account: ACCOUNT,
      states: {
        [String(GROUP)]: {
          g: { state: 'covered', marked: true, keyNumber: 3 },
          a: { state: 'no_key', marked: true },
        },
      },
    });
    await show(
      <GroupE2eComposerNotice groupId={GROUP} isAdmin reason="no_admin_key" />
    );
    const button = await screen.findByRole('button', {
      name: 'Create the admin key (0.01 QORT)',
    });
    await act(async () => {
      fireEvent.click(button);
    });
    expect(mocks.publish).toHaveBeenCalledWith({ groupId: GROUP, scope: 'a' });
  });

  it("ChatGroup's own places create the admin key for the selected group", () => {
    const source = ts.createSourceFile(
      'ChatGroup.tsx',
      componentSource,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TSX
    );
    const uses: Record<string, string>[] = [];
    const visit = (node: ts.Node) => {
      if (
        (ts.isJsxSelfClosingElement(node) || ts.isJsxOpeningElement(node)) &&
        node.tagName.getText(source) === 'GroupKeyPublishButton'
      ) {
        const props: Record<string, string> = {};
        for (const attribute of node.attributes.properties) {
          if (!ts.isJsxAttribute(attribute) || !attribute.initializer) continue;
          props[attribute.name.getText(source)] =
            attribute.initializer.getText(source);
        }
        uses.push(props);
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    // The composer row (in place of the "Admins only" toggle) and the create
    // and settings channel dialogs.
    expect(uses).toHaveLength(3);
    for (const props of uses) {
      expect(props).toEqual({
        groupId: '{Number(selectedGroup)}',
        kind: '"create_admin_key"',
        scope: '"a"',
        size: '"small"',
      });
    }
  });
});
