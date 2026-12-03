/**
 * Admins-only activity is invisible to everyone but admins, over the
 * transport: a member's Hub (Carol) and a Hub that only relays (Dave) learn
 * nothing of what admins do, while another admin (Bob) gets all of it; a
 * member made an admin catches up, and an admin no more gets nothing new.
 * See admin-invisible-support.mjs for the cast and every check.
 */

import { runAdminInvisible } from './admin-invisible-support.mjs';

export default {
  name: 'e2e-admin-invisible',
  delivery: 'resource',
  timeoutMs: 240_000,

  async run(ctx) {
    await runAdminInvisible(ctx, { group: 7261 });
  },
};
