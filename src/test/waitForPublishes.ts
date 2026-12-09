/**
 * Waits for the publishes a Video publisher test's `runPublishSteps` fake was
 * asked for. Some are asked for only after hashing on Node's thread pool (a
 * Torq post's identifier, each subtitle's), which a fixed number of settle()
 * turns doesn't always cover on a busy machine.
 */
import { waitFor } from '@testing-library/react';
import { expect } from 'vitest';

/**
 * A ceiling for each wait, under Vitest's 5 s per test, so a publish that
 * never comes fails here, with the count. A test that waits more than once
 * can still reach Vitest's limit first.
 */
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
    interval: 25,
  });
