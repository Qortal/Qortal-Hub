import { act, renderHook } from '@testing-library/react';
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
} from 'vitest';

vi.mock('../../App', () => ({ getBaseApiReact: () => 'http://node' }));

import {
  pendingGroupKeyUpdateNotices,
  queueGroupKeyUpdateNotice,
  type PendingGroupKeyUpdate,
} from '../Group/groupKeyUpdateNotice';
import type { GroupSendPreview } from './groupE2eSend';
import {
  GROUP_KEY_UPDATE_NOTICE_RETRY_MS,
  useGroupKeyUpdateNoticeSender,
  type GroupKeyUpdateNoticePublish,
} from './useGroupKeyUpdateNoticeSender';

const ADMIN = 'QAdminAccountPlaceholder000000000';
const JOINED = 'QJoinedMemberPlaceholder000000000';

const pending = (
  fields: Partial<PendingGroupKeyUpdate> = {}
): PendingGroupKeyUpdate => ({
  account: ADMIN,
  groupId: 7,
  scope: 'g',
  keyNumber: 5,
  first: false,
  recipients: [ADMIN, JOINED],
  previousRecipients: [ADMIN],
  previousPublishedAt: 1_000,
  notCurrent: false,
  at: Date.now(),
  ...fields,
});

async function flush() {
  await act(async () => {
    for (let i = 0; i < 40; i += 1) await Promise.resolve();
  });
}

let publish: Mock<GroupKeyUpdateNoticePublish>;

const run = (initial: {
  preview: GroupSendPreview;
  messages?: any[];
  enabled?: boolean;
}) =>
  renderHook(
    (props: { preview: GroupSendPreview; messages: any[]; enabled: boolean }) =>
      useGroupKeyUpdateNoticeSender({
        enabled: props.enabled,
        groupId: 7,
        myAddress: ADMIN,
        generalChannelId: 'general',
        messages: props.messages,
        preview: () => props.preview,
        publish,
        wake: JSON.stringify(props.preview),
      }),
    {
      initialProps: {
        preview: initial.preview,
        messages: initial.messages ?? [],
        enabled: initial.enabled ?? true,
      },
    }
  );

beforeEach(() => {
  window.localStorage.clear();
  publish = vi.fn<GroupKeyUpdateNoticePublish>(async () => ({
    success: true,
  }));
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => ({
      ok: true,
      status: 200,
      json: async () =>
        String(url).includes('/groups/members/7')
          ? { members: [{ member: ADMIN }, { member: JOINED }] }
          : String(url).includes('/groups/bans/7')
            ? []
            : { name: '' },
    }))
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const sealWith = (keyNumber: number): GroupSendPreview => ({
  mode: 'seal',
  scope: 'g',
  keyNumber,
});

describe("posting a key's note in the group's general channel", () => {
  it('waits until this Hub seals with the new key, then posts it once', async () => {
    queueGroupKeyUpdateNotice(pending());
    const hook = run({ preview: sealWith(4) });
    await flush();
    expect(publish).not.toHaveBeenCalled();

    hook.rerender({ preview: sealWith(5), messages: [], enabled: true });
    await flush();
    expect(publish).toHaveBeenCalledTimes(1);
    const input = publish.mock.calls[0][0];
    expect(input).toMatchObject({ channelId: 'general', eventType: 'message' });
    const payload = JSON.parse(
      typeof input.payload === 'function'
        ? input.payload({ mentionTargets: [] })
        : input.payload
    );
    expect(payload.qchatSystem).toMatchObject({
      type: 'group-key-update',
      groupId: 7,
      scope: 'g',
      keyNumber: 5,
      updatedBy: ADMIN,
      added: [{ address: JOINED }],
    });
    expect(payload.messageText).toContain('updated the group key (key 5)');
    expect(pendingGroupKeyUpdateNotices(ADMIN, 7)).toEqual([]);
  });

  it("doesn't try while a send would wait", async () => {
    queueGroupKeyUpdateNotice(pending());
    run({ preview: { mode: 'wait', reason: 'checking' } });
    await flush();
    expect(publish).not.toHaveBeenCalled();
    expect(pendingGroupKeyUpdateNotices(ADMIN, 7)).toHaveLength(1);
  });

  it('posts an admin key note with the group key held now', async () => {
    queueGroupKeyUpdateNotice(pending({ scope: 'a', keyNumber: 9 }));
    run({ preview: sealWith(2) });
    await flush();
    expect(publish).toHaveBeenCalledTimes(1);
  });

  it('keeps the note when the post fails, and tries again later', async () => {
    publish.mockResolvedValueOnce({ success: false, error: 'busy' });
    queueGroupKeyUpdateNotice(pending());
    const hook = run({ preview: sealWith(5) });
    await flush();
    expect(pendingGroupKeyUpdateNotices(ADMIN, 7)).toHaveLength(1);
    hook.rerender({ preview: sealWith(6), messages: [], enabled: true });
    await flush();
    expect(publish).toHaveBeenCalledTimes(2);
    expect(pendingGroupKeyUpdateNotices(ADMIN, 7)).toEqual([]);
  });

  it('drops a note already among the loaded messages', async () => {
    queueGroupKeyUpdateNotice(pending());
    run({
      preview: sealWith(5),
      messages: [
        {
          sender: ADMIN,
          qchatSystem: {
            type: 'group-key-update',
            groupId: 7,
            scope: 'g',
            keyNumber: 5,
          },
        },
      ],
    });
    await flush();
    expect(publish).not.toHaveBeenCalled();
    expect(pendingGroupKeyUpdateNotices(ADMIN, 7)).toEqual([]);
  });

  it("drops the note, never posting it plain, where the group's chat doesn't encrypt", async () => {
    queueGroupKeyUpdateNotice(pending());
    run({ preview: { mode: 'plain' } });
    await flush();
    expect(publish).not.toHaveBeenCalled();
    expect(pendingGroupKeyUpdateNotices(ADMIN, 7)).toEqual([]);
  });

  it('tries a failed post again a minute later, with nothing else changing', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      publish.mockResolvedValueOnce({ success: false, error: 'busy' });
      queueGroupKeyUpdateNotice(pending());
      run({ preview: sealWith(5) });
      await flush();
      expect(publish).toHaveBeenCalledTimes(1);
      await act(async () => {
        vi.advanceTimersByTime(GROUP_KEY_UPDATE_NOTICE_RETRY_MS);
      });
      await flush();
      expect(publish).toHaveBeenCalledTimes(2);
      expect(pendingGroupKeyUpdateNotices(ADMIN, 7)).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('posts nothing while off (Hub locked, roles not known)', async () => {
    queueGroupKeyUpdateNotice(pending());
    run({ preview: sealWith(5), enabled: false });
    await flush();
    expect(publish).not.toHaveBeenCalled();
  });
});
