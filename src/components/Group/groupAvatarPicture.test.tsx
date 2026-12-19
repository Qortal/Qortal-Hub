import { Profiler } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import { installFakeImages } from '../../test/fakeImages';
import {
  GROUP_PICTURE_NONE_TTL_MS,
  GROUP_PICTURE_RETRY_DELAYS_MS,
  forgetGroupPictures,
  noteGroupPicturePublished,
  useGroupAvatarPicture,
} from './groupAvatarPicture';

const NODE = 'http://node';
const pictureAt = (name: string, groupId = 7) =>
  `${NODE}/arbitrary/THUMBNAIL/${encodeURIComponent(name)}/qortal_group_avatar_${groupId}?async=true`;
const statusAt = (name: string, groupId = 7) =>
  `${NODE}/arbitrary/resource/status/THUMBNAIL/${encodeURIComponent(name)}/qortal_group_avatar_${groupId}?build=false`;
const tryAgain = (url: string, attempt: number) => `${url}&_retry=${attempt}`;

const FIRST = pictureAt('Admin One');
const SECOND = pictureAt('Admin Two');
const OTHER_GROUP = pictureAt('Admin One', 8);
const PUBLISHED = 'data:image/webp;base64,bmV3LXBpY3R1cmU=';

let images: ReturnType<typeof installFakeImages>;
/** Core's answer to a status read, by its address. */
let statuses: Record<string, string | Promise<string> | Error>;
let fetchMock: ReturnType<typeof vi.fn>;

const Shown = ({
  url,
  label = 'picture',
}: {
  url: string | null;
  label?: string;
}) => {
  const src = useGroupAvatarPicture(url);
  return <span data-testid={label}>{src ?? 'letter'}</span>;
};
const shown = (label = 'picture') => screen.getByTestId(label).textContent;

const flush = () =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });
const wait = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });

beforeEach(() => {
  forgetGroupPictures();
  vi.useFakeTimers();
  images = installFakeImages();
  statuses = {};
  fetchMock = vi.fn(async (input: string) => {
    const answer = await statuses[input];
    if (answer === undefined) throw new Error('no answer for ' + input);
    if (answer instanceof Error) throw answer;
    return {
      ok: true,
      status: 200,
      json: async () => ({ status: answer }),
    } as Response;
  });
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  // Unmount first: forgetting the pictures re-renders the views shown.
  cleanup();
  forgetGroupPictures();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('a group picture', () => {
  it('batches loaded and failed login thumbnails while Core status reads are pending', async () => {
    const urls = Array.from({ length: 100 }, (_, id) => pictureAt('Admin', id));
    const commits = vi.fn();
    fetchMock.mockImplementation(() => new Promise(() => {}));
    render(
      <Profiler id="groups" onRender={commits}>
        {urls.map((url) => (
          <Shown key={url} url={url} label={url} />
        ))}
      </Profiler>
    );
    commits.mockClear();
    urls.forEach((url, index) => {
      if (index % 2) images.load(url);
      else images.fail(url);
    });
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(urls.length / 2);
    expect(screen.getAllByText('letter')).toHaveLength(urls.length / 2);
    expect(commits).toHaveBeenCalledTimes(1);
  });

  it('batches not-published status responses for many group pictures', async () => {
    const urls = Array.from({ length: 100 }, (_, id) => pictureAt('Admin', id));
    const commits = vi.fn();
    urls.forEach((_, id) => {
      statuses[statusAt('Admin', id)] = 'NOT_PUBLISHED';
    });
    render(
      <Profiler id="groups" onRender={commits}>
        {urls.map((url) => (
          <Shown key={url} url={url} label={url} />
        ))}
      </Profiler>
    );
    commits.mockClear();
    urls.forEach((url) => images.fail(url));
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(urls.length);
    expect(screen.getAllByText('letter')).toHaveLength(urls.length);
    expect(commits).toHaveBeenCalledTimes(1);
    await wait(GROUP_PICTURE_RETRY_DELAYS_MS.reduce((sum, delay) => sum + delay, 0));
    expect(images.asked()).toHaveLength(urls.length);
  });

  it('shows a picture that loads at once, asked for once for every view showing it', async () => {
    render(
      <>
        <Shown url={FIRST} label="list" />
        <Shown url={FIRST} label="about" />
      </>
    );
    await flush();
    expect(images.asked()).toEqual([FIRST]);
    expect(shown('list')).toBe(FIRST);

    images.load(FIRST);
    await flush();
    expect(shown('list')).toBe(FIRST);
    expect(shown('about')).toBe(FIRST);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("is tried again while Core builds it, with the group's letter meanwhile, and then shows in every view", async () => {
    statuses[statusAt('Admin One')] = 'BUILDING';
    render(
      <>
        <Shown url={FIRST} label="list" />
        <Shown url={FIRST} label="about" />
      </>
    );
    await flush();
    images.fail(FIRST);
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe(statusAt('Admin One'));
    expect(shown('list')).toBe('letter');
    expect(shown('about')).toBe('letter');

    await wait(GROUP_PICTURE_RETRY_DELAYS_MS[0] - 1);
    expect(images.asked()).toEqual([FIRST]);
    await wait(1);
    expect(images.asked()).toEqual([FIRST, tryAgain(FIRST, 1)]);
    expect(shown('list')).toBe('letter');

    images.load(tryAgain(FIRST, 1));
    await flush();
    expect(shown('list')).toBe(tryAgain(FIRST, 1));
    expect(shown('about')).toBe(tryAgain(FIRST, 1));
    // Core was asked what the picture is only once.
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("shows the group's letter and asks nothing more when Core says there is no picture, until 10 minutes later", async () => {
    statuses[statusAt('Admin One')] = 'NOT_PUBLISHED';
    const { unmount } = render(<Shown url={FIRST} />);
    await flush();
    images.fail(FIRST);
    await flush();
    expect(shown()).toBe('letter');
    await wait(GROUP_PICTURE_RETRY_DELAYS_MS.reduce((a, b) => a + b, 0));
    expect(images.asked()).toEqual([FIRST]);
    unmount();

    // Shown again before the 10 minutes: still nothing asked.
    const again = render(<Shown url={FIRST} />);
    await flush();
    expect(shown()).toBe('letter');
    expect(images.asked()).toEqual([FIRST]);
    again.unmount();

    await wait(GROUP_PICTURE_NONE_TTL_MS);
    render(<Shown url={FIRST} />);
    await flush();
    expect(images.asked()).toEqual([FIRST, FIRST]);
    expect(shown()).toBe(FIRST);
  });

  it('is tried again when the status read fails', async () => {
    statuses[statusAt('Admin One')] = new Error('node unreachable');
    render(<Shown url={FIRST} />);
    await flush();
    images.fail(FIRST);
    await flush();
    await wait(GROUP_PICTURE_RETRY_DELAYS_MS[0]);
    expect(images.asked()).toEqual([FIRST, tryAgain(FIRST, 1)]);
  });

  it('stops trying once no view shows it, and starts again when one does', async () => {
    statuses[statusAt('Admin One')] = 'DOWNLOADING';
    const { unmount } = render(<Shown url={FIRST} />);
    await flush();
    images.fail(FIRST);
    await flush();
    unmount();
    await wait(GROUP_PICTURE_RETRY_DELAYS_MS.reduce((a, b) => a + b, 0));
    expect(images.asked()).toEqual([FIRST]);

    render(<Shown url={FIRST} />);
    await flush();
    expect(images.asked()).toEqual([FIRST, FIRST]);
    images.load(FIRST);
    await flush();
    expect(shown()).toBe(FIRST);
  });

  it("gives up after the last try, showing the group's letter", async () => {
    statuses[statusAt('Admin One')] = 'BUILDING';
    render(<Shown url={FIRST} />);
    await flush();
    images.fail(FIRST);
    await flush();
    for (const [index, delay] of GROUP_PICTURE_RETRY_DELAYS_MS.entries()) {
      await wait(delay);
      expect(images.fail(tryAgain(FIRST, index + 1))).toBe(1);
    }
    await wait(GROUP_PICTURE_NONE_TTL_MS - 1);
    expect(images.asked()).toHaveLength(
      GROUP_PICTURE_RETRY_DELAYS_MS.length + 1
    );
    expect(shown()).toBe('letter');
  });

  it("shows a picture this Hub published at once, also in views shown later, and keeps it when the node's older copy loads", async () => {
    render(<Shown url={FIRST} label="list" />);
    await flush();
    act(() => noteGroupPicturePublished(FIRST, PUBLISHED));
    expect(shown('list')).toBe(PUBLISHED);

    // The node serves the copy it had until the publish is confirmed.
    images.load(FIRST);
    await flush();
    expect(shown('list')).toBe(PUBLISHED);

    render(<Shown url={pictureAt('Admin One')} label="about" />);
    await flush();
    expect(shown('about')).toBe(PUBLISHED);
    expect(images.asked()).toEqual([FIRST]);
  });

  it('keeps the published picture when the status read from before the publish answers after it', async () => {
    let answer: (status: string) => void = () => {};
    statuses[statusAt('Admin One')] = new Promise<string>((resolve) => {
      answer = resolve;
    });
    render(<Shown url={FIRST} />);
    await flush();
    images.fail(FIRST);
    await flush();
    act(() => noteGroupPicturePublished(FIRST, PUBLISHED));
    answer('NOT_PUBLISHED');
    await flush();
    expect(shown()).toBe(PUBLISHED);
    await wait(GROUP_PICTURE_RETRY_DELAYS_MS[0]);
    expect(images.asked()).toEqual([FIRST]);
    expect(shown()).toBe(PUBLISHED);
  });

  it("keeps the picture a view showed for the group while the group's newer address loads, never another group's", async () => {
    statuses[statusAt('Admin Two')] = 'BUILDING';
    const { rerender } = render(<Shown url={FIRST} />);
    await flush();
    images.load(FIRST);
    await flush();
    expect(shown()).toBe(FIRST);

    // A newer copy under another admin's name was found.
    rerender(<Shown url={SECOND} />);
    await flush();
    expect(images.asked()).toEqual([FIRST, SECOND]);
    expect(shown()).toBe(FIRST);
    images.fail(SECOND);
    await flush();
    expect(shown()).toBe(FIRST);
    await wait(GROUP_PICTURE_RETRY_DELAYS_MS[0]);
    images.load(tryAgain(SECOND, 1));
    await flush();
    expect(shown()).toBe(tryAgain(SECOND, 1));

    // The view now shows another group: its own picture, not this one.
    rerender(<Shown url={OTHER_GROUP} />);
    expect(shown()).toBe(OTHER_GROUP);
  });

  it("shows the group's letter, not the earlier picture, when the newer address has no picture", async () => {
    statuses[statusAt('Admin Two')] = 'NOT_PUBLISHED';
    const { rerender } = render(<Shown url={FIRST} />);
    await flush();
    images.load(FIRST);
    await flush();
    rerender(<Shown url={SECOND} />);
    await flush();
    images.fail(SECOND);
    await flush();
    expect(shown()).toBe('letter');
  });

  it('takes the same picture written with other encodings as one', async () => {
    render(
      <>
        <Shown url={FIRST} label="list" />
        <Shown
          url={`${NODE}/arbitrary/THUMBNAIL/Admin One/qortal_group_avatar_7?async=true`}
          label="about"
        />
      </>
    );
    await flush();
    expect(images.asked()).toEqual([FIRST]);
    images.load(FIRST);
    await flush();
    expect(shown('about')).toBe(FIRST);
  });

  it('drops a try again on its way when the pictures are forgotten (sign-out), and loads anew for a view still shown', async () => {
    statuses[statusAt('Admin One')] = 'BUILDING';
    render(<Shown url={FIRST} />);
    await flush();
    images.fail(FIRST);
    await flush();
    act(() => forgetGroupPictures());
    await flush();
    expect(images.asked()).toEqual([FIRST, FIRST]);
    await wait(GROUP_PICTURE_RETRY_DELAYS_MS[0]);
    expect(images.asked()).toEqual([FIRST, FIRST]);
    images.load(FIRST);
    await flush();
    expect(shown()).toBe(FIRST);
  });

  it('drops a status answer on its way when the pictures are forgotten, and tries the picture again for a view still shown', async () => {
    let answer: (status: string) => void = () => {};
    statuses[statusAt('Admin One')] = new Promise<string>((resolve) => {
      answer = resolve;
    });
    render(<Shown url={FIRST} />);
    await flush();
    images.fail(FIRST);
    await flush();
    act(() => forgetGroupPictures());
    answer('BUILDING');
    await flush();
    await wait(GROUP_PICTURE_RETRY_DELAYS_MS[0]);
    expect(images.asked()).toEqual([FIRST, FIRST]);

    // The view's own load fails too: tried again, and shown.
    images.fail(FIRST);
    await flush();
    await wait(GROUP_PICTURE_RETRY_DELAYS_MS[0]);
    expect(images.asked()).toEqual([FIRST, FIRST, tryAgain(FIRST, 1)]);
    images.load(tryAgain(FIRST, 1));
    await flush();
    expect(shown()).toBe(tryAgain(FIRST, 1));
  });

  it('tries a picture again once, not also for a load that was on its way when the pictures were forgotten', async () => {
    statuses[statusAt('Admin One')] = 'BUILDING';
    render(<Shown url={FIRST} />);
    await flush();
    act(() => forgetGroupPictures());
    await flush();
    // Both loads, the forgotten one and the new one, fail.
    expect(images.fail(FIRST)).toBe(2);
    await flush();
    await wait(GROUP_PICTURE_RETRY_DELAYS_MS[0]);
    expect(images.asked()).toEqual([FIRST, FIRST, tryAgain(FIRST, 1)]);
  });

  it('asks again 10 minutes after the tries ran out, while a view still shows it', async () => {
    statuses[statusAt('Admin One')] = 'DOWNLOADING';
    render(<Shown url={FIRST} />);
    await flush();
    images.fail(FIRST);
    await flush();
    for (const [index, delay] of GROUP_PICTURE_RETRY_DELAYS_MS.entries()) {
      await wait(delay);
      expect(images.fail(tryAgain(FIRST, index + 1))).toBe(1);
    }
    await flush();
    expect(shown()).toBe('letter');
    const asked = images.asked().length;

    // The node has the picture by now; the view never went away.
    await wait(GROUP_PICTURE_NONE_TTL_MS);
    expect(images.asked()).toHaveLength(asked + 1);
    expect(images.asked()[asked]).toBe(FIRST);
    images.load(FIRST);
    await flush();
    expect(shown()).toBe(FIRST);
  });

  it("doesn't ask again on its own for a picture Core says doesn't exist while its view stays shown", async () => {
    statuses[statusAt('Admin One')] = 'NOT_PUBLISHED';
    render(<Shown url={FIRST} />);
    await flush();
    images.fail(FIRST);
    await flush();
    await wait(2 * GROUP_PICTURE_NONE_TTL_MS);
    expect(images.asked()).toEqual([FIRST]);
    expect(shown()).toBe('letter');
  });

  it.each(['BLOCKED', 'BUILD_FAILED', 'UNSUPPORTED'])(
    'takes %s as no picture',
    async (status) => {
      statuses[statusAt('Admin One')] = status;
      render(<Shown url={FIRST} />);
      await flush();
      images.fail(FIRST);
      await flush();
      await wait(GROUP_PICTURE_RETRY_DELAYS_MS[0]);
      expect(images.asked()).toEqual([FIRST]);
      expect(shown()).toBe('letter');
    }
  );

  it("keeps the picture a view showed for the group when the newer address's tries run out", async () => {
    statuses[statusAt('Admin Two')] = 'DOWNLOADING';
    const { rerender } = render(<Shown url={FIRST} />);
    await flush();
    images.load(FIRST);
    await flush();
    rerender(<Shown url={SECOND} />);
    await flush();
    images.fail(SECOND);
    await flush();
    for (const [index, delay] of GROUP_PICTURE_RETRY_DELAYS_MS.entries()) {
      await wait(delay);
      images.fail(tryAgain(SECOND, index + 1));
    }
    await flush();
    expect(shown()).toBe(FIRST);
  });

  it('shows the newer published picture after a second publish, also when it is as long as the first', async () => {
    const firstPublish = 'data:image/png;base64,QUFBQQ==';
    const secondPublish = 'data:image/png;base64,QkJCQg==';
    render(<Shown url={FIRST} />);
    await flush();
    act(() => noteGroupPicturePublished(FIRST, firstPublish));
    expect(shown()).toBe(firstPublish);
    act(() => noteGroupPicturePublished(FIRST, secondPublish));
    expect(shown()).toBe(secondPublish);
  });

  it('reads no status for a picture whose only view went before its first load failed, and starts again for the next view', async () => {
    statuses[statusAt('Admin One')] = 'BUILDING';
    const { unmount } = render(<Shown url={FIRST} />);
    await flush();
    unmount();
    images.fail(FIRST);
    await flush();
    expect(fetchMock).not.toHaveBeenCalled();

    render(<Shown url={FIRST} />);
    await flush();
    expect(images.asked()).toEqual([FIRST, FIRST]);
  });

  it("shows a data URL as it is and no address as the group's letter, asking for nothing", async () => {
    render(
      <>
        <Shown url={PUBLISHED} label="created" />
        <Shown url={null} label="none" />
      </>
    );
    await flush();
    expect(shown('created')).toBe(PUBLISHED);
    expect(shown('none')).toBe('letter');
    expect(images.asked()).toEqual([]);
  });
});
