import { act, cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
// Initialises the shared i18n instance so useTranslation resolves real strings.
import '../../i18n/i18n';
import { MessageItemComponent } from './MessageItem';

// A group key or admin key update note in the chat (groupKeyUpdateNotice.ts):
// drawn as the group's orange card only when an admin of the group sent it.

vi.mock('../../utils/globalApi', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getBaseApiReact: () => 'http://node',
}));

const ADMIN = 'QAdminAccountPlaceholder000000000';
const MEMBER = 'QMemberAccountPlaceholder00000000';

const note = (sender: string) => ({
  signature: 'event-1',
  id: 'event-1',
  sender,
  senderName: 'Publisher',
  timestamp: 1_700_000_000_000,
  groupId: 42,
  channelId: 'general',
  eventType: 'message',
  reticulumChat: true,
  text: '<p>FALLBACK TEXT</p>',
  messageText: '<p>FALLBACK TEXT</p>',
  decryptedData: {
    messageText: '<p>FALLBACK TEXT</p>',
    qchatSystem: {
      type: 'group-key-update',
      groupId: 42,
      scope: 'g',
      keyNumber: 6,
      updatedBy: sender,
      updatedByName: 'Group-Admin',
      reasons: ['members_joined', 'members_left'],
      added: [{ address: MEMBER, name: 'New-Member' }],
      removed: [
        {
          address: 'QGonePlaceholder00000000000000000',
          name: '',
          why: 'kicked',
        },
      ],
    },
  },
});

const renderItem = async (
  message: Record<string, unknown>,
  roles: Record<string, 'owner' | 'admin'>
) => {
  await act(async () => {
    render(
      <MessageItemComponent
        handleReaction={vi.fn()}
        isLast={false}
        isPrivate
        isTemp={false}
        isUpdating={false}
        lastSignature=""
        message={message as any}
        myAddress="Qreader"
        onEdit={vi.fn()}
        onReply={vi.fn()}
        onSeen={vi.fn()}
        reactions={null}
        reply={null}
        replyIndex={-1}
        reticulumChatEnabled
        reticulumGroupDisplayName="Builders"
        reticulumMemberRolesByAddress={roles}
        reticulumMemberRolesReady
        scrollToItem={vi.fn()}
      />
    );
  });
};

const CORE_NAMES: Record<string, string> = {
  [ADMIN]: 'Group-Admin',
  [MEMBER]: 'New-Member',
};

beforeEach(() => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => ({
      ok: true,
      status: 200,
      json: async () => ({
        name: CORE_NAMES[
          decodeURIComponent(String(url).split('/').pop() ?? '')
        ],
      }),
    }))
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('a key update note in the chat', () => {
  it("from an admin: the group's card, saying who, what, why and who", async () => {
    await renderItem(note(ADMIN), { [ADMIN]: 'admin' });
    const card = screen.getByTestId('group-key-update-notice');
    expect(
      await within(card).findByText('Group-Admin updated the group key')
    ).toBeTruthy();
    expect(within(card).getByText('key 6')).toBeTruthy();
    expect(
      within(card).getByText('New members can now read the chat.')
    ).toBeTruthy();
    expect(
      await within(card).findByRole('img', { name: 'New-Member' })
    ).toBeTruthy();
    expect(within(card).getByRole('list', { name: 'added' })).toHaveTextContent(
      'New-Member'
    );
    const removed = within(card).getByRole('list', { name: 'removed' });
    expect(removed).toHaveTextContent('QGonePl…00000');
    expect(removed).toHaveTextContent('removed by an admin');
    expect(
      within(card).getByRole('img', { name: 'New-Member' })
    ).toHaveAttribute(
      'src',
      'http://node/arbitrary/THUMBNAIL/New-Member/qortal_avatar?async=true'
    );
    expect(screen.queryByText('FALLBACK TEXT')).toBeNull();
    // Shown as the group's.
    expect(screen.getByText('Builders')).toBeTruthy();
  });

  it('from a member: just its text, as their message', async () => {
    await renderItem(note(MEMBER), { [ADMIN]: 'admin' });
    expect(screen.queryByTestId('group-key-update-notice')).toBeNull();
    expect(screen.getByText('FALLBACK TEXT')).toBeTruthy();
  });

  it('naming someone else as its updater: just its text', async () => {
    const forged = note(ADMIN);
    (forged.decryptedData.qchatSystem as any).updatedBy = MEMBER;
    await renderItem(forged, { [ADMIN]: 'admin' });
    expect(screen.queryByTestId('group-key-update-notice')).toBeNull();
  });

  it('names people as Core does, never as the note says', async () => {
    const forged = note(ADMIN);
    const system = forged.decryptedData.qchatSystem as any;
    system.updatedByName = 'Someone-Else';
    system.added = [
      { address: 'QUnregisteredPlaceholder000000000', name: 'Famous-Name' },
    ];
    await renderItem(forged, { [ADMIN]: 'admin' });
    const card = screen.getByTestId('group-key-update-notice');
    expect(
      await within(card).findByText('Group-Admin updated the group key')
    ).toBeTruthy();
    expect(within(card).queryByText(/Someone-Else/)).toBeNull();
    expect(within(card).queryByText('Famous-Name')).toBeNull();
    expect(within(card).getByText('QUnregi…00000')).toBeTruthy();
    expect(within(card).queryByRole('img', { name: 'Famous-Name' })).toBeNull();
  });

  it('names twelve people in a list, then counts the rest', async () => {
    const many = note(ADMIN);
    (many.decryptedData.qchatSystem as any).added = Array.from(
      { length: 15 },
      (_, index) => ({
        address: `QAddedMember${index}Placeholder00000000`,
        name: '',
      })
    );
    await renderItem(many, { [ADMIN]: 'admin' });
    const added = within(
      screen.getByTestId('group-key-update-notice')
    ).getByRole('list', { name: 'added' });
    expect(within(added).getAllByRole('listitem')).toHaveLength(13);
    expect(added).toHaveTextContent('and 3 more');
  });
});
