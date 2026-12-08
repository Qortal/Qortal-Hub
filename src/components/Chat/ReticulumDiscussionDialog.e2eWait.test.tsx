/**
 * The thread dialog's reply box in a group that encrypts
 * (docs/qchat-encryption.md, "What people see"): a reply that would wait
 * says why, with the one action that helps, and Send is refused with the
 * reply kept; a member the group key leaves out gets the not-covered panel
 * in place of the reply box; a reply sealed for admins only says so. The
 * dialog, its notices and the strings are real; the editor, the emoji
 * picker, the message rows and the two publish/notify buttons are stand-ins.
 */
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from '@testing-library/react';
import { Provider, createStore } from 'jotai';
import { useEffect } from 'react';
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
} from 'vitest';

const editor = vi.hoisted(() => ({
  text: 'hello',
  commands: { clearContent: () => undefined, setContent: () => undefined },
}));

vi.mock('./TipTap', () => {
  function FakeTiptap({
    placeholder,
    disableEnter,
    setEditorRef,
  }: {
    placeholder?: string;
    disableEnter?: boolean;
    setEditorRef: (editor: unknown) => void;
  }) {
    useEffect(() => {
      setEditorRef({
        commands: editor.commands,
        getHTML: () => `<p>${editor.text}</p>`,
        getJSON: () => ({ type: 'doc', content: [{ text: editor.text }] }),
        getText: () => editor.text,
      });
    }, [setEditorRef]);
    return (
      <div
        data-disable-enter={String(disableEnter)}
        data-placeholder={placeholder}
        data-testid="reply-editor"
      />
    );
  }
  return { default: FakeTiptap };
});
vi.mock('../ReactionPicker', () => ({ ReactionPicker: () => null }));
vi.mock('./MessageItem', () => ({ MessageItem: () => null }));
vi.mock('./ReticulumMessageExpiryButton', () => ({
  ReticulumMessageExpiryButton: () => null,
}));
vi.mock('../Group/NotifyAdminsButton', () => ({
  NotifyAdminsButton: (props: Record<string, unknown>) => (
    <div data-reason={String(props.reason)} data-testid="notify-admins" />
  ),
}));
vi.mock('../Group/GroupKeyPublishButton', () => ({
  GroupKeyPublishButton: (props: Record<string, unknown>) => (
    <div
      data-kind={String(props.kind)}
      data-scope={String(props.scope)}
      data-testid="publish-button"
    />
  ),
}));

// Initialises the shared i18n instance so the real strings resolve.
import '../../i18n/i18n';
import { userInfoAtom } from '../../atoms/global';
import { groupE2eKeyStatesAtom } from '../../atoms/groupE2eKeys';
import type { GroupSendPreview } from './groupE2eSend';
import { threadReplyE2eState } from './groupE2eUi';
import {
  ReticulumDiscussionDialog,
  type ReticulumDiscussionDraft,
} from './ReticulumDiscussionDialog';

const ACCOUNT = 'QaccountAAAAAAAAAAAAAAAAAAAAAAAAAA';
const GROUP = 1224;

let store: ReturnType<typeof createStore>;
let onSend: Mock<(drafts: ReticulumDiscussionDraft[]) => Promise<number>>;
let onRetry: Mock<() => void>;

beforeEach(() => {
  editor.text = 'hello';
  store = createStore();
  // An account with a registered name: a key is published under one.
  store.set(userInfoAtom, { address: ACCOUNT, name: 'Tester' } as never);
  onSend = vi.fn<(drafts: ReticulumDiscussionDraft[]) => Promise<number>>(
    async (drafts) => drafts.length
  );
  onRetry = vi.fn<() => void>();
});

afterEach(() => cleanup());

const open = async (
  preview: GroupSendPreview | null,
  {
    isAdmin = false,
    sendSwitchOn = true,
    scope = undefined as 'g' | 'a' | undefined,
    encrypts = true as boolean | null,
  } = {}
) => {
  await act(async () => {
    render(
      <Provider store={store}>
        <ReticulumDiscussionDialog
          canWrite
          channelId="general"
          compressingGif={false}
          e2e={
            preview
              ? threadReplyE2eState({
                  preview,
                  sendSwitchOn,
                  encrypts,
                  groupId: GROUP,
                  isAdmin,
                  scope,
                  onRetry,
                })
              : null
          }
          files={[]}
          loading={false}
          membersWithNames={[]}
          messages={[{ signature: 'root', text: 'root' }]}
          myAddress={ACCOUNT}
          onClose={vi.fn()}
          onRemoveFile={vi.fn()}
          onSelectFiles={vi.fn()}
          onSend={onSend}
          onTypingChange={vi.fn()}
          open
          preparingFile={false}
          replyCount={1}
          selectedGroup={GROUP}
        />
      </Provider>
    );
  });
};

const sendButton = (hidden = false) =>
  screen.getByRole('button', { name: 'Send', hidden }) as HTMLButtonElement;

const pressSend = async (hidden = false) => {
  await act(async () => {
    fireEvent.click(sendButton(hidden));
  });
};

describe("the thread dialog's reply box in a group that encrypts", () => {
  it('gives a member the group key leaves out the not-covered panel, and sends nothing', async () => {
    await open({ mode: 'wait', reason: 'not_covered' });
    expect(screen.getByTestId('group-e2e-not-covered')).toBeTruthy();
    expect(
      screen.getByTestId('notify-admins').getAttribute('data-reason')
    ).toBe('r');
    // The reply box stands aside (the reply kept in it), and refuses.
    expect(screen.queryByRole('button', { name: 'Send' })).toBeNull();
    expect(sendButton(true).disabled).toBe(true);
    expect(
      screen.getByTestId('reply-editor').getAttribute('data-disable-enter')
    ).toBe('true');
    await pressSend(true);
    expect(onSend).not.toHaveBeenCalled();
    expect(screen.queryByTestId('group-e2e-composer-notice')).toBeNull();
  });

  it("says only that the reply waits, without the panel, where it can't be told whether the group encrypts", async () => {
    // Others may still send plain there, so new messages may be readable.
    await open({ mode: 'wait', reason: 'not_covered' }, { encrypts: null });
    expect(screen.queryByTestId('group-e2e-not-covered')).toBeNull();
    expect(
      screen.getByText(
        "You'll be able to write here once an admin adds you to the group key."
      )
    ).toBeTruthy();
    expect(
      screen.getByTestId('notify-admins').getAttribute('data-reason')
    ).toBe('r');
    expect(sendButton().disabled).toBe(true);
    await pressSend();
    expect(onSend).not.toHaveBeenCalled();
  });

  it("says a key that couldn't be checked, with Retry, and keeps the reply", async () => {
    await open({ mode: 'wait', reason: 'check_failed' });
    expect(
      screen.getByText(
        "Couldn't check the group key, so messages can't be sent here yet."
      )
    ).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(sendButton().disabled).toBe(true);
    await pressSend();
    expect(onSend).not.toHaveBeenCalled();
    expect(screen.queryByTestId('group-e2e-not-covered')).toBeNull();
  });

  it('offers an admin "Create the admin key" for a reply under an admins-only message', async () => {
    store.set(groupE2eKeyStatesAtom, {
      account: ACCOUNT,
      states: {
        [String(GROUP)]: {
          g: { state: 'covered', marked: true, keyNumber: 3 },
          a: { state: 'no_key', marked: true },
        },
      },
    });
    await open({ mode: 'wait', reason: 'no_admin_key' }, { isAdmin: true });
    expect(screen.getByTestId('publish-button').getAttribute('data-kind')).toBe(
      'create_admin_key'
    );
    expect(sendButton().disabled).toBe(true);
  });

  it('offers an admin the button that makes the group key where none was found, beside Retry', async () => {
    await open({ mode: 'wait', reason: 'no_file' }, { isAdmin: true });
    const button = screen.getByTestId('publish-button');
    expect(button.getAttribute('data-kind')).toBe('turn_on');
    expect(button.getAttribute('data-scope')).toBe('g');
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(sendButton().disabled).toBe(true);
    cleanup();
    // A member is told an admin needs to make it, and can notify them.
    await open({ mode: 'wait', reason: 'no_file' });
    expect(
      screen.getByText(
        "This group's key wasn't found, so messages can't be sent here yet. An admin needs to make it."
      )
    ).toBeTruthy();
    expect(screen.getByTestId('notify-admins')).toBeTruthy();
    expect(screen.queryByTestId('publish-button')).toBeNull();
  });

  it("makes a new key of the reply's own list where the newest came from a former admin", async () => {
    const withheld = {
      state: 'covered',
      marked: true,
      keyNumber: 4,
      currentKeyNumber: 1,
      sendingKeyWithheld: 'newest_key_not_current',
    } as const;
    store.set(groupE2eKeyStatesAtom, {
      account: ACCOUNT,
      states: {
        [String(GROUP)]: {
          g: { ...withheld, keyNumber: 6, currentKeyNumber: 3 },
          a: withheld,
        },
      },
    });
    // Both lists say so: the reply under an admins-only root waits on `a`.
    await open(
      { mode: 'wait', reason: 'newest_key_not_current' },
      { isAdmin: true, scope: 'a' }
    );
    const button = screen.getByTestId('publish-button');
    expect(button.getAttribute('data-kind')).toBe('update');
    expect(button.getAttribute('data-scope')).toBe('a');
    expect(sendButton().disabled).toBe(true);
    await pressSend();
    expect(onSend).not.toHaveBeenCalled();
  });

  it('says a reply sealed for admins only is for admins only, and sends it', async () => {
    await open({ mode: 'seal', scope: 'a', keyNumber: 1 }, { isAdmin: true });
    expect(screen.getByTestId('admins-only-badge')).toBeTruthy();
    expect(
      screen.getByTestId('reply-editor').getAttribute('data-placeholder')
    ).toBe('Message the admins (only admins will see it)');
    expect(screen.queryByTestId('group-e2e-composer-notice')).toBeNull();
    expect(sendButton().disabled).toBe(false);
    await pressSend();
    expect(onSend).toHaveBeenCalledTimes(1);
  });

  it('lets a reply waiting for a newer key go (it waits for it when sent)', async () => {
    await open({ mode: 'wait', reason: 'awaiting_key', until: Date.now() + 1 });
    expect(screen.getByText('Getting the new group key…')).toBeTruthy();
    expect(sendButton().disabled).toBe(false);
  });

  it('shows nothing of this for a reply that goes plain or sealed with the group key', async () => {
    for (const preview of [
      null,
      { mode: 'plain' } as const,
      { mode: 'seal', scope: 'g', keyNumber: 3 } as const,
    ]) {
      await open(preview);
      expect(screen.queryByTestId('group-e2e-composer-notice')).toBeNull();
      expect(screen.queryByTestId('group-e2e-not-covered')).toBeNull();
      expect(screen.queryByTestId('admins-only-badge')).toBeNull();
      expect(
        screen.getByTestId('reply-editor').getAttribute('data-placeholder')
      ).toBe('Reply to discussion...');
      expect(sendButton().disabled).toBe(false);
      cleanup();
    }
  });
});
