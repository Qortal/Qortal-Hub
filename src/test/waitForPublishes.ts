/**
 * Waits for the publishes a Video publisher test's `runPublishSteps` fake was
 * asked for. Some are asked for only after hashing on Node's thread pool (a
 * Torq post's identifier, each subtitle's), which a fixed number of settle()
 * turns doesn't always cover on a busy machine.
 */
import { waitFor } from '@testing-library/react';
import { expect } from 'vitest';

/** One budget for every such wait: under Vitest's 5 s per test. */
const PUBLISH_WAIT_MS = 4_000;

/**
 * Waits until `publishes` holds exactly `count` publishes. Testing Library's
 * waitFor, so a rendered window's updates meanwhile need no act().
 */
export const waitForPublishes = (
  publishes: readonly unknown[],
  count: number
) =>
  waitFor(() => expect(publishes).toHaveLength(count), {
    timeout: PUBLISH_WAIT_MS,
    interval: 5,
  });
