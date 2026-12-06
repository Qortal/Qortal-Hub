/**
 * Two Hubs in one group each publish a message, and each stores the other's,
 * all through the fake bridge.
 *
 * `transport-roundtrip` sends one way only. The second direction needs more
 * than one history page between the same two Hubs, which is what exposed the
 * fake bridge handing a reader an earlier, already released page.
 * `legacy-hub-group-message` runs the same exchange with an older Hub.
 */

import { runGroupMessageBothWays } from './both-ways-support.mjs';

export default {
  name: 'group-message-both-ways',
  delivery: 'resource',
  timeoutMs: 60_000,

  async run(ctx) {
    await runGroupMessageBothWays(ctx);
  },
};
