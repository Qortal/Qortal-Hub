/**
 * Advanced's estimates in the window, with main's answers as main gives
 * them (its first step: the job's plan at the asked CRF), and the jobs the
 * window starts from Advanced.
 */
import { ThemeProvider } from '@mui/material/styles';
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../utils/globalApi', () => ({
  getBaseApiReactForAvatar: () => 'http://localhost:12391',
}));
import '../../i18n/i18n';
import { userInfoAtom } from '../../atoms/global';
import {
  planVideoJob,
  samplePieces,
} from '../../../electron/src/video-tool-plan';
import type {
  VideoEstimate,
  VideoJobSpec,
  VideoProbe,
} from '../../../electron/src/video-tool-types';
import { lightTheme } from '../../styles/theme-light';
import {
  createFakeVideoTool,
  type FakeVideoTool,
  fakeProbe,
} from '../../test/mocks/videoTool';
import {
  setVideoPublisherControllerForTests,
  VideoPublisherController,
  videoPublisherController,
} from './videoPublisherController';
import { VideoPublisher } from './VideoPublisher';
import {
  VIDEO_PUBLISHER_DEFAULT_SETTINGS,
  videoPublisherSettingsAtom,
} from './videoPublisherAtoms';

const WEBP = 'data:image/webp;base64,UklGRhIAAABXRUJQVlA4';

let tool: FakeVideoTool;
let store: ReturnType<typeof createStore>;
let publicNode = false;

const file = (name: string) => new File(['x'], name);

const tree = () => (
  <Provider store={store}>
    <ThemeProvider theme={lightTheme}>
      <VideoPublisher />
    </ThemeProvider>
  </Provider>
);

const renderWindow = () => {
  store.set(userInfoAtom, {
    address: 'Qaddress',
    name: 'Tester',
    publicKey: 'pubkey',
  });
  store.set(videoPublisherSettingsAtom, {
    ...VIDEO_PUBLISHER_DEFAULT_SETTINGS,
    reviewFirst: false,
  });
  setVideoPublisherControllerForTests(
    new VideoPublisherController({
      store,
      bridge: () => tool,
      isPublicNode: async () => publicNode,
      makeCover: vi.fn(async () => WEBP),
      makeExtracts: vi.fn(async (frames) => frames.map(() => WEBP)),
      makeQshareThumbnail: vi.fn(async () => WEBP),
      waitForPublishSlot: vi.fn(async () => true),
      requestApproval: vi.fn(async () => true),
      estimateDelayMs: 0,
    })
  );
  return render(tree());
};

const addVideos = async (...files: File[]) => {
  await act(async () => {
    fireEvent.change(screen.getByTestId('video-publisher-files'), {
      target: { files },
    });
  });
  await waitFor(() =>
    expect(screen.queryByText('Reading the file…')).not.toBeInTheDocument()
  );
};

const card = (name: string | RegExp) => screen.getByRole('listitem', { name });

const choose = async (label: string, option: string) => {
  fireEvent.mouseDown(screen.getByRole('combobox', { name: label }));
  fireEvent.click(await screen.findByRole('option', { name: option }));
};

/** One hour of 1080p H.264 at 1.5 Mb/s (675 MB). */
const oneHourTalk = () =>
  fakeProbe({
    size: 675_000_000,
    durationSec: 3600,
    video: { ...fakeProbe().video, bitrate: 1_372_000 },
  });

const settle = async (turns = 30) => {
  await act(async () => {
    for (let index = 0; index < turns; index += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  });
};

/**
 * Main's estimate(), as far as the window can tell: the job's plan at the
 * first CRF asked (runEstimate's planAt), its error as is, else points.
 */
const mainLikeEstimate = async (
  spec: VideoJobSpec,
  crfs: number[]
): Promise<VideoEstimate> => {
  const name = tool.sources.get(spec.sourceId)?.name ?? '';
  const probe = (tool.probes.get(name) as VideoProbe) ?? fakeProbe();
  const plan = planVideoJob(probe, { ...spec, crf: crfs[0] });
  if (plan.ok === false) {
    return {
      ok: false,
      error: plan.error,
      ...(plan.maxDurationSec !== undefined
        ? { maxDurationSec: plan.maxDurationSec }
        : {}),
    } as VideoEstimate;
  }
  const durationSec = probe.durationSec > 0 ? probe.durationSec : 0;
  // runEstimate: nothing sampled for a copy, or without pieces to encode.
  const sampled =
    plan.mode === 'encode' &&
    samplePieces(durationSec, plan.width, plan.height).length > 0;
  return {
    ok: true,
    mode: plan.mode,
    durationSec,
    width: plan.width,
    height: plan.height,
    quality: plan.quality,
    audioKbps: plan.audioKbps,
    boundBytes: plan.estimateBytes,
    points: sampled
      ? crfs.map((crf) => ({
          crf,
          videoBytes: 2_000_000,
          sampledSec: 20,
          encodeSec: 10,
        }))
      : [],
  };
};

beforeEach(() => {
  tool = createFakeVideoTool();
  window.videoTool = tool;
  store = createStore();
  publicNode = false;
  window.localStorage.clear();
  vi.mocked(tool.estimate).mockImplementation(mainLikeEstimate);
});

afterEach(() => {
  setVideoPublisherControllerForTests(null);
  delete window.videoTool;
});

describe("Advanced's estimates in the window", () => {
  it('stops saying it estimates once main answers with nothing to measure', async () => {
    // Main can't estimate it (here: too long for the limit at this size).
    vi.mocked(tool.estimate).mockResolvedValue({
      ok: false,
      error: 'too-long-for-limit',
      maxDurationSec: 600,
    });
    renderWindow();
    await addVideos(file('Clip.mp4'));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Advanced' }));
    await waitFor(() => expect(tool.estimate).toHaveBeenCalledTimes(1));
    await settle();
    await settle();
    // Asked once; neither the card nor the total waits for more.
    expect(tool.estimate).toHaveBeenCalledTimes(1);
    expect(within(card('Clip')).getByText(/· 1080p$/)).toBeInTheDocument();
    expect(
      screen.queryByText('Estimating the size and time…')
    ).not.toBeInTheDocument();
  });

  it('estimates again when the node limit changes between visits', async () => {
    publicNode = false;
    const view = renderWindow();
    await addVideos(file('Clip.mp4'));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Advanced' }));
    await waitFor(() =>
      expect(
        within(card('Clip')).getByText(/· 1080p, about .+ to convert$/)
      ).toBeInTheDocument()
    );
    await settle();
    const asked = vi.mocked(tool.estimate).mock.calls.length;
    // Hub now uses the public node; Home is left and shown again, and the
    // window reads the node's limit (useVideoPublisher's loadNodeLimit).
    view.unmount();
    publicNode = true;
    render(tree());
    await settle();
    await settle();
    expect(videoPublisherController().sizeLimitFor('qtube')).toBe(
      500 * 1024 * 1024
    );
    // The card's estimate is for the old limit: a new one must be asked.
    expect({
      asked: vi.mocked(tool.estimate).mock.calls.length > asked,
      card: within(card('Clip')).getByText(/· 1080p, /).textContent,
    }).toEqual({
      asked: true,
      card: expect.stringMatching(/about .+ to convert$/),
    });
  });

  it('totals the ticked videos once each has its number (one of unknown length)', async () => {
    // A recording whose length couldn't be read (main measures it, and that
    // failed): no "at most" or estimate on its card, and none to wait for.
    tool.probes.set('Recording.webm', fakeProbe({ durationSec: 0 }));
    renderWindow();
    await addVideos(file('Recording.webm'), file('Clip.mp4'));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Advanced' }));
    await waitFor(() =>
      expect(
        within(card('Clip')).getByText(/· 1080p, about .+ to convert$/)
      ).toBeInTheDocument()
    );
    await settle();
    await settle();
    const asked = vi.mocked(tool.estimate).mock.calls.length;
    await settle();
    // Nothing more is asked of either video...
    expect(vi.mocked(tool.estimate).mock.calls.length).toBe(asked);
    expect(within(card('Recording')).getByText(/· 1080p$/)).toBeInTheDocument();
    // ...so the total can't be waiting for one.
    expect(
      screen.queryByText('Estimating the size and time…')
    ).not.toBeInTheDocument();
  });

  it('starts, from Advanced, only a job its plan accepts', async () => {
    // The public node: the window says the hour fits at 1080p.
    publicNode = true;
    tool.probes.set('Talk.mp4', oneHourTalk());
    renderWindow();
    await addVideos(file('Talk.mp4'));
    await choose('Category', 'Education');
    fireEvent.click(screen.getByRole('checkbox', { name: 'Advanced' }));
    // No note that it's too long, nothing stepped down.
    expect(
      within(card('Talk')).queryByText(/Too long for/)
    ).not.toBeInTheDocument();
    fireEvent.click(
      screen.getByRole('button', { name: 'Convert and publish to Q-Tube (1)' })
    );
    await settle();
    expect(tool.startJob).toHaveBeenCalledTimes(1);
    const [spec] = vi.mocked(tool.startJob).mock.calls[0];
    expect(spec).toMatchObject({ quality: '1080', crf: 28 });
    // Main plans the job (encode()) from this very spec.
    const plan = planVideoJob(oneHourTalk(), spec);
    expect(plan.ok === true ? 'planned' : plan.error).toBe('planned');
  });
});
