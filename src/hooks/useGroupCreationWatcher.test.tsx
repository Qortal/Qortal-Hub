import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import type { ReactNode } from 'react';
import {
  groupJoinBumpTimestampsAtom,
  memberGroupsAtom,
  memberGroupsLoadedAddressAtom,
  reticulumChatEnabledAtom,
} from '../atoms/global';
import {
  persistReticulumGroupOrder,
  readReticulumGroupOrder,
} from '../components/Group/reticulumGroupRail';
import { useBumpNewlyJoinedGroups } from './useBumpNewlyJoinedGroups';
import { appLockedAtom } from '../atoms/presence';
import {
  createdGroupAvatarPreviewsAtom,
  GROUP_CREATION_FAILED_POLL_MS,
  GROUP_CREATION_FAILED_RECHECK_MS,
  GROUP_CREATION_POLL_MS,
  GROUP_CREATION_UNSEEN_LIMIT_MS,
  groupCreationsAtom,
  groupCreationStorageKey,
  loadGroupCreations,
  saveGroupCreations,
  visibleGroupCreations,
  type GroupCreation,
} from '../components/Group/groupCreation';
import {
  GROUP_AVATAR_CHECK_TIMEOUT_MS,
  runGroupCreationStep,
  useGroupCreationWatcher,
  type GroupCreationStepDeps,
} from './useGroupCreationWatcher';

vi.mock('react-i18next', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-i18next')>();
  return {
    ...actual,
    useTranslation: () => ({
      t: (key: string, options?: Record<string, unknown>) =>
        options?.group_name ? `${key}|${options.group_name}` : key,
    }),
  };
});

vi.mock('../App', () => ({
  getBaseApiReact: () => 'http://127.0.0.1:12391',
}));

const ME = 'QMyAddress1111111111111111111111111';
const OTHER = 'QOtherAddress111111111111111111111';
const START = 1_700_000_000_000;

const creation = (overrides: Partial<GroupCreation> = {}): GroupCreation => ({
  createdAt: START,
  creatorAddress: ME,
  groupName: 'Night Owls',
  isOpen: true,
  signature: 'sig-1',
  status: 'pending',
  ...overrides,
});

const avatar = {
  base64: 'UklGRgAAAABXRUJQ',
  mimeType: 'image/webp',
  status: 'waiting' as const,
};

type Answers = Record<string, { status: number; body: unknown } | Error>;

/** A fake node: answers by path, changeable between steps. */
const fakeDeps = (answers: Answers, now = () => START) => {
  const getJson = vi.fn(async (path: string) => {
    const answer = answers[path];
    if (answer instanceof Error) throw answer;
    return answer ?? { status: 404, body: { error: 311 } };
  });
  const publishAvatar = vi.fn(async () => {});
  const deps: GroupCreationStepDeps = { getJson, now, publishAvatar };
  return { deps, getJson, publishAvatar };
};

const txPath = (signature = 'sig-1') => `/transactions/signature/${signature}`;
const membersPath = `/groups/member/${ME}`;

const confirmedTx = (groupId: number | null = 42) => ({
  status: 200,
  body: {
    blockHeight: 2_000_000,
    groupId,
    signature: 'sig-1',
    type: 'CREATE_GROUP',
  },
});
const unconfirmedTx = {
  status: 200,
  body: { signature: 'sig-1', type: 'CREATE_GROUP' },
};
const nodeGroups = {
  status: 200,
  body: [
    {
      groupId: 42,
      groupName: 'Night Owls',
      isOpen: true,
      owner: ME,
      ownerPrimaryName: 'publisher',
    },
  ],
};

describe('runGroupCreationStep', () => {
  it('keeps an unconfirmed creation pending and notes Core still has it', async () => {
    const { deps } = fakeDeps({ [txPath()]: unconfirmedTx });
    const result = await runGroupCreationStep(creation(), deps);
    expect(result.outcome).toBeUndefined();
    expect(result.memberGroup).toBeUndefined();
    expect(result.entry).toMatchObject({ seenAt: START, status: 'pending' });
  });

  it('confirms: the group row comes from the node and the entry is done', async () => {
    const { deps } = fakeDeps({
      [txPath()]: confirmedTx(),
      [membersPath]: nodeGroups,
    });
    const result = await runGroupCreationStep(creation(), deps);
    expect(result.outcome).toBe('confirmed');
    expect(result.entry).toBeNull();
    expect(result.memberGroup).toMatchObject({
      groupId: 42,
      ownerPrimaryName: 'publisher',
    });
  });

  it('keeps a confirmed entry while its avatar is still to publish', async () => {
    const { deps, publishAvatar } = fakeDeps({
      [txPath()]: confirmedTx(),
      [membersPath]: nodeGroups,
    });
    const result = await runGroupCreationStep(creation({ avatar }), deps);
    expect(result.entry).toMatchObject({
      avatar: { status: 'waiting' },
      groupId: 42,
      status: 'confirmed',
    });
    expect(publishAvatar).not.toHaveBeenCalled();
  });

  it('confirms with the minimal row when the node lists no groups yet', async () => {
    const { deps } = fakeDeps({
      [txPath()]: confirmedTx(),
      [membersPath]: new Error('offline'),
    });
    const result = await runGroupCreationStep(
      creation({ isOpen: false }),
      deps
    );
    expect(result.memberGroup).toEqual({
      groupId: 42,
      groupName: 'Night Owls',
      isOpen: false,
      owner: ME,
    });
  });

  it('finds the id by name when the transaction carries none', async () => {
    const { deps } = fakeDeps({
      [txPath()]: confirmedTx(null),
      [membersPath]: nodeGroups,
    });
    const result = await runGroupCreationStep(creation(), deps);
    expect(result.outcome).toBe('confirmed');
    expect(result.memberGroup).toMatchObject({ groupId: 42 });
  });

  it('waits when the id is in neither the transaction nor the list', async () => {
    const { deps } = fakeDeps({
      [txPath()]: confirmedTx(null),
      [membersPath]: { status: 200, body: [] },
    });
    const result = await runGroupCreationStep(creation(), deps);
    expect(result.outcome).toBeUndefined();
    expect(result.entry?.status).toBe('pending');
  });

  it('fails a transaction Core never knew, after the grace time', async () => {
    const { deps } = fakeDeps({}, () => START + GROUP_CREATION_UNSEEN_LIMIT_MS);
    const result = await runGroupCreationStep(creation(), deps);
    expect(result.outcome).toBe('failed');
    expect(result.entry?.status).toBe('failed');
  });

  it('changes nothing while the node is unreachable', async () => {
    const entry = creation();
    const { deps } = fakeDeps(
      { [txPath()]: new Error('ECONNREFUSED') },
      () => START + 10 * GROUP_CREATION_UNSEEN_LIMIT_MS
    );
    const result = await runGroupCreationStep(entry, deps);
    expect(result).toEqual({ entry });
  });

  it("publishes a confirmed group's avatar under its group id", async () => {
    const { deps, getJson, publishAvatar } = fakeDeps({});
    const result = await runGroupCreationStep(
      creation({ avatar, groupId: 42, status: 'confirmed' }),
      deps
    );
    expect(publishAvatar).toHaveBeenCalledWith({
      base64: avatar.base64,
      identifier: 'qortal_group_avatar_42',
    });
    expect(getJson).not.toHaveBeenCalled();
    expect(result).toEqual({ avatar: { ok: true }, entry: null });
  });

  it('reports a failed avatar publish with its reason', async () => {
    const { deps, publishAvatar } = fakeDeps({});
    publishAvatar.mockRejectedValueOnce('insufficient balance');
    const result = await runGroupCreationStep(
      creation({ avatar, groupId: 42, status: 'confirmed' }),
      deps
    );
    expect(result).toEqual({
      avatar: { error: 'insufficient balance', ok: false },
      entry: null,
    });
  });

  it('after a quit mid-publish, asks the node first and never pays twice', async () => {
    const interrupted = creation({
      avatar: { ...avatar, interrupted: true },
      groupId: 42,
      status: 'confirmed',
    });

    const already = fakeDeps({});
    already.deps.avatarPublished = vi.fn(async () => true);
    expect(await runGroupCreationStep(interrupted, already.deps)).toEqual({
      avatar: { ok: true },
      entry: null,
    });
    expect(already.deps.avatarPublished).toHaveBeenCalledWith(
      'qortal_group_avatar_42'
    );
    expect(already.publishAvatar).not.toHaveBeenCalled();

    for (const answer of [
      async () => null,
      async (): Promise<boolean | null> => {
        throw new Error('offline');
      },
    ]) {
      const unsure = fakeDeps({});
      unsure.deps.avatarPublished = vi.fn(answer);
      const result = await runGroupCreationStep(interrupted, unsure.deps);
      expect(unsure.publishAvatar).not.toHaveBeenCalled();
      expect(result.entry?.avatar).toMatchObject({
        interrupted: true,
        status: 'waiting',
      });
    }
    // No way to ask at all: wait as well.
    const noCheck = fakeDeps({});
    await runGroupCreationStep(interrupted, noCheck.deps);
    expect(noCheck.publishAvatar).not.toHaveBeenCalled();

    const notYet = fakeDeps({});
    notYet.deps.avatarPublished = vi.fn(async () => false);
    expect(await runGroupCreationStep(interrupted, notYet.deps)).toEqual({
      avatar: { ok: true },
      entry: null,
    });
    expect(notYet.publishAvatar).toHaveBeenCalledTimes(1);
  });

  it('after asking the node, publishes only while its run still holds', async () => {
    const interrupted = creation({
      avatar: { ...avatar, interrupted: true },
      groupId: 42,
      status: 'confirmed',
    });
    let current = true;
    const { deps, publishAvatar } = fakeDeps({});
    deps.avatarPublished = vi.fn(async () => {
      // Signed out, or Hub locked, while the node answered.
      current = false;
      return false;
    });
    const result = await runGroupCreationStep(interrupted, deps, () => current);
    expect(publishAvatar).not.toHaveBeenCalled();
    expect(result.avatar).toBeUndefined();
    expect(result.entry?.avatar).toMatchObject({
      interrupted: true,
      status: 'waiting',
    });
  });

  it('keeps a failed entry failed, without a second note, while the node still lacks it', async () => {
    const entry = creation({ status: 'failed' });
    const { deps, getJson } = fakeDeps({});
    expect(await runGroupCreationStep(entry, deps)).toEqual({ entry });
    expect(getJson).toHaveBeenCalledWith(txPath());
  });

  it('turns a failed entry into the group once the node has its block', async () => {
    const { deps } = fakeDeps({
      [txPath()]: confirmedTx(),
      [membersPath]: nodeGroups,
    });
    const result = await runGroupCreationStep(
      creation({ status: 'failed' }),
      deps
    );
    expect(result.outcome).toBe('confirmed');
    expect(result.memberGroup).toMatchObject({ groupId: 42 });
  });
});

describe('useGroupCreationWatcher', () => {
  let snackbars: Array<{ message: string; type: string }>;
  const onSnackbar = (event: Event) => {
    snackbars.push((event as CustomEvent).detail);
  };

  beforeEach(() => {
    vi.useFakeTimers({ now: START });
    snackbars = [];
    document.addEventListener('openGlobalSnackBar', onSnackbar);
  });

  afterEach(() => {
    document.removeEventListener('openGlobalSnackBar', onSnackbar);
    vi.useRealTimers();
    window.localStorage.clear();
  });

  const mount = (
    store: ReturnType<typeof createStore>,
    deps: GroupCreationStepDeps,
    address: string = ME
  ) => {
    const wrapper = ({ children }: { children: ReactNode }) => (
      <Provider store={store}>{children}</Provider>
    );
    return renderHook(
      ({ who }: { who: string }) => useGroupCreationWatcher(who, deps),
      { initialProps: { who: address }, wrapper }
    );
  };

  const flush = async (ms = 0) => {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  };

  it('pending → confirmed: the group joins the member list and the entry goes', async () => {
    const store = createStore();
    store.set(memberGroupsAtom, [{ groupId: 7, groupName: 'Old' }]);
    store.set(memberGroupsLoadedAddressAtom, ME);
    store.set(groupCreationsAtom, [creation()]);
    const answers: Answers = { [txPath()]: unconfirmedTx };
    const { deps, getJson } = fakeDeps(answers, () => Date.now());
    mount(store, deps);

    await flush();
    expect(getJson).toHaveBeenCalledWith(txPath());
    expect(store.get(groupCreationsAtom)[0]).toMatchObject({
      seenAt: START,
      status: 'pending',
    });
    expect(store.get(memberGroupsAtom)).toHaveLength(1);
    // Kept across a restart while pending.
    expect(loadGroupCreations(ME)).toHaveLength(1);

    answers[txPath()] = confirmedTx();
    answers[membersPath] = nodeGroups;
    await flush(GROUP_CREATION_POLL_MS);

    expect(store.get(memberGroupsAtom).map((g: any) => g.groupId)).toEqual([
      42, 7,
    ]);
    expect(store.get(groupCreationsAtom)).toEqual([]);
    expect(window.localStorage.getItem(groupCreationStorageKey(ME))).toBe(null);
    expect(snackbars).toEqual([
      {
        message: 'group:add_group.ready_message|Night Owls',
        type: 'success',
      },
    ]);

    // Nothing left to follow: no more requests.
    getJson.mockClear();
    await flush(GROUP_CREATION_POLL_MS * 3);
    expect(getJson).not.toHaveBeenCalled();
  });

  it('publishes the avatar once after confirmation and keeps its picture', async () => {
    const store = createStore();
    store.set(groupCreationsAtom, [creation({ avatar })]);
    const { deps, publishAvatar } = fakeDeps(
      { [txPath()]: confirmedTx(), [membersPath]: nodeGroups },
      () => Date.now()
    );
    mount(store, deps);

    await flush();
    expect(store.get(createdGroupAvatarPreviewsAtom)).toEqual({
      '42': `data:image/webp;base64,${avatar.base64}`,
    });
    expect(store.get(groupCreationsAtom)[0]).toMatchObject({
      groupId: 42,
      status: 'confirmed',
    });

    await flush(GROUP_CREATION_POLL_MS);
    expect(publishAvatar).toHaveBeenCalledTimes(1);
    expect(publishAvatar).toHaveBeenCalledWith({
      base64: avatar.base64,
      identifier: 'qortal_group_avatar_42',
    });
    expect(store.get(groupCreationsAtom)).toEqual([]);

    await flush(GROUP_CREATION_POLL_MS * 3);
    expect(publishAvatar).toHaveBeenCalledTimes(1);
  });

  it('never publishes twice while one publish is still running', async () => {
    const store = createStore();
    store.set(groupCreationsAtom, [
      creation({ avatar, groupId: 42, status: 'confirmed' }),
    ]);
    let finish: () => void = () => {};
    const { deps, publishAvatar } = fakeDeps({}, () => Date.now());
    publishAvatar.mockImplementation(
      () => new Promise<void>((resolve) => (finish = resolve))
    );
    mount(store, deps);

    await flush();
    await flush(GROUP_CREATION_POLL_MS * 4);
    expect(publishAvatar).toHaveBeenCalledTimes(1);
    expect(store.get(groupCreationsAtom)[0].avatar?.status).toBe('publishing');

    await act(async () => finish());
    await flush();
    expect(store.get(groupCreationsAtom)).toEqual([]);
  });

  it('says so when the avatar publish fails, and drops the unpublished picture', async () => {
    const store = createStore();
    store.set(groupCreationsAtom, [
      creation({ avatar, groupId: 42, status: 'confirmed' }),
    ]);
    store.set(createdGroupAvatarPreviewsAtom, {
      '42': 'data:image/webp;base64,AAAA',
      '7': 'data:image/webp;base64,BBBB',
    });
    const { deps, publishAvatar } = fakeDeps({}, () => Date.now());
    publishAvatar.mockRejectedValueOnce(new Error('node busy'));
    mount(store, deps);

    await flush();
    expect(store.get(groupCreationsAtom)).toEqual([]);
    expect(store.get(createdGroupAvatarPreviewsAtom)).toEqual({
      '7': 'data:image/webp;base64,BBBB',
    });
    expect(snackbars).toEqual([
      {
        message: 'group:add_group.avatar_publish_failed|Night Owls',
        type: 'error',
      },
    ]);
  });

  it('with Reticulum chat off, the failed note does not point to Update group', async () => {
    const store = createStore();
    // Update group is only in the menu of the group's Reticulum chat.
    store.set(reticulumChatEnabledAtom, false);
    store.set(groupCreationsAtom, [
      creation({ avatar, groupId: 42, status: 'confirmed' }),
    ]);
    const { deps, publishAvatar } = fakeDeps({}, () => Date.now());
    publishAvatar.mockRejectedValueOnce(new Error('node busy'));
    mount(store, deps);

    await flush();
    expect(snackbars).toEqual([
      {
        message:
          'group:add_group.avatar_publish_failed_no_update_group|Night Owls',
        type: 'error',
      },
    ]);
  });

  it('marks a dropped transaction failed, says so, and then asks only once a minute', async () => {
    const store = createStore();
    store.set(groupCreationsAtom, [creation()]);
    const { deps, getJson } = fakeDeps({ [txPath()]: unconfirmedTx }, () =>
      Date.now()
    );
    mount(store, deps);
    await flush();

    // Core forgets it for longer than the dropped limit.
    getJson.mockImplementation(async () => ({
      status: 404,
      body: { error: 311 },
    }));
    await flush(70_000);

    expect(store.get(groupCreationsAtom)[0].status).toBe('failed');
    expect(snackbars).toEqual([
      {
        message: 'group:add_group.failed_maybe_message|Night Owls',
        type: 'error',
      },
    ]);
    expect(store.get(memberGroupsAtom)).toEqual([]);

    getJson.mockClear();
    await flush(GROUP_CREATION_POLL_MS * 3);
    expect(getJson).not.toHaveBeenCalled();
    // A failed entry stays listed (and stored) until the user removes it.
    expect(loadGroupCreations(ME)[0].status).toBe('failed');

    await flush(GROUP_CREATION_FAILED_POLL_MS);
    expect(getJson).toHaveBeenCalledTimes(1);
    expect(getJson).toHaveBeenCalledWith(txPath());
    expect(snackbars).toHaveLength(1);
  });

  it('a failed creation becomes the group once the node Hub reads from has its block', async () => {
    const store = createStore();
    store.set(memberGroupsAtom, [{ groupId: 7, groupName: 'Old' }]);
    store.set(memberGroupsLoadedAddressAtom, ME);
    store.set(groupCreationsAtom, [creation()]);
    const answers: Answers = { [txPath()]: unconfirmedTx };
    const { deps } = fakeDeps(answers, () => Date.now());
    mount(store, deps);
    await flush();

    // The node Hub reads from lacks the transaction for over a minute: it
    // is still behind the one that took it (another node was picked).
    answers[txPath()] = { status: 404, body: { error: 311 } };
    await flush(70_000);
    expect(store.get(groupCreationsAtom)[0].status).toBe('failed');

    // That node catches up: the block with the transaction is there.
    answers[txPath()] = confirmedTx();
    answers[membersPath] = nodeGroups;
    await flush(GROUP_CREATION_FAILED_POLL_MS);

    expect(store.get(memberGroupsAtom).map((g: any) => g.groupId)).toEqual([
      42, 7,
    ]);
    expect(
      visibleGroupCreations(
        store.get(groupCreationsAtom),
        ME,
        store.get(memberGroupsAtom)
      )
    ).toEqual([]);
    expect(loadGroupCreations(ME)).toEqual([]);
    expect(snackbars.map((note) => note.message)).toEqual([
      'group:add_group.failed_maybe_message|Night Owls',
      'group:add_group.ready_message|Night Owls',
    ]);
  });

  it('a failed creation is asked about from the next sign-in, for a day after Create', async () => {
    saveGroupCreations(ME, [creation({ status: 'failed' })]);
    const store = createStore();
    const { deps, getJson } = fakeDeps({}, () => Date.now());
    mount(store, deps);
    await flush();
    expect(getJson).toHaveBeenCalledTimes(1);

    // A day after Create, Core can no longer put it in a block.
    vi.setSystemTime(START + GROUP_CREATION_FAILED_RECHECK_MS);
    getJson.mockClear();
    await flush(GROUP_CREATION_FAILED_POLL_MS * 2);
    expect(getJson).not.toHaveBeenCalled();
    expect(store.get(groupCreationsAtom)[0].status).toBe('failed');
  });

  it('picks up stored creations after a restart, only for this account', async () => {
    saveGroupCreations(ME, [creation({ avatar })]);
    saveGroupCreations(OTHER, [
      creation({ creatorAddress: OTHER, signature: 'theirs' }),
    ]);
    const store = createStore();
    const { deps, getJson } = fakeDeps({ [txPath()]: unconfirmedTx }, () =>
      Date.now()
    );
    mount(store, deps);
    await flush();

    expect(store.get(groupCreationsAtom).map((e) => e.signature)).toEqual([
      'sig-1',
    ]);
    expect(getJson).toHaveBeenCalledWith(txPath());
    expect(getJson).not.toHaveBeenCalledWith(txPath('theirs'));
    expect(loadGroupCreations(OTHER)).toHaveLength(1);
  });

  it('does not publish again when the watcher restarts mid-publish', async () => {
    const store = createStore();
    store.set(groupCreationsAtom, [
      creation({ avatar, groupId: 42, status: 'confirmed' }),
    ]);
    let finish: () => void = () => {};
    const { deps, publishAvatar } = fakeDeps({}, () => Date.now());
    publishAvatar.mockImplementation(
      () => new Promise<void>((resolve) => (finish = resolve))
    );
    const hook = mount(store, deps);
    await flush();
    // Away and back while the publish is still running.
    hook.rerender({ who: OTHER });
    await flush();
    hook.rerender({ who: ME });
    await flush(GROUP_CREATION_POLL_MS * 3);
    expect(publishAvatar).toHaveBeenCalledTimes(1);

    await act(async () => finish());
    await flush(GROUP_CREATION_POLL_MS);
    expect(publishAvatar).toHaveBeenCalledTimes(1);
    expect(store.get(groupCreationsAtom)).toEqual([]);
  });

  it('a node that never says whether the avatar is there does not hold it back', async () => {
    const store = createStore();
    store.set(groupCreationsAtom, [
      creation({
        avatar: { ...avatar, interrupted: true },
        groupId: 42,
        status: 'confirmed',
      }),
    ]);
    const { deps, publishAvatar } = fakeDeps({}, () => Date.now());
    const avatarPublished = vi
      .fn<NonNullable<GroupCreationStepDeps['avatarPublished']>>()
      .mockReturnValueOnce(new Promise<boolean | null>(() => {}))
      .mockResolvedValue(false);
    deps.avatarPublished = avatarPublished;
    const first = mount(store, deps);
    await flush();
    expect(avatarPublished).toHaveBeenCalledTimes(1);

    // Signed out and in while the node still hasn't answered.
    first.unmount();
    mount(store, deps);
    await flush(GROUP_AVATAR_CHECK_TIMEOUT_MS + GROUP_CREATION_POLL_MS);
    expect(avatarPublished).toHaveBeenCalledTimes(2);
    expect(publishAvatar).toHaveBeenCalledTimes(1);
    expect(store.get(groupCreationsAtom)).toEqual([]);
  });

  it('does not publish again after signing out and in while the publish runs', async () => {
    const store = createStore();
    store.set(groupCreationsAtom, [
      creation({ avatar, groupId: 42, status: 'confirmed' }),
    ]);
    let finish: () => void = () => {};
    const { deps, publishAvatar } = fakeDeps({}, () => Date.now());
    publishAvatar.mockImplementation(
      () => new Promise<void>((resolve) => (finish = resolve))
    );
    // App mounts Group, and with it this hook, only while signed in: signing
    // out unmounts it, and signing in mounts a new one on the same store.
    const first = mount(store, deps);
    await flush();
    expect(publishAvatar).toHaveBeenCalledTimes(1);

    first.unmount();
    mount(store, deps);
    await flush(GROUP_CREATION_POLL_MS * 3);
    expect(publishAvatar).toHaveBeenCalledTimes(1);

    await act(async () => finish());
    await flush(GROUP_CREATION_POLL_MS * 2);
    expect(publishAvatar).toHaveBeenCalledTimes(1);
    expect(store.get(groupCreationsAtom)).toEqual([]);
    expect(loadGroupCreations(ME)).toEqual([]);
  });

  /**
   * An avatar publish held open, listed after another creation that is still
   * pending ('Second'), whose answer from the node can be held back once.
   */
  const publishAfterAnotherCreation = () => {
    const store = createStore();
    store.set(groupCreationsAtom, [
      creation({ groupName: 'Second', signature: 'sig-2' }),
      creation({ avatar, groupId: 42, status: 'confirmed' }),
    ]);
    const { deps, publishAvatar } = fakeDeps(
      { [txPath('sig-2')]: unconfirmedTx },
      () => Date.now()
    );
    let finishPublish: () => void = () => {};
    publishAvatar.mockImplementationOnce(
      () => new Promise<void>((resolve) => (finishPublish = resolve))
    );
    const answerNow = deps.getJson;
    let holdNext = false;
    let answerHeld: (() => void) | null = null;
    deps.getJson = async (path) => {
      if (holdNext && path === txPath('sig-2')) {
        holdNext = false;
        await new Promise<void>((resolve) => (answerHeld = resolve));
        answerHeld = null;
      }
      return answerNow(path);
    };
    return {
      deps,
      publishAvatar,
      store,
      answerSecond: () => answerHeld?.(),
      finishPublish: () => finishPublish(),
      holdNextAnswerAboutSecond: () => {
        holdNext = true;
      },
      isAnswerAboutSecondHeld: () => answerHeld !== null,
    };
  };

  it('does not publish again when the publish ends while the next sign-in waits on the node about another creation', async () => {
    const t = publishAfterAnotherCreation();
    const first = mount(t.store, t.deps);
    await flush();
    expect(t.publishAvatar).toHaveBeenCalledTimes(1);

    first.unmount();
    t.holdNextAnswerAboutSecond();
    mount(t.store, t.deps);
    await flush();
    expect(t.isAnswerAboutSecondHeld()).toBe(true);
    await act(async () => t.finishPublish());
    await flush();
    expect(t.store.get(groupCreationsAtom).map((e) => e.signature)).toEqual([
      'sig-2',
    ]);

    await act(async () => t.answerSecond());
    await flush(GROUP_CREATION_POLL_MS * 2);
    expect(t.publishAvatar).toHaveBeenCalledTimes(1);
    expect(t.store.get(groupCreationsAtom).map((e) => e.signature)).toEqual([
      'sig-2',
    ]);
    expect(loadGroupCreations(ME).map((e) => e.signature)).toEqual(['sig-2']);
  });

  it('does not publish again when the publish ends while the run after unlock waits on the node about another creation', async () => {
    const t = publishAfterAnotherCreation();
    mount(t.store, t.deps);
    await flush();
    expect(t.publishAvatar).toHaveBeenCalledTimes(1);

    act(() => t.store.set(appLockedAtom, true));
    t.holdNextAnswerAboutSecond();
    act(() => t.store.set(appLockedAtom, false));
    await flush();
    expect(t.isAnswerAboutSecondHeld()).toBe(true);
    await act(async () => t.finishPublish());
    await flush();
    expect(t.store.get(groupCreationsAtom).map((e) => e.signature)).toEqual([
      'sig-2',
    ]);

    await act(async () => t.answerSecond());
    await flush(GROUP_CREATION_POLL_MS * 2);
    expect(t.publishAvatar).toHaveBeenCalledTimes(1);
    expect(t.store.get(groupCreationsAtom).map((e) => e.signature)).toEqual([
      'sig-2',
    ]);
    expect(loadGroupCreations(ME).map((e) => e.signature)).toEqual(['sig-2']);
  });

  /** A publish Hub quit during: the node is asked before publishing again. */
  const interruptedPublish = () =>
    creation({
      avatar: { ...avatar, interrupted: true },
      groupId: 42,
      status: 'confirmed',
    });

  /** Deps whose node answers about the avatar only when the test says so. */
  const askedNodeDeps = () => {
    const fake = fakeDeps({}, () => Date.now());
    const node: { answer: (published: boolean | null) => void } = {
      answer: () => {},
    };
    fake.deps.avatarPublished = vi.fn(
      () =>
        new Promise<boolean | null>((resolve) => {
          node.answer = resolve;
        })
    );
    return { ...fake, node };
  };

  it('does not publish for an account that signed in while the node was asked', async () => {
    const store = createStore();
    store.set(groupCreationsAtom, [interruptedPublish()]);
    const { deps, node, publishAvatar } = askedNodeDeps();
    let signedIn = ME;
    const publishedAs: string[] = [];
    publishAvatar.mockImplementation(async () => {
      publishedAs.push(signedIn);
    });
    const first = mount(store, deps);
    await flush();
    expect(deps.avatarPublished).toHaveBeenCalledTimes(1);

    // Signing out and in as another account before the node answers.
    first.unmount();
    signedIn = OTHER;
    const second = mount(store, deps, OTHER);
    await flush();
    await act(async () => node.answer(false));
    await flush(GROUP_CREATION_POLL_MS);
    expect(publishedAs).toEqual([]);

    // Back on the account that created the group: asked again, then sent.
    second.unmount();
    signedIn = ME;
    mount(store, deps);
    await flush();
    expect(deps.avatarPublished).toHaveBeenCalledTimes(2);
    await act(async () => node.answer(false));
    await flush();
    expect(publishedAs).toEqual([ME]);
    expect(loadGroupCreations(ME)).toEqual([]);
  });

  it('does not publish when Hub locks as the node answers', async () => {
    const store = createStore();
    store.set(groupCreationsAtom, [interruptedPublish()]);
    const { deps, node, publishAvatar } = askedNodeDeps();
    const lockedAtPublish: boolean[] = [];
    publishAvatar.mockImplementation(async () => {
      lockedAtPublish.push(store.get(appLockedAtom));
    });
    mount(store, deps);
    await flush();

    // The lock lands with the answer, before React has rendered it.
    await act(async () => {
      store.set(appLockedAtom, true);
      node.answer(false);
    });
    await flush(GROUP_CREATION_POLL_MS);
    expect(lockedAtPublish).toEqual([]);

    // After unlock the node is asked again, then the avatar is sent.
    act(() => store.set(appLockedAtom, false));
    await flush();
    expect(deps.avatarPublished).toHaveBeenCalledTimes(2);
    await act(async () => node.answer(false));
    await flush();
    expect(lockedAtPublish).toEqual([false]);
  });

  it('waits while Hub is locked and carries on after unlock', async () => {
    const store = createStore();
    store.set(appLockedAtom, true);
    store.set(memberGroupsLoadedAddressAtom, ME);
    store.set(groupCreationsAtom, [creation({ avatar })]);
    const { deps, getJson, publishAvatar } = fakeDeps(
      { [txPath()]: confirmedTx(), [membersPath]: nodeGroups },
      () => Date.now()
    );
    mount(store, deps);
    await flush(GROUP_CREATION_POLL_MS * 3);
    expect(getJson).not.toHaveBeenCalled();
    expect(publishAvatar).not.toHaveBeenCalled();
    expect(snackbars).toEqual([]);

    act(() => store.set(appLockedAtom, false));
    await flush();
    expect(store.get(memberGroupsAtom).map((g: any) => g.groupId)).toEqual([
      42,
    ]);
    await flush(GROUP_CREATION_POLL_MS);
    expect(publishAvatar).toHaveBeenCalledTimes(1);
  });

  it("a confirmation that lands after an account switch stays out of the other account's list", async () => {
    const store = createStore();
    store.set(groupCreationsAtom, [creation()]);
    let answer: (value: { status: number; body: unknown }) => void = () => {};
    const { deps, getJson } = fakeDeps({ [membersPath]: nodeGroups }, () =>
      Date.now()
    );
    getJson.mockImplementationOnce(
      () => new Promise((resolve) => (answer = resolve))
    );
    const hook = mount(store, deps);
    await flush();
    expect(getJson).toHaveBeenCalledWith(txPath());

    hook.rerender({ who: OTHER });
    store.set(memberGroupsAtom, [{ groupId: 9, groupName: 'Theirs' }]);
    await flush();
    await act(async () => answer(confirmedTx()));
    await flush();

    expect(store.get(memberGroupsAtom)).toEqual([
      { groupId: 9, groupName: 'Theirs' },
    ]);
    expect(snackbars).toEqual([]);
    // Not recorded: it is asked again for its own account.
    expect(loadGroupCreations(ME)).toMatchObject([{ status: 'pending' }]);

    // Back on the creating account, once Core's list for it is in.
    hook.rerender({ who: ME });
    act(() => {
      store.set(memberGroupsAtom, [{ groupId: 7, groupName: 'Old' }]);
      store.set(memberGroupsLoadedAddressAtom, ME);
    });
    getJson.mockImplementation(async (path: string) =>
      path === txPath() ? confirmedTx() : nodeGroups
    );
    await flush(GROUP_CREATION_POLL_MS);
    expect(store.get(memberGroupsAtom).map((g: any) => g.groupId)).toEqual([
      42, 7,
    ]);
    expect(loadGroupCreations(ME)).toEqual([]);
  });

  it('a lock during the confirming step still brings the group in after unlock', async () => {
    const store = createStore();
    store.set(memberGroupsAtom, [{ groupId: 7, groupName: 'Old' }]);
    store.set(memberGroupsLoadedAddressAtom, ME);
    store.set(groupCreationsAtom, [creation()]);
    let answer: (value: { status: number; body: unknown }) => void = () => {};
    const { deps, getJson } = fakeDeps(
      { [txPath()]: confirmedTx(), [membersPath]: nodeGroups },
      () => Date.now()
    );
    getJson.mockImplementationOnce(
      () => new Promise((resolve) => (answer = resolve))
    );
    mount(store, deps);
    await flush();
    act(() => store.set(appLockedAtom, true));
    await act(async () => answer(confirmedTx()));
    await flush();
    expect(store.get(memberGroupsAtom).map((g: any) => g.groupId)).toEqual([7]);
    expect(store.get(groupCreationsAtom)[0].status).toBe('pending');

    act(() => store.set(appLockedAtom, false));
    await flush();
    expect(store.get(memberGroupsAtom).map((g: any) => g.groupId)).toEqual([
      42, 7,
    ]);
    expect(snackbars).toEqual([
      {
        message: 'group:add_group.ready_message|Night Owls',
        type: 'success',
      },
    ]);
  });

  it("waits for Core's own list before adding the group, so no other group looks new", async () => {
    persistReticulumGroupOrder(['8', '7']);
    const store = createStore();
    store.set(groupCreationsAtom, [creation()]);
    const { deps } = fakeDeps(
      { [txPath()]: confirmedTx(), [membersPath]: nodeGroups },
      () => Date.now()
    );
    const wrapper = ({ children }: { children: ReactNode }) => (
      <Provider store={store}>{children}</Provider>
    );
    renderHook(
      () => {
        useBumpNewlyJoinedGroups();
        useGroupCreationWatcher(ME, deps);
      },
      { wrapper }
    );
    await flush();
    // Confirmed and noted, but not added to the still-empty list.
    expect(store.get(memberGroupsAtom)).toEqual([]);
    expect(store.get(groupCreationsAtom)).toEqual([]);

    // Core's first list, with the new group in it.
    act(() => {
      store.set(memberGroupsAtom, [
        { groupId: '0' },
        { groupId: 7 },
        { groupId: 8 },
        { groupId: 42 },
      ]);
      store.set(memberGroupsLoadedAddressAtom, ME);
    });
    await flush();
    expect(store.get(groupJoinBumpTimestampsAtom)).toEqual({});
    expect(readReticulumGroupOrder()).toEqual(['8', '7']);
  });

  it('a publish failing after an account switch is tried again for its own account, with no note for the other', async () => {
    const store = createStore();
    store.set(groupCreationsAtom, [
      creation({ avatar, groupId: 42, status: 'confirmed' }),
    ]);
    store.set(createdGroupAvatarPreviewsAtom, {
      '42': 'data:image/webp;base64,AAAA',
    });
    let fail: (reason: unknown) => void = () => {};
    const { deps, publishAvatar } = fakeDeps({}, () => Date.now());
    deps.avatarPublished = vi.fn(async () => false);
    publishAvatar.mockImplementationOnce(
      () => new Promise<void>((_resolve, reject) => (fail = reject))
    );
    const hook = mount(store, deps);
    await flush();
    hook.rerender({ who: OTHER });
    await flush();
    await act(async () => fail(new Error('node busy')));
    await flush();

    expect(snackbars).toEqual([]);
    // Kept, picture and all, as a publish cut short.
    expect(store.get(createdGroupAvatarPreviewsAtom)).toEqual({
      '42': 'data:image/webp;base64,AAAA',
    });
    expect(loadGroupCreations(ME)).toMatchObject([
      { avatar: { interrupted: true, status: 'waiting' } },
    ]);

    // Back on its account: the node is asked first, then it is sent again.
    hook.rerender({ who: ME });
    await flush();
    expect(deps.avatarPublished).toHaveBeenCalledWith('qortal_group_avatar_42');
    expect(publishAvatar).toHaveBeenCalledTimes(2);
    expect(loadGroupCreations(ME)).toEqual([]);
    expect(snackbars).toEqual([]);
  });

  it('a publish failing while Hub is locked is tried again after unlock', async () => {
    const store = createStore();
    store.set(groupCreationsAtom, [
      creation({ avatar, groupId: 42, status: 'confirmed' }),
    ]);
    store.set(createdGroupAvatarPreviewsAtom, {
      '42': 'data:image/webp;base64,AAAA',
    });
    let fail: (reason: unknown) => void = () => {};
    const { deps, publishAvatar } = fakeDeps({}, () => Date.now());
    deps.avatarPublished = vi.fn(async () => false);
    publishAvatar.mockImplementationOnce(
      () => new Promise<void>((_resolve, reject) => (fail = reject))
    );
    mount(store, deps);
    await flush();
    expect(publishAvatar).toHaveBeenCalledTimes(1);

    act(() => store.set(appLockedAtom, true));
    await act(async () => fail(new Error('node busy')));
    await flush(GROUP_CREATION_POLL_MS);
    expect(snackbars).toEqual([]);
    expect(publishAvatar).toHaveBeenCalledTimes(1);

    act(() => store.set(appLockedAtom, false));
    await flush();
    // Core may have taken the failed one: the node is asked first.
    expect(deps.avatarPublished).toHaveBeenCalledTimes(1);
    expect(publishAvatar).toHaveBeenCalledTimes(2);
    expect(store.get(groupCreationsAtom)).toEqual([]);
    expect(store.get(createdGroupAvatarPreviewsAtom)).toEqual({
      '42': 'data:image/webp;base64,AAAA',
    });
  });

  it('a publish failing in the same tick as a lock shows no note, and is tried again after unlock', async () => {
    const store = createStore();
    store.set(groupCreationsAtom, [
      creation({ avatar, groupId: 42, status: 'confirmed' }),
    ]);
    let fail: (reason: unknown) => void = () => {};
    const { deps, publishAvatar } = fakeDeps({}, () => Date.now());
    deps.avatarPublished = vi.fn(async () => false);
    publishAvatar.mockImplementationOnce(
      () => new Promise<void>((_resolve, reject) => (fail = reject))
    );
    mount(store, deps);
    await flush();
    expect(publishAvatar).toHaveBeenCalledTimes(1);

    // The lock and the failure land before the run is cleaned up.
    store.set(appLockedAtom, true);
    await act(async () => fail(new Error('node busy')));
    expect(snackbars).toEqual([]);

    await flush(GROUP_CREATION_POLL_MS);
    expect(snackbars).toEqual([]);
    act(() => store.set(appLockedAtom, false));
    await flush();
    expect(publishAvatar).toHaveBeenCalledTimes(2);
  });

  it('shows the failed note once when a lost creation comes back and is lost again', async () => {
    const store = createStore();
    store.set(groupCreationsAtom, [creation()]);
    const answers: Answers = { [txPath()]: unconfirmedTx };
    const { deps } = fakeDeps(answers, () => Date.now());
    mount(store, deps);
    await flush();

    answers[txPath()] = { status: 404, body: { error: 311 } };
    await flush(70_000);
    expect(store.get(groupCreationsAtom)[0].status).toBe('failed');

    answers[txPath()] = unconfirmedTx;
    await flush(GROUP_CREATION_FAILED_POLL_MS);
    expect(store.get(groupCreationsAtom)[0].status).toBe('pending');

    answers[txPath()] = { status: 404, body: { error: 311 } };
    await flush(70_000);
    expect(store.get(groupCreationsAtom)[0].status).toBe('failed');
    expect(
      snackbars.filter((note) => note.message.includes('failed_maybe_message'))
    ).toHaveLength(1);
  });

  it("the failed note does not promise the group wasn't created", async () => {
    const locales = import.meta.glob('../i18n/locales/*/group.json', {
      eager: true,
      import: 'default',
    }) as Record<string, any>;
    const files = Object.values(locales);
    expect(files).toHaveLength(12);
    expect(
      locales['../i18n/locales/en/group.json'].add_group
    ).not.toHaveProperty('failed_message');
    expect(
      locales['../i18n/locales/en/group.json'].add_group.failed_maybe_message
    ).toContain('may not have been created');
  });

  it('a publish failing because the account signed out is tried at the next sign-in, with a note if it fails again', async () => {
    const store = createStore();
    store.set(groupCreationsAtom, [
      creation({ avatar, groupId: 42, status: 'confirmed' }),
    ]);
    let fail: (reason: unknown) => void = () => {};
    const { deps, publishAvatar } = fakeDeps({}, () => Date.now());
    deps.avatarPublished = vi.fn(async () => false);
    publishAvatar
      .mockImplementationOnce(
        () => new Promise<void>((_resolve, reject) => (fail = reject))
      )
      .mockRejectedValueOnce(new Error('node busy'));
    const first = mount(store, deps);
    await flush();
    first.unmount();
    // Signing needs the key, which signing out removed.
    await act(async () => fail(new Error('Wallet not authenticated')));
    await flush();
    expect(snackbars).toEqual([]);
    expect(loadGroupCreations(ME)).toMatchObject([
      { avatar: { interrupted: true, status: 'waiting' } },
    ]);

    mount(store, deps);
    await flush();
    expect(deps.avatarPublished).toHaveBeenCalledTimes(1);
    expect(publishAvatar).toHaveBeenCalledTimes(2);
    expect(snackbars).toEqual([
      {
        message: 'group:add_group.avatar_publish_failed|Night Owls',
        type: 'error',
      },
    ]);
    expect(loadGroupCreations(ME)).toEqual([]);
  });

  it('records a publish that ends after an account switch, so it never runs again', async () => {
    const store = createStore();
    store.set(groupCreationsAtom, [
      creation({ avatar, groupId: 42, status: 'confirmed' }),
    ]);
    let finish: () => void = () => {};
    const { deps, publishAvatar } = fakeDeps({}, () => Date.now());
    publishAvatar.mockImplementation(
      () => new Promise<void>((resolve) => (finish = resolve))
    );
    const hook = mount(store, deps);
    await flush();
    expect(publishAvatar).toHaveBeenCalledTimes(1);

    hook.rerender({ who: OTHER });
    await flush();
    await act(async () => finish());
    await flush();
    expect(loadGroupCreations(ME)).toEqual([]);

    hook.rerender({ who: ME });
    await flush(GROUP_CREATION_POLL_MS * 2);
    expect(publishAvatar).toHaveBeenCalledTimes(1);
  });
});
