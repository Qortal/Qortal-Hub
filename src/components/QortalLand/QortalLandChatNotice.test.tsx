import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from '@testing-library/react';
import ts from 'typescript';
import { afterEach, describe, expect, it, vi } from 'vitest';
// Initialises the shared i18n instance so useTranslation resolves real strings.
import '../../i18n/i18n';
import type { GroupSendWaitReason } from '../Chat/groupE2eSendPolicy';
import { QortalLandChatNotice } from './QortalLandChatNotice';
import source from './QortalLand.tsx?raw';
import groupSource from '../Group/Group.tsx?raw';

// Q-Land chat's status line offers the one action that helps, as the group
// chat's composer notice does (docs/qchat-encryption.md, "Encrypted group
// messages"). "Notify the admins" is a stand-in that
// shows what it was given.

vi.mock('../Group/GroupKeyPublishButton', () => ({
  GroupKeyPublishButton: (props: Record<string, unknown>) => (
    <div
      data-group={String(props.groupId)}
      data-kind={String(props.kind)}
      data-scope={String(props.scope)}
      data-testid="publish-button"
    />
  ),
}));

vi.mock('../Group/NotifyAdminsButton', () => ({
  NotifyAdminsButton: (props: Record<string, unknown>) => (
    <div
      data-group={String(props.groupId)}
      data-group-name={String(props.groupName)}
      data-reason={String(props.reason)}
      data-testid="notify-admins"
    />
  ),
}));

const GROUP = 1224;

async function show(
  reason: GroupSendWaitReason | null,
  options: {
    isAdmin?: boolean;
    canUpdateKey?: boolean;
    hasRegisteredName?: boolean | null;
    onRetry?: () => void;
    isError?: boolean;
  } = {}
) {
  await act(async () => {
    render(
      <QortalLandChatNotice
        canUpdateKey={options.canUpdateKey}
        groupId={GROUP}
        groupName="qchat-e2e-test-1"
        hasRegisteredName={
          options.hasRegisteredName === undefined
            ? true
            : options.hasRegisteredName
        }
        isAdmin={options.isAdmin ?? false}
        isError={options.isError ?? false}
        onRetry={options.onRetry}
        reason={reason}
        text="status line"
      />
    );
  });
}

afterEach(() => {
  cleanup();
});

describe('QortalLandChatNotice', () => {
  it('offers Retry when the group key could not be checked, and Retry loads the keys again', async () => {
    const onRetry = vi.fn();
    await show('check_failed', { onRetry });
    const retry = screen.getByRole('button', { name: 'Retry' });
    fireEvent.click(retry);
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('notify-admins')).toBeNull();
  });

  it('offers no Retry without a way to load the keys, nor for other reasons', async () => {
    await show('check_failed');
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    cleanup();
    await show('checking', { onRetry: vi.fn() });
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  });

  it('lets a member waiting for a key file notify the admins, with reason r', async () => {
    await show('no_file');
    const notify = screen.getByTestId('notify-admins');
    expect(notify.getAttribute('data-reason')).toBe('r');
    expect(notify.getAttribute('data-group')).toBe(String(GROUP));
    expect(notify.getAttribute('data-group-name')).toBe('qchat-e2e-test-1');
  });

  it('offers an admin the button that makes the group key beside Retry where no key file was found, not Notify', async () => {
    const onRetry = vi.fn();
    await show('no_file', { isAdmin: true, onRetry });
    expect(screen.queryByTestId('notify-admins')).toBeNull();
    const button = screen.getByTestId('publish-button');
    expect(button.getAttribute('data-kind')).toBe('turn_on');
    expect(button.getAttribute('data-scope')).toBe('g');
    expect(button.getAttribute('data-group')).toBe(String(GROUP));
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(onRetry).toHaveBeenCalledTimes(1);
    cleanup();
    // A member gets neither.
    await show('no_file', { onRetry });
    expect(screen.queryByTestId('publish-button')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  });

  it('offers an admin who can the button that makes a new group key where the newest came from a former admin', async () => {
    await show('newest_key_not_current', { isAdmin: true, canUpdateKey: true });
    const button = screen.getByTestId('publish-button');
    expect(button.getAttribute('data-kind')).toBe('update');
    expect(button.getAttribute('data-scope')).toBe('g');
    expect(screen.queryByTestId('notify-admins')).toBeNull();
    // A member, or an admin who can't put a key on top: Notify the admins.
    for (const options of [
      {},
      { isAdmin: true },
      { isAdmin: false, canUpdateKey: true },
    ]) {
      cleanup();
      await show('newest_key_not_current', options);
      expect(
        screen.getByTestId('notify-admins').getAttribute('data-reason')
      ).toBe('r');
      expect(screen.queryByTestId('publish-button')).toBeNull();
    }
  });

  it('asks an admin without a registered name to ask an admin who has one, with Notify, where the button would be', async () => {
    const askText =
      'You need a registered name to make a new key. Ask an admin who has one.';
    for (const [reason, options] of [
      ['no_file', { isAdmin: true, onRetry: vi.fn() }],
      ['newest_key_not_current', { isAdmin: true, canUpdateKey: true }],
    ] as const) {
      await show(reason, { ...options, hasRegisteredName: false });
      expect(screen.getByText(askText)).toBeTruthy();
      expect(
        screen.getByTestId('notify-admins').getAttribute('data-reason')
      ).toBe('r');
      expect(screen.queryByTestId('publish-button')).toBeNull();
      expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
      cleanup();
      // Not known yet: the button, as the key prompt does.
      await show(reason, { ...options, hasRegisteredName: null });
      expect(screen.getByTestId('publish-button')).toBeTruthy();
      expect(screen.queryByText(askText)).toBeNull();
      cleanup();
    }
    // A member is never told about names.
    await show('no_file', { hasRegisteredName: false });
    expect(screen.queryByText(askText)).toBeNull();
  });

  it('lets a member the key does not cover notify the admins', async () => {
    await show('not_covered');
    expect(
      screen.getByTestId('notify-admins').getAttribute('data-reason')
    ).toBe('r');
  });

  it('shows a send error alone, with no action', async () => {
    await show('check_failed', { isError: true, onRetry: vi.fn() });
    expect(screen.getByText('status line')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    cleanup();
    await show('no_file', { isError: true });
    expect(screen.queryByTestId('notify-admins')).toBeNull();
    cleanup();
    await show('no_file', { isError: true, isAdmin: true, onRetry: vi.fn() });
    expect(screen.queryByTestId('publish-button')).toBeNull();
    cleanup();
    await show('newest_key_not_current', {
      isError: true,
      isAdmin: true,
      canUpdateKey: true,
    });
    expect(screen.queryByTestId('publish-button')).toBeNull();
    expect(screen.queryByTestId('notify-admins')).toBeNull();
  });
});

describe('QortalLand mounts the notice with its actions', () => {
  const file = ts.createSourceFile(
    'QortalLand.tsx',
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX
  );
  const attributes = new Map<string, string>();
  const visit = (node: ts.Node) => {
    if (
      (ts.isJsxSelfClosingElement(node) || ts.isJsxOpeningElement(node)) &&
      node.tagName.getText(file) === 'QortalLandChatNotice'
    ) {
      for (const property of node.attributes.properties) {
        if (ts.isJsxAttribute(property) && property.initializer) {
          attributes.set(
            property.name.getText(file),
            property.initializer.getText(file)
          );
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);

  it('passes the Retry the group gives, and whether this account administers the group', () => {
    expect(attributes.get('onRetry')).toBe('{onRetryGroupKeys}');
    expect(attributes.get('isAdmin')).toBe('{landIsAdmin}');
    // Whether it may put a new group key on top, and whether this account
    // has a name to publish one under: the hook's, as the text's.
    expect(attributes.get('canUpdateKey')).toBe('{landCanUpdateGroupKey}');
    expect(attributes.get('hasRegisteredName')).toBe('{landHasRegisteredName}');
    expect(source).toMatch(
      /canUpdateGroupKey: landCanUpdateGroupKey,\s*hasRegisteredName: landHasRegisteredName,\s*\} = useQortalLandGroupSend\(/
    );
    expect(source).toMatch(
      /qortalLandWaitTextKey\(landChatNoticeReason, \{\s*isAdmin: landIsAdmin,\s*canUpdateKey: landCanUpdateGroupKey,\s*hasRegisteredName: landHasRegisteredName,\s*\}\)/
    );
    expect(source).toMatch(
      /const landIsAdmin = isAdmin \?\? landAdminKeyLoaded;/
    );
  });

  it("gets both from the group: its admin check and the chat's Retry", () => {
    const groupFile = ts.createSourceFile(
      'Group.tsx',
      groupSource,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TSX
    );
    const mounts: Map<string, string>[] = [];
    const chatRetries: string[] = [];
    const visitGroup = (node: ts.Node) => {
      if (ts.isJsxSelfClosingElement(node) || ts.isJsxOpeningElement(node)) {
        const props = new Map<string, string>();
        for (const property of node.attributes.properties) {
          if (ts.isJsxAttribute(property) && property.initializer) {
            props.set(
              property.name.getText(groupFile),
              property.initializer.getText(groupFile)
            );
          }
        }
        const tag = node.tagName.getText(groupFile);
        if (tag === 'LazyQortalLand') mounts.push(props);
        if (tag === 'ReticulumChatGroup' && props.has('onRetryGroupKeys'))
          chatRetries.push(props.get('onRetryGroupKeys'));
      }
      ts.forEachChild(node, visitGroup);
    };
    visitGroup(groupFile);
    expect(mounts).toHaveLength(1);
    expect(mounts[0].get('isAdmin')).toBe('{canManageReticulumGroup}');
    expect(mounts[0].get('onRetryGroupKeys')).toBe('{retrySelectedGroupKeys}');
    // The same Retry the group's chat gets, which reloads the group's keys.
    expect(chatRetries).toEqual(['{retrySelectedGroupKeys}']);
  });
});
