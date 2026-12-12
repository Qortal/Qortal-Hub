/**
 * The Video publisher's state, in Jotai's default store so the queue and a
 * run going on survive Home being left or rebuilt (the controller writes it
 * from outside React).
 */
import { atom } from 'jotai';
import {
  VIDEO_CRF_DEFAULT,
  type VideoEstimate,
} from '../../../electron/src/video-tool-types';
import type { PublishedEntry } from './publishedHistory';
import type {
  NodeLimit,
  QueueItem,
  VideoEncoderInfo,
  VideoPublisherSettings,
  VideoRunState,
} from './videoPublisherTypes';

export const VIDEO_PUBLISHER_DEFAULT_SETTINGS: VideoPublisherSettings = {
  destination: 'qtube',
  destinationChosen: false,
  advanced: false,
  quality: '1080',
  crf: VIDEO_CRF_DEFAULT,
  // Each converted video waits to be previewed: the quality is seen
  // before anything goes up.
  reviewFirst: true,
  shared: {},
  series: {
    title: '',
    year: null,
    genre: null,
    description: '',
    poster: null,
  },
};

export const VIDEO_PUBLISHER_IDLE_RUN: VideoRunState = {
  active: false,
  context: null,
};

export const videoQueueAtom = atom<QueueItem[]>([] as QueueItem[]);

export const videoPublisherSettingsAtom = atom<VideoPublisherSettings>(
  VIDEO_PUBLISHER_DEFAULT_SETTINGS
);

export const videoRunAtom = atom<VideoRunState>(VIDEO_PUBLISHER_IDLE_RUN);

/** What the converter can do (pausing), once its status is known. */
export const videoEncoderAtom = atom<VideoEncoderInfo | null>(
  null as VideoEncoderInfo | null
);

/** The node's publish limit, once known. */
export const videoNodeLimitAtom = atom<NodeLimit | null>(
  null as NodeLimit | null
);

/** An estimate of a video's size and time, for one job spec (CRF aside). */
export type ItemEstimate = {
  state: 'working' | 'ready' | 'failed';
  estimate?: VideoEstimate;
};

/**
 * Advanced's estimates, by estimateKey (the video and what it's converted
 * as): one for each spec a video was estimated for, so going back to an
 * earlier choice shows its numbers at once.
 */
export const videoEstimatesAtom = atom<Record<string, ItemEstimate>>(
  {} as Record<string, ItemEstimate>
);

/** The signed-in account's published videos (publishedHistory). */
export const videoPublishedAtom = atom<PublishedEntry[]>(
  [] as PublishedEntry[]
);

/**
 * The cards whose details are open, and those opened by themselves (a lone
 * video): in the store, so a window that's rebuilt keeps them.
 */
export type VideoExpandedState = { open: string[]; autoOpened: string[] };

export const videoExpandedAtom = atom<VideoExpandedState>({
  open: [],
  autoOpened: [],
} as VideoExpandedState);
